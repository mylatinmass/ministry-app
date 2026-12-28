import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { isoCBOR } from "@simplewebauthn/server/helpers"
import { createHash, generateKeyPairSync, randomBytes, sign, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import ts from "typescript"
import pg from "pg"

const require = createRequire(import.meta.url)
const auth = require("../src/server/legacy/helper/ministry-auth.js")
const { hashPassword } = require("../src/server/legacy/passwords.js")
process.env.JWT_SECRET_KEY = randomUUID()
delete process.env.MINISTRY_AUTH_ORIGIN
delete process.env.VERCEL_ENV
const origin = "https://ministry.test"
const account = randomUUID(), child = randomUUID()
const headers = { "user-agent": "iPhone Safari" }
const db = process.env.MINISTRY_TEST_SOCKET
test("device sessions, step-up, profile checks and WebAuthn challenges", { skip: !db }, async t => {
  assert.match(db, /^\/private\/tmp\/ministry-test-[a-zA-Z0-9]+$/)
  const pool = new pg.Pool({ host: db, database: "postgres", user: "ministry_test", port: 55488 })
  t.after(() => pool.end())
  const source = await readFile("src/server/device-security.ts", "utf8")
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const handlers = {}
  const dependencies = {
    "./database": { getPool: () => pool },
    "./legacy-auth": { getLegacyAuth: async () => auth },
    "./request": { json: (data, status=200, headers={}) => Response.json(data, { status, headers }) },
  }
  let mail, accepted = false
  dependencies["./notifications/delivery"] = { sendReliableEmail: async message => {
    mail = message
    return [{ status: accepted ? "sent" : "failed" }]
  } }
  const resetSource = await readFile("src/server/password-reset.ts", "utf8")
  const resetJS = ts.transpileModule(resetSource, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  dependencies["./password-reset"] = {}
  new Function("exports", "require", resetJS)(dependencies["./password-reset"], name => dependencies[name])
  new Function("exports", "require", js)(handlers, name => dependencies[name] || require(name))
  await pool.query(`
    CREATE TABLE ministry_accounts(id UUID PRIMARY KEY, password_hash TEXT, username TEXT, first_name TEXT, last_name TEXT, email TEXT, global_role TEXT, appearance_theme TEXT, status TEXT, is_volunteer_profile BOOL);
    CREATE TABLE ministries(id UUID, status TEXT);
    CREATE TABLE ministry_members(user_id UUID, ministry_id UUID, status TEXT);
    CREATE TABLE managed_profiles(id UUID DEFAULT gen_random_uuid(),guardian_user_id UUID,child_user_id UUID,status TEXT);`)
  await pool.query(await readFile("migrations/20261214_02_device_sessions.sql", "utf8"))
  await pool.query("ALTER TABLE ministry_accounts ADD COLUMN phone text, ADD COLUMN telephone text")
  await pool.query(await readFile("migrations/20261226_01_unique_account_phone.sql","utf8"))
  const password = randomUUID()
  await pool.query("INSERT INTO ministry_accounts(id,username,status,global_role,password_hash) VALUES ($1,'parent','active','super_admin',$3), ($2,'child','active','regular',NULL)", [account,child,await hashPassword(password)])
  await pool.query("INSERT INTO managed_profiles(guardian_user_id,child_user_id,status) VALUES ($1,$2,'active')", [account,child])
  const { checkPhone } = require("../src/server/legacy/helper/registration-rules.js")
  await pool.query("UPDATE ministry_accounts SET telephone='+1 (305) 555-0123' WHERE id=$1",[account])
  assert.equal((await checkPhone(pool,"305.555.0123",child)).status,409)
  assert.equal(await checkPhone(pool,"3055550123",account),undefined)
  assert.equal(await checkPhone(pool,"",child),undefined)
  await assert.rejects(pool.query("UPDATE ministry_accounts SET phone='305-555-0123' WHERE id=$1",[child]), { code: "23505" })
  const request = (action, token, cookie, body={}, from=origin) => new Request(origin+"/api/device-security", {method:"POST", headers: {origin:from, "content-type":"application/json", ...(token ? { authorization:"Bearer "+token }:{}), ...(cookie ? {cookie}: {})},body:JSON.stringify({action,...body})})
  const call = (...args) => handlers.deviceSecurity(request(...args))
  await pool.query("ALTER TABLE ministry_accounts ADD COLUMN notification_push_enabled BOOLEAN DEFAULT false, ADD COLUMN notification_reminders_enabled BOOLEAN DEFAULT false")
  const pushSchema = (await readFile("migrations/20260723_01_add_push_reminders.sql", "utf8")).split("CREATE TABLE IF NOT EXISTS ministry_reminders")[0]
  await pool.query(pushSchema.replaceAll("STRING", "TEXT"))
  const push = {}
  const pushSource = await readFile("src/server/notifications/subscriptions.ts", "utf8")
  const pushCode = ts.transpileModule(pushSource, { compilerOptions: { esModuleInterop:true, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022 } }).outputText
  const pushDependencies = {
    "../database": dependencies["./database"], "../request": dependencies["./request"],
    "../ministry-identity": { getAuthenticatedIdentity: async () => ({actor:{id:account}}) },
  }
  new Function("exports","require",pushCode)(push, name => pushDependencies[name] || require(name))
  const connect = async (endpoint, enablePush) => push.handleSubscriptions(new Request(origin+"/api/push/subscriptions",{
    method:"POST", body: JSON.stringify({endpoint,keys:{auth:"test",p256dh:"test"},enablePush}),
  }))
  assert.equal((await connect("https://example.test/one",false)).status,201)
  const getDevices = async () => (await push.handleSubscriptions(new Request(origin+"/api/push/subscriptions"))).json()
  assert.equal((await getDevices()).enabled,false)
  assert.equal((await connect("https://example.test/two",true)).status,201)
  assert.equal((await getDevices()).enabled,true)
  assert.equal((await getDevices()).subscriptions.length,2)
  assert.equal((await pool.query("SELECT notification_reminders_enabled AS enabled FROM ministry_accounts WHERE id=$1",[account])).rows[0].enabled,false)
  const login = await auth.devices.issueSession(pool,{id:account},headers,true)
  const payload = auth.getMinistryTokenPayload({headers:{authorization:"Bearer "+login.token}}, process.env.JWT_SECRET_KEY)
  assert.equal(payload.exp-payload.iat,900)
  assert.match(login.cookie,/Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Strict/)
  const cookie = login.cookie.split(";")[0]
  assert.equal((await call("refresh",null,cookie,{},"https://other.test")).status,403)
  assert.equal((await call("refresh",null,cookie,{profileId:randomUUID()})).status,401)
  const refreshed = await call("refresh",null,cookie,{profileId:child})
  assert.equal(refreshed.status,200)
  const next = refreshed.headers.get("set-cookie").split(";")[0]
  assert.notEqual(next,cookie)
  const childToken = (await refreshed.json()).token
  assert.equal((await call("list",childToken)).status,403)
  assert.equal((await call("reset-send",childToken)).status,403)
  assert.equal((await call("refresh",null,cookie)).status,409)
  const options = await (await call("register-options",login.token)).json()
  assert.equal(options.options.authenticatorSelection.userVerification,"required")
  assert.equal((await call("register-finish",login.token,null,{challengeId:options.challengeId,credential:{id:"invalid"}})).status,400)
  assert.equal((await pool.query("SELECT * FROM ministry_webauthn_challenges")).rowCount,0)
  // Exercise the actual verifier with a local, user-verified test authenticator.
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const jwk = publicKey.export({ format: "jwk" })
  const hash = data => createHash("sha256").update(data).digest()
  const encode = bytes => Buffer.from(bytes).toString("base64url")
  const credentialId = randomBytes(32)
  const key = isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,new Uint8Array(Buffer.from(jwk.x,"base64url"))],[-3,new Uint8Array(Buffer.from(jwk.y,"base64url"))]]))
  const rp = hash("ministry.test")
  const base = { id: encode(credentialId), rawId: encode(credentialId), type: "public-key", clientExtensionResults: {} }
  const challenge = await (await call("register-options",login.token)).json()
  const clientData = (type, options) => Buffer.from(JSON.stringify({type, challenge:options.challenge, origin}))
  const attested = Buffer.concat([rp, Buffer.from([69,0,0,0,0]), Buffer.alloc(16), Buffer.from([0,32]), credentialId, key])
  const attestation = isoCBOR.encode(new Map([["fmt","none"],["attStmt",new Map()],["authData",new Uint8Array(attested)]]))
  const registration = await call("register-finish",login.token,null,{
    challengeId:challenge.challengeId,
    credential:{...base,response:{clientDataJSON:encode(clientData("webauthn.create",challenge.options)),attestationObject:encode(attestation)}},
  })
  assert.equal(registration.status,200)
  const signIn = await (await call("login-options")).json()
  const data = clientData("webauthn.get", signIn.options)
  const assertion = Buffer.concat([rp,Buffer.from([5,0,0,0,1])])
  const signature = sign("sha256",Buffer.concat([assertion,hash(data)]),privateKey)
  const finish = {challengeId:signIn.challengeId,remember:true,credential:{...base,response:{
    clientDataJSON:encode(data),authenticatorData:encode(assertion),signature:encode(signature),userHandle:encode(account),
  }}}
  const signedIn = await call("login-finish",null,null,finish)
  assert.equal(signedIn.status,200)
  assert.equal((await signedIn.json()).user.id,account)
  assert.equal((await call("login-finish",null,null,finish)).status,400)
  assert.equal((await call("remove-key",login.token,null,{id:base.id})).status,200)
  assert.equal((await pool.query("SELECT id FROM ministry_passkeys")).rowCount,0)
  await pool.query("UPDATE ministry_device_sessions SET verified_at=now()-interval '6 minutes'")
  assert.equal((await handlers.requireRecentVerification("ministry-members",request("set_role",login.token))).status,428)
  assert.equal((await call("verify",login.token,null,{password})).status,200)
  assert.equal(await handlers.requireRecentVerification("ministry-members",request("set_role",login.token)),undefined)
  assert.equal((await call("revoke",login.token,null,{id:payload.sid})).status,200)
  assert.equal((await call("refresh",null,next)).status,401)
  assert.equal(await auth.getMinistryIdentityContext(pool,payload),null)
  const shared = await auth.devices.issueSession(pool,{id:account},headers,false)
  assert.match(shared.cookie,/Max-Age=0/)
  assert.equal((await call("list",shared.token)).status,200)
  await pool.query("UPDATE ministry_accounts SET password_hash='changed' WHERE id=$1",[account])
  assert.equal((await call("list",shared.token)).status,401)

  await pool.query("ALTER TABLE ministry_accounts ADD COLUMN updated_at timestamptz")
  await pool.query((await readFile("migrations/20260805_01_add_ministry_login_links.sql","utf8")).replaceAll("STRING","TEXT"))
  const email = "member@example.test"
  await pool.query("UPDATE ministry_accounts SET email=$1,global_role='regular',is_volunteer_profile=true WHERE id=$2",[email,account])
  process.env.MINISTRY_AUTH_ORIGIN = origin
  process.env.ALLOW_PREVIEW_DELIVERY = "true"
  const first = await auth.devices.issueSession(pool,{id:account},headers,false,"email_link")
  assert.equal((await (await call("reset-preview",first.token)).json()).otherDevices,false)
  const other = await auth.devices.issueSession(pool,{id:account},headers,true)
  assert.equal((await (await call("reset-preview",first.token)).json()).otherDevices,true)
  assert.equal(mail,undefined)
  assert.equal((await call("reset-send",first.token,null,{email:"wrong@example.test"})).status,409)
  assert.equal((await call("reset-send",first.token,null,{email})).status,503)
  assert.equal((await call("list",other.token)).status,200)
  accepted = true
  assert.equal((await call("reset-send",first.token,null,{email})).status,200)
  assert.equal(mail.to,email)
  assert.equal((await call("reset-preview",first.token)).status,401)
  assert.equal((await call("list",other.token)).status,401)
  const token = mail.text.split("#token=")[1].split("\n")[0]
  const finishReset = password => call("login-reset-finish",null,null,{token,password})
  assert.equal((await finishReset("short")).status,400)
  await pool.query("UPDATE ministry_login_links SET expires_at=now()-interval '1 minute'")
  assert.equal((await finishReset(password)).status,410)
  await pool.query("UPDATE ministry_login_links SET expires_at=now()+interval '1 minute'")
  const nextPassword = randomUUID()
  assert.equal((await finishReset(nextPassword)).status,200)
  assert.equal((await finishReset(password)).status,410)
  const saved = (await pool.query("SELECT password_hash FROM ministry_accounts WHERE id=$1",[account])).rows[0]
  assert.ok(await auth.verifyPassword(nextPassword,saved.password_hash))

  await t.test("one setup email per independent account every 48 hours until connected", async () => {
    await pool.query(`
      ALTER TABLE ministry_accounts ADD COLUMN notification_email_enabled bool DEFAULT true,
        ADD COLUMN notification_sms_enabled bool DEFAULT false, ADD COLUMN notification_telegram_enabled bool DEFAULT false,
        ADD COLUMN sms_transactional_consent_at timestamptz, ADD COLUMN notification_sms_connected_value text;
      CREATE TABLE telegram_connections(account_user_id uuid,status text);
      CREATE TABLE ministry_profile_suppressions(user_id uuid,reactivated_at timestamptz);
      UPDATE ministry_accounts SET notification_push_enabled=false,is_volunteer_profile=true;`)
    await pool.query(await readFile("migrations/20261226_02_channel_reminders.sql","utf8"))
    const source = await readFile("src/server/notifications/channel-reminders.ts","utf8")
    const code = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
    const api = {}
    new Function("exports","require",code)(api, name => name === "node:crypto" ? require(name) : {})
    const status = auth.channelStatus
    assert.equal((await pool.query(status)).rowCount,1)
    let count = 0
    const run = () => api.deliverChannelReminders(pool,status,5,async message => {
      assert.equal(message.to,email)
      count++
      return [{status:"sent"}]
    })
    await Promise.all([run(),run()])
    await run()
    assert.equal(count,1)
    assert.equal((await pool.query("SELECT next_attempt_at-last_sent_at=interval '48 hours' AS ok FROM ministry_channel_reminders")).rows[0].ok,true)
    const due = () => pool.query("UPDATE ministry_channel_reminders SET next_attempt_at=now()")
    await due()
    await run()
    assert.equal(count,2)
    await due()
    await pool.query("INSERT INTO telegram_connections VALUES ($1,'active')",[account])
    await pool.query("UPDATE ministry_accounts SET notification_telegram_enabled=true")
    await run()
    assert.equal(count,2)
    await pool.query("UPDATE ministry_accounts SET notification_telegram_enabled=false")
    await run()
    assert.equal(count,3)
  })
})
