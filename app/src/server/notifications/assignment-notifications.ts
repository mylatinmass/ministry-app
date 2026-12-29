import crypto from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { getPool } from "../database"
import { sendKlaviyoAlertDue } from "./klaviyo"
import { sendTelegramMessage } from "./telegram"
import { sendAccountPush, sendReliableEmail } from "./delivery"
import { shortReminder } from "./reminder-cadence"
import {
  loadPendingManualRsvpReminders,
  loadPendingRsvpDeadlines,
  MANUAL_RSVP_KEY_PREFIX,
  RSVP_DEADLINE_REMINDER,
  RSVP_REMINDER_DAY,
} from "./rsvp-deadlines"
import { loadAttendanceCallRecipients, syncAttendanceCallRosters } from "../scheduling/attendance-calls"
import {
  applyNotificationTestMetadata,
  getNotificationTestMode,
} from "./test-mode"

const deliveryAllowed = () =>
  process.env.MINISTRY_OUTBOUND_DELIVERY_ENABLED === "true" &&
  (process.env.VERCEL_ENV === "production" ||
    process.env.ALLOW_PREVIEW_DELIVERY === "true")

const recipientBatchLimit = () => {
  const configured = Number.parseInt(
    process.env.MINISTRY_MAX_NOTIFICATION_RECIPIENTS || "25",
    10,
  )
  return Number.isFinite(configured) && configured > 0 ? configured : 25
}

const assertRecipientBatchWithinLimit = (label: string, count: number) => {
  const limit = recipientBatchLimit()
  if (count > limit) {
    throw new Error(
      `${label} aborted: ${count} recipients exceeds the configured limit of ${limit}`,
    )
  }
}

const OUTBOUND_ALERT_KINDS = new Set([
  "weekly_schedule_summary",
  "day_before_schedule_reminder",
  "final_schedule_reminder",
  "attendance_call_published",
  RSVP_DEADLINE_REMINDER,
])

const digestDelayMinutes = () => {
  const configured = Number.parseInt(
    process.env.MINISTRY_NOTIFICATION_DIGEST_MINUTES || "5",
    10,
  )
  return Number.isFinite(configured) && configured >= 0 ? configured : 5
}

const formatAssignmentDate = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(new Date(value))

const formatAssignmentDay = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  }).format(new Date(value))

const formatAssignmentTime = (value: string | Date) =>
  new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(new Date(value))

const accountName = (account: Record<string, any>) =>
  [account.recipient_first_name, account.recipient_last_name]
    .filter(Boolean)
    .join(" ") || "Ministry member"

const eventCountCopy = (count: number, period: string) =>
  `You have ${count} upcoming ${count === 1 ? "event" : "events"} ${period}.`

const conciseAssignmentMessage = (
  recipientName: string,
  count: number,
  period: string,
) =>
  `Hello ${recipientName}. ${eventCountCopy(count, period)} Check the Ministry App for details.`

const loadWeeklyAdminDetails = async (
  recipientUserId: string,
  isGlobalAdmin: boolean,
  weekEnd: string,
) => {
  const [subRequestResult, unfilledResult] = await Promise.all([
    getPool().query(
      `
        SELECT request.id, request.event_id, request.reason,
          COALESCE(NULLIF(trim(template.name), ''), event.title) AS event_title, event.start_time, event.end_time,
          event.location, responsibility.name AS responsibility_name,
          ministry.name AS ministry_name,
          subject.first_name AS member_first_name,
          subject.last_name AS member_last_name
        FROM assignment_change_requests request
        JOIN events event ON event.id = request.event_id
        LEFT JOIN templates template ON template.id = event.template_id
        JOIN event_responsibilities responsibility
          ON responsibility.id = request.responsibility_id
        JOIN ministries ministry ON ministry.id = request.ministry_id
        JOIN ministry_accounts subject ON subject.id = request.subject_user_id
        WHERE request.status = 'pending'
          AND request.request_type = 'substitute'
          AND (request.expires_at IS NULL OR request.expires_at > now())
          AND event.status = 'published'
          AND event.start_time > now()
          AND (event.start_time AT TIME ZONE 'America/New_York')::DATE < $3::DATE
          AND responsibility.status <> 'cancelled'
          AND (
            $2::BOOL
            OR EXISTS (
              SELECT 1 FROM ministry_members membership
              WHERE membership.user_id = $1
                AND membership.ministry_id = request.ministry_id
                AND membership.status = 'active'
                AND membership.level IN ('owner', 'admin')
            )
          )
        ORDER BY event.start_time, ministry.name, responsibility.name,
          subject.last_name, subject.first_name
      `,
      [recipientUserId, isGlobalAdmin, weekEnd],
    ),
    getPool().query(
      `
        SELECT event.id AS event_id, COALESCE(NULLIF(trim(template.name), ''), event.title) AS event_title,
          event.start_time, event.end_time, event.location,
          responsibility.id AS responsibility_id,
          responsibility.name AS responsibility_name,
          ministry.name AS ministry_name,
          GREATEST(
            responsibility.quantity_needed - COALESCE(assigned.assigned_quantity, 0),
            0
          )::INT AS missing_count
        FROM event_responsibilities responsibility
        JOIN events event ON event.id = responsibility.event_id
        LEFT JOIN templates template ON template.id = event.template_id
        LEFT JOIN ministries ministry
          ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
        LEFT JOIN LATERAL (
          SELECT COALESCE(sum(assignment.quantity), 0)::INT AS assigned_quantity
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status IN ('pending', 'assigned', 'confirmed', 'change_requested')
        ) assigned ON true
        WHERE event.status = 'published'
          AND event.start_time > now()
          AND (event.start_time AT TIME ZONE 'America/New_York')::DATE < $3::DATE
          AND responsibility.status <> 'cancelled'
          AND responsibility.is_required = true
          AND responsibility.unlimited_capacity = false
          AND GREATEST(
            responsibility.quantity_needed - COALESCE(assigned.assigned_quantity, 0),
            0
          ) > 0
          AND (
            $2::BOOL
            OR EXISTS (
              SELECT 1 FROM ministry_members membership
              WHERE membership.user_id = $1
                AND membership.ministry_id = COALESCE(
                  responsibility.ministry_id,
                  event.ministry_id
                )
                AND membership.status = 'active'
                AND membership.level IN ('owner', 'admin')
            )
          )
        ORDER BY event.start_time, ministry.name, responsibility.name
      `,
      [recipientUserId, isGlobalAdmin, weekEnd],
    ),
  ])

  return {
    scope: isGlobalAdmin ? "All ministries" : "Your administered ministries",
    substituteRequests: subRequestResult.rows.map((row) => ({
      id: row.id,
      eventId: row.event_id,
      eventTitle: row.event_title,
      startTime: row.start_time,
      endTime: row.end_time,
      location: row.location || "",
      responsibilityName: row.responsibility_name,
      ministryName: row.ministry_name || "Chapel",
      memberName:
        [row.member_first_name, row.member_last_name].filter(Boolean).join(" ") ||
        "Member",
      reason: row.reason || "",
    })),
    unfilledResponsibilities: unfilledResult.rows.map((row) => ({
      eventId: row.event_id,
      eventTitle: row.event_title,
      startTime: row.start_time,
      endTime: row.end_time,
      location: row.location || "",
      responsibilityId: row.responsibility_id,
      responsibilityName: row.responsibility_name,
      ministryName: row.ministry_name || "Chapel",
      missingCount: Number(row.missing_count || 0),
    })),
  }
}

const detailedWeeklyAdminMessage = ({
  pendingSubRequests,
  unfilledPositions,
  details,
}: Record<string, any>) => {
  const lines = [
    "Staffing alerts this week",
    `Scope: ${details.scope}`,
    "",
    `${pendingSubRequests} pending ${pendingSubRequests === 1 ? "substitute request" : "substitute requests"}`,
    `${unfilledPositions} unfilled required ${unfilledPositions === 1 ? "position" : "positions"} this week`,
  ]
  if (details.substituteRequests.length) {
    lines.push("", "Pending substitute requests")
    for (const request of details.substituteRequests) {
      lines.push(
        `• ${request.eventTitle} — ${formatAssignmentDate(request.startTime)}`,
        `  ${request.ministryName}: ${request.responsibilityName} — ${request.memberName}`,
        ...(request.location ? [`  Location: ${request.location}`] : []),
        ...(request.reason ? [`  Reason: ${request.reason}`] : []),
      )
    }
  }
  if (details.unfilledResponsibilities.length) {
    lines.push("", "Unfilled required positions")
    for (const responsibility of details.unfilledResponsibilities) {
      lines.push(
        `• ${responsibility.eventTitle} — ${formatAssignmentDate(responsibility.startTime)}`,
        `  ${responsibility.ministryName}: ${responsibility.responsibilityName} — ${responsibility.missingCount} open`,
        ...(responsibility.location ? [`  Location: ${responsibility.location}`] : []),
      )
    }
  }
  lines.push("", "Open the Ministry App to review and resolve these items.")
  return lines.join("\n")
}

const groupAssignmentDetailsByEvent = (assignments: any[]) => {
  const events = new Map<string, any>()
  for (const assignment of assignments) {
    const event = events.get(assignment.eventId) || {
      id: assignment.eventId,
      title: assignment.eventTitle,
      startTime: assignment.eventStartTime,
      endTime: assignment.eventEndTime,
      location: assignment.location,
      assignments: [],
    }
    event.assignments.push({
      name: assignment.profileName,
      responsibility: assignment.responsibilityName,
      dutyStartTime: assignment.dutyStartTime,
    })
    events.set(assignment.eventId, event)
  }
  return [...events.values()].sort(
    (first, second) =>
      new Date(first.startTime).getTime() - new Date(second.startTime).getTime(),
  )
}

const detailedAssignmentMessage = ({
  recipientName,
  count,
  period,
  assignments,
}: {
  recipientName: string
  count: number
  period: string
  assignments: any[]
}) => {
  const eventSections = groupAssignmentDetailsByEvent(assignments).flatMap(
    (event) => [
      "",
      event.title,
      `${formatAssignmentDay(event.startTime)} · ${formatAssignmentTime(event.startTime)}${event.endTime ? `–${formatAssignmentTime(event.endTime)}` : ""}`,
      `Location: ${event.location || "Not specified"}`,
      "Assignments:",
      ...event.assignments.map(
        (assignment: any) =>
          `• ${assignment.name} — ${assignment.responsibility} at ${formatAssignmentTime(assignment.dutyStartTime)}`,
      ),
    ],
  )
  return [
    `Hello ${recipientName}.`,
    "",
    eventCountCopy(count, period),
    ...eventSections,
    "",
    "Check the Ministry App for details.",
  ].join("\n")
}

const notificationRecipientsForProfile = async (profileUserId: string) => {
  const result = await getPool().query(
    `
      SELECT guardian_user_id AS recipient_user_id
      FROM managed_profiles
      WHERE child_user_id = $1
        AND status IN ('active', 'separation_pending')
      UNION ALL
      SELECT $1::UUID
      WHERE NOT EXISTS (
        SELECT 1
        FROM managed_profiles
        WHERE child_user_id = $1
          AND status IN ('active', 'separation_pending')
      )
    `,
    [profileUserId],
  )
  return result.rows.map((row) => row.recipient_user_id)
}

export const enqueueAlert = async ({
  subjectUserId,
  recipientUserId,
  kind,
  title,
  message,
  assignmentId,
  eventId,
  ministryId,
  dedupeKey,
  metadata = {},
  immediate = false,
  acknowledgmentRequired = false,
  acknowledgmentDeadline = null,
}: Record<string, any>, queryable: Pool | PoolClient = getPool()) => {
  const deliveryMetadata = await applyNotificationTestMetadata(
    metadata,
    recipientUserId,
    queryable,
  )
  const digestAfter = immediate
    ? new Date()
    : new Date(Date.now() + digestDelayMinutes() * 60_000)
  await queryable.query(
    `
      INSERT INTO ministry_alerts (
        subject_user_id, recipient_user_id, kind, title, message,
        assignment_id, event_id, ministry_id, dedupe_key, metadata,
        digest_after, acknowledgment_required, acknowledgment_deadline_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::JSONB, $11, $12, $13)
      ON CONFLICT (dedupe_key) DO NOTHING
    `,
    [
      subjectUserId,
      recipientUserId,
      kind,
      title,
      message,
      assignmentId || null,
      eventId || null,
      ministryId || null,
      dedupeKey,
      JSON.stringify(deliveryMetadata),
      digestAfter,
      acknowledgmentRequired,
      acknowledgmentDeadline,
    ],
  )
}

export const sendSubstitutionRequestNotifications = async (
  substitutionRequestId: string,
) => {
  const requestResult = await getPool().query(
    `
      SELECT request.id, request.reason, request.subject_user_id,
        request.event_id, request.assignment_id, request.ministry_id,
        event.title AS event_title,
        event.start_time + COALESCE(responsibility.relative_start_minutes, 0)
          * INTERVAL '1 minute' AS duty_start_time,
        responsibility.name AS responsibility_name,
        responsibility.substitution_allowed,
        ministry.slug AS ministry_slug
      FROM assignment_change_requests request
      JOIN events event ON event.id = request.event_id
      JOIN event_responsibilities responsibility
        ON responsibility.id = request.responsibility_id
      JOIN ministries ministry ON ministry.id = request.ministry_id
      WHERE request.id = $1
        AND request.request_type = 'substitute'
        AND request.status = 'pending'
      LIMIT 1
    `,
    [substitutionRequestId],
  )
  const request = requestResult.rows[0]
  if (!request) return { offered: 0, leaders: 0 }
  const offers = await getPool().query(
    `
      SELECT offer.id, offer.recipient_user_id AS subject_user_id,
        COALESCE(guardian.guardian_user_id, offer.recipient_user_id)
          AS recipient_user_id,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name
      FROM assignment_substitution_offers offer
      LEFT JOIN managed_profiles guardian
        ON guardian.child_user_id = offer.recipient_user_id
       AND guardian.status IN ('active', 'separation_pending')
      JOIN ministry_accounts recipient
        ON recipient.id = COALESCE(
          guardian.guardian_user_id,
          offer.recipient_user_id
        )
      WHERE offer.change_request_id = $1
        AND offer.status = 'offered'
    `,
    [request.id],
  )
  const leaders = await getPool().query(
    `
      SELECT DISTINCT leader.id
      FROM ministry_accounts leader
      WHERE leader.status = 'active'
        AND (
          leader.global_role IN ('owner', 'super_admin')
          OR EXISTS (
            SELECT 1
            FROM ministry_members membership
            WHERE membership.user_id = leader.id
              AND membership.ministry_id = $1
              AND membership.status = 'active'
              AND membership.level IN ('owner', 'admin')
          )
        )
    `,
    [request.ministry_id],
  )
  const when = formatAssignmentDate(request.duty_start_time)
  const householdOffers = new Map<string, any>()
  for (const offer of offers.rows) {
    const household = householdOffers.get(offer.recipient_user_id) || {
      ...offer,
      affectedProfileUserIds: [],
    }
    household.affectedProfileUserIds.push(offer.subject_user_id)
    householdOffers.set(offer.recipient_user_id, household)
  }
  for (const offer of householdOffers.values()) {
    const recipientName = accountName(offer)
    const conciseMessage = `Hello ${recipientName}. A substitute opportunity is available. Check the Ministry App for details.`
    await enqueueAlert({
      subjectUserId: offer.recipient_user_id,
      recipientUserId: offer.recipient_user_id,
      kind: "substitution_available",
      title: `Substitute needed: ${request.event_title}`,
      message: `${request.responsibility_name} · ${when}${request.reason ? ` · ${request.reason}` : ""}`,
      eventId: request.event_id,
      ministryId: request.ministry_id,
      dedupeKey: `substitution-offer:${request.id}:${offer.recipient_user_id}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${request.ministry_slug}?event=${request.event_id}`,
        privacySafeMessage: conciseMessage,
        conciseMessage,
        substitutionRequestId: request.id,
        affectedProfileUserIds: [
          ...new Set(offer.affectedProfileUserIds),
        ],
      },
      immediate: true,
    })
  }
  if (offers.rowCount) {
    await getPool().query(
      `UPDATE assignment_substitution_offers SET notified_at = now(), updated_at = now() WHERE change_request_id = $1 AND status = 'offered'`,
      [request.id],
    )
  }
  const offeredUserIds = new Set(
    offers.rows.map((offer) => offer.subject_user_id),
  )
  for (const leader of leaders.rows) {
    if (offeredUserIds.has(leader.id)) continue
    await enqueueAlert({
      subjectUserId: leader.id,
      recipientUserId: leader.id,
      kind: "substitution_requested",
      title: request.substitution_allowed === false
        ? `Assignment change requested: ${request.event_title}`
        : `Substitute requested: ${request.event_title}`,
      message: `${request.responsibility_name} · ${when}${request.reason ? ` · ${request.reason}` : ""}`,
      assignmentId: request.assignment_id,
      eventId: request.event_id,
      ministryId: request.ministry_id,
      dedupeKey: `substitution-leader:${request.id}:${leader.id}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${request.ministry_slug}?event=${request.event_id}`,
        privacySafeMessage: request.substitution_allowed === false
          ? "A ministry assignment needs administrator attention."
          : "A ministry assignment needs a substitute.",
        substitutionRequestId: request.id,
      },
      immediate: true,
    })
  }
  return { offered: householdOffers.size, leaders: leaders.rowCount || 0 }
}

export const sendSubstitutionAcceptedNotifications = async (
  substitutionRequestId: string,
) => {
  const result = await getPool().query(
    `
      SELECT request.id, request.subject_user_id,
        request.accepted_by_user_id, request.event_id, request.ministry_id,
        request.assignment_id, request.replacement_assignment_id,
        event.title AS event_title,
        event.start_time + COALESCE(responsibility.relative_start_minutes, 0)
          * INTERVAL '1 minute' AS duty_start_time,
        responsibility.name AS responsibility_name,
        ministry.slug AS ministry_slug,
        request.subject_user_id AS original_profile_user_id,
        request.accepted_by_user_id AS replacement_profile_user_id
      FROM assignment_change_requests request
      JOIN events event ON event.id = request.event_id
      JOIN event_responsibilities responsibility
        ON responsibility.id = request.responsibility_id
      JOIN ministries ministry ON ministry.id = request.ministry_id
      WHERE request.id = $1
        AND request.status = 'accepted'
      LIMIT 1
    `,
    [substitutionRequestId],
  )
  const request = result.rows[0]
  if (!request) return { queued: 0 }
  const leaders = await getPool().query(
    `
      SELECT DISTINCT leader.id
      FROM ministry_accounts leader
      WHERE leader.status = 'active'
        AND (
          leader.global_role IN ('owner', 'super_admin')
          OR EXISTS (
            SELECT 1 FROM ministry_members membership
            WHERE membership.user_id = leader.id
              AND membership.ministry_id = $1
              AND membership.status = 'active'
              AND membership.level IN ('owner', 'admin')
          )
        )
    `,
    [request.ministry_id],
  )
  const when = formatAssignmentDate(request.duty_start_time)
  const recipients = new Map<string, any>()
  for (const [subjectUserId, assignmentId] of [
    [request.original_profile_user_id, request.assignment_id],
    [request.replacement_profile_user_id, request.replacement_assignment_id],
  ]) {
    for (const recipientUserId of await notificationRecipientsForProfile(subjectUserId)) {
      const recipient = recipients.get(recipientUserId) || {
        subjectUserId: recipientUserId,
        recipientUserId,
        assignmentId,
        affectedProfileUserIds: [],
      }
      recipient.affectedProfileUserIds.push(subjectUserId)
      recipients.set(recipientUserId, recipient)
    }
  }
  for (const leader of leaders.rows) {
    if (![...recipients.values()].some((recipient) => recipient.recipientUserId === leader.id)) {
      recipients.set(leader.id, {
        subjectUserId: leader.id,
        recipientUserId: leader.id,
        assignmentId: request.replacement_assignment_id,
        affectedProfileUserIds: [],
      })
    }
  }
  const recipientAccounts = recipients.size
    ? await getPool().query(
        `SELECT id, first_name AS recipient_first_name,
          last_name AS recipient_last_name
         FROM ministry_accounts WHERE id = ANY($1::UUID[])`,
        [[...recipients.keys()]],
      )
    : { rows: [] }
  const recipientNames = new Map(
    recipientAccounts.rows.map((account) => [account.id, accountName(account)]),
  )
  for (const recipient of recipients.values()) {
    const recipientName = recipientNames.get(recipient.recipientUserId) || "Ministry member"
    const conciseMessage = `Hello ${recipientName}. A ministry substitution was updated. Check the Ministry App for details.`
    await enqueueAlert({
      ...recipient,
      kind: "substitution_accepted",
      title: `Substitute assigned: ${request.event_title}`,
      message: `${request.responsibility_name} · ${when} · substitution filled`,
      eventId: request.event_id,
      ministryId: request.ministry_id,
      dedupeKey: `substitution-accepted:${request.id}:${recipient.recipientUserId}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${request.ministry_slug}?event=${request.event_id}`,
        privacySafeMessage: conciseMessage,
        conciseMessage,
        substitutionRequestId: request.id,
        affectedProfileUserIds: [
          ...new Set(recipient.affectedProfileUserIds),
        ],
      },
      immediate: true,
    })
  }
  return { queued: recipients.size }
}

const newYorkWeek = () => {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date())
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  )
  const weekdayIndex = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    values.weekday,
  )
  const localDate = new Date(
    Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)),
  )
  const today = localDate.toISOString().slice(0, 10)
  const daysSinceMonday = (weekdayIndex + 6) % 7
  localDate.setUTCDate(localDate.getUTCDate() - daysSinceMonday)
  const weekEnd = new Date(localDate)
  weekEnd.setUTCDate(weekEnd.getUTCDate() + 7)
  return {
    hour: Number(values.hour),
    weekdayIndex,
    today,
    weekStart: localDate.toISOString().slice(0, 10),
    weekEnd: weekEnd.toISOString().slice(0, 10),
  }
}

const loadScheduleSummaries = async (
  startDate: string,
  endDate: string,
  recipientUserId: string | null = null,
  eventId: string | null = null,
) => {
  const result = await getPool().query(
    `
      SELECT
        recipient.id AS recipient_user_id,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name,
        count(DISTINCT event.id)::INT AS assigned_events,
        jsonb_agg(
          jsonb_build_object(
            'eventId', event.id,
            'eventTitle', COALESCE(NULLIF(trim(template.name), ''), event.title),
            'eventStartTime', event.start_time,
            'eventEndTime', event.end_time,
            'location', event.location,
            'profileName', concat_ws(' ', subject.first_name, subject.last_name),
            'responsibilityName', responsibility.name,
            'dutyStartTime', event.start_time
              + COALESCE(responsibility.relative_start_minutes, 0)
                * INTERVAL '1 minute'
          )
          ORDER BY event.start_time, responsibility.relative_start_minutes,
            lower(subject.last_name), lower(subject.first_name),
            responsibility.sort_order
        ) AS assignments
      FROM responsibility_assignments assignment
      JOIN events event ON event.id = assignment.event_id
      LEFT JOIN templates template ON template.id = event.template_id
      JOIN event_responsibilities responsibility
        ON responsibility.id = assignment.responsibility_id
      JOIN ministry_accounts subject ON subject.id = assignment.user_id
      LEFT JOIN managed_profiles managed
        ON managed.child_user_id = assignment.user_id
       AND managed.status IN ('active', 'separation_pending')
      JOIN ministry_accounts recipient
        ON recipient.id = COALESCE(managed.guardian_user_id, assignment.user_id)
      WHERE assignment.user_id IS NOT NULL
        AND assignment.status IN ('pending', 'assigned', 'confirmed', 'change_requested')
        AND event.status = 'published'
        AND recipient.status = 'active'
        AND responsibility.status <> 'cancelled'
        AND ($3::UUID IS NULL OR recipient.id = $3::UUID)
        AND ($4::UUID IS NULL OR event.id = $4::UUID)
        AND (event.start_time AT TIME ZONE 'America/New_York')::DATE >= $1::DATE
        AND (event.start_time AT TIME ZONE 'America/New_York')::DATE < $2::DATE
      GROUP BY recipient.id, recipient.first_name, recipient.last_name
      ORDER BY recipient.id
    `,
    [startDate, endDate, recipientUserId, eventId],
  )
  return result.rows.map((row) => ({
    recipientUserId: row.recipient_user_id,
    recipientFirstName: row.recipient_first_name,
    recipientLastName: row.recipient_last_name,
    assignedEvents: Number(row.assigned_events || 0),
    assignments: Array.isArray(row.assignments) ? row.assignments : [],
  }))
}

export const queueWeeklyAssignmentReviews = async () => {
  const week = newYorkWeek()
  if (week.weekdayIndex !== 1 || week.hour < 9) return 0
  const [schedules, admins, queuedSummaries] = await Promise.all([
    loadScheduleSummaries(week.weekStart, week.weekEnd),
    getPool().query(`
      SELECT account.id, account.first_name, account.last_name,
        account.global_role IN ('owner', 'super_admin') AS is_global_admin
      FROM ministry_accounts account
      WHERE account.status = 'active'
        AND (
          account.global_role IN ('owner', 'super_admin')
          OR EXISTS (
            SELECT 1 FROM ministry_members membership
            WHERE membership.user_id = account.id
              AND membership.status = 'active'
              AND membership.level IN ('owner', 'admin')
          )
        )
    `),
    getPool().query(
      `SELECT recipient_user_id FROM ministry_alerts
       WHERE kind = 'weekly_schedule_summary' AND metadata->>'weekStart' = $1`,
      [week.weekStart],
    ),
  ])
  const alreadyQueued = new Set(queuedSummaries.rows.map((row) => row.recipient_user_id))
  const byRecipient = new Map(schedules.map((summary) => [
    summary.recipientUserId,
    { ...summary, admin: null as Awaited<ReturnType<typeof loadWeeklyAdminDetails>> | null },
  ]))

  for (const account of admins.rows) {
    if (alreadyQueued.has(account.id)) continue
    const admin = await loadWeeklyAdminDetails(account.id, account.is_global_admin === true, week.weekEnd)
    if (!admin.substituteRequests.length && !admin.unfilledResponsibilities.length) continue
    const schedule = byRecipient.get(account.id) || {
      recipientUserId: account.id,
      recipientFirstName: account.first_name,
      recipientLastName: account.last_name,
      assignedEvents: 0,
      assignments: [],
    }
    byRecipient.set(account.id, { ...schedule, admin })
  }

  const summaries = [...byRecipient.values()].filter((summary) => !alreadyQueued.has(summary.recipientUserId))
  assertRecipientBatchWithinLimit("Weekly Ministry summary", summaries.length)
  for (const summary of summaries) {
    const recipientName = accountName({
      recipient_first_name: summary.recipientFirstName,
      recipient_last_name: summary.recipientLastName,
    })
    const pendingSubRequests = summary.admin?.substituteRequests.length || 0
    const unfilledPositions = summary.admin?.unfilledResponsibilities.reduce(
      (total, responsibility) => total + responsibility.missingCount, 0,
    ) || 0
    const alertCount = pendingSubRequests + unfilledPositions
    const conciseMessage = shortReminder({
      name: recipientName,
      period: "this week",
      count: summary.assignedEvents,
      alerts: alertCount,
      title: summary.assignments[0]?.eventTitle,
    })
    const scheduleMessage = summary.assignedEvents
      ? detailedAssignmentMessage({
          recipientName,
          count: summary.assignedEvents,
          period: "this week",
          assignments: summary.assignments,
        })
      : `Hello ${recipientName}.`
    const adminMessage = summary.admin
      ? detailedWeeklyAdminMessage({ pendingSubRequests, unfilledPositions, details: summary.admin })
      : ""
    await enqueueAlert({
      subjectUserId: summary.recipientUserId,
      recipientUserId: summary.recipientUserId,
      kind: "weekly_schedule_summary",
      title: summary.admin ? "This Week's Ministry Summary" : "This Week's Schedule",
      message: [scheduleMessage, adminMessage].filter(Boolean).join("\n\n"),
      dedupeKey: `weekly-schedule:${summary.recipientUserId}:${week.weekStart}`,
      metadata: {
        notificationCategory: "reminders",
        notificationUrl: "/",
        privacySafeMessage: conciseMessage,
        conciseMessage,
        recipientName,
        eventCount: summary.assignedEvents,
        alertCount,
        summaryType: "weekly",
        weekStart: week.weekStart,
        summary,
      },
      immediate: true,
    })
  }
  return summaries.length
}

export const processUrgentStaffingShortages = async () => {
  const result = await getPool().query(
    `
      SELECT event.id AS event_id, event.title AS event_title,
        event.start_time, event.updated_at AS event_updated_at,
        responsibility.id AS responsibility_id,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        ministry.slug AS ministry_slug,
        responsibility.quantity_needed,
        COALESCE(sum(
          CASE
            WHEN assignment.status IN ('pending', 'assigned', 'confirmed', 'change_requested')
              THEN assignment.quantity
            ELSE 0
          END
        ), 0)::INT AS assigned_quantity,
        COALESCE(max(assignment.updated_at), event.updated_at) AS staffing_updated_at
      FROM events event
      JOIN event_responsibilities responsibility
        ON responsibility.event_id = event.id
       AND responsibility.status <> 'cancelled'
       AND responsibility.unlimited_capacity = false
      JOIN ministries ministry
        ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
      LEFT JOIN responsibility_assignments assignment
        ON assignment.responsibility_id = responsibility.id
      WHERE event.status = 'published'
        AND event.start_time > now()
        AND event.start_time <= now() + INTERVAL '3 hours'
      GROUP BY event.id, event.title, event.start_time, event.updated_at,
        responsibility.id, responsibility.name, responsibility.quantity_needed,
        responsibility.ministry_id, event.ministry_id, ministry.slug
      HAVING COALESCE(sum(
        CASE
          WHEN assignment.status IN ('pending', 'assigned', 'confirmed', 'change_requested')
            THEN assignment.quantity
          ELSE 0
        END
      ), 0) < responsibility.quantity_needed
      ORDER BY event.start_time, ministry_id, responsibility.name
    `,
  )
  const shortages = new Map<string, any[]>()
  for (const row of result.rows) {
    const key = `${row.event_id}:${row.ministry_id}`
    const rows = shortages.get(key) || []
    rows.push(row)
    shortages.set(key, rows)
  }
  let queued = 0
  for (const rows of shortages.values()) {
    const first = rows[0]
    const minutesUntilEvent = Math.max(
      0,
      (new Date(first.start_time).getTime() - Date.now()) / 60_000,
    )
    const acknowledgmentMinutes = minutesUntilEvent <= 60 ? 5 : 15
    const acknowledgmentDeadline = new Date(
      Date.now() + acknowledgmentMinutes * 60_000,
    )
    const shortageFingerprint = crypto
      .createHash("sha256")
      .update(
        rows
          .map(
            (row) =>
              `${row.responsibility_id}:${row.assigned_quantity}:${row.quantity_needed}:${new Date(row.staffing_updated_at).toISOString()}`,
          )
          .sort()
          .join("|"),
      )
      .digest("hex")
    const acknowledgmentGroupKey = `urgent-shortage:${first.event_id}:${first.ministry_id}:${shortageFingerprint}`
    const leaders = await getPool().query(
      `
        SELECT DISTINCT leader.id
        FROM ministry_accounts leader
        WHERE leader.status = 'active'
          AND (
            leader.global_role IN ('owner', 'super_admin')
            OR EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = leader.id
                AND membership.ministry_id = $1
                AND membership.status = 'active'
                AND membership.level IN ('owner', 'admin')
            )
          )
      `,
      [first.ministry_id],
    )
    const shortageText = rows
      .map(
        (row) =>
          `${row.responsibility_name} (${Number(row.quantity_needed) - Number(row.assigned_quantity)} open)`,
      )
      .join(", ")
    for (const leader of leaders.rows) {
      await enqueueAlert({
        subjectUserId: leader.id,
        recipientUserId: leader.id,
        kind: "urgent_staffing_shortage",
        title: `Urgent staffing shortage: ${first.event_title}`,
        message: `${shortageText} · ${formatAssignmentDate(first.start_time)} · acknowledge within ${acknowledgmentMinutes} minutes`,
        eventId: first.event_id,
        ministryId: first.ministry_id,
        dedupeKey: `${acknowledgmentGroupKey}:${leader.id}`,
        metadata: {
          notificationCategory: "schedule_changes",
          notificationUrl: `/${first.ministry_slug}?event=${first.event_id}`,
          privacySafeMessage: "An urgent ministry staffing shortage requires acknowledgment.",
          acknowledgmentGroupKey,
        },
        immediate: true,
        acknowledgmentRequired: true,
        acknowledgmentDeadline,
      })
      queued += 1
    }
  }
  return queued
}

export const processUrgentAcknowledgmentEscalations = async () => {
  const due = await getPool().query(
    `
      SELECT alert.metadata->>'acknowledgmentGroupKey' AS group_key,
        min(alert.event_id::STRING) AS event_id,
        min(alert.ministry_id::STRING) AS ministry_id,
        min(event.title) AS event_title,
        min(event.start_time) AS start_time
      FROM ministry_alerts alert
      JOIN events event ON event.id = alert.event_id
      WHERE alert.acknowledgment_required = true
        AND alert.acknowledged_at IS NULL
        AND alert.escalation_sent_at IS NULL
        AND alert.acknowledgment_deadline_at <= now()
        AND event.start_time > now()
        AND alert.metadata->>'acknowledgmentGroupKey' IS NOT NULL
      GROUP BY alert.metadata->>'acknowledgmentGroupKey'
      LIMIT 50
    `,
  )
  let escalated = 0
  for (const group of due.rows) {
    const claimed = await getPool().query(
      `
        UPDATE ministry_alerts
        SET escalation_sent_at = now(), updated_at = now()
        WHERE metadata->>'acknowledgmentGroupKey' = $1
          AND acknowledged_at IS NULL
          AND escalation_sent_at IS NULL
        RETURNING id
      `,
      [group.group_key],
    )
    if (!claimed.rowCount) continue
    const leaders = await getPool().query(
      `
        SELECT DISTINCT leader.id
        FROM ministry_accounts leader
        WHERE leader.status = 'active'
          AND (
            leader.global_role IN ('owner', 'super_admin')
            OR EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = leader.id
                AND membership.ministry_id = $1
                AND membership.status = 'active'
                AND membership.level IN ('owner', 'admin')
            )
          )
      `,
      [group.ministry_id],
    )
    for (const leader of leaders.rows) {
      await enqueueAlert({
        subjectUserId: leader.id,
        recipientUserId: leader.id,
        kind: "urgent_acknowledgment_overdue",
        title: `Urgent acknowledgment overdue: ${group.event_title}`,
        message: `Nobody acknowledged the urgent update for ${formatAssignmentDate(group.start_time)}. Open the event now.`,
        eventId: group.event_id,
        ministryId: group.ministry_id,
        dedupeKey: `urgent-escalation:${group.group_key}:${leader.id}`,
        metadata: {
          notificationCategory: "schedule_changes",
          notificationUrl: "/?section=events",
          privacySafeMessage: "An urgent ministry update has not been acknowledged.",
        },
        immediate: true,
      })
      escalated += 1
    }
  }
  return escalated
}

export const sendAssignmentNotifications = async (
  assignmentIds: string[],
  _requestOrigin: string,
  notificationBatchKey = [...assignmentIds].sort().join(":"),
) => {
  if (!assignmentIds.length) return { queued: 0, recipientUserIds: [] }
  const result = await getPool().query(
    `
      SELECT assignment.id, assignment.user_id, assignment.updated_at,
        event.id AS event_id,
        event.title AS event_title, event.start_time,
        event.start_time + COALESCE(responsibility.relative_start_minutes, 0)
          * INTERVAL '1 minute' AS duty_start_time,
        event.location,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        COALESCE(guardian.guardian_user_id, assignment.user_id) AS recipient_user_id,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name,
        subject.first_name AS subject_first_name,
        subject.last_name AS subject_last_name,
        ministry.slug AS ministry_slug
      FROM responsibility_assignments assignment
      JOIN events event ON event.id = assignment.event_id
      JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
      JOIN ministries ministry
        ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
      LEFT JOIN managed_profiles guardian
        ON guardian.child_user_id = assignment.user_id
       AND guardian.status IN ('active', 'separation_pending')
      JOIN ministry_accounts recipient
        ON recipient.id = COALESCE(
          guardian.guardian_user_id,
          assignment.user_id
        )
      JOIN ministry_accounts subject ON subject.id = assignment.user_id
      WHERE assignment.id = ANY($1::UUID[])
        AND event.status = 'published'
    `,
    [assignmentIds],
  )
  if (!result.rowCount) return { queued: 0, recipientUserIds: [] }
  const schedules = new Map<string, any>()
  for (const assignment of result.rows) {
    const key = `${assignment.recipient_user_id}:${assignment.event_id}`
    const schedule = schedules.get(key) || {
      ...assignment,
      assignments: [],
    }
    schedule.assignments.push(assignment)
    schedules.set(key, schedule)
  }
  for (const assignment of schedules.values()) {
    const recipientName = accountName(assignment)
    const conciseMessage = `Hello ${recipientName}. A new assignment was added to your household schedule. Check the Ministry App for details.`
    const assignmentLines = assignment.assignments.map((item: any) => {
      const subjectName = [item.subject_first_name, item.subject_last_name]
        .filter(Boolean)
        .join(" ") || "Member"
      return `• ${subjectName} — ${item.responsibility_name} at ${formatAssignmentTime(item.duty_start_time)}`
    })
    await enqueueAlert({
      subjectUserId: assignment.recipient_user_id,
      recipientUserId: assignment.recipient_user_id,
      kind: "assignment_created",
      title: `New assignment: ${assignment.event_title}`,
      message: [
        `${formatAssignmentDate(assignment.start_time)}${assignment.location ? ` · ${assignment.location}` : ""}`,
        "Assignments:",
        ...assignmentLines,
      ].join("\n"),
      assignmentId: assignment.assignments[0].id,
      eventId: assignment.event_id,
      ministryId: assignment.ministry_id,
      dedupeKey: `assignment-created:${assignment.recipient_user_id}:${assignment.event_id}:${notificationBatchKey}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${assignment.ministry_slug}?event=${assignment.event_id}`,
        privacySafeMessage: conciseMessage,
        conciseMessage,
        affectedProfileUserIds: [
          ...new Set(
            assignment.assignments.map((item: any) => item.user_id),
          ),
        ],
      },
      immediate: true,
    })
  }
  return {
    queued: schedules.size,
    recipientUserIds: [
      ...new Set(result.rows.map((assignment) => assignment.recipient_user_id)),
    ],
  }
}

export const sendTemplateAssignmentCancellationNotifications = async (
  assignmentIds: string[],
  templateId: string,
  _requestOrigin: string,
) => {
  if (!assignmentIds.length) return { queued: 0 }
  const result = await getPool().query(
    `SELECT assignment.id AS assignment_id,
       assignment.user_id AS subject_user_id,
       COALESCE(guardian.guardian_user_id, assignment.user_id) AS recipient_user_id,
       subject.first_name AS subject_first_name,
       subject.last_name AS subject_last_name,
       recipient.first_name AS recipient_first_name,
       recipient.last_name AS recipient_last_name,
       event.id AS event_id, event.title AS event_title, event.start_time,
       responsibility.name AS responsibility_name,
       COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
       ministry.slug AS ministry_slug
     FROM responsibility_assignments assignment
     JOIN events event ON event.id = assignment.event_id
     JOIN event_responsibilities responsibility
       ON responsibility.id = assignment.responsibility_id
     JOIN ministries ministry
       ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
     JOIN ministry_accounts subject ON subject.id = assignment.user_id
     LEFT JOIN managed_profiles guardian
       ON guardian.child_user_id = assignment.user_id
      AND guardian.status IN ('active', 'separation_pending')
     JOIN ministry_accounts recipient
       ON recipient.id = COALESCE(guardian.guardian_user_id, assignment.user_id)
     WHERE assignment.id = ANY($1::UUID[])`,
    [assignmentIds],
  )
  const batchKey = crypto
    .createHash("sha256")
    .update([...assignmentIds].sort().join(":"))
    .digest("hex")
    .slice(0, 20)
  let queued = 0
  for (const assignment of result.rows) {
    const subjectName = [
      assignment.subject_first_name,
      assignment.subject_last_name,
    ].filter(Boolean).join(" ") || "A ministry member"
    await enqueueAlert({
      subjectUserId: assignment.subject_user_id,
      recipientUserId: assignment.recipient_user_id,
      kind: "assignment_cancelled_by_template",
      title: `Assignment cancelled: ${assignment.event_title}`,
      message: `${subjectName}'s ${assignment.responsibility_name} assignment for ${formatAssignmentDate(assignment.start_time)} was cancelled because the event template changed.`,
      assignmentId: assignment.assignment_id,
      eventId: assignment.event_id,
      ministryId: assignment.ministry_id,
      dedupeKey: `template-assignment-cancelled:${templateId}:${assignment.assignment_id}:${assignment.recipient_user_id}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${assignment.ministry_slug}?event=${assignment.event_id}`,
        privacySafeMessage:
          "A household ministry assignment was cancelled because an event template changed.",
        affectedProfileUserIds: [assignment.subject_user_id],
      },
      immediate: true,
    })
    queued += 1
  }

  const assignmentsByMinistry = new Map<string, any[]>()
  for (const assignment of result.rows) {
    const assignments = assignmentsByMinistry.get(assignment.ministry_id) || []
    if (!assignments.some((item) => item.assignment_id === assignment.assignment_id)) {
      assignments.push(assignment)
    }
    assignmentsByMinistry.set(assignment.ministry_id, assignments)
  }
  for (const [ministryId, assignments] of assignmentsByMinistry) {
    const leaders = await getPool().query(
      `SELECT DISTINCT leader.id
       FROM ministry_accounts leader
       WHERE leader.status = 'active'
         AND (
           leader.global_role IN ('owner', 'super_admin')
           OR EXISTS (
             SELECT 1 FROM ministry_members membership
             WHERE membership.user_id = leader.id
               AND membership.ministry_id = $1
               AND membership.status = 'active'
               AND membership.level IN ('owner', 'admin')
           )
         )`,
      [ministryId],
    )
    const eventCount = new Set(assignments.map((item) => item.event_id)).size
    for (const leader of leaders.rows) {
      await enqueueAlert({
        subjectUserId: leader.id,
        recipientUserId: leader.id,
        kind: "template_assignment_cancellations",
        title: "Template update cancelled assignments",
        message: `${assignments.length} assignment${assignments.length === 1 ? "" : "s"} across ${eventCount} future event${eventCount === 1 ? "" : "s"} were cancelled because the template changed.`,
        ministryId,
        dedupeKey: `template-assignment-cancellations:${templateId}:${ministryId}:${leader.id}:${batchKey}`,
        metadata: {
          notificationCategory: "schedule_changes",
          notificationUrl: "/?section=events",
          privacySafeMessage:
            "A template update cancelled future ministry assignments.",
        },
        immediate: true,
      })
      queued += 1
    }
  }
  return { queued }
}

export const sendAssignmentNotification = async (
  assignmentId: string,
  requestOrigin: string,
  notificationBatchKey = assignmentId,
) => sendAssignmentNotifications(
  [assignmentId],
  requestOrigin,
  notificationBatchKey,
)

export const sendAssignmentChangeRequestedNotification = async (
  assignmentId: string,
) => {
  const result = await getPool().query(
    `
      SELECT assignment.user_id, assignment.updated_at, event.id AS event_id,
        event.title AS event_title, event.start_time,
        event.start_time + COALESCE(responsibility.relative_start_minutes, 0)
          * INTERVAL '1 minute' AS duty_start_time,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        subject.first_name, subject.last_name
      FROM responsibility_assignments assignment
      JOIN events event ON event.id = assignment.event_id
      JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
      JOIN ministry_accounts subject ON subject.id = assignment.user_id
      WHERE assignment.id = $1 AND assignment.status = 'change_requested'
      LIMIT 1
    `,
    [assignmentId],
  )
  const assignment = result.rows[0]
  if (!assignment) return { queued: 0 }
  const leaders = await getPool().query(
    `
      SELECT DISTINCT leader.id
      FROM ministry_accounts leader
      WHERE leader.status = 'active'
        AND leader.id <> $2
        AND (
          leader.global_role IN ('owner', 'super_admin')
          OR EXISTS (
            SELECT 1 FROM ministry_members membership
            WHERE membership.user_id = leader.id
              AND membership.ministry_id = $1
              AND membership.status = 'active'
              AND membership.level IN ('owner', 'admin')
          )
        )
    `,
    [assignment.ministry_id, assignment.user_id],
  )
  const volunteerName = [assignment.first_name, assignment.last_name]
    .filter(Boolean).join(" ") || "A volunteer"
  for (const leader of leaders.rows) {
    await enqueueAlert({
      subjectUserId: leader.id,
      recipientUserId: leader.id,
      kind: "assignment_change_requested",
      title: "Assignment change requested",
      message: `${volunteerName} requested a change to ${assignment.responsibility_name} for ${assignment.event_title} · ${formatAssignmentDate(assignment.duty_start_time)}`,
      assignmentId,
      eventId: assignment.event_id,
      ministryId: assignment.ministry_id,
      dedupeKey: `assignment-change:${assignmentId}:${leader.id}:${new Date(assignment.updated_at).toISOString()}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: "/",
        privacySafeMessage: "A ministry schedule needs a leader's attention.",
      },
      immediate: true,
    })
  }
  return { queued: leaders.rowCount || 0 }
}

export const queueAttendanceCall = async (
  eventId: string | null = null,
  userId: string | null = null,
) => {
  const pool = getPool()
  await syncAttendanceCallRosters(pool, eventId, userId)
  const result = await loadAttendanceCallRecipients(pool, eventId, userId)
  for (const row of result.rows) {
    const expected = !row.confirmation_deadline_at
    const conciseMessage = expected
      ? `Hello ${accountName(row)}. Attendance is expected at ${row.title}. No RSVP needed.`
      : `Hello ${accountName(row)}. Please RSVP for ${row.title} in the Ministry App.`
    await enqueueAlert({
      subjectUserId: row.recipient_user_id,
      recipientUserId: row.recipient_user_id,
      kind: "attendance_call_published",
      title: expected ? `Attendance expected: ${row.title}` : `Attendance requested: ${row.title}`,
      message: [
        expected ? `Attendance is expected at ${row.title}.` : `Please RSVP for ${row.title}.`,
        formatAssignmentDate(row.start_time),
        row.location,
        row.confirmation_deadline_at && `RSVP by ${formatAssignmentDate(row.confirmation_deadline_at)}.`,
        expected ? "No RSVP needed. Update your availability if your plans change." : "Open the Ministry App to confirm or let us know you can’t attend.",
      ].filter(Boolean).join("\n"),
      eventId: row.event_id,
      ministryId: row.ministry_id,
      dedupeKey: `attendance-call:${row.recipient_user_id}:${row.event_id}${expected ? ":expected" : ""}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/?event=${row.event_id}`,
        privacySafeMessage: conciseMessage,
        conciseMessage,
      },
      immediate: true,
    })
  }
  return result.rows.length
}

export const sendEventScheduleNotifications = async (
  eventId: string,
  changeKind:
    | "published"
    | "changed"
    | "cancelled"
    | "substituted",
  ministryId?: string | null,
  excludedRecipientUserIds: string[] = [],
  includedAssignmentIds: string[] = [],
) => {
  const result = await getPool().query(
    `
      SELECT DISTINCT ON (
        assignment.id,
        COALESCE(guardian.guardian_user_id, assignment.user_id)
      )
        assignment.id AS assignment_id,
        assignment.user_id AS subject_user_id,
        COALESCE(guardian.guardian_user_id, assignment.user_id) AS recipient_user_id,
        subject.first_name AS subject_first_name,
        subject.last_name AS subject_last_name,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name,
        event.id AS event_id,
        event.title AS event_title,
        event.start_time,
        event.start_time + COALESCE(responsibility.relative_start_minutes, 0)
          * INTERVAL '1 minute' AS duty_start_time,
        event.location,
        GREATEST(
          event.updated_at,
          responsibility.updated_at,
          assignment.updated_at,
          COALESCE(event_ministry.updated_at, event.updated_at)
        ) AS schedule_updated_at,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        ministry.slug AS ministry_slug
      FROM responsibility_assignments assignment
      JOIN events event ON event.id = assignment.event_id
      JOIN event_responsibilities responsibility
        ON responsibility.id = assignment.responsibility_id
      JOIN ministries ministry
        ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
      LEFT JOIN event_ministries event_ministry
        ON event_ministry.event_id = event.id
       AND event_ministry.ministry_id = COALESCE(
         responsibility.ministry_id,
         event.ministry_id
       )
      LEFT JOIN managed_profiles guardian
        ON guardian.child_user_id = assignment.user_id
       AND guardian.status IN ('active', 'separation_pending')
      JOIN ministry_accounts subject ON subject.id = assignment.user_id
      JOIN ministry_accounts recipient
        ON recipient.id = COALESCE(
          guardian.guardian_user_id,
          assignment.user_id
        )
      WHERE assignment.event_id = $1
        AND assignment.user_id IS NOT NULL
        AND (
          assignment.status NOT IN ('declined', 'cancelled')
          OR assignment.id = ANY($3::UUID[])
        )
        AND responsibility.assignment_mode = 'standard'
        AND ($2::UUID IS NULL OR COALESCE(responsibility.ministry_id, event.ministry_id) = $2)
      ORDER BY assignment.id,
        COALESCE(guardian.guardian_user_id, assignment.user_id)
    `,
    [eventId, ministryId || null, includedAssignmentIds],
  )
  const copy = {
    published: {
      title: "Schedule published",
      verb: "was published",
      safe: "A ministry schedule containing your assignment was published.",
    },
    changed: {
      title: "Schedule changed",
      verb: "was changed",
      safe: "A ministry schedule containing your assignment changed.",
    },
    cancelled: {
      title: "Event cancelled",
      verb: "was cancelled",
      safe: "A ministry event on your schedule was cancelled.",
    },
    substituted: {
      title: "Assignment substitute updated",
      verb: "has a substitute update",
      safe: "A substitute changed one of your ministry assignments.",
    },
  }[changeKind]

  const eventStartsAt = result.rows[0]?.start_time
    ? new Date(result.rows[0].start_time)
    : null
  const minutesUntilEvent = eventStartsAt
    ? (eventStartsAt.getTime() - Date.now()) / 60_000
    : Number.POSITIVE_INFINITY
  const urgent = minutesUntilEvent > 0 && minutesUntilEvent <= 180
  const acknowledgmentMinutes = minutesUntilEvent <= 60 ? 5 : 15
  const acknowledgmentDeadline = urgent
    ? new Date(Date.now() + acknowledgmentMinutes * 60_000)
    : null
  const urgentGroups = new Map<string, any>()
  const householdSchedules = new Map<string, any>()
  for (const assignment of result.rows) {
    if (
      includedAssignmentIds.length &&
      !includedAssignmentIds.includes(assignment.assignment_id)
    ) {
      continue
    }
    if (excludedRecipientUserIds.includes(assignment.recipient_user_id)) {
      continue
    }
    const household = householdSchedules.get(assignment.recipient_user_id) || {
      ...assignment,
      assignments: [],
      scheduleUpdatedAt: assignment.schedule_updated_at,
    }
    household.assignments.push(assignment)
    if (
      new Date(assignment.schedule_updated_at).getTime() >
      new Date(household.scheduleUpdatedAt).getTime()
    ) {
      household.scheduleUpdatedAt = assignment.schedule_updated_at
    }
    householdSchedules.set(assignment.recipient_user_id, household)
  }

  for (const assignment of householdSchedules.values()) {
    const recipientName = accountName(assignment)
    const conciseMessage = {
      published: `Hello ${recipientName}. Your household schedule is available. Check the Ministry App for details.`,
      changed: `Hello ${recipientName}. An event on your household schedule changed. Check the Ministry App for details.`,
      cancelled: `Hello ${recipientName}. An event on your household schedule was cancelled. Check the Ministry App for details.`,
      substituted: `Hello ${recipientName}. A household assignment substitution was updated. Check the Ministry App for details.`,
    }[changeKind]
    const acknowledgmentGroupKey = urgent
      ? `urgent-event:${changeKind}:${assignment.event_id}:${assignment.recipient_user_id}:${new Date(assignment.scheduleUpdatedAt).toISOString()}`
      : null
    await enqueueAlert({
      subjectUserId: assignment.recipient_user_id,
      recipientUserId: assignment.recipient_user_id,
      kind: `event_${changeKind}`,
      title: `${copy.title}: ${assignment.event_title}`,
      message: `${formatAssignmentDate(assignment.start_time)}${assignment.location ? ` · ${assignment.location}` : ""} · ${copy.verb}`,
      eventId: assignment.event_id,
      ministryId: assignment.ministry_id,
      dedupeKey: `event-${changeKind}:${assignment.recipient_user_id}:${assignment.event_id}:${new Date(assignment.scheduleUpdatedAt).toISOString()}`,
      metadata: {
        notificationCategory: "schedule_changes",
        notificationUrl: `/${assignment.ministry_slug}?event=${assignment.event_id}`,
        privacySafeMessage: conciseMessage,
        conciseMessage,
        affectedProfileUserIds: [
          ...new Set(
            assignment.assignments.map((item: any) => item.subject_user_id),
          ),
        ],
        ...(acknowledgmentGroupKey ? { acknowledgmentGroupKey } : {}),
      },
      immediate: true,
      acknowledgmentRequired: urgent,
      acknowledgmentDeadline,
    })
    if (urgent && minutesUntilEvent <= 30 && acknowledgmentGroupKey) {
      urgentGroups.set(acknowledgmentGroupKey, assignment)
    }
  }

  for (const [acknowledgmentGroupKey, assignment] of urgentGroups) {
    const leaders = await getPool().query(
      `
        SELECT DISTINCT leader.id
        FROM ministry_accounts leader
        WHERE leader.status = 'active'
          AND (
            leader.global_role IN ('owner', 'super_admin')
            OR EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = leader.id
                AND membership.ministry_id = $1
                AND membership.status = 'active'
                AND membership.level IN ('owner', 'admin')
            )
          )
      `,
      [assignment.ministry_id],
    )
    for (const leader of leaders.rows) {
      await enqueueAlert({
        subjectUserId: leader.id,
        recipientUserId: leader.id,
        kind: `urgent_event_${changeKind}`,
        title: `Urgent ${copy.title.toLowerCase()}: ${assignment.event_title}`,
        message: `${formatAssignmentDate(assignment.start_time)} · acknowledgment required within ${acknowledgmentMinutes} minutes`,
        eventId: assignment.event_id,
        ministryId: assignment.ministry_id,
        dedupeKey: `${acknowledgmentGroupKey}:leader:${leader.id}`,
        metadata: {
          notificationCategory: "schedule_changes",
          notificationUrl: `/${assignment.ministry_slug}?event=${assignment.event_id}`,
          privacySafeMessage: "An urgent ministry schedule update requires acknowledgment.",
          acknowledgmentGroupKey,
        },
        immediate: true,
        acknowledgmentRequired: true,
        acknowledgmentDeadline,
      })
    }
  }
  return { queued: householdSchedules.size }
}

export const queueAssignmentReminderAlert = async (reminderId: string) => {
  const result = await getPool().query(
    `
      SELECT reminder.reminder_type, reminder.recipient_user_id,
        event.id AS event_id, event.start_time,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        (event.start_time AT TIME ZONE 'America/New_York')::DATE::STRING AS event_date,
        ((event.start_time AT TIME ZONE 'America/New_York')::DATE + 1)::STRING AS next_date,
        ((now() AT TIME ZONE 'America/New_York')::DATE + 1)::STRING AS tomorrow
      FROM ministry_reminders reminder
      JOIN responsibility_assignments assignment ON assignment.id = reminder.assignment_id
      JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
      JOIN events event ON event.id = reminder.event_id
      WHERE reminder.id = $1
        AND reminder.status = 'processing'
        AND assignment.status IN ('pending', 'assigned', 'confirmed', 'change_requested')
        AND responsibility.status <> 'cancelled'
        AND event.status = 'published'
        AND event.start_time > now()
        AND date_trunc('milliseconds', event.updated_at) =
          date_trunc('milliseconds', reminder.event_updated_at)
    `,
    [reminderId],
  )
  const reminder = result.rows[0]
  const isDayBefore = reminder?.reminder_type === "day_before"
  const [summary] = reminder && (!isDayBefore || reminder.event_date === reminder.tomorrow)
    ? await loadScheduleSummaries(
        reminder.event_date,
        reminder.next_date,
        reminder.recipient_user_id,
        isDayBefore ? null : reminder.event_id,
      )
    : []
  if (!summary || !summary.assignedEvents) {
    await getPool().query(
      `UPDATE ministry_reminders SET status = 'cancelled', canceled_at = now(), claimed_at = NULL, updated_at = now() WHERE id = $1 AND status = 'processing'`,
      [reminderId],
    )
    return false
  }
  const recipientName = accountName({
    recipient_first_name: summary.recipientFirstName,
    recipient_last_name: summary.recipientLastName,
  })
  const period = isDayBefore ? "tomorrow" : "soon"
  const conciseMessage = shortReminder({
    name: recipientName,
    period,
    count: summary.assignedEvents,
    title: summary.assignments[0]?.eventTitle,
  })
  const onlyEventId = summary.assignedEvents === 1 ? summary.assignments[0]?.eventId : null
  await enqueueAlert({
    subjectUserId: summary.recipientUserId,
    recipientUserId: summary.recipientUserId,
    kind: isDayBefore ? "day_before_schedule_reminder" : "final_schedule_reminder",
    title: isDayBefore ? "Tomorrow's Ministry Schedule" : "Event Reminder",
    message: detailedAssignmentMessage({
      recipientName,
      count: summary.assignedEvents,
      period,
      assignments: summary.assignments,
    }),
    eventId: onlyEventId,
    ministryId: onlyEventId ? reminder.ministry_id : null,
    dedupeKey: isDayBefore
      ? `day-before-schedule:${summary.recipientUserId}:${reminder.event_date}`
      : `final-schedule:${summary.recipientUserId}:${reminder.event_id}:${new Date(reminder.start_time).toISOString()}`,
    metadata: {
      notificationCategory: "reminders",
      notificationUrl: onlyEventId ? `/?event=${onlyEventId}` : "/",
      privacySafeMessage: conciseMessage,
      conciseMessage,
      recipientName,
      eventCount: summary.assignedEvents,
      reminderType: reminder.reminder_type,
      eventDate: reminder.event_date,
      eventStartTime: reminder.start_time,
      summaryType: isDayBefore ? "tomorrow" : "event",
      eventTitle: summary.assignments[0]?.eventTitle,
      assignments: summary.assignments,
    },
    immediate: true,
  })
  await getPool().query(
    `UPDATE ministry_reminders SET status = 'sent', sent_at = now(), claimed_at = NULL, last_error = NULL, updated_at = now() WHERE id = $1 AND status = 'processing'`,
    [reminderId],
  )
  return true
}

const groupPendingRsvps = (rows: any[]) => {
  const groups = new Map<string, any[]>()
  for (const row of rows) {
    const group = groups.get(row.dedupe_key) || []
    group.push(row)
    groups.set(row.dedupe_key, group)
  }
  return groups
}

const rsvpReminderContent = (rows: any[]) => {
  const first = rows[0]
  const recipientName = accountName(first)
  const events = new Map<string, { event: any; names: Set<string> }>()
  for (const row of rows) {
    const item = events.get(row.event_id) || { event: row, names: new Set<string>() }
    item.names.add(row.subject_name)
    events.set(row.event_id, item)
  }
  const eventCount = events.size
  const eventLabel = eventCount === 1 ? first.event_title : `${eventCount} events`
  const conciseMessage = `Hello ${recipientName}. RSVP due for ${eventLabel}. Check the app or email for details.`
  const lines = [
    `Hello ${recipientName}.`,
    "",
    `Please respond by ${formatAssignmentDate(first.deadline)} Eastern.`,
    ...[...events.values()].flatMap(({ event, names }) => [
      "",
      event.event_title,
      `${formatAssignmentDate(event.start_time)}${event.end_time ? `–${formatAssignmentTime(event.end_time)}` : ""} Eastern`,
      ...(event.location ? [`Location: ${event.location}`] : []),
      `Awaiting a response from ${[...names].join(", ")}.`,
    ]),
    "",
    "Open the Ministry App to respond.",
  ]
  const onlyEventId = eventCount === 1 ? first.event_id : null
  return {
    title: eventCount === 1 ? "RSVP deadline reminder" : `RSVP due for ${eventCount} events`,
    message: lines.join("\n"),
    eventId: onlyEventId,
    metadata: {
      notificationCategory: "reminders",
      notificationUrl: onlyEventId ? `/?event=${onlyEventId}` : "/",
      privacySafeMessage: conciseMessage,
      conciseMessage,
      summaryType: "rsvp_deadline",
      eventIds: [...events.keys()],
    },
  }
}

export const queueRsvpDeadlineReminders = async () => {
  const result = await loadPendingRsvpDeadlines(getPool())
  return enqueueRsvpReminders(getPool(), result.rows)
}

const enqueueRsvpReminders = async (queryable: Pool | PoolClient, pendingRows: any[]) => {
  const groups = groupPendingRsvps(pendingRows)
  for (const [dedupeKey, rows] of groups) {
    const recipientUserId = rows[0].recipient_user_id
    await enqueueAlert({
      ...rsvpReminderContent(rows),
      subjectUserId: recipientUserId,
      recipientUserId,
      kind: RSVP_DEADLINE_REMINDER,
      dedupeKey,
      immediate: true,
    }, queryable)
  }
  return groups.size
}

export const queueManualRsvpReminder = async (client: PoolClient, eventId: string) => {
  const slot = await client.query(
    `INSERT INTO event_rsvp_reminder_runs (event_id, reminder_date)
     VALUES ($1, ${RSVP_REMINDER_DAY})
     ON CONFLICT (event_id, reminder_date) DO NOTHING
     RETURNING reminder_date::TEXT AS reminder_date`,
    [eventId],
  )
  const day = slot.rows[0]?.reminder_date
  if (!day) return { alreadyQueued: true, recipientCount: 0 }

  const pending = await loadPendingManualRsvpReminders(client, { eventId, reminderDate: day })
  const recipientCount = await enqueueRsvpReminders(client, pending.rows)
  if (recipientCount === 0) {
    await client.query(
      `DELETE FROM event_rsvp_reminder_runs WHERE event_id = $1 AND reminder_date = $2`,
      [eventId, day],
    )
  }
  return { alreadyQueued: false, recipientCount }
}

const claimDueAlerts = async (attendanceRecipientUserId: string | null) => {
  const client = await getPool().connect()
  try {
    await client.query("BEGIN")
    await client.query(`
      UPDATE ministry_alerts
      SET delivery_status = 'retry', next_attempt_at = now(), claimed_at = NULL,
          updated_at = now()
      WHERE delivery_status = 'processing'
        AND claimed_at < now() - INTERVAL '10 minutes'
        AND ($1::UUID IS NULL OR (recipient_user_id = $1 AND kind = 'attendance_call_published'))
    `, [attendanceRecipientUserId])
    const result = await client.query(`
      WITH eligible AS (
        SELECT id, recipient_user_id, digest_after, created_at FROM ministry_alerts
        WHERE ($1::UUID IS NULL OR (recipient_user_id = $1 AND kind = 'attendance_call_published'))
          AND ((
            delivery_status IN ('pending', 'retry')
            AND digest_after <= now()
            AND (next_attempt_at IS NULL OR next_attempt_at <= now())
          )
          OR (
            delivery_status = 'failed'
            AND updated_at <= now() - INTERVAL '24 hours'
          ))
      ), recipients AS (
        SELECT recipient_user_id FROM eligible
        GROUP BY recipient_user_id
        ORDER BY min(digest_after), min(created_at), recipient_user_id
        LIMIT $2
      ), due AS (
        SELECT alert.id FROM ministry_alerts alert
        JOIN eligible ON eligible.id = alert.id
        JOIN recipients ON recipients.recipient_user_id = eligible.recipient_user_id
        ORDER BY eligible.digest_after, eligible.created_at, eligible.id
        LIMIT 200
        FOR UPDATE OF alert SKIP LOCKED
      )
      UPDATE ministry_alerts alert
      SET delivery_status = 'processing', claimed_at = now(),
          attempt_count = CASE
            WHEN alert.delivery_status = 'failed' THEN 1
            ELSE attempt_count + 1
          END,
          next_attempt_at = NULL,
          updated_at = now()
      FROM due WHERE alert.id = due.id
      RETURNING alert.*
    `, [attendanceRecipientUserId, recipientBatchLimit()])
    await client.query("COMMIT")
    return result.rows
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

const buildDigest = (alerts: any[]) => {
  if (alerts.length === 1 && alerts[0].metadata?.summaryType) {
    return withNotificationTestContext(
      alerts,
      `${alerts[0].title}\n\n${alerts[0].message}`,
    )
  }
  const groups = new Map<string, { name: string; alerts: any[] }>()
  for (const alert of alerts) {
    const group = groups.get(alert.subject_user_id) || {
      name: [alert.subject_first_name, alert.subject_last_name].filter(Boolean).join(" ") || "Profile",
      alerts: [],
    }
    group.alerts.push(alert)
    groups.set(alert.subject_user_id, group)
  }
  const summary = [...groups.values()].map(
    (group) => `${group.name}: ${group.alerts.length} ${group.alerts.length === 1 ? "alert" : "alerts"}`,
  )
  const details = [...groups.values()].flatMap((group) => [
    "",
    group.name,
    ...group.alerts.map((alert) => `• ${alert.title}\n  ${alert.message}`),
  ])
  return withNotificationTestContext(
    alerts,
    ["Ministry alerts", "", ...summary, ...details].join("\n"),
  )
}

const withNotificationTestContext = (alerts: any[], message: string) => {
  const testAlerts = alerts.filter(
    (alert) => alert.metadata?.notificationTestMode === true,
  )
  if (!testAlerts.length) return message
  const intendedRecipients = [
    ...new Set(
      testAlerts
        .map((alert) =>
          [
            alert.intended_recipient_first_name,
            alert.intended_recipient_last_name,
          ]
            .filter(Boolean)
            .join(" "),
        )
        .filter(Boolean),
    ),
  ]
  const intended = intendedRecipients.length
    ? ` Intended for: ${intendedRecipients.join(", ")}.`
    : ""
  return `TEST MODE.${intended}\n${message}`
}

const buildConciseDigest = (alerts: any[], recipientName: string) => {
  if (alerts.length === 1 && alerts[0].metadata?.conciseMessage) {
    return withNotificationTestContext(
      alerts,
      alerts[0].metadata.conciseMessage,
    )
  }
  if (alerts.every((alert) => alert.kind === RSVP_DEADLINE_REMINDER)) {
    const eventIds = new Set(alerts.flatMap((alert) => alert.metadata.eventIds))
    return withNotificationTestContext(
      alerts,
      `Hello ${recipientName}. RSVP due for ${eventIds.size} events. Check the app or email for details.`,
    )
  }
  if (alerts.every((alert) => alert.kind === "attendance_call_published")) {
    return withNotificationTestContext(
      alerts,
      `Hello ${recipientName}. Check attendance details for ${alerts.length} events in the Ministry App.`,
    )
  }
  const eventIds = new Set(
    alerts.map((alert) => alert.event_id).filter(Boolean),
  )
  if (eventIds.size) {
    const summaryTypes = new Set(
      alerts.map((alert) => alert.metadata?.summaryType).filter(Boolean),
    )
    const period = summaryTypes.size === 1 && summaryTypes.has("tomorrow")
      ? "tomorrow"
      : "soon"
    return withNotificationTestContext(
      alerts,
      conciseAssignmentMessage(recipientName, eventIds.size, period),
    )
  }
  const alertCounts = new Map<string, number>()
  for (const alert of alerts) {
    const label = ({
      assignment_created: "new assignment",
      attendance_call_published: "attendance request",
      substitution_available: "substitute request",
      substitution_accepted: "substitution update",
      event_published: "published schedule",
      event_changed: "schedule change",
      event_cancelled: "event cancellation",
      event_substituted: "substitution update",
    } as Record<string, string>)[String(alert.kind)] || "alert"
    alertCounts.set(label, (alertCounts.get(label) || 0) + 1)
  }
  const items = [...alertCounts.entries()].map(([label, count]) =>
    `${count} ${label}${count === 1 ? "" : "s"}`,
  )
  return withNotificationTestContext(
    alerts,
    `Hello ${recipientName}. You have ${items.join(" and ")}. Check the Ministry App for details.`,
  )
}

const escapeHtml = (value: unknown) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

const buildDigestHtml = (alerts: any[], origin: string) => {
  const testNotice = alerts.some((alert) => alert.metadata?.notificationTestMode)
    ? `<p style="color:#7a4b00">${escapeHtml(withNotificationTestContext(alerts, "").trim())}</p>`
    : ""
  const summaryAlert = alerts.length === 1 && alerts[0].metadata?.summaryType
    ? alerts[0]
    : null
  const profileCards = summaryAlert
    ? `<div style="margin:0 0 14px;padding:18px;border:1px solid #eadfd5;border-radius:12px;background:#fff">${String(summaryAlert.message || "").split("\n").map((row) => `<div style="padding:5px 0;color:#374151">${escapeHtml(row)}</div>`).join("")}</div>`
    : alerts.map((alert) => `<div style="margin:0 0 12px;padding:16px;border:1px solid #eadfd5;border-radius:12px;background:#fff"><strong style="color:#6f4f34">${escapeHtml(alert.title)}</strong><p style="margin:8px 0 0;color:#4b5563">${escapeHtml(alert.message).replaceAll("\n", "<br>")}</p></div>`).join("")
  return `<!doctype html><html><body style="margin:0;background:#f7f3ef;font-family:Arial,sans-serif;color:#1f2937"><div style="max-width:640px;margin:auto;padding:28px 18px"><h1 style="margin:0 0 18px;color:#6f4f34;font-size:26px">${escapeHtml(summaryAlert?.title || "Ministry Update")}</h1>${testNotice}${profileCards}<p style="margin:24px 0 0;text-align:center"><a href="${escapeHtml(origin)}" style="display:inline-block;padding:13px 20px;border-radius:9px;background:#f97316;color:#fff;font-weight:700;text-decoration:none">Open Ministry App</a></p><p style="margin:18px 0 0;color:#6b7280;font-size:12px;text-align:center">Open the app for dates, duties, messages, and request details.</p></div></body></html>`
}

export const processNotificationDigests = async (attendanceRecipientUserId: string | null = null) => {
  if (!deliveryAllowed()) return 0
  const claimed = await claimDueAlerts(attendanceRecipientUserId)
  if (!claimed.length) return 0
  const ids = claimed.map((alert: any) => alert.id)
  const notificationTestMode = await getNotificationTestMode()
  const hydrated = await getPool().query(
    `
      SELECT alert.*, subject.first_name AS subject_first_name,
        subject.last_name AS subject_last_name,
        intended_recipient.first_name AS intended_recipient_first_name,
        intended_recipient.last_name AS intended_recipient_last_name,
        recipient.id AS delivery_recipient_user_id,
        recipient.first_name AS recipient_first_name,
        recipient.last_name AS recipient_last_name,
        recipient.email AS recipient_email,
        COALESCE(NULLIF(recipient.phone, ''), recipient.telephone) AS recipient_phone,
        recipient.notification_email_enabled, recipient.notification_telegram_enabled,
        recipient.notification_sms_enabled, recipient.notification_push_enabled,
        recipient.notification_reminders_enabled,
        recipient.notification_schedule_changes_enabled,
        recipient.notification_announcements_enabled,
        recipient.notification_volunteer_opportunities_enabled,
        recipient.sms_transactional_consent_at,
        attendance_event.status AS attendance_event_status,
        CASE WHEN alert.dedupe_key LIKE '%:expected' AND attendance_event.confirmation_deadline_at IS NULL
          THEN attendance_event.start_time
          WHEN alert.dedupe_key NOT LIKE '%:expected' THEN attendance_event.confirmation_deadline_at
        END AS attendance_closes_at,
        telegram.chat_id
      FROM ministry_alerts alert
      LEFT JOIN events attendance_event
        ON alert.kind = 'attendance_call_published' AND attendance_event.id = alert.event_id
      JOIN ministry_accounts subject ON subject.id = alert.subject_user_id
      JOIN ministry_accounts intended_recipient
        ON intended_recipient.id = alert.recipient_user_id
      JOIN ministry_accounts recipient ON recipient.id = COALESCE(
        CASE
          WHEN alert.metadata->>'notificationTestAccountUserId' IS NOT NULL
            THEN (alert.metadata->>'notificationTestAccountUserId')::UUID
          ELSE NULL
        END,
        $2::UUID,
        alert.recipient_user_id
      )
      LEFT JOIN telegram_connections telegram
        ON telegram.account_user_id = recipient.id AND telegram.status = 'active'
      WHERE alert.id = ANY($1)
      ORDER BY alert.created_at
    `,
    [ids, notificationTestMode.targetUserId],
  )
  if (notificationTestMode.enabled) {
    for (const alert of hydrated.rows) {
      alert.metadata = {
        ...(alert.metadata || {}),
        notificationTestMode: true,
        notificationTestAccountUserId: notificationTestMode.targetUserId,
      }
    }
  }
  const rsvpKeys: string[] = hydrated.rows
    .filter((alert) => alert.kind === RSVP_DEADLINE_REMINDER)
    .map((alert) => alert.dedupe_key)
  const deadlineKeys = rsvpKeys.filter((key) => !key.startsWith(MANUAL_RSVP_KEY_PREFIX))
  const manualKeys = rsvpKeys.filter((key) => key.startsWith(MANUAL_RSVP_KEY_PREFIX))
  const pendingRsvps = deadlineKeys.length
    ? groupPendingRsvps((await loadPendingRsvpDeadlines(getPool(), deadlineKeys)).rows)
    : new Map<string, any[]>()
  if (manualKeys.length) {
    const pending = await loadPendingManualRsvpReminders(getPool(), { queuedKeys: manualKeys })
    for (const [key, rows] of groupPendingRsvps(pending.rows)) {
      pendingRsvps.set(key, rows)
    }
  }
  const byRecipient = new Map<string, any[]>()
  for (const alert of hydrated.rows) {
    if (alert.kind === RSVP_DEADLINE_REMINDER) {
      const rows = pendingRsvps.get(alert.dedupe_key)
      if (rows) {
        const updated = rsvpReminderContent(rows)
        alert.title = updated.title
        alert.message = updated.message
        alert.metadata = { ...alert.metadata, ...updated.metadata }
      }
    }
    const isScheduledReminder = [
      "weekly_schedule_summary",
      "day_before_schedule_reminder",
      "final_schedule_reminder",
    ].includes(alert.kind)
    const key = isScheduledReminder
      ? `${alert.delivery_recipient_user_id}:${alert.id}`
      : alert.kind === RSVP_DEADLINE_REMINDER
        ? `${alert.delivery_recipient_user_id}:rsvp:${alert.recipient_user_id}${alert.dedupe_key.startsWith(MANUAL_RSVP_KEY_PREFIX) ? `:${alert.dedupe_key}` : ""}`
        : alert.delivery_recipient_user_id
    const rows = byRecipient.get(key) || []
    rows.push(alert)
    byRecipient.set(key, rows)
  }
  const origin = (process.env.SITE_URL || "https://ministry.mylatinmass.com").replace(/\/$/, "")
  const localDate = newYorkWeek().today
  let processed = 0
  for (const alerts of byRecipient.values()) {
    const first = alerts[0]
    const recipientName = accountName(first)
    const alertIds = alerts.map((alert) => alert.id)
    const previous = await getPool().query(
      `
        SELECT DISTINCT alert_id, channel
        FROM ministry_alert_deliveries
        WHERE alert_id = ANY($1)
          AND status IN ('sent', 'accepted')
      `,
      [alertIds],
    )
    const successful = new Set(
      previous.rows.map((row) => `${row.alert_id}:${row.channel}`),
    )
    const outcomes = new Map<string, Map<string, "success" | "failed" | "skipped">>()
    const errors = new Map<string, string[]>()
    const categoryFor = (alert: any) =>
      alert.metadata?.notificationCategory ||
      (String(alert.kind).includes("reminder") ||
      String(alert.kind).startsWith("confirmation_")
        ? "reminders"
        : String(alert.kind).startsWith("announcement")
          ? "announcements"
          : String(alert.kind).startsWith("volunteer_")
            ? "volunteer_opportunities"
            : "schedule_changes")
    const categoryEnabled = (alert: any) => {
      if (!OUTBOUND_ALERT_KINDS.has(alert.kind)) return false
      if (alert.kind === RSVP_DEADLINE_REMINDER && !pendingRsvps.has(alert.dedupe_key)) return false
      if (
        alert.kind === "attendance_call_published" &&
        (alert.attendance_event_status !== "published" ||
          !alert.attendance_closes_at ||
          new Date(alert.attendance_closes_at).getTime() <= Date.now())
      ) return false
      if (
        alert.kind === "day_before_schedule_reminder" &&
        alert.metadata?.eventDate &&
        alert.metadata.eventDate <= localDate
      ) return false
      if (
        alert.kind === "final_schedule_reminder" &&
        alert.metadata?.eventStartTime &&
        new Date(alert.metadata.eventStartTime).getTime() <= Date.now()
      ) return false
      if (
        alert.kind === "weekly_schedule_summary" &&
        alert.metadata?.weekStart &&
        alert.metadata.weekStart !== localDate
      ) return false
      const category = categoryFor(alert)
      if (category === "reminders") return first.notification_reminders_enabled
      if (category === "announcements") return first.notification_announcements_enabled
      if (category === "volunteer_opportunities") {
        return first.notification_volunteer_opportunities_enabled
      }
      return first.notification_schedule_changes_enabled
    }
    const setOutcome = (
      alert: any,
      channel: string,
      outcome: "success" | "failed" | "skipped",
      error?: string | null,
    ) => {
      const channelOutcomes = outcomes.get(alert.id) || new Map()
      channelOutcomes.set(channel, outcome)
      outcomes.set(alert.id, channelOutcomes)
      if (error) {
        const alertErrors = errors.get(alert.id) || []
        alertErrors.push(`${channel}: ${error}`)
        errors.set(alert.id, alertErrors)
      }
    }
    const recordAttempts = async (
      targetAlerts: any[],
      channel: "email" | "telegram" | "sms" | "push",
      attempts: Array<Record<string, any>>,
    ) => {
      const succeeded = attempts.some((attempt) =>
        ["sent", "accepted"].includes(attempt.status),
      )
      const skipped = !succeeded && attempts.every((attempt) => attempt.status === "skipped")
      const outcome = succeeded ? "success" : skipped ? "skipped" : "failed"
      const finalError = attempts
        .filter((attempt) => attempt.errorCode)
        .map((attempt) => attempt.errorCode)
        .join("; ")
      for (const alert of targetAlerts) {
        for (const attempt of attempts) {
          await getPool().query(
            `
              INSERT INTO ministry_alert_deliveries (
                alert_id, recipient_user_id, channel, provider, status,
                attempt_number, provider_status, provider_message_id, error_code
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            `,
            [
              alert.id,
              alert.delivery_recipient_user_id,
              channel,
              attempt.provider,
              attempt.status,
              Number(alert.attempt_count || 1),
              attempt.providerStatus || null,
              attempt.providerMessageId || null,
              String(attempt.errorCode || "").slice(0, 160) || null,
            ],
          )
        }
        setOutcome(alert, channel, outcome, finalError || null)
      }
    }
    const pendingFor = (channel: string, enabled: boolean) =>
      enabled
        ? alerts.filter(
            (alert) =>
              categoryEnabled(alert) &&
              !successful.has(`${alert.id}:${channel}`),
          )
        : []

    const emailAlerts = pendingFor("email", first.notification_email_enabled)
    if (emailAlerts.length) {
      const attempts = first.recipient_email
        ? await sendReliableEmail({
            to: first.recipient_email,
            subject:
              emailAlerts.length === 1
                ? emailAlerts[0].title
                : emailAlerts.every((alert) => alert.kind === RSVP_DEADLINE_REMINDER)
                  ? "RSVP deadline reminders"
                  : emailAlerts.every((alert) => alert.kind === "attendance_call_published")
                    ? `Attendance updates for ${emailAlerts.length} Ministry events`
                    : `${emailAlerts.length} ministry updates`,
            text: `${buildDigest(emailAlerts)}\n\nOpen the Ministry app: ${origin}`,
            html: buildDigestHtml(emailAlerts, origin),
          })
        : [{ provider: "email", status: "skipped", errorCode: "email_address_missing" }]
      await recordAttempts(emailAlerts, "email", attempts)
    }

    const telegramAlerts = pendingFor(
      "telegram",
      first.notification_telegram_enabled,
    )
    if (telegramAlerts.length) {
      if (!first.chat_id) {
        await recordAttempts(telegramAlerts, "telegram", [
          {
            provider: "telegram",
            status: "skipped",
            errorCode: "telegram_connection_required",
          },
        ])
      } else {
        try {
          await sendTelegramMessage(
            first.chat_id,
            buildConciseDigest(telegramAlerts, recipientName),
            origin,
          )
          await recordAttempts(telegramAlerts, "telegram", [
            { provider: "telegram", status: "sent" },
          ])
        } catch (error: any) {
          await recordAttempts(telegramAlerts, "telegram", [
            {
              provider: "telegram",
              status: Number(error?.status || 0) === 403 ? "skipped" : "failed",
              providerStatus: Number(error?.status || 0) || null,
              errorCode: error?.message || "telegram_failed",
            },
          ])
        }
      }
    }

    const pushAlerts = pendingFor("push", first.notification_push_enabled)
    if (pushAlerts.length) {
      const attempts = await sendAccountPush({
        accountUserId: first.delivery_recipient_user_id,
        title: pushAlerts.length === 1 ? pushAlerts[0].title : "Ministry updates",
        body: buildConciseDigest(pushAlerts, recipientName),
        url: pushAlerts[0].metadata?.notificationUrl || "/",
        tag: `ministry-alert-${pushAlerts.map((alert) => alert.id).join("-")}`,
      })
      await recordAttempts(pushAlerts, "push", attempts)
    }

    const smsAlerts = pendingFor("sms", first.notification_sms_enabled)
    if (smsAlerts.length) {
      try {
        const digestId = crypto
          .createHash("sha256")
          .update(smsAlerts.map((alert) => alert.id).sort().join("|"))
          .digest("hex")
        const result = await sendKlaviyoAlertDue({
          id: digestId,
          kind:
            smsAlerts.length === 1 ? smsAlerts[0].kind : "notification_digest",
          notification_category:
            smsAlerts.length === 1 ? categoryFor(smsAlerts[0]) : "mixed",
          privacy_safe_message: buildConciseDigest(smsAlerts, recipientName),
          notification_url:
            smsAlerts[0].metadata?.notificationUrl || origin,
          subject_user_id: smsAlerts[0].subject_user_id,
          recipient_user_id: first.delivery_recipient_user_id,
          recipient_phone: first.recipient_phone,
          sms_transactional_consent_at: first.sms_transactional_consent_at,
        })
        await recordAttempts(smsAlerts, "sms", [
          {
            provider: "klaviyo",
            status: "accepted",
            providerStatus: result.status,
          },
        ])
      } catch (error: any) {
        const nonRetryable = [
          "klaviyo_not_configured",
          "invalid_phone_number",
          "sms_consent_required",
        ].includes(error?.code)
        await recordAttempts(smsAlerts, "sms", [
          {
            provider: "klaviyo",
            status: nonRetryable ? "skipped" : "failed",
            providerStatus: Number(error?.status || 0) || null,
            errorCode: error?.code || error?.message || "klaviyo_failed",
          },
        ])
      }
    }

    for (const alert of alerts) {
      if (!categoryEnabled(alert)) {
        await getPool().query(
          `
            UPDATE ministry_alerts
            SET delivery_status = 'skipped', claimed_at = NULL,
                next_attempt_at = NULL, last_error = 'In-app only notification policy',
                updated_at = now()
            WHERE id = $1
          `,
          [alert.id],
        )
        processed += 1
        continue
      }
      const enabledChannels = [
        first.notification_email_enabled && "email",
        first.notification_telegram_enabled && "telegram",
        first.notification_sms_enabled && "sms",
        first.notification_push_enabled && "push",
      ].filter(Boolean) as string[]
      const channelOutcomes = outcomes.get(alert.id) || new Map()
      const resolved = enabledChannels.map((channel) =>
        successful.has(`${alert.id}:${channel}`)
          ? "success"
          : channelOutcomes.get(channel) || "failed",
      )
      const hasSuccess = resolved.includes("success")
      const hasFailure = resolved.includes("failed")
      const hasOnlySkips = resolved.length === 0 || resolved.every((value) => value === "skipped")
      const canRetry = Number(alert.attempt_count || 0) < 5
      const status = hasFailure
        ? canRetry
          ? "retry"
          : "failed"
        : hasOnlySkips
          ? "skipped"
          : hasSuccess
            ? "sent"
            : "skipped"
      const retryMinutes = Math.min(
        60,
        2 ** Math.max(0, Number(alert.attempt_count || 1) - 1),
      )
      await getPool().query(
        `
          UPDATE ministry_alerts
          SET delivery_status = $2,
              sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END,
              claimed_at = NULL,
              next_attempt_at = CASE
                WHEN $2 = 'retry' THEN now() + ($3::INT * INTERVAL '1 minute')
                ELSE NULL
              END,
              last_error = $4,
              updated_at = now()
          WHERE id = $1
        `,
        [
          alert.id,
          status,
          retryMinutes,
          (errors.get(alert.id) || []).join("; ").slice(0, 500) || null,
        ],
      )
      processed += 1
    }
  }
  return processed
}
