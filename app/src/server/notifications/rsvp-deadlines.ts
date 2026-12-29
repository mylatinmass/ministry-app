import type { Pool, PoolClient } from "pg"

export const RSVP_DEADLINE_REMINDER = "rsvp_deadline_reminder"
export const MANUAL_RSVP_KEY_PREFIX = "rsvp-manual:"
export const RSVP_REMINDER_DAY = "(now() AT TIME ZONE 'America/New_York')::DATE"

const pendingRecipientFields = `
  recipient.id AS recipient_user_id,
  recipient.first_name AS recipient_first_name,
  recipient.last_name AS recipient_last_name,
  event.id AS event_id, event.title AS event_title, event.start_time,
  event.end_time, event.location, subject.id AS subject_user_id,
  concat_ws(' ', subject.first_name, subject.last_name) AS subject_name
`

const pendingAssignments = `
  FROM events event
  JOIN responsibility_assignments assignment ON assignment.event_id = event.id
  JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
  JOIN ministry_accounts subject ON subject.id = assignment.user_id
    AND subject.status = 'active' AND NOT COALESCE(subject.is_volunteer_profile, false)
  LEFT JOIN managed_profiles guardian ON guardian.child_user_id = subject.id
    AND guardian.status IN ('active', 'separation_pending')
  JOIN ministry_accounts recipient
    ON recipient.id = COALESCE(guardian.guardian_user_id, subject.id)
    AND recipient.status = 'active'
  WHERE event.status = 'published'
    AND event.start_time > now()
    AND responsibility.status <> 'cancelled'
    AND assignment.status IN ('pending', 'assigned')
    AND (event.confirmation_deadline_at IS NOT NULL OR responsibility.assignment_mode = 'standard')
    AND assignment.confirmed_at IS NULL
`

export const loadPendingRsvpDeadlines = (
  pool: Pool,
  queuedKeys: string[] | null = null,
) => pool.query(
  `
    WITH due AS (
      SELECT ${pendingRecipientFields},
        event.confirmation_deadline_at AS deadline,
        concat('rsvp-deadline:', recipient.id, ':', event.confirmation_deadline_at) AS dedupe_key
      ${pendingAssignments}
        AND event.confirmation_deadline_at > now()
        AND event.confirmation_deadline_at <= now() + INTERVAL '24 hours'
    )
    SELECT DISTINCT due.*
    FROM due
    WHERE CASE WHEN $1::TEXT[] IS NOT NULL
      THEN due.dedupe_key = ANY($1::TEXT[])
      ELSE NOT EXISTS (
        SELECT 1 FROM ministry_alerts alert WHERE alert.dedupe_key = due.dedupe_key
      )
    END
    ORDER BY due.deadline, due.start_time, due.event_id, due.subject_name
  `,
  [queuedKeys],
)

export const loadPendingManualRsvpReminders = (
  queryable: Pool | PoolClient,
  target: { eventId: string; reminderDate: string } | { queuedKeys: string[] },
) => {
  const requestedEvent = "eventId" in target ? target : null
  return queryable.query(
    `
      WITH ${requestedEvent ? "" : `queued AS (
        SELECT event_id, recipient_user_id, dedupe_key
        FROM ministry_alerts
        WHERE dedupe_key = ANY($1::TEXT[])
      ),`}
      pending AS (
        SELECT ${pendingRecipientFields},
          CASE WHEN event.confirmation_deadline_at > now()
            THEN LEAST(event.confirmation_deadline_at, event.start_time)
            ELSE event.start_time
          END AS deadline
        ${pendingAssignments}
          AND ${requestedEvent ? "event.id = $1::UUID" : "event.id IN (SELECT event_id FROM queued)"}
          AND NOT EXISTS (
            SELECT 1
            FROM responsibility_assignments response
            JOIN event_responsibilities response_responsibility
              ON response_responsibility.id = response.responsibility_id
            WHERE response.event_id = event.id AND response.user_id = subject.id
              AND response_responsibility.status <> 'cancelled'
              AND response.status <> 'cancelled'
              AND (response.status IN ('confirmed', 'declined', 'completed', 'change_requested')
                OR response.confirmed_at IS NOT NULL)
          )
      ${requestedEvent
        ? `)
          SELECT DISTINCT pending.*,
            concat('${MANUAL_RSVP_KEY_PREFIX}', pending.event_id, ':', $2::TEXT, ':', pending.recipient_user_id) AS dedupe_key
          FROM pending`
        : `)
          SELECT DISTINCT pending.*, queued.dedupe_key
          FROM pending JOIN queued USING (event_id, recipient_user_id)`}
      ORDER BY deadline, start_time, event_id, subject_name
    `,
    "eventId" in target ? [target.eventId, target.reminderDate] : [target.queuedKeys],
  )
}
