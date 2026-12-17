import { checkShifts, signupDetails } from "./volunteer-options"
import type { PoolClient } from "pg"
import { requireMinistryAccess, writeSchedulingAudit } from "./authorization"

export const setPublicMemberSignup = async (client: PoolClient, context: any, eventId: string, responsibilityId: string, selected: boolean, input: any = {}) => {
  // Serialize signups with guest registrations and other member signups.
  const event = (await client.query(`SELECT * FROM events WHERE id = $1 FOR UPDATE`, [eventId])).rows[0]
  if (!event || event.status !== "published" || event.visibility === "private" ||
      !event.signup_open || !["volunteers", "both"].includes(event.participation_type) ||
      new Date(event.end_time).getTime() <= Date.now()) {
    throw Object.assign(new Error("Volunteer signup is closed or unavailable"), { status: 409 })
  }
  const task = (await client.query(`SELECT * FROM event_responsibilities WHERE id = $1 AND event_id = $2 AND is_public_assignment = true AND status <> 'cancelled' FOR UPDATE`, [responsibilityId, eventId])).rows[0]
  if (!task) throw Object.assign(new Error("Volunteer task is unavailable"), { status: 404 })
  const existing = (await client.query(`SELECT * FROM responsibility_assignments WHERE responsibility_id = $1 AND user_id = $2 FOR UPDATE`, [task.id, context.user.id])).rows[0]
  const active = existing && !["declined", "cancelled"].includes(existing.status)
  if (selected && active) return { message: "Already registered" }
  if (!selected && !active) return { message: "Registration removed" }
  if (!selected && existing.signup_source !== "member_signup") {
    throw Object.assign(new Error("Ask the organizer to change this assignment"), { status: 409 })
  }
  if (selected) {
    const { quantity, contribution } = signupDetails(event, task, input)
    if (input.forceConflict === true) {
      await requireMinistryAccess(client, context.user, event.ministry_id || task.ministry_id, true)
    } else {
      await checkShifts(client, event, [task], context.user.id, context.user.email?.trim().toLowerCase(),
        (context.user.phone || context.user.telephone || "").replace(/\D/g, ""))
    }
    const coverage = await client.query(`SELECT COALESCE(sum(quantity), 0)::INT AS count FROM responsibility_assignments WHERE responsibility_id = $1 AND status IN ('interested', 'pending', 'assigned', 'confirmed', 'change_requested', 'completed')`, [task.id])
    if (!task.unlimited_capacity && Number(coverage.rows[0].count) + quantity > Number(task.quantity_needed)) {
      throw Object.assign(new Error("This volunteer task is full"), { status: 409 })
    }
    const status = task.approval_required ? "pending" : "confirmed"
    await client.query(`INSERT INTO responsibility_assignments (event_id, responsibility_id, user_id, quantity, status, signup_source, confirmed_at, contribution)
      VALUES ($1, $2, $3, $5, $4, 'member_signup', CASE WHEN $4 = 'confirmed' THEN now() ELSE NULL END, $6)
      ON CONFLICT (responsibility_id, user_id) WHERE user_id IS NOT NULL
      DO UPDATE SET quantity = excluded.quantity, contribution = excluded.contribution, status = excluded.status, signup_source = 'member_signup', confirmed_at = excluded.confirmed_at, updated_at = now()`, [eventId, task.id, context.user.id, status, quantity, contribution])
  } else {
    await client.query(`UPDATE responsibility_assignments SET status = 'cancelled', contribution = NULL, confirmed_at = NULL, updated_at = now() WHERE id = $1`, [existing.id])
  }
  await client.query(`UPDATE event_responsibilities SET status = CASE WHEN unlimited_capacity OR
    (SELECT COALESCE(sum(quantity), 0) FROM responsibility_assignments WHERE responsibility_id = $1 AND status IN ('interested', 'pending', 'assigned', 'confirmed', 'change_requested', 'completed')) < quantity_needed THEN 'open' ELSE 'filled' END, updated_at = now() WHERE id = $1`, [task.id])
  await writeSchedulingAudit(client, context, { action: selected ? "responsibility_assignment.claimed" : "responsibility_assignment.released", entityType: "event_responsibility", entityId: task.id, metadata: { eventId, selected, forced: input.forceConflict === true } })
  return { message: selected ? (task.approval_required ? "Volunteer request submitted for approval" : "Volunteer registration confirmed") : "Volunteer registration removed" }
}
