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
