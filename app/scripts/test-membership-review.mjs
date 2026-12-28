import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import test from "node:test"

function load(file, dependencies, result = "module.exports") {
  const source = readFileSync(new URL("../src/server/legacy/" + file, import.meta.url), "utf8")
  return runInNewContext(source + "\n" + result, {
    module: {}, exports: {}, require: name => dependencies[name] || {},
    process: { env: { GMAIL_USER: "test@example.org", GMAIL_PASS: "mock" } },
  })
}

test("review general access without a ministry and email only committed decisions", async () => {
  const messages = []
  const queries = []
  const mail = load("helper/ministry-invitation-email.js", {
    nodemailer: { createTransport: () => ({ sendMail(message) {
      messages.push({ ...message, lastQuery: queries.at(-1) })
    } }) },
    "./delivery-safety": { assertLiveDeliveryAllowed() {} },
  })
  const request = { id: "request", email: "applicant@example.org" }
  const update = load("ministry-members.js", {
    "./helper/ministry-invitation-email": mail,
    "./helper/gatsby-function-adapter": { createGatsbyHandler() {} },
    "./helper/access-request-review": { listPendingAccessRequests: async () => [request] },
  }, "updateMembership")
  let pending = true
  const client = { async query(sql, args) {
    queries.push(sql)
    if (sql.includes("UPDATE ministry_access_requests")) {
      assert.match(sql, /status = 'pending'/)
      assert.equal(args[1], "declined")
      if (!pending) return { rowCount: 0 }
      pending = false
      return { rowCount: 1 }
    }
    if (sql.includes("INSERT INTO ministry_audit_log")) {
      assert.equal(JSON.parse(args[7]).reason, "Please introduce yourself.")
    } else assert.ok(["BEGIN", "COMMIT", "ROLLBACK"].includes(sql))
  } }
  const review = changes => update(client, {}, { id: "reviewer" }, { id: "reviewer" }, [], {
    requestId: request.id, action: "decline_access_request", reason: " Please introduce yourself. ", ...changes,
  })
  for (const reason of ["  ", "x".repeat(501), null]) assert.equal((await review({ reason })).statusCode, 400)
  assert.equal((await review({ requestId: "unavailable" })).statusCode, 404)
  assert.equal((await review({ action: "approve_access_request" })).statusCode, 400)
  assert.equal(queries.length, 0)
  assert.equal((await review()).statusCode, 200)
  assert.equal(messages[0].lastQuery, "COMMIT")
  assert.equal(messages[0].to, request.email)
  assert.match(messages[0].text, /Please introduce yourself\.\n\nYou can apply again/)
  await assert.rejects(review(), { status: 409 })
  assert.equal(queries.at(-1), "ROLLBACK")
  assert.equal(messages.length, 1)
  await mail.notifyRejection("guardian@example.org", "Please contact us.", "Test Child")
  assert.equal(messages[1].to, "guardian@example.org")
  assert.match(messages[1].text, /Test Child\n\nPlease contact us/)
})

test("event request moves to the receiving ministry without granting access", {
  skip: !process.env.MINISTRY_TEST_SOCKET,
}, async t => {
  const { Client } = (await import("pg")).default
  const client = new Client({ host: process.env.MINISTRY_TEST_SOCKET, port: 55488, user: "ministry_test", database: "postgres" })
  await client.connect()
  t.after(() => client.end())
  await client.query(`
    CREATE TEMP TABLE ministries(id text, name text, status text);
    CREATE TEMP TABLE ministry_members(user_id text, ministry_id text, status text, level text);
    CREATE TEMP TABLE ministry_accounts(id text,email text,first_name text,last_name text,status text,is_volunteer_profile bool,username text,password_hash text);
    CREATE TEMP TABLE ministry_profile_suppressions(user_id text,reactivated_at timestamp);
    CREATE TEMP TABLE managed_profiles(child_user_id text,status text);
    CREATE TEMP TABLE events(id text,title text,ministry_id text,created_by text);
    CREATE TEMP TABLE event_ministries(event_id text,ministry_id text,schedule_status text);
    CREATE TEMP TABLE ministry_access_requests(id text, first_name text,last_name text,email text,source_event_id text,
      source_ministry_id text,status text,created_at timestamptz,updated_at timestamptz,reviewed_by text,assigned_ministry_id uuid,reviewed_at timestamptz);
    CREATE TEMP TABLE ministry_audit_log(actor_user_id text,active_profile_user_id text,action text,entity_type text,entity_id text,ministry_id text,before_data jsonb,after_data jsonb);
    INSERT INTO ministries VALUES ('a','Schola','active'),('b','Ushers','active'),('c','Old','archived');
    INSERT INTO ministry_members VALUES ('original','a','active','admin'),('receiver','b','active','admin');
    INSERT INTO events VALUES ('mass','Mass','a','original');
    INSERT INTO ministry_access_requests VALUES ('r','Test','Person','test@example.org','mass',null,'pending',now(),now());
  `)
  const review = load("helper/access-request-review.js", {
    "./existing-member-eligibility": load("helper/existing-member-eligibility.js", {}),
  })
  const update = load("ministry-members.js", {
    "./helper/ministry-invitation-email": { rejectionReason: () => "Test", sendMinistryAccessDecisionEmail: () => {} },
    "./helper/gatsby-function-adapter": { createGatsbyHandler() {} },
    "./helper/access-request-review": review,
  }, "updateMembership")
  const original = { id: "original" }, receiver = { id: "receiver" }
  const list = user => review.listPendingAccessRequests(client, user)
  const [{ revision }] = await list(original)
  const act = (user, changes) => update(client, {}, user, user, [], {
    requestId: "r", action: "transfer_access_request", ministryId: "b", revision, ...changes,
  })
  assert.equal((await act(receiver)).statusCode, 404)
  assert.equal((await act(original, { ministryId: "c" })).statusCode, 400)
  assert.equal((await act(original)).statusCode, 200)
  assert.equal((await list(original)).length, 0)
  assert.equal((await act(original, { action: "decline_access_request" })).statusCode, 404)
  const [moved] = await list(receiver)
  assert.equal(moved.requested_ministry_name, "Ushers")
  assert.equal(await review.listPendingAccessRequests(client, receiver, { countOnly: true }), 1)
  assert.equal((await client.query("SELECT * FROM ministry_members")).rowCount, 2)
  assert.equal((await act(receiver, { action: "decline_access_request" })).statusCode, 409)
  assert.equal((await act(receiver, { action: "decline_access_request", revision: moved.revision })).statusCode, 200)
  assert.equal((await list(receiver)).length, 0)
})
