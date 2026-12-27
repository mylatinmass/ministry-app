import type { PoolClient } from "pg"
import type { getLegacyAuth } from "./legacy-auth"
import type { sendReliableEmail } from "./notifications/delivery"
import { json } from "./request"

const invalid = () => json({ message: "This reset link has expired or has already been used." }, 410)
const revokeSessions = "UPDATE ministry_device_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL"
const revokeLinks = "UPDATE ministry_login_links SET revoked_at=now() WHERE user_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL"

export async function passwordReset(client: PoolClient, auth: Awaited<ReturnType<typeof getLegacyAuth>>,
  body: any, context: any, origin: string, send: typeof sendReliableEmail) {
  const { digest, newSecret, cookie } = auth.devices
  // Login tokens use plain hexadecimal digests. The prefix keeps the two purposes separate.
  const resetHash = (token: string) => "reset:" + digest(token)
  let committed = false
  if (body.action === "login-reset-finish") {
    if (typeof body.token !== "string" || !/^[\w-]{43}$/.test(body.token)) return invalid()
    if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 256)
      return json({ message: "Use 8 to 256 characters." }, 400)
    await client.query("BEGIN")
    try {
      const link = (await client.query(
        `UPDATE ministry_login_links SET consumed_at=now()
         WHERE token_hash=$1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now()
         RETURNING user_id, requested_email`, [resetHash(body.token)])).rows[0]
      const account = link && await auth.getAuthorizedMinistryUserById(client, link.user_id)
      if (!account || account.email !== link.requested_email) return invalid()
      const hash = await auth.hashPassword(body.password)
      const result = await client.query(
        "UPDATE ministry_accounts SET password_hash=$1,updated_at=now() WHERE id=$2 AND email=$3 AND status='active'",
        [hash, account.id, account.email])
      if (!result.rowCount) return invalid()
      await client.query(revokeSessions, [account.id])
      await client.query(revokeLinks, [account.id])
      await client.query("COMMIT")
      committed = true
      return json({ success: true })
    } finally { if (!committed) await client.query("ROLLBACK") }
  }
  const { id, email } = context.actor
  if (!email || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))
    return json({ message: "Save a valid email address in your profile first." }, 400)
  if (body.action === "reset-preview") {
    const others = await client.query(
      `SELECT 1 FROM ministry_device_sessions WHERE account_id=$1 AND id<>$2
       AND revoked_at IS NULL AND expires_at>now()
       AND password_stamp=(SELECT password_stamp FROM ministry_device_sessions WHERE id=$2) LIMIT 1`,
      [id, context.sid])
    return json({ email, otherDevices: Boolean(others.rowCount) })
  }
  if (body.email !== email) return json({ message: "Your email changed. Reopen this dialog." }, 409)
  if (process.env.VERCEL_ENV !== "production" && process.env.ALLOW_PREVIEW_DELIVERY !== "true")
    return json({ message: "Email delivery is disabled in this preview. You are still signed in." }, 503)
  const base = process.env.MINISTRY_AUTH_ORIGIN || "https://ministry.mylatinmass.com"
  if (origin !== base) return json({ message: "Reset unavailable at this address." }, 403)
  const token = newSecret()
  const url = new URL("/reset-password", base)
  url.hash = new URLSearchParams({ token }).toString()
  await client.query("BEGIN")
  try {
    const active = await client.query(
      `SELECT id FROM ministry_accounts WHERE id=$1 AND email=$2 AND status='active'
       AND EXISTS (SELECT 1 FROM ministry_device_sessions WHERE id=$3 AND account_id=$1
       AND revoked_at IS NULL AND expires_at>now()) FOR UPDATE`, [id, email, context.sid])
    if (!active.rowCount) return json({ message: "Sign in again." }, 401)
    const recent = await client.query(
      "SELECT 1 FROM ministry_login_links WHERE user_id=$1 AND token_hash LIKE 'reset:%' AND created_at>now()-interval '60 seconds' LIMIT 1", [id])
    if (recent.rowCount) return json({ message: "Wait one minute before requesting another link." }, 429)
    await client.query(revokeLinks, [id])
    await client.query(
      `INSERT INTO ministry_login_links(user_id,token_hash,requested_email,expires_at)
       VALUES ($1,$2,$3,now()+interval '15 minutes')`, [id, resetHash(token), email])
    await client.query(revokeSessions, [id])
    const attempts = await send({ to: email, subject: "Reset your Ministries password",
      text: "Choose a new password using this one-time link within 15 minutes:\n\n" + url.href +
        "\n\nIf you did not request this change, contact your chapel administrator." })
    if (!attempts.some(a => a.status === "sent"))
      return json({ message: "Email could not be sent. You are still signed in." }, 503)
    await client.query("COMMIT")
    committed = true
    return json({ email }, 200, { "Set-Cookie": cookie("") })
  } finally { if (!committed) await client.query("ROLLBACK") }
}
