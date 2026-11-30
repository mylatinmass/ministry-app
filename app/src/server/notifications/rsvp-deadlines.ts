import type { Pool } from "pg"

export const RSVP_DEADLINE_REMINDER = "rsvp_deadline_reminder"

export const loadPendingRsvpDeadlines = (
  pool: Pool,
  queuedKeys: string[] | null = null,
) => pool.query(
  `
    WITH due AS (
      SELECT recipient.id AS recipient_user_id,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name,
        event.confirmation_deadline_at AS deadline,
        concat('rsvp-deadline:', recipient.id, ':', event.confirmation_deadline_at) AS dedupe_key,
        event.id AS event_id, event.title AS event_title, event.start_time,
        event.end_time, event.location, subject.id AS subject_user_id,
        concat_ws(' ', subject.first_name, subject.last_name) AS subject_name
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
        AND event.confirmation_deadline_at > now()
        AND event.confirmation_deadline_at <= now() + INTERVAL '24 hours'
        AND responsibility.status <> 'cancelled'
        AND assignment.status IN ('pending', 'assigned')
        AND assignment.confirmed_at IS NULL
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
