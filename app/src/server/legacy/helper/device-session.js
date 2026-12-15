const { createHash, createHmac, randomBytes } = require("node:crypto")
const cookieName = "__Host-ministry-refresh"
const digest = value => createHash("sha256").update(value).digest("hex")
const stamp = hash => createHmac("sha256", process.env.JWT_SECRET_KEY).update("session:" + (hash || "")).digest("hex")
const newSecret = () => randomBytes(32).toString("base64url")
const cookie = (value, seconds = 0) =>
  cookieName + "=" + value + "; Max-Age=" + Math.max(0, Math.floor(seconds)) + "; Path=/; HttpOnly; Secure; SameSite=Strict"
const readCookie = headers => (headers.cookie || "").split(/; */).find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1)
const deviceName = ua => {
  const platform = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(ua || "")?.[0] || "Device"
  const browser = /Edg/.test(ua) ? "Edge" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser"
  return browser + " · " + platform
}
async function issueSession(client, user, headers, remember, method = "password", hours = 12) {
  const secret = remember ? newSecret() : ""
  const duration = remember ? 2592000 : hours * 3600
  const account = (await client.query("SELECT password_hash FROM ministry_accounts WHERE id=$1", [user.id])).rows[0]
  if (!account || (user.password_hash && user.password_hash !== account.password_hash)) throw new Error("Account changed")
  const previous = readCookie(headers)
  if (previous && ["password", "passkey"].includes(method)) await client.query("UPDATE ministry_device_sessions SET revoked_at=now() WHERE refresh_hash=$1", [digest(previous)])
  const result = await client.query(
    `INSERT INTO ministry_device_sessions(account_id,password_stamp,device_name,refresh_hash,expires_at,verified_at,auth_method)
     VALUES ($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() ELSE NULL END,$7) RETURNING id`,
    [user.id, stamp(account.password_hash), deviceName(headers["user-agent"]), secret ? digest(secret) : null, new Date(Date.now()+duration*1000), ["passkey", "password"].includes(method), method])
  const { createMinistryToken } = require("./ministry-auth")
  const token = createMinistryToken(user, process.env.JWT_SECRET_KEY, {
    sessionId: result.rows[0].id, remembered: remember, authMethod: method, expiresIn: remember ? 900 : duration,
  })
  return { token, cookie: cookie(secret, secret ? duration : 0) }
}
module.exports = { digest, stamp, newSecret, cookie, readCookie, deviceName, issueSession }
