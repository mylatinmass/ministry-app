export const cancellationDeduction = (noticeHours) => {
  if (noticeHours < 24) return -5
  if (noticeHours < 48) return -3
  return -1
}

export const summarizeReliabilityEvents = (
  sourceEvents,
) => {
  const events = [...sourceEvents].sort(
    (a, b) =>
      new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime(),
  )
  const recent = events.reverse().slice(0, 10)
  const attendance = recent.filter(event => event.kind !== "cancellation")
  const possible = attendance.reduce((sum, event) => sum + (event.weight ?? 1), 0)
  const earned = attendance.reduce((sum, event) => sum + event.points * (event.weight ?? 1), 0)
  const deductions = recent.reduce((sum, event) => sum + (event.kind === "cancellation" ? event.delta : 0), 0)
  const score = Math.max(0, Math.min(100, Math.round(possible ? earned * 100 / possible : 100) + deductions))
  const recentTrend = recent.reduce((total, event, index) => {
    const multiplier = index < 5 ? 3 : 2
    return total + event.delta * multiplier
  }, 0)
  const lastIssue = recent
    .find((event) => event.delta < 0)

  return {
    score,
    recentTrend,
    recordedEvents: recent.length,
    needsFollowUp: score < 100,
    lastIssue: lastIssue
      ? {
          kind: lastIssue.kind === "no_show" ? "no_show" : "cancellation",
          occurredAt: new Date(lastIssue.occurredAt).toISOString(),
          delta: lastIssue.delta,
          noticeHours: lastIssue.noticeHours ?? null,
        }
      : null,
  }
}

export const loadReliabilitySummaries = async (
  client,
  userIds,
  ministryIds,
) => {
  const summaries = new Map()
  if (!userIds.length || !ministryIds.length) return summaries

  const [outcomes, cancellations] = await Promise.all([
    client.query(
      `
        SELECT assignment.user_id, event.id AS event_id, assignment.status,
          COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
          assignment.id AS assignment_id,
          assignment.service_outcome,
          event.start_time AS occurred_at
        FROM responsibility_assignments assignment
        JOIN events event ON event.id = assignment.event_id
        JOIN event_responsibilities responsibility
          ON responsibility.id = assignment.responsibility_id
        WHERE assignment.user_id = ANY($1::UUID[])
          AND COALESCE(responsibility.ministry_id, event.ministry_id)
            = ANY($2::UUID[])
          AND event.status <> 'cancelled'
          AND responsibility.status <> 'cancelled'
          AND assignment.status::text NOT IN ('declined', 'cancelled', 'replaced', 'change_requested')
          AND assignment.service_outcome IN ('served', 'no_show')
        ORDER BY occurred_at, event.id,
          CASE WHEN responsibility.assignment_mode = 'standard' THEN 0 ELSE 1 END,
          assignment.outcome_recorded_at DESC, assignment.id
      `,
      [userIds, ministryIds],
    ),
    client.query(
      `
        SELECT DISTINCT ON (request.assignment_id)
          request.subject_user_id AS user_id, event.id AS event_id,
          COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
          request.assignment_id,
          request.created_at AS occurred_at,
          event.start_time,
          EXTRACT(EPOCH FROM (event.start_time - request.created_at)) / 3600
            AS notice_hours
        FROM assignment_change_requests request
        JOIN responsibility_assignments assignment
          ON assignment.id = request.assignment_id
        JOIN events event ON event.id = assignment.event_id
        JOIN event_responsibilities responsibility
          ON responsibility.id = assignment.responsibility_id
        WHERE request.subject_user_id = ANY($1::UUID[])
          AND COALESCE(responsibility.ministry_id, event.ministry_id)
            = ANY($2::UUID[])
          AND event.status <> 'cancelled'
          AND responsibility.status <> 'cancelled'
          AND request.status NOT IN ('accepted', 'cancelled', 'declined')
          AND assignment.service_outcome IS NULL
          AND (
            request.requested_by_user_id = request.subject_user_id
            OR EXISTS (
              SELECT 1 FROM managed_profiles guardian_link
              WHERE guardian_link.child_user_id = request.subject_user_id
                AND guardian_link.guardian_user_id = request.requested_by_user_id
                AND guardian_link.status = 'active'
            )
          )
        ORDER BY request.assignment_id, request.created_at DESC
      `,
      [userIds, ministryIds],
    ),
  ])

  const eventsByMember = new Map()
  const append = ({ user_id, ministry_id, event_id }, event) => {
    const key = `${ministry_id}:${user_id}`
    const events = eventsByMember.get(key) || new Map()
    // Named assignments precede attendance, and recorded outcomes precede cancellations.
    if (!events.has(event_id)) events.set(event_id, event)
    eventsByMember.set(key, events)
  }
  for (const row of outcomes.rows) {
    const confirmed = ["confirmed", "completed"].includes(row.status)
    const points = row.service_outcome === "served" ? (confirmed ? 1.2 : 1) : (confirmed ? 0.8 : 0.6)
    append(row, {
      occurredAt: row.occurred_at,
      points,
      delta: Math.round(points * 100) - 100,
      kind: row.service_outcome,
      assignmentId: row.assignment_id,
    })
  }
  for (const row of cancellations.rows) {
    const noticeHours = Math.max(0, Number(row.notice_hours || 0))
    append(row, {
      occurredAt: row.occurred_at,
      delta: cancellationDeduction(noticeHours),
      kind: "cancellation",
      assignmentId: row.assignment_id,
      noticeHours,
    })
  }
  for (const [key, events] of eventsByMember) {
    summaries.set(key, summarizeReliabilityEvents([...events.values()]))
  }
  return summaries
}

export const emptyReliabilitySummary = () =>
  summarizeReliabilityEvents([])
