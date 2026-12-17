import type { PoolClient } from "pg"

const easternClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", minute: "numeric", hourCycle: "h23",
})

export const dutyWindow = (event: any, responsibility: any) => {
  const eventStart = new Date(event.start_time).getTime()
  const eventEnd = new Date(event.end_time).getTime()
  let offset = Number(responsibility.relative_start_minutes || 0)
  const isShift = responsibility.responsibility_type === "time_slot"
  // Older hourly shifts stored their time in the title only.
  if (isShift && !offset && !responsibility.volunteer_options?.minutes) {
    const clock = responsibility.name?.match(/\b(1[0-2]|[1-9]):([0-5]\d)\s*([ap])\.?m\.?\s*$/i)
    if (clock) {
      const parts = easternClock.formatToParts(eventStart)
      const eventMinute = Number(parts.find(part => part.type === "hour")?.value) * 60 +
        Number(parts.find(part => part.type === "minute")?.value)
      const shiftMinute = (Number(clock[1]) % 12 + (clock[3].toLowerCase() === "p" ? 12 : 0)) * 60 + Number(clock[2])
      const namedOffset = (shiftMinute - eventMinute + 1440) % 1440
      if (eventStart + namedOffset * 60_000 < eventEnd) offset = namedOffset
    }
  }
  const start = eventStart + offset * 60_000
  if (!isShift) return { start, end: eventEnd }
  const minutes = responsibility.volunteer_options?.minutes
  const end = minutes ? start + minutes * 60_000 : Math.min(eventEnd, start + 60 * 60_000)
  return { start, end }
}

export const dutyWindowsOverlap = (left: {start: number; end: number}, right: {start: number; end: number}) =>
  left.start < right.end && right.start < left.end

export const loadAssignedDuties = async (
  client: PoolClient,
  userIds: string[],
  start: number,
  end: number,
  statuses: string[],
) => {
  if (!userIds.length) return new Map<string, any[]>()
  const result = await client.query(
    `SELECT assignment.user_id, event.id AS event_id, event.start_time, event.end_time,
            responsibility.id AS responsibility_id, responsibility.name,
            responsibility.responsibility_type, responsibility.relative_start_minutes,
            responsibility.volunteer_options, responsibility.assignment_mode
     FROM responsibility_assignments assignment
     JOIN events event ON event.id = assignment.event_id
     JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
     WHERE assignment.user_id = ANY($1::UUID[]) AND assignment.status = ANY($2)
       AND event.status NOT IN ('cancelled', 'archived')
       AND responsibility.status <> 'cancelled'
       AND event.end_time > $3
       AND event.start_time < $4::TIMESTAMPTZ + INTERVAL '2 hours'`,
    [userIds, statuses, new Date(start), new Date(end)],
  )
  const byUser = new Map<string, any[]>()
  for (const row of result.rows) {
    const duties = byUser.get(row.user_id) || []
    duties.push({ ...row, ...dutyWindow(row, row) })
    byUser.set(row.user_id, duties)
  }
  return byUser
}

export const hasDutyConflict = (duties: any[], eventId: string, responsibilityId: string, window: {start: number; end: number}) =>
  duties.some(duty => duty.responsibility_id !== responsibilityId &&
    (duty.event_id !== eventId || (duty.assignment_mode || "standard") === "standard") &&
    dutyWindowsOverlap(duty, window))
