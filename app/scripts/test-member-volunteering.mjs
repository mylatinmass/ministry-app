import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

const source = await readFile(new URL("../src/server/scheduling/member-volunteering.ts", import.meta.url), "utf8")
const { build } = await import("esbuild")
const bundle = await build({
  stdin: { contents: source, loader: "ts", resolveDir: "src/server/scheduling" },
  plugins: [{ name: "test-auth", setup(api) {
    api.onResolve({ filter: /authorization$/ }, () => ({ path: "auth", namespace: "mock" }))
    api.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const writeSchedulingAudit = async () => {}; export const requireMinistryAccess = async () => {throw Error('forbidden')}" }))
  } }],
  bundle: true, write: false, format: "esm",
})
const { setPublicMemberSignup } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`)

function database({ full = false, existing = null, approval = false, closed = false } = {}) {
  const calls = []
  return { calls, async query(sql, values) {
    calls.push({ sql, values })
    if (sql.startsWith("SELECT * FROM events")) return { rows: [{ status: "published", visibility: "public", signup_open: !closed, participation_type: "volunteers", end_time: "2099-01-01" }] }
    if (sql.startsWith("SELECT * FROM event_responsibilities")) return { rows: [{ id: "task", quantity_needed: 1, approval_required: approval }] }
    if (sql.startsWith("SELECT * FROM responsibility_assignments")) return { rows: existing ? [existing] : [] }
    if (sql.startsWith("SELECT COALESCE(sum")) return { rows: [{ count: full ? 1 : 0 }] }
    return { rows: [] }
  } }
}
const member = { user: { id: "child-profile" }, actor: { id: "guardian" } }

test("members and admins register the active profile without supplying contact data", async () => {
  for (const global_role of ["regular", "super_admin"]) {
    const db = database()
    await setPublicMemberSignup(db, { ...member, user: { ...member.user, global_role } }, "event", "task", true)
    const insert = db.calls.find((call) => call.sql.startsWith("INSERT"))
    assert.deepEqual(insert.values, ["event", "task", "child-profile", "confirmed", 1, null])
    assert.match(db.calls[0].sql, /FOR UPDATE/)
  }
})
test("full and closed events reject signup without writing assignments", async () => {
  for (const options of [{ full: true }, { closed: true }]) {
    const db = database(options)
    await assert.rejects(setPublicMemberSignup(db, member, "event", "task", true), { status: 409 })
    assert.equal(db.calls.some((call) => call.sql.startsWith("INSERT")), false)
  }
})
test("approval-required tasks remain pending", async () => {
  const db = database({ approval: true })
  await setPublicMemberSignup(db, member, "event", "task", true)
  assert.equal(db.calls.find((call) => call.sql.startsWith("INSERT")).values[3], "pending")
})
test("members can withdraw their pending signup but cannot remove an organizer assignment", async () => {
  const db = database({ existing: { id: "own", status: "pending", signup_source: "member_signup" } })
  await setPublicMemberSignup(db, member, "event", "task", false)
  assert.deepEqual(db.calls.find((call) => call.sql.startsWith("UPDATE responsibility_assignments")).values, ["own"])
  await assert.rejects(setPublicMemberSignup(database({ existing: { id: "assigned", status: "assigned", signup_source: "admin_assignment" } }), member, "event", "task", false), { status: 409 })
})
