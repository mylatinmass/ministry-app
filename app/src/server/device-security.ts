import { sendReliableEmail } from "./notifications/delivery"
import { passwordReset } from "./password-reset"
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server"
import { getPool } from "./database"
import { getLegacyAuth } from "./legacy-auth"
import { json } from "./request"

const unauthorized = () => json({ message: "Sign in again to continue." }, 401)
const fresh = (context: any) => Date.now() - Date.parse(context.verifiedAt) < 5 * 60_000
const stepUp = () => json({ message: "Confirm your identity to continue.", verificationRequired: true }, 428)
const originFor = (request: Request) => {
  const origin = new URL(request.url).origin
  const expected = process.env.MINISTRY_AUTH_ORIGIN ||
    (process.env.VERCEL_ENV === "production" ? "https://ministry.mylatinmass.com" : origin)
  return request.headers.get("origin") === expected && origin === expected &&
    request.headers.get("content-type")?.startsWith("application/json")
}

async function identity(request: Request, client: any) {
  const auth = await getLegacyAuth()
  let payload
  try {
    payload = auth.getMinistryTokenPayload({ headers: Object.fromEntries(request.headers) }, process.env.JWT_SECRET_KEY!)
  } catch { return null }
  const context = await auth.getMinistryIdentityContext(client, payload)
  return context ? { ...context, sid: payload.sid } : null
}

export async function requireRecentVerification(path: string, request: Request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return
  const sensitive = ["ministry-create", "chapel-settings", "mcp/approval", "mcp/consent"]
  if (!sensitive.includes(path)) {
    if (!["ministry-members", "ministry-profiles", "scheduling/events", "ministry-profile"].includes(path)) return
    const body = await request.clone().json().catch(() => null)
    if (path === "ministry-profile") {
      const context = await identity(request, getPool())
      if (!context || context.isManagedProfile || context.isEmailLinkSession) return
      if (body?.email === context.actor.email && body?.username === context.actor.username) return
      return fresh(context) ? undefined : stepUp()
    }
    const sensitiveActions = [
      "set_role", "set_global_role", "remove", "suppress_profile", "set_background_check_verified",
      "update_access_link", "invite_guardian", "unlink_guardian", "start_separation", "delete_event",
    ]
    if (!sensitiveActions.includes(String(body?.action)) &&
        !(path === "ministry-members" && request.method === "POST")) return
  }
  const context = await identity(request, getPool())
  if (!context) return unauthorized()
  if (context.isEmailLinkSession) return json({ message: "Sign in with your password or passkey." }, 403)
  if (!fresh(context)) return stepUp()
}

export async function deviceSecurity(request: Request) {
  if (request.method !== "POST" || !originFor(request)) return json({ message: "Invalid request origin." }, 403)
  const body = await request.json().catch(() => null)
  if (!body?.action) return json({ message: "Invalid request." }, 400)
  const auth = await getLegacyAuth()
  const { digest, stamp, newSecret, cookie, readCookie, deviceName, issueSession } = auth.devices
  const headers = Object.fromEntries(request.headers)
  const secret = readCookie(headers)
  const client = await getPool().connect()
  const { origin, hostname: rpID } = new URL(request.url)
  try {
    if (body.action === "refresh") {
      if (!secret) return unauthorized()
      const hash = digest(secret)
      const row = (await client.query(
        `SELECT s.*, a.password_hash FROM ministry_device_sessions s JOIN ministry_accounts a ON a.id=s.account_id
         WHERE s.refresh_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()`, [hash])).rows[0]
      if (!row) {
        // Concurrent tabs may still have the previous cookie while rotation completes.
        const previous = await client.query(`UPDATE ministry_device_sessions SET revoked_at=now()
          WHERE previous_hash=$1 AND last_used_at < now()-INTERVAL '15 seconds' AND revoked_at IS NULL`, [hash])
        if (!previous.rowCount && (await client.query("SELECT 1 FROM ministry_device_sessions WHERE previous_hash=$1 AND revoked_at IS NULL", [hash])).rowCount)
          return json({ message: "Retry renewal." }, 409)
        return unauthorized()
      }
      if (row.password_stamp !== stamp(row.password_hash) || (body.sessionId && body.sessionId !== row.id)) return unauthorized()
      const context = await auth.getMinistryIdentityContext(client, {
        actorUserId: row.account_id, authMethod: row.auth_method, activeProfileUserId: body.profileId || row.account_id, sid: row.id,
      })
      if (!context) return unauthorized()
      const next = newSecret()
      const rotation = await client.query(`UPDATE ministry_device_sessions SET previous_hash=refresh_hash,
        refresh_hash=$1,last_used_at=now() WHERE id=$2 AND refresh_hash=$3 AND revoked_at IS NULL AND expires_at>now()`,
        [digest(next), row.id, hash])
      if (!rotation.rowCount) return json({ message: "Retry renewal." }, 409)
      const seconds = Math.floor((Date.parse(row.expires_at)-Date.now())/1000)
      if (seconds <= 0) return unauthorized()
      const token = auth.createMinistryToken(context.actor, process.env.JWT_SECRET_KEY!, {
        sessionId: row.id, authMethod: row.auth_method, activeProfileUserId: context.user.id, remembered: true, expiresIn: Math.min(seconds, 900),
      })
      return json({ token }, 200, { "Set-Cookie": cookie(next, seconds) })
    }

    if (body.action === "login-reset-finish")
      return await passwordReset(client, auth, body, null, origin, sendReliableEmail)
    const context = await identity(request, client)
    if (body.action === "logout") {
      if (context) await client.query("UPDATE ministry_device_sessions SET revoked_at=now() WHERE id=$1 AND account_id=$2", [context.sid, context.actor.id])
      if (secret) await client.query("UPDATE ministry_device_sessions SET revoked_at=now() WHERE refresh_hash=$1", [digest(secret)])
      return json({ success: true }, 200, { "Set-Cookie": cookie("") })
    }
    const login = ["login-options", "login-finish"].includes(body.action)
    if (!login && !context) return unauthorized()
    if (["reset-preview", "reset-send"].includes(body.action)) {
      if (context.isManagedProfile) return json({ message: "Switch to your own profile first." }, 403)
      return await passwordReset(client, auth, body, context, origin, sendReliableEmail)
    }
    if (body.action === "set-appearance") {
      if (context.isManagedProfile) return json({ message: "Switch to your own profile first." }, 403)
      if (!["light", "dark"].includes(body.theme)) return json({ message: "Invalid appearance." }, 400)
      await client.query("UPDATE ministry_accounts SET appearance_theme=$1, updated_at=now() WHERE id=$2",
        [body.theme, context.actor.id])
      return json({ success: true })
    }
    if (!login && context.isEmailLinkSession) return json({ message: "Sign in with your password or passkey to manage devices." }, 403)
    const actor = context?.actor
    if (body.action === "verify") {
      const account = (await client.query("SELECT password_hash FROM ministry_accounts WHERE id=$1", [actor.id])).rows[0]
      if (typeof body.password !== "string" || !await auth.verifyPassword(body.password, account.password_hash))
        return json({ message: "Incorrect password." }, 403)
      await client.query("UPDATE ministry_device_sessions SET verified_at=now() WHERE id=$1 AND revoked_at IS NULL", [context.sid])
      return json({ success: true })
    }
    if (!login && context.isManagedProfile) return json({ message: "Switch to your own profile first." }, 403)
    if (body.action === "list") {
      const sessions = await client.query(`SELECT id,device_name,last_used_at,expires_at,refresh_hash IS NOT NULL AS remembered
        FROM ministry_device_sessions WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>now()
        AND password_stamp=(SELECT password_stamp FROM ministry_device_sessions WHERE id=$2)
        ORDER BY last_used_at DESC`, [actor.id,context.sid])
      const keys = await client.query("SELECT id,device_name,created_at FROM ministry_passkeys WHERE account_id=$1", [actor.id])
      return json({ sessions: sessions.rows, keys: keys.rows, current: context.sid })
    }
    if (!login && !fresh(context)) return stepUp()
    if (body.action === "revoke") {
      await client.query("UPDATE ministry_device_sessions SET revoked_at=now() WHERE account_id=$1 AND id=$2", [actor.id, body.id])
      return json({ success: true })
    }
    if (body.action === "remove-key") {
      await client.query("DELETE FROM ministry_passkeys WHERE account_id=$1 AND id=$2", [actor.id, body.id])
      return json({ success: true })
    }
    if (!["login-options","login-finish","register-options","register-finish"].includes(body.action)) return json({ message: "Unknown operation" }, 400)
    const purpose = login ? "login" : "register"
    if (body.action.endsWith("-options")) {
      const options = login
        ? await generateAuthenticationOptions({ rpID, userVerification: "required" })
        : await generateRegistrationOptions({
            rpID, rpName: "My Latin Mass Ministries", userName: actor.username || actor.email || actor.id,
            userID: new TextEncoder().encode(actor.id), attestationType: "none",
            authenticatorSelection: { residentKey: "required", userVerification: "required" },
            excludeCredentials: (await client.query("SELECT id FROM ministry_passkeys WHERE account_id=$1", [actor.id])).rows.map(({ id }) => ({ id })),
          })
      await client.query("DELETE FROM ministry_webauthn_challenges WHERE expires_at <= now()")
      const result = await client.query(`INSERT INTO ministry_webauthn_challenges(challenge,purpose,session_id)
        VALUES ($1,$2,$3) RETURNING id`, [options.challenge, purpose, login ? null : context.sid])
      return json({ options, challengeId: result.rows[0].id })
    }
    const challenge = (await client.query(`DELETE FROM ministry_webauthn_challenges WHERE id=$1
      AND purpose=$2 AND session_id IS NOT DISTINCT FROM $3::UUID AND expires_at>now() RETURNING challenge`,
      [body.challengeId, purpose, login ? null : context.sid])).rows[0]
    const invalid = () => json({ message: "Passkey verification failed. Try again." }, 400)
    if (!challenge || !body.credential?.id) return invalid()
    const expected = { expectedChallenge: challenge.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }
    if (login) {
      const key = (await client.query("SELECT * FROM ministry_passkeys WHERE id=$1", [body.credential.id])).rows[0]
      if (!key || body.credential.response?.userHandle !== Buffer.from(key.account_id).toString("base64url")) return invalid()
      const verified = await verifyAuthenticationResponse({ ...expected, response: body.credential,
        credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.public_key, "base64url")), counter: Number(key.counter) },
      }).catch(() => null)
      if (!verified?.verified) return invalid()
      const actor = await auth.getAuthorizedMinistryUserById(client, key.account_id)
      if (!actor) return unauthorized()
      const updated = await client.query("UPDATE ministry_passkeys SET counter=$1 WHERE id=$2 AND counter=$3",
        [verified.authenticationInfo.newCounter, key.id, key.counter])
      if (!updated.rowCount) return invalid()
      const session = await issueSession(client, actor, headers, body.remember === true, "passkey")
      return json({ token: session.token, user: auth.toPublicMinistryUser(actor) }, 200, { "Set-Cookie": session.cookie })
    }
    const verified = await verifyRegistrationResponse({ ...expected, response: body.credential }).catch(() => null)
    if (!verified?.verified || !verified.registrationInfo) return invalid()
    const key = verified.registrationInfo.credential
    await client.query("INSERT INTO ministry_passkeys(id,account_id,public_key,counter,device_name) VALUES ($1,$2,$3,$4,$5)",
      [key.id, actor.id, Buffer.from(key.publicKey).toString("base64url"), key.counter, deviceName(headers["user-agent"])])
    return json({ success: true })
  } catch (error: any) {
    console.error("Device security operation failed", error.code || error.name)
    return json({ message: "Unable to complete this security request. Try again." }, 503)
  } finally { client.release() }
}
