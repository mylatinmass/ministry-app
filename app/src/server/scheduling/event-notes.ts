import type { PoolClient } from "pg"

export async function saveEventNotes(client: PoolClient, eventId: string, value: unknown) {
  const notes = typeof value === "string" ? value.trim().slice(0, 2000) : ""
  if (!notes) {
    await client.query("DELETE FROM event_public_notes WHERE event_id = $1", [eventId])
    return
  }
  await client.query(
    `INSERT INTO event_public_notes (event_id, notes) VALUES ($1, $2)
     ON CONFLICT (event_id) DO UPDATE SET notes = excluded.notes`,
    [eventId, notes],
  )
}
