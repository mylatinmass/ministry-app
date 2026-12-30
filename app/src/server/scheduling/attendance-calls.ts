import type { Pool, PoolClient } from "pg"

// The event form stores attendance calls as named inline responsibilities.
// Template positions and the legacy expected-attendance modes retain their
// availability and qualification rules.
export const isAttendanceCall = `
  responsibility.template_responsibility_id IS NULL
  AND responsibility.sort_order >= 1000
  AND (
    (responsibility.assignment_mode = 'all_available_members'
      AND responsibility.required_group_id IS NULL
      AND responsibility.required_ministry_level_id IS NULL
      AND responsibility.name = 'Expected ministry attendance')
    OR (responsibility.assignment_mode = 'all_active_members'
      AND responsibility.name = 'Expected all-member attendance')
  )
`

// Both expected attendance and broad ministry calls respect the event audience.
export const inEventAudience = (eventId: "$4" | "responsibility.event_id") => `
  NOT EXISTS (
    SELECT 1 FROM event_ministries em
    JOIN event_ministry_groups scope ON scope.event_ministry_id = em.id
    LEFT JOIN ministry_group_members gm ON gm.group_id = scope.group_id
      AND gm.ministry_member_id = membership.id
    WHERE em.event_id = ${eventId} AND em.ministry_id = membership.ministry_id
    GROUP BY em.id HAVING count(gm.group_id) = 0
  )
`

const eligibleAttendanceMembers = `
  SELECT event.id AS event_id, responsibility.id AS responsibility_id,
    member.id AS user_id, event.created_by,
    min(membership.joined_at) AS joined_at
  FROM events event
  JOIN event_responsibilities responsibility ON responsibility.event_id = event.id
  JOIN ministry_members membership ON membership.status = 'active'
    AND (
      (responsibility.assignment_mode = 'all_active_members'
        AND COALESCE(event.visibility, 'public') = 'public')
      OR (responsibility.assignment_mode = 'all_available_members'
        AND membership.ministry_id = COALESCE(responsibility.ministry_id, event.ministry_id)
        AND COALESCE(event.visibility, 'public') <> 'private'
        AND ${inEventAudience("responsibility.event_id")})
    )
  JOIN ministries ministry ON ministry.id = membership.ministry_id AND ministry.status = 'active'
  JOIN ministry_accounts member ON member.id = membership.user_id
    AND member.status = 'active' AND NOT COALESCE(member.is_volunteer_profile, false)
  WHERE ($1::UUID IS NULL OR event.id = $1::UUID)
    AND ($2::UUID IS NULL OR member.id = $2::UUID)
    AND event.status = 'published'
    AND event.participation_type <> 'volunteers'
    AND event.start_time > now()
    AND responsibility.status = 'open'
    AND (${isAttendanceCall})
    AND (event.confirmation_deadline_at IS NOT NULL OR (
      NOT EXISTS (
        SELECT 1 FROM availability_blocks block
        WHERE block.user_id = member.id AND block.status = 'active'
          AND (block.ministry_id IS NULL OR block.ministry_id = membership.ministry_id)
          AND (event.start_time AT TIME ZONE 'America/New_York')::date
            BETWEEN block.start_date AND block.end_date
      )
      AND NOT EXISTS (
        SELECT 1 FROM responsibility_assignments other
        JOIN events scheduled ON scheduled.id = other.event_id
        JOIN event_responsibilities duty ON duty.id = other.responsibility_id
        WHERE other.user_id = member.id AND scheduled.id <> event.id
          AND other.status IN ('interested','pending','assigned','confirmed','change_requested')
          AND scheduled.status NOT IN ('cancelled','archived')
          AND scheduled.start_time + COALESCE(duty.relative_start_minutes, 0) * INTERVAL '1 minute' < event.end_time
          AND scheduled.end_time > event.start_time
      )
    ))
  GROUP BY event.id, responsibility.id, member.id, event.created_by
`

export const syncAttendanceCallRosters = async (
  client: Pool | PoolClient,
  eventId: string | null = null,
  userId: string | null = null,
) => {
  await client.query(
    `
      WITH eligible AS (${eligibleAttendanceMembers})
      INSERT INTO responsibility_assignments (
        event_id, responsibility_id, user_id, quantity, status,
        assigned_by, signup_source, notify_email
      )
      SELECT eligible.event_id, eligible.responsibility_id, eligible.user_id,
        1, 'assigned', eligible.created_by, 'admin_assignment', true
      FROM eligible
      JOIN events event ON event.id = eligible.event_id
      LEFT JOIN responsibility_assignments existing
        ON existing.responsibility_id = eligible.responsibility_id
        AND existing.user_id = eligible.user_id
      WHERE (existing.id IS NULL OR existing.status = 'cancelled')
        AND (event.confirmation_deadline_at IS NULL OR event.confirmation_deadline_at > now())
      ON CONFLICT (responsibility_id, user_id) WHERE user_id IS NOT NULL
      DO UPDATE SET status = 'assigned', confirmed_at = NULL, updated_at = now()
      WHERE responsibility_assignments.status = 'cancelled'
    `,
    [eventId, userId],
  )
  // Keep historical responses and remove open assignments for former members.
  await client.query(
    `
      WITH eligible AS (${eligibleAttendanceMembers})
      UPDATE responsibility_assignments assignment
      SET status = 'cancelled', updated_at = now()
      FROM event_responsibilities responsibility, events event
      WHERE assignment.responsibility_id = responsibility.id AND assignment.event_id = event.id
        AND ($1::UUID IS NULL OR event.id = $1::UUID)
        AND ($2::UUID IS NULL OR assignment.user_id = $2::UUID)
        AND event.status = 'published' AND event.start_time > now()
        AND responsibility.status = 'open' AND (${isAttendanceCall})
        AND assignment.status IN ('pending', 'assigned', 'confirmed')
        AND NOT EXISTS (
          SELECT 1 FROM eligible
          WHERE eligible.responsibility_id = assignment.responsibility_id
            AND eligible.user_id = assignment.user_id
        )
    `,
    [eventId, userId],
  )
}

export const loadAttendanceCallRecipients = (
  client: Pool,
  eventId: string | null,
  userId: string | null,
) => client.query(
  `
    WITH eligible AS (${eligibleAttendanceMembers})
    SELECT DISTINCT recipient.id AS recipient_user_id,
      recipient.first_name AS recipient_first_name, recipient.last_name AS recipient_last_name,
      event.id AS event_id, event.title, event.start_time, event.location,
      event.confirmation_deadline_at, event.ministry_id
    FROM eligible
    JOIN events event ON event.id = eligible.event_id
    JOIN responsibility_assignments assignment
      ON assignment.responsibility_id = eligible.responsibility_id
      AND assignment.user_id = eligible.user_id
      AND assignment.status IN ('pending', 'assigned')
    LEFT JOIN managed_profiles guardian ON guardian.child_user_id = eligible.user_id
      AND guardian.status IN ('active', 'separation_pending')
    JOIN ministry_accounts recipient
      ON recipient.id = COALESCE(guardian.guardian_user_id, eligible.user_id)
      AND recipient.status = 'active'
    WHERE (event.confirmation_deadline_at IS NULL OR event.confirmation_deadline_at > now())
      AND ($1::UUID IS NOT NULL OR eligible.joined_at >= COALESCE(event.published_at, event.created_at))
      AND NOT EXISTS (
        SELECT 1 FROM ministry_alerts alert
        WHERE alert.dedupe_key = concat('attendance-call:', recipient.id, ':', event.id,
          CASE WHEN event.confirmation_deadline_at IS NULL THEN ':expected' ELSE '' END)
      )
    ORDER BY event.start_time, recipient.id
  `,
  [eventId, userId],
)
