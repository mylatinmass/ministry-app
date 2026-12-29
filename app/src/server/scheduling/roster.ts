import type { PoolClient } from "pg"
import { requireMinistryAccess, writeSchedulingAudit, type MinistryIdentityContext } from "./authorization"

export const saveRoster = async (client: PoolClient, context: MinistryIdentityContext,
  event: { id: string, ministry_id: string, start_time: Date, status: string },
  entries: { assignmentId: string, status: string, present: boolean, serviceOutcome: string }[]) => {
  await requireMinistryAccess(client, context.user, event.ministry_id, true)
  const stale = () => Object.assign(new Error("Roster changed. Reopen the event and review attendance."), { status: 409 })
  if (!["published", "completed"].includes(event.status) || new Date(event.start_time).getTime() > Date.now()) {
    throw Object.assign(new Error("Attendance can be saved after a published event begins"), { status: 409 })
  }
  if (!Array.isArray(entries) || !entries.length || entries.some(entry =>
    typeof entry?.assignmentId !== "string" || typeof entry.present !== "boolean")) {
    throw Object.assign(new Error("Invalid roster"), { status: 400 })
  }
  const requested = new Map(entries.map(entry => [entry.assignmentId, entry]))
  const { rows } = await client.query(`
    SELECT a.id, a.user_id, a.status, a.service_outcome, a.outcome_note,
      COALESCE(r.ministry_id, $2::uuid) AS ministry_id
    FROM responsibility_assignments a
    JOIN event_responsibilities r ON r.id = a.responsibility_id AND r.event_id = a.event_id
    WHERE a.event_id = $1 AND a.id::text = ANY($3::text[])
      AND r.status::text NOT IN ('cancelled', 'deleted')
      AND a.status::text NOT IN ('declined', 'cancelled', 'replaced', 'change_requested')
      AND (a.service_outcome IS NULL OR a.service_outcome IN ('served', 'no_show'))
      AND NOT EXISTS (SELECT 1 FROM assignment_change_requests c WHERE c.assignment_id = a.id AND c.status = 'pending')
    FOR UPDATE OF a, r
  `, [event.id, event.ministry_id, [...requested.keys()]])
  if (rows.length !== entries.length) throw stale()
  const people = new Map<string, boolean>()
  for (const ministryId of new Set(rows.map(row => row.ministry_id))) {
    await requireMinistryAccess(client, context.user, ministryId, true)
  }
  const changed = rows.filter(row => {
    const entry = requested.get(row.id)
    const key = row.ministry_id + ":" + (row.user_id || row.id)
    if (!entry || entry.status !== row.status || entry.serviceOutcome !== (row.service_outcome || "") ||
        (people.has(key) && people.get(key) !== entry.present)) throw stale()
    people.set(key, entry.present)
    return row.service_outcome !== (entry.present ? "served" : "no_show")
  })
  if (changed.length) {
    await client.query(`
      UPDATE responsibility_assignments
      SET service_outcome = CASE WHEN id = ANY($2::uuid[]) THEN 'served' ELSE 'no_show' END,
          outcome_recorded_at = now(), outcome_recorded_by = $3, outcome_note = NULL, updated_at = now()
      WHERE id = ANY($1::uuid[]) AND event_id = $4
    `, [changed.map(row => row.id), changed.filter(row => requested.get(row.id)!.present).map(row => row.id),
      context.actor.id, event.id])
    await writeSchedulingAudit(client, context, {
      action: "event.roster_saved", entityType: "event", entityId: event.id, ministryId: event.ministry_id,
      beforeData: { assignments: changed },
      afterData: { assignments: changed.map(row => ({ id: row.id, serviceOutcome: requested.get(row.id)!.present ? "served" : "no_show" })) },
    })
  }
  return "Roster saved"
}
