const { getMinistryIdentityContext, getMinistryTokenPayload } = require("./ministry-auth")
const { buildInvitationUrl, createInvitationToken, hashInvitationToken, isValidEmail, normalizeEmail } = require("./ministry-invitations")
const { sendMinistryInvitationEmail } = require("./ministry-invitation-email")
const { findMinistryAccessLink, isAccessCode, normalizeAccessCode } = require("./ministry-access-links")

async function loadLinkResponse(client, hash, lock) {
  const result = await client.query(
    `SELECT r.*, m.id AS ministry_id, m.name AS ministry_name,
      (a.username IS NULL OR a.password_hash IS NULL) AS account_required
     FROM ministry_link_responses r
     JOIN ministry_access_links l ON l.code=r.code AND l.retired_at IS NULL
     JOIN ministries m ON m.id=l.ministry_id AND m.status='active'
     LEFT JOIN ministry_accounts a ON a.id=r.invited_user_id
     WHERE r.token_hash=$1 ${lock ? "FOR UPDATE OF r, l" : ""}`, [hash])
  return result.rows[0]
}

async function respondToLink(client, event, body, reply, accept) {
  const code = normalizeAccessCode(body.code)
  const ministry = isAccessCode(code)
    ? await findMinistryAccessLink(client, code) : null
  if (!ministry) return reply(404, { message: "This invitation is no longer active. Ask for the latest link." })
  let session
  if (event.headers?.authorization || event.headers?.Authorization) {
    let payload
    try { payload = getMinistryTokenPayload(event, process.env.JWT_SECRET_KEY) }
    catch { return reply(401, { message: "Please sign in again." }) }
    session = await getMinistryIdentityContext(client, payload)
    if (!session) return reply(401, { message: "Please sign in again." })
    if (session.isManagedProfile) return reply(403, { message: "Use the guardian process for a managed profile." })
  }
  const user = session?.user
  if (body.action === "link_inspect") return reply(200, {
    ministryName: ministry.name, signedIn: Boolean(user),
    profile: user ? [user.first_name, user.last_name].join(" ") : null,
  })
  const direct = user && ["link_accept", "link_decline"].includes(body.action)
  if (!direct && body.action !== "link_email") return reply(401, { message: "Sign in before responding." })
  const email = normalizeEmail(direct ? user.email : body.email)
  if (!isValidEmail(email) || email.length > 254 || /[,;<>]/.test(email))
    return reply(400, { message: "Enter one valid email address." })
  const sent = () => reply(200, { message: "Check your email for your personal invitation. Open it to finish joining without admin approval." })
  const token = "shared." + createInvitationToken()
  const hash = hashInvitationToken(token)
  await client.query("BEGIN")
  let expiresAt
  try {
    const link = await client.query("SELECT code FROM ministry_access_links WHERE code=$1 AND retired_at IS NULL FOR UPDATE", [code])
    if (!link.rowCount) {
      await client.query("ROLLBACK")
      return reply(410, { message: "This invitation has expired." })
    }
    if (!direct) {
      const recent = await client.query(
        `SELECT count(*) AS total, count(*) FILTER (WHERE email=$2 AND created_at > now() - INTERVAL '2 minutes') AS repeated
         FROM ministry_link_responses WHERE code=$1 AND created_at > now() - INTERVAL '1 hour' AND status <> 'revoked'`, [code,email])
      if (Number(recent.rows[0].repeated) || Number(recent.rows[0].total) >= 100) {
        await client.query("ROLLBACK")
        return reply(429, { message: "Please check your inbox or try again later." })
      }
    }
    const accounts = await client.query(
      `SELECT a.id,a.status, EXISTS (SELECT 1 FROM managed_profiles p WHERE p.child_user_id=a.id
       AND p.status IN ('active','separation_pending')) AS managed
       FROM ministry_accounts a WHERE lower(trim(a.email))=$1`, [email])
    const account = direct ? accounts.rows.find(a => a.id === user.id) : accounts.rows[0]
    if ((direct && !account) || (!direct && accounts.rowCount > 1) || account?.managed || (account && account.status !== "active")) {
      await client.query("ROLLBACK")
      return direct ? reply(409, { message: "Please contact a ministry administrator about this profile." }) : sent()
    }
    const result = await client.query(
      `INSERT INTO ministry_link_responses (code,email,invited_user_id,token_hash,expires_at)
       VALUES ($1,$2,$3,$4,now() + INTERVAL '1 day') RETURNING expires_at`,
      [code,email,account?.id || null,hash])
    expiresAt = result.rows[0].expires_at
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  }
  if (direct) return accept(token)
  try {
    const origin = { headers: { host: "ministry.mylatinmass.com" } }
    await sendMinistryInvitationEmail({ email, ministries: [ministry], expiresAt,
      acceptUrl: buildInvitationUrl(origin,token,"accept"), declineUrl: buildInvitationUrl(origin,token,"decline") })
    return sent()
  } catch {
    await client.query("UPDATE ministry_link_responses SET status='revoked' WHERE token_hash=$1 AND status='pending'", [hash])
    return reply(503, { message: "Unable to send the invitation email. Please retry." })
  }
}

module.exports = { loadLinkResponse, respondToLink }
