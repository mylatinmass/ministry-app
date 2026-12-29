import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import pg from "pg"
import { build } from "esbuild"
import { loadReliabilitySummaries, summarizeReliabilityEvents } from "../src/server/scheduling/reliability-rules.js"

const { outputFiles } = await build({
  entryPoints: ["src/server/scheduling/roster.ts"], bundle: true, platform: "node",
  format: "esm", write: false, external: ["*/ministry-auth.js"],
})
const { saveRoster } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"))
assert.match(process.env.MINISTRY_TEST_SOCKET || "", /^\/private\/tmp\/ministry-test-\w+$/)
const db = new pg.Client({ host: process.env.MINISTRY_TEST_SOCKET, port: 55488, user: "ministry_test", database: "postgres" })
await db.connect()
try {
  await db.query(`
    CREATE TEMP TABLE events(id uuid, ministry_id uuid, start_time timestamp, status text);
    CREATE TEMP TABLE event_responsibilities(id uuid, event_id uuid, ministry_id uuid, status text, assignment_mode text);
    CREATE TEMP TABLE responsibility_assignments(id uuid, user_id uuid, event_id uuid, responsibility_id uuid, status text,
      service_outcome text, outcome_note text, outcome_recorded_at timestamp, outcome_recorded_by uuid, updated_at timestamp);
    CREATE TEMP TABLE assignment_change_requests(id uuid, assignment_id uuid, status text, subject_user_id uuid, requested_by_user_id uuid, created_at timestamp);
    CREATE TEMP TABLE managed_profiles(child_user_id uuid, guardian_user_id uuid, status text);
    CREATE TEMP TABLE ministry_members(user_id uuid, ministry_id uuid, level text, status text);
    CREATE TEMP TABLE ministry_audit_log(actor_user_id uuid, active_profile_user_id uuid, action text, entity_type text,
      entity_id uuid, ministry_id uuid, before_data jsonb, after_data jsonb, metadata jsonb);
  `)
  const ministry = randomUUID(), role = randomUUID(), user = { id: randomUUID() }
  const context = { user, actor: user }
  const event = { id: randomUUID(), ministry_id: ministry, start_time: new Date(0), status: "published" }
  await db.query("INSERT INTO events VALUES ($1,$2,now(),'published')", [event.id, ministry])
  await db.query("INSERT INTO event_responsibilities VALUES ($1,$2,$3,'active','standard')", [role,event.id,ministry])
  const ids = Array.from({ length: 4 }, () => randomUUID())
  const entries = []
  for (const [index, id] of [...ids, ids[0]].entries()) {
    const entry = { assignmentId: randomUUID(), status: index % 4 < 2 ? "confirmed" : "assigned", present: index % 2 === 0, serviceOutcome: "" }
    entries.push(entry)
    await db.query("INSERT INTO responsibility_assignments VALUES ($1,$2,$3,$4,$5)", [entry.assignmentId,id,event.id,role,entry.status])
  }
  const save = () => saveRoster(db, context, event, entries)
  await assert.rejects(save, { status: 403 })
  await db.query("INSERT INTO ministry_members VALUES ($1,$2,'admin','active')", [user.id,ministry])
  await assert.rejects(saveRoster(db,context,{...event,start_time:new Date(Date.now()+60000)},entries), { status: 409 })
  await save()
  await assert.rejects(save, { status: 409 })
  const scores = async () => {
    const summaries = await loadReliabilitySummaries(db,ids,[ministry])
    return ids.map(id => summaries.get(ministry + ":" + id))
  }
  const result = await scores()
  assert.deepEqual(result.map(s => s.score), [100,80,100,60])
  assert.equal(result[0].recordedEvents, 1)
  assert.equal(result[0].recentTrend, 60)
  await saveRoster(db,context,event,[{...entries[1],serviceOutcome:"no_show",present:true}])
  assert.equal((await scores())[1].score,100)
  assert.equal((await db.query("SELECT * FROM ministry_audit_log")).rowCount,2)
  const history = Array.from({ length: 11 }, (_, i) => ({ occurredAt: new Date(i), kind: i ? "served" : "no_show", points: i ? 1 : 0.6, delta: i ? 0 : -40 }))
  assert.equal(summarizeReliabilityEvents(history.slice(0,10)).score,96)
  assert.equal(summarizeReliabilityEvents(history).score,100)
  assert.equal(summarizeReliabilityEvents([history[0],{...history[1],points:1.2,delta:20}]).score,90)
  console.log("Roster checks passed")
} finally {
  await db.end()
}
