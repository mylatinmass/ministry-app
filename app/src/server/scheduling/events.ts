import { saveRoster } from "./roster"
import { acceptsText, expandShifts, shiftEnd, signupDetails, volunteerOptions } from "./volunteer-options"
import { saveEventNotes } from "./event-notes"
import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import { getPool } from "../database"
import { json } from "../request"
import {
  sendAssignmentNotifications,
  sendEventScheduleNotifications,
  queueAttendanceCall,
  queueManualRsvpReminder,
  sendSubstitutionAcceptedNotifications,
  sendSubstitutionRequestNotifications,
} from "../notifications/assignment-notifications"
import { RSVP_REMINDER_DAY } from "../notifications/rsvp-deadlines"
import {
  getIdentityContext,
  getMinistryAccess,
  requireMinistryAccess,
  writeSchedulingAudit,
} from "./authorization"
import {
  acceptAssignmentSubstitute,
  loadEventSubstitutionState,
  requestAssignmentSubstitute,
} from "./substitutions"
import { getPriestPrivacyAccess } from "./priest-privacy"
import {
  assertPriestAllocation,
  checkPrioryAllocation,
} from "./priory-allocations"
import {
  emptyReliabilitySummary,
  loadReliabilitySummaries,
} from "./reliability"
import { eventFits, filterAvailableMemberIds, loadAvailabilityConfiguration } from "./availability-rules"
import { dutyWindow, dutyWindowsOverlap, hasDutyConflict, loadAssignedDuties } from "./duty-windows"
import { inEventAudience, isAttendanceCall, syncAttendanceCallRosters } from "./attendance-calls"
import { setPublicMemberSignup } from "./member-volunteering"

const EVENT_STATUSES = new Set([
  "draft",
  "published",
  "cancelled",
  "completed",
  "archived",
])
const RESPONSIBILITY_TYPES = new Set([
  "position",
  "food",
  "task",
  "time_slot",
])
const RESPONSIBILITY_ACTIONS = new Set([
  "add_responsibility",
  "update_responsibility",
  "cancel_responsibility",
])
const ACTIVE_ASSIGNMENT_STATUSES = [
  "interested",
  "pending",
  "assigned",
  "confirmed",
  "change_requested",
]
const SERVICE_OUTCOMES = new Set([
  "served",
  "no_show",
  "substitute_served",
  "excused",
])
const PARTICIPATION_TYPES = new Set(["members", "volunteers", "both"])
const EVENT_VISIBILITIES = new Set(["public", "ministry", "private"])
const RESPONSIBILITY_ASSIGNMENT_MODES = new Set([
  "standard",
  "all_available_members",
  "all_active_members",
  "source_event_assignees",
])
const EXPECTED_ATTENDANCE_MODES = [
  "all_available_members",
  "all_active_members",
  "source_event_assignees",
]
const isMemberSignupPosition = (responsibility: any) =>
  !responsibility.is_public_assignment && (responsibility.assignment_mode || "standard") === "standard"

const SIGNUP_CODE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const RESERVED_SIGNUP_CODES = new Set([
  "api",
  "admin",
  "login",
  "invite",
  "volunteer",
  "support",
])
const chapelDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})
const chapelDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

const cleanText = (value: unknown, maximum = 5000) =>
  typeof value === "string" ? value.trim().slice(0, maximum) : ""

const normalizeSignupCode = (value: unknown) =>
  cleanText(value, 64).toLowerCase()

const normalizeEventResponsibility = (body: any) => {
  if (body.groupAttendance && !cleanText(body.requiredGroupId, 100)) {
    throw Object.assign(new Error("Choose a group for attendance."), { status: 400 })
  }
  const name = cleanText(body.name, 250)
  const responsibilityType = body.responsibilityType === "open" ? "task" : RESPONSIBILITY_TYPES.has(
    body.responsibilityType,
  )
    ? body.responsibilityType
    : "position"
  const quantityNeeded = Number.parseInt(body.quantityNeeded, 10)
  const relativeStartMinutes = Number.parseInt(
    body.relativeStartMinutes,
    10,
  )
  const assignmentMode = RESPONSIBILITY_ASSIGNMENT_MODES.has(
    body.assignmentMode,
  )
    ? body.assignmentMode
    : "standard"

  if (!name) {
    throw Object.assign(new Error("Responsibility name is required"), {
      status: 400,
    })
  }
  if (
    !Number.isInteger(quantityNeeded) ||
    quantityNeeded < 1 ||
    quantityNeeded > 100
  ) {
    throw Object.assign(
      new Error("Responsibility quantity must be between 1 and 100"),
      { status: 400 },
    )
  }
  if (responsibilityType === "time_slot"
    ? !Number.isInteger(relativeStartMinutes) || (relativeStartMinutes < 0 && ![-15,-30,-45,-60,-120].includes(relativeStartMinutes)) || relativeStartMinutes > 10080
    : ![0, -15, -30, -45, -60, -120].includes(relativeStartMinutes)) {
    throw Object.assign(
      new Error("Choose a valid responsibility time offset"),
      { status: 400 },
    )
  }

  return {
    name,
    responsibilityType,
    quantityNeeded: EXPECTED_ATTENDANCE_MODES.includes(assignmentMode) ? 1 : quantityNeeded,
    approvalRequired: Boolean(body.approvalRequired),
    substitutionAllowed:
      EXPECTED_ATTENDANCE_MODES.includes(assignmentMode)
        ? false
        : body.substitutionAllowed !== false,
    isRequired:
      EXPECTED_ATTENDANCE_MODES.includes(assignmentMode)
        ? false
        : body.isRequired !== false,
    requiredLevelId: cleanText(body.requiredLevelId, 100) || null,
    requiredGroupId: cleanText(body.requiredGroupId, 100) || null,
    relativeStartMinutes,
    instructions: cleanText(body.instructions) || null,
    assignmentMode,
    preferredAssigneeUserId:
      assignmentMode === "standard"
        ? cleanText(body.preferredAssigneeUserId, 100) || null
        : null,
  }
}

const normalizeInlineResponsibilities = (value: unknown, ministryId: string) =>
  (Array.isArray(value) ? value : []).map((item, index) => {
    const isPublicAssignment = item?.isPublicAssignment === true
    const input = {
      quantityNeeded: 1,
      relativeStartMinutes: 0,
      ...item,
      assignmentMode:
        item?.audienceScope === "all"
          ? "all_active_members"
          : item?.assignmentMode,
    }
    const normalized = isPublicAssignment ? normalizeResponsibilityForAudience(input, true) : normalizeEventResponsibility(input)
    return {
      id: null,
      ministry_id: cleanText(item?.ministryId, 100) || (isPublicAssignment ? null : ministryId),
      is_public_assignment: isPublicAssignment,
      volunteer_options: volunteerOptions(input),
      name:
        EXPECTED_ATTENDANCE_MODES.includes(normalized.assignmentMode)
          ? normalized.assignmentMode === "source_event_assignees"
            ? "Source event roster"
            : normalized.assignmentMode === "all_active_members"
              ? "Expected all-member attendance"
              : "Expected ministry attendance"
          : normalized.name,
      description:
        EXPECTED_ATTENDANCE_MODES.includes(normalized.assignmentMode)
          ? normalized.assignmentMode === "all_active_members"
            ? "All available active members are expected to attend."
            : "All available serving members are expected to attend."
          : cleanText(item?.description) || null,
      responsibility_type: normalized.responsibilityType,
      quantity_needed: normalized.quantityNeeded,
      approval_required: normalized.approvalRequired,
      substitution_allowed: normalized.substitutionAllowed,
      is_required: normalized.isRequired,
      required_ministry_level_id: normalized.requiredLevelId,
      required_group_id: normalized.requiredGroupId,
      required_qualification: null,
      relative_start_minutes: normalized.relativeStartMinutes,
      instructions: normalized.instructions,
      // The broad attendance-call flow reserves sort orders starting at 1000.
      sort_order: item?.ministryId && normalized.assignmentMode === "all_available_members"
        ? index : 1000 + index,
      assignment_mode: normalized.assignmentMode,
      preferred_assignee_user_id: normalized.preferredAssigneeUserId,
    }
  })

const parseDate = (value: unknown, fieldName: string) => {
  const date = new Date(typeof value === "string" ? value : "")
  if (Number.isNaN(date.getTime())) {
    throw Object.assign(new Error(`${fieldName} is invalid`), { status: 400 })
  }
  return date
}

const normalizeRoomIds = (value: unknown) =>
  Array.from(
    new Set(
      (Array.isArray(value) ? value : [])
        .map((roomId) => cleanText(roomId, 100))
        .filter(Boolean),
    ),
  )

const loadActiveRooms = async (client: PoolClient) => {
  const result = await client.query(
    `
      SELECT id, name, description, sort_order
      FROM chapel_rooms
      WHERE status = 'active'
      ORDER BY sort_order, lower(name)
    `,
  )
  return result.rows.map((room) => ({
    id: room.id,
    name: room.name,
    description: room.description || "",
    sortOrder: Number(room.sort_order) || 0,
  }))
}

const validateRoomIds = async (client: PoolClient, roomIds: string[]) => {
  if (!roomIds.length) return
  const result = await client.query(
    `SELECT id FROM chapel_rooms WHERE id = ANY($1::UUID[]) AND status = 'active'`,
    [roomIds],
  )
  if (result.rowCount !== roomIds.length) {
    throw Object.assign(new Error("Select only active chapel rooms"), {
      status: 400,
    })
  }
}

const replaceEventRooms = async (
  client: PoolClient,
  eventId: string,
  roomIds: string[],
  actorUserId: string,
) => {
  await client.query(`DELETE FROM event_room_reservations WHERE event_id = $1`, [
    eventId,
  ])
  for (const roomId of roomIds) {
    await client.query(
      `
        INSERT INTO event_room_reservations (event_id, room_id, created_by)
        VALUES ($1, $2, $3)
        ON CONFLICT (event_id, room_id) DO NOTHING
      `,
      [eventId, roomId, actorUserId],
    )
  }
}

const excludeReservationMinistry = async (
  client: PoolClient,
  ministryIds: string[],
) => {
  if (!ministryIds.length) return []
  const result = await client.query(
    `SELECT id FROM ministries WHERE id = ANY($1::UUID[]) AND slug <> 'reservations'`,
    [ministryIds],
  )
  return result.rows.map((row) => row.id)
}

const findRoomConflicts = async (
  client: PoolClient,
  roomIds: string[],
  start: Date,
  end: Date,
  excludeEventIds: string[] = [],
) => {
  if (!roomIds.length) return []
  const result = await client.query(
    `
      SELECT event.id, event.title, event.start_time, event.end_time,
        string_agg(room.name, ', ' ORDER BY room.sort_order, room.name) AS room_names
      FROM events event
      JOIN event_room_reservations reservation ON reservation.event_id = event.id
      JOIN chapel_rooms room ON room.id = reservation.room_id
      WHERE reservation.room_id = ANY($1::UUID[])
        AND event.status IN ('draft', 'published')
        AND event.start_time < $3
        AND event.end_time > $2
        AND NOT (event.id = ANY($4::UUID[]))
      GROUP BY event.id, event.title, event.start_time, event.end_time
      ORDER BY event.start_time, event.id
      LIMIT 20
    `,
    [roomIds, start, end, excludeEventIds],
  )
  return result.rows.map((row) => ({
    id: row.id,
    title: row.title,
    startTime: row.start_time,
    endTime: row.end_time,
    kind: "room",
    roomNames: row.room_names || "",
  }))
}

const findEventConflicts = async (
  client: PoolClient,
  ministryIds: string[],
  start: Date,
  end: Date,
  excludeEventIds: string[] = [],
) => {
  if (!ministryIds.length) return []
  const result = await client.query(
    `
      SELECT DISTINCT event.id, event.title, event.start_time, event.end_time
      FROM events event
      LEFT JOIN event_ministries event_ministry
        ON event_ministry.event_id = event.id
      WHERE event.status IN ('draft', 'published')
        AND (
          event.ministry_id = ANY($1::UUID[])
          OR event_ministry.ministry_id = ANY($1::UUID[])
        )
        AND event.start_time < $3
        AND event.end_time > $2
        AND NOT (event.id = ANY($4::UUID[]))
      ORDER BY event.start_time, event.id
      LIMIT 20
    `,
    [ministryIds, start, end, excludeEventIds],
  )
  return result.rows.map((row) => ({
    id: row.id,
    title: row.title,
    startTime: row.start_time,
    endTime: row.end_time,
  }))
}

const eventEndOrDefault = (value: unknown, start: Date) =>
  value ? parseDate(value, "End time") : new Date(start.getTime() + 3_600_000)

const loadAdditionalEventMinistries = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  if (!Array.isArray(body.participatingMinistryIds)) {
    return []
  }
  const ids = [...new Set<string>(body.participatingMinistryIds.map((id: unknown) => cleanText(id, 100)).filter(Boolean))]
  for (const id of ids) {
    await requireMinistryAccess(client, context.user, id, true)
  }
  return ids
}

const previewEventConflicts = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const start = parseDate(body.startTime, "Start time")
  let end = eventEndOrDefault(body.endTime, start)
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const eventId = cleanText(body.eventId, 100)
  const roomIds = normalizeRoomIds(body.roomIds)
  await validateRoomIds(client, roomIds)
  let ministryIds: string[] = []
  if (eventId) {
    const eventResult = await client.query(
      `SELECT id, ministry_id FROM events WHERE id = $1 LIMIT 1`,
      [eventId],
    )
    const event = eventResult.rows[0]
    if (!event) throw Object.assign(new Error("Event not found"), { status: 404 })
    await requireMinistryAccess(client, context.user, event.ministry_id, true)
    const participants = await client.query(
      `SELECT ministry_id FROM event_ministries WHERE event_id = $1`,
      [eventId],
    )
    ministryIds = Array.from(
      new Set([event.ministry_id, ...participants.rows.map((row) => row.ministry_id)]),
    ).filter(Boolean) as string[]
  } else {
    const templateId = cleanText(body.templateId, 100)
    if (templateId) {
      const structure = await loadTemplateStructure(client, templateId)
      if (body.useTemplatePositions !== false) end = shiftEnd(start, end, structure.responsibilities)
      await requireMinistryAccess(
        client,
        context.user,
        structure.template.ministry_id,
        true,
      )
      ministryIds = Array.from(
        new Set([
          structure.template.ministry_id,
          ...structure.blocks.map((block: any) => block.ministry_id),
        ]),
      ).filter(Boolean) as string[]
    } else {
      const ministryId = cleanText(body.ministryId, 100)
      if (!ministryId) {
        throw Object.assign(new Error("Ministry is required"), { status: 400 })
      }
      await requireMinistryAccess(client, context.user, ministryId, true)
      ministryIds = [ministryId]
    }
  }
  if (!eventId && body.inlineResponsibilities) end = shiftEnd(start, end, normalizeInlineResponsibilities(body.inlineResponsibilities, ministryIds[0]))
  const additionalMinistryIds = await loadAdditionalEventMinistries(client, context, body)
  ministryIds = await excludeReservationMinistry(client, [...new Set([...ministryIds, ...additionalMinistryIds])])
  const [scheduleConflicts, roomConflicts] = await Promise.all([
    findEventConflicts(
      client,
      ministryIds,
      start,
      end,
      eventId ? [eventId] : [],
    ),
    findRoomConflicts(
      client,
      roomIds,
      start,
      end,
      eventId ? [eventId] : [],
    ),
  ])
  return { conflicts: [...scheduleConflicts, ...roomConflicts] }
}

const toChapelDateKey = (value: string | Date) => {
  const parts = chapelDateFormatter.formatToParts(new Date(value))
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  )
  return `${values.year}-${values.month}-${values.day}`
}

const addMonths = (source: Date, months: number) => {
  const result = new Date(source)
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + months)
  const lastDay = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate()
  result.setUTCDate(Math.min(day, lastDay))
  return result
}

const toChapelWallClock = (instant: Date) => {
  const values = Object.fromEntries(
    chapelDateTimeFormatter
      .formatToParts(instant)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  )
  return new Date(Date.UTC(
    values.year,
    values.month - 1,
    values.day,
    values.hour,
    values.minute,
    values.second,
    instant.getUTCMilliseconds(),
  ))
}

const fromChapelWallClock = (wallClock: Date) => {
  const target = wallClock.getTime()
  let candidate = new Date(target)
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const observed = toChapelWallClock(candidate).getTime()
    candidate = new Date(candidate.getTime() + (target - observed))
  }
  return candidate
}

const nthWeekdayOfMonth = (
  source: Date,
  months: number,
  weekday: number,
  ordinal: number,
) => {
  const month = new Date(Date.UTC(
    source.getUTCFullYear(),
    source.getUTCMonth() + months,
    1,
    source.getUTCHours(),
    source.getUTCMinutes(),
    source.getUTCSeconds(),
    source.getUTCMilliseconds(),
  ))
  if (ordinal === -1) {
    month.setUTCMonth(month.getUTCMonth() + 1)
    month.setUTCDate(0)
    month.setUTCDate(month.getUTCDate() - ((month.getUTCDay() - weekday + 7) % 7))
    return month
  }
  month.setUTCDate(1 + ((weekday - month.getUTCDay() + 7) % 7) + (ordinal - 1) * 7)
  return month
}

const normalizeRecurrence = (recurrence: any, minimumCount = 2) => {
  const frequency = [
    "weekly",
    "monthly",
    "monthly_nth_weekday",
    "first_friday",
    "first_saturday",
    "friday_before_first_saturday",
  ].includes(recurrence?.frequency)
    ? recurrence.frequency
    : "none"
  return {
    frequency,
    interval: Math.min(12, Math.max(1, Math.trunc(Number(recurrence?.interval)) || 1)),
    count:
      frequency === "none"
        ? 1
        : Math.min(52, Math.max(minimumCount, Number(recurrence?.count) || 12)),
    weekday: Math.min(6, Math.max(0, Number(recurrence?.weekday) || 0)),
    ordinal: [-1, 1, 2, 3, 4].includes(Number(recurrence?.ordinal))
      ? Number(recurrence.ordinal)
      : 1,
  }
}

const monthlyRuleCandidate = (
  start: Date,
  monthOffset: number,
  recurrence: ReturnType<typeof normalizeRecurrence>,
) => {
  if (recurrence.frequency === "first_friday") {
    return nthWeekdayOfMonth(start, monthOffset, 5, 1)
  }
  if (recurrence.frequency === "first_saturday") {
    return nthWeekdayOfMonth(start, monthOffset, 6, 1)
  }
  if (recurrence.frequency === "friday_before_first_saturday") {
    const firstSaturday = nthWeekdayOfMonth(start, monthOffset, 6, 1)
    return new Date(firstSaturday.getTime() - 86_400_000)
  }
  return nthWeekdayOfMonth(
    start,
    monthOffset,
    recurrence.weekday,
    recurrence.ordinal,
  )
}

export const getOccurrenceStarts = (
  startInstant: Date,
  recurrence: any,
  minimumCount = 2,
  offset = 0,
) => {
  const start = toChapelWallClock(startInstant)
  const normalized = normalizeRecurrence(recurrence, minimumCount)
  const { frequency, count, interval } = normalized
  let firstRuleMonthOffset = 0
  if ([
    "first_friday",
    "first_saturday",
    "friday_before_first_saturday",
    "monthly_nth_weekday",
  ].includes(frequency)) {
    while (
      firstRuleMonthOffset < 24 &&
      monthlyRuleCandidate(start, firstRuleMonthOffset, normalized) < start
    ) {
      firstRuleMonthOffset += 1
    }
  }

  return Array.from({ length: count }, (_, index) => {
    const occurrenceIndex = index + offset
    if (frequency === "weekly") {
      return new Date(start.getTime() + occurrenceIndex * interval * 7 * 86_400_000)
    }
    if (frequency === "monthly") return addMonths(start, occurrenceIndex * interval)
    if ([
      "first_friday",
      "first_saturday",
      "friday_before_first_saturday",
      "monthly_nth_weekday",
    ].includes(frequency)) {
      return monthlyRuleCandidate(
        start,
        firstRuleMonthOffset + occurrenceIndex * interval,
        normalized,
      )
    }
    return new Date(start)
  }).map(fromChapelWallClock)
}

const recurringEventHorizon = 90 * 86_400_000
const recurringEventBatchSize = 12
const recurringExtensionDate = (next: Date, last: Date) => new Date(Math.min(
  next.getTime() - recurringEventHorizon,
  last.getTime() - 86_400_000,
))

const planOngoingOccurrences = (start: Date, recurrence: any, offset: number, now: number) => {
  const rule = { ...recurrence, count: recurringEventBatchSize }
  let nextOrdinal = offset
  let dates = getOccurrenceStarts(start, rule, 1, nextOrdinal)
  while (dates.at(-1)!.getTime() <= now) {
    nextOrdinal += dates.length
    dates = getOccurrenceStarts(start, rule, 1, nextOrdinal)
  }
  const skipped = dates.findIndex((date) => date.getTime() > now)
  nextOrdinal += skipped
  const upcoming = skipped ? getOccurrenceStarts(start, rule, 1, nextOrdinal) : dates
  const withinHorizon = upcoming.filter((date) => date.getTime() <= now + recurringEventHorizon)
  const occurrences = withinHorizon.length ? withinHorizon : upcoming.slice(0, 1)
  nextOrdinal += occurrences.length
  const [nextOccurrence] = getOccurrenceStarts(start, { ...rule, count: 1 }, 1, nextOrdinal)
  const extendAt = recurringExtensionDate(nextOccurrence, occurrences.at(-1)!)
  return { occurrences, nextOrdinal, extendAt }
}

const loadTemplateStructure = async (
  client: PoolClient,
  templateId: string,
) => {
  const templateResult = await client.query(
    `
      SELECT
        id,
        ministry_id,
        name,
        description,
        participation_type,
        responsibilities,
        status,
        version
      FROM templates
      WHERE id = $1
      LIMIT 1
    `,
    [templateId],
  )
  const template = templateResult.rows[0]
  if (!template || template.status !== "active") {
    throw Object.assign(new Error("Template is unavailable"), { status: 404 })
  }

  const [blockResult, responsibilityResult] = await Promise.all([
    client.query(
      `
        SELECT
          id,
          ministry_id,
          is_required,
          instructions,
          sort_order,
          ARRAY(SELECT scoped.group_id FROM template_ministry_groups scoped WHERE scoped.template_ministry_id = template_ministries.id) AS group_ids
        FROM template_ministries
        WHERE template_id = $1
        ORDER BY sort_order
      `,
      [templateId],
    ),
    client.query(
      `
        SELECT
          responsibility.id,
          block.ministry_id,
          responsibility.name,
          responsibility.description,
          responsibility.responsibility_type,
          responsibility.quantity_needed,
          responsibility.approval_required,
          responsibility.substitution_allowed,
          responsibility.assignment_mode,
          responsibility.is_required,
          responsibility.required_ministry_level_id,
          responsibility.required_group_id,
          responsibility.required_qualification,
          responsibility.relative_start_minutes, responsibility.volunteer_options,
          responsibility.instructions,
          responsibility.sort_order
        FROM template_responsibilities responsibility
        JOIN template_ministries block
          ON block.id = responsibility.template_ministry_id
        WHERE responsibility.template_id = $1
          AND responsibility.status = 'active'
        ORDER BY responsibility.sort_order
      `,
      [templateId],
    ),
  ])

  const blocks = blockResult.rows.length
    ? blockResult.rows
    : [
        {
          id: null,
          ministry_id: template.ministry_id,
          is_required: true,
          instructions: null,
          sort_order: 0,
        },
      ]
  let responsibilities = responsibilityResult.rows

  if (!responsibilities.length && Array.isArray(template.responsibilities)) {
    responsibilities = template.responsibilities
      .map((responsibility: any, index: number) => {
        const name =
          typeof responsibility === "string"
            ? responsibility
            : responsibility?.name || responsibility?.title
        if (!name) return null
        return {
          id: null,
          ministry_id: template.ministry_id,
          name,
          description: responsibility?.description || null,
          responsibility_type:
            responsibility?.responsibility_type ||
            responsibility?.type ||
            "position",
          quantity_needed:
            Number(
              responsibility?.quantity_needed || responsibility?.quantity,
            ) || 1,
          approval_required: Boolean(responsibility?.approval_required),
          substitution_allowed: responsibility?.substitution_allowed !== false,
          assignment_mode: "standard",
          preferred_assignee_user_id: null,
          is_required: responsibility?.is_required !== false,
          required_ministry_level_id: null,
          required_qualification:
            responsibility?.required_qualification || null,
          relative_start_minutes:
            Number(responsibility?.relative_start_minutes) || 0,
          instructions: responsibility?.instructions || null,
          sort_order: index,
        }
      })
      .filter(Boolean)
  }

  return { template, blocks, responsibilities }
}

const previewTemplateAssignments = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const templateId = cleanText(body.templateId, 100)
  const structure = await loadTemplateStructure(client, templateId)
  await requireMinistryAccess(
    client,
    context.user,
    structure.template.ministry_id,
    true,
  )
  const start = parseDate(body.startTime, "Start time")
  const end = parseDate(body.endTime, "End time")
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }

  const result = await client.query(
    `
      SELECT
        responsibility.id AS responsibility_id,
        member.id AS user_id,
        member.first_name,
        member.last_name,
        granted_level.name AS highest_level_name,
        granted_level.rank_order AS highest_level_rank,
        membership.serving_preference,
        membership.monthly_frequency_limit,
        member.automatic_assignment_monthly_limit,
        (
          SELECT count(*)
          FROM responsibility_assignments monthly_assignment
          JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
          JOIN event_responsibilities monthly_responsibility
            ON monthly_responsibility.id = monthly_assignment.responsibility_id
          WHERE monthly_assignment.user_id = member.id
            AND monthly_assignment.status = ANY($4)
            AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
              = date_trunc('month', $2::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
            AND COALESCE(monthly_responsibility.ministry_id, monthly_event.ministry_id)
              = block.ministry_id
        )::INT AS ministry_monthly_count,
        (
          SELECT count(*)
          FROM responsibility_assignments monthly_assignment
          JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
          WHERE monthly_assignment.user_id = member.id
            AND monthly_assignment.status = ANY($4)
            AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
              = date_trunc('month', $2::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
        )::INT AS overall_monthly_count
      FROM template_responsibilities responsibility
      JOIN template_ministries block
        ON block.id = responsibility.template_ministry_id
      JOIN ministry_members membership
        ON membership.ministry_id = block.ministry_id
       AND membership.status = 'active'
       AND membership.serving_preference <> 'cannot_serve'
       AND (
         responsibility.required_group_id IS NULL
         OR EXISTS (SELECT 1 FROM ministry_group_members group_member WHERE group_member.ministry_member_id = membership.id AND group_member.group_id = responsibility.required_group_id)
       )
      JOIN ministry_accounts member ON member.id = membership.user_id
      LEFT JOIN ministry_levels required_level
        ON required_level.id = responsibility.required_ministry_level_id
      LEFT JOIN ministry_levels granted_level
        ON granted_level.id = membership.highest_level_id
      WHERE responsibility.template_id = $1
        AND responsibility.status = 'active'
        AND COALESCE(member.is_volunteer_profile, false) = false
        AND (
          required_level.id IS NULL
          OR (
            granted_level.ministry_id = block.ministry_id
            AND granted_level.rank_order >= required_level.rank_order
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM availability_blocks unavailable
          WHERE unavailable.user_id = member.id
            AND unavailable.status = 'active'
            AND (
              unavailable.ministry_id IS NULL
              OR unavailable.ministry_id = block.ministry_id
            )
            AND unavailable.start_date <= $5::DATE
            AND unavailable.end_date >= $5::DATE
        )
        AND NOT EXISTS (
          SELECT 1
          FROM responsibility_assignments other_assignment
          JOIN events other_event ON other_event.id = other_assignment.event_id
          JOIN event_responsibilities other_responsibility
            ON other_responsibility.id = other_assignment.responsibility_id
          WHERE other_assignment.user_id = member.id
            AND other_assignment.status = ANY($4)
            AND other_event.status NOT IN ('cancelled', 'archived')
            AND other_event.start_time
              + COALESCE(other_responsibility.relative_start_minutes, 0)
                * INTERVAL '1 minute' < $3
            AND other_event.end_time >
              $2::TIMESTAMPTZ
              + COALESCE(responsibility.relative_start_minutes, 0)
                * INTERVAL '1 minute'
        )
      ORDER BY
        responsibility.sort_order,
        CASE membership.serving_preference
          WHEN 'prefer' THEN 0
          WHEN 'sometimes' THEN 1
          WHEN 'if_necessary' THEN 2
          ELSE 3
        END,
        granted_level.rank_order DESC NULLS LAST,
        ministry_monthly_count,
        overall_monthly_count,
        lower(member.last_name),
        lower(member.first_name)
    `,
    [
      templateId,
      start,
      end,
      ACTIVE_ASSIGNMENT_STATUSES,
      toChapelDateKey(start),
    ],
  )

  const priestMinistry = await client.query(
    `SELECT id FROM ministries WHERE slug = 'priests' LIMIT 1`,
  )
  const priestMinistryId = priestMinistry.rows[0]?.id || ""
  const responsibilityMinistries = new Map(
    structure.responsibilities.map((responsibility: any) => [
      responsibility.id,
      responsibility.ministry_id || structure.template.ministry_id,
    ]),
  )
  const availabilityByMinistry = new Map<string, Set<string>>()
  for (const ministryId of new Set(responsibilityMinistries.values())) {
    const candidateIds = result.rows
      .filter(
        (member) =>
          responsibilityMinistries.get(member.responsibility_id) === ministryId,
      )
      .map((member) => member.user_id)
    availabilityByMinistry.set(
      ministryId,
      new Set(
        await filterAvailableMemberIds(
          client,
          candidateIds,
          ministryId,
          start,
          end,
        ),
      ),
    )
  }
  const membersByResponsibility = new Map<string, any[]>()
  for (const member of result.rows) {
    const responsibilityMinistryId = responsibilityMinistries.get(
      member.responsibility_id,
    )
    if (
      !responsibilityMinistryId ||
      !availabilityByMinistry.get(responsibilityMinistryId)?.has(member.user_id)
    ) {
      continue
    }
    if (
      responsibilityMinistries.get(member.responsibility_id) ===
      priestMinistryId
    ) {
      const responsibility = structure.responsibilities.find(
        (item: any) => item.id === member.responsibility_id,
      )
      const allocation = await checkPrioryAllocation(
        client,
        member.user_id,
        new Date(
          start.getTime() +
            Number(responsibility?.relative_start_minutes || 0) * 60_000,
        ),
        end,
      )
      if (!allocation.allowed) continue
    }
    const ministryCount = Number(member.ministry_monthly_count || 0)
    const overallCount = Number(member.overall_monthly_count || 0)
    const ministryLimit = member.monthly_frequency_limit == null
      ? null
      : Number(member.monthly_frequency_limit)
    const overallLimit = member.automatic_assignment_monthly_limit == null
      ? null
      : Number(member.automatic_assignment_monthly_limit)
    const members = membersByResponsibility.get(member.responsibility_id) || []
    members.push({
      userId: member.user_id,
      firstName: member.first_name,
      lastName: member.last_name || "",
      highestLevelName: member.highest_level_name || "",
      highestLevelRank: Number(member.highest_level_rank) || null,
      servingPreference: member.serving_preference || "prefer",
      ministryMonthlyCount: ministryCount,
      overallMonthlyCount: overallCount,
      automaticEligible:
        (ministryLimit === null || ministryCount < ministryLimit) &&
        (overallLimit === null || overallCount < overallLimit),
    })
    membersByResponsibility.set(member.responsibility_id, members)
  }

  return {
    responsibilities: structure.responsibilities.map((responsibility: any) => ({
      templateResponsibilityId: responsibility.id,
      availableMembers: membersByResponsibility.get(responsibility.id) || [],
    })),
  }
}

const previewMinistryMembers = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const ministryId = cleanText(body.ministryId, 100)
  await requireMinistryAccess(client, context.user, ministryId, true)
  const allMembers = body.audienceScope === "all"
  if (
    allMembers &&
    !["owner", "super_admin"].includes(context.user.global_role)
  ) {
    throw Object.assign(
      new Error("Only a Super Admin can call all active members"),
      { status: 403 },
    )
  }
  const requiredLevelId = cleanText(body.requiredLevelId, 100) || null
  await validateRequiredMinistryLevel(
    client,
    allMembers ? null : requiredLevelId,
    ministryId,
  )
  const start = parseDate(body.startTime, "Start time")
  const end = parseDate(body.endTime, "End time")
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const members = allMembers
    ? await client.query(
      `
      SELECT account.id AS user_id, account.first_name, account.last_name,
        EXISTS (
          SELECT 1 FROM availability_blocks block
          WHERE block.user_id = account.id
            AND block.status = 'active'
            AND block.start_date <= $1::DATE
            AND block.end_date >= $1::DATE
        ) AS unavailable,
        EXISTS (
          SELECT 1
          FROM responsibility_assignments assignment
          JOIN events event ON event.id = assignment.event_id
          JOIN event_responsibilities responsibility
            ON responsibility.id = assignment.responsibility_id
          WHERE assignment.user_id = account.id
            AND assignment.status = ANY($2)
            AND event.status NOT IN ('cancelled', 'archived')
            AND event.start_time
              + COALESCE(responsibility.relative_start_minutes, 0)
                * INTERVAL '1 minute' < $4
            AND event.end_time > $3::TIMESTAMPTZ
        ) AS schedule_conflict
      FROM ministry_accounts account
      WHERE account.status = 'active'
        AND COALESCE(account.is_volunteer_profile, false) = false
        AND EXISTS (
          SELECT 1
          FROM ministry_members membership
          WHERE membership.user_id = account.id
            AND membership.status = 'active'
            AND membership.can_serve = true
            AND membership.serving_preference <> 'cannot_serve'
        )
      ORDER BY lower(account.last_name), lower(account.first_name), account.id
      `,
      [toChapelDateKey(start), ACTIVE_ASSIGNMENT_STATUSES, start, end],
    )
    : await client.query(
    `
      SELECT account.id AS user_id, account.first_name, account.last_name,
        granted_level.rank_order AS level_rank,
        ARRAY(SELECT gm.group_id FROM ministry_group_members gm
              WHERE gm.ministry_member_id = membership.id) AS group_ids,
        EXISTS (
          SELECT 1 FROM availability_blocks block
          WHERE block.user_id = account.id
            AND block.status = 'active'
            AND (block.ministry_id IS NULL OR block.ministry_id = $1)
            AND block.start_date <= $2::DATE
            AND block.end_date >= $2::DATE
        ) AS unavailable,
        EXISTS (
          SELECT 1
          FROM responsibility_assignments assignment
          JOIN events event ON event.id = assignment.event_id
          JOIN event_responsibilities responsibility
            ON responsibility.id = assignment.responsibility_id
          WHERE assignment.user_id = account.id
            AND assignment.status = ANY($3)
            AND event.status NOT IN ('cancelled', 'archived')
            AND event.start_time
              + COALESCE(responsibility.relative_start_minutes, 0)
                * INTERVAL '1 minute' < $5
            AND event.end_time > $4::TIMESTAMPTZ
        ) AS schedule_conflict
      FROM ministry_members membership
      JOIN ministry_accounts account ON account.id = membership.user_id
      LEFT JOIN ministry_levels required_level ON required_level.id = $6
      LEFT JOIN ministry_levels granted_level
        ON granted_level.id = membership.highest_level_id
      WHERE membership.ministry_id = $1
        AND membership.status = 'active'
        AND membership.can_serve = true
        AND membership.serving_preference <> 'cannot_serve'
        AND account.status = 'active'
        AND COALESCE(account.is_volunteer_profile, false) = false
        AND (
          required_level.id IS NULL
          OR (
            granted_level.ministry_id = $1
            AND granted_level.rank_order >= required_level.rank_order
          )
        )
      ORDER BY lower(account.last_name), lower(account.first_name), account.id
    `,
    [
      ministryId,
      toChapelDateKey(start),
      ACTIVE_ASSIGNMENT_STATUSES,
      start,
      end,
      requiredLevelId,
    ],
    )
  const eligibleMembers = members.rows.filter(
    (member) => !member.unavailable && !member.schedule_conflict,
  )
  return {
    members: eligibleMembers.map((member) => ({
      userId: member.user_id,
      levelRank: member.level_rank == null ? null : Number(member.level_rank),
      groupIds: member.group_ids || [],
      firstName: member.first_name,
      lastName: member.last_name || "",
    })),
    preview: {
      expectedCount: eligibleMembers.length,
      unavailableCount: members.rows.filter((member) => member.unavailable).length,
      conflictCount: members.rows.filter(
        (member) => !member.unavailable && member.schedule_conflict,
      ).length,
    },
  }
}

type AutomaticScheduleResult = {
  eventId: string
  published: boolean
  assignmentIds: string[]
  shortages: Array<{
    responsibilityId: string
    responsibilityName: string
    ministryId: string
    missing: number
  }>
  conflicts: any[]
}

const fillAndReviewAutomaticSchedule = async (
  client: PoolClient,
  context: any,
  eventId: string,
  eventConflicts: any[] = [],
  targetMinistryId: string | null = null,
  generation = "repeating_schedule",
  reviewPublication = true,
  fillOpenPositions = true,
): Promise<AutomaticScheduleResult> => {
  const eventResult = await client.query(
    `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event) {
    throw Object.assign(new Error("Event not found"), { status: 404 })
  }

  const ministryGroupSchemaResult = await client.query(
    `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'event_responsibilities'
          AND column_name = 'required_group_id'
      ) AS is_available
    `,
  )
  const hasResponsibilityGroupColumn = Boolean(
    ministryGroupSchemaResult.rows[0]?.is_available,
  )

  const responsibilities = await client.query(
    `
      SELECT
        responsibility.id,
        responsibility.template_responsibility_id,
        responsibility.assignment_mode,
        responsibility.preferred_assignee_user_id,
        responsibility.name,
        responsibility.quantity_needed,
        responsibility.is_required,
        responsibility.is_public_assignment,
        responsibility.required_ministry_level_id,
        ${
          hasResponsibilityGroupColumn
            ? "responsibility.required_group_id"
            : "NULL::UUID"
        } AS required_group_id,
        responsibility.required_qualification,
        responsibility.relative_start_minutes,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        COALESCE((
          SELECT sum(assignment.quantity)
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status NOT IN ('declined', 'cancelled')
        ), 0)::INT AS assigned_quantity
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      LEFT JOIN ministry_levels required_level
        ON required_level.id = responsibility.required_ministry_level_id
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
        AND (
          $2::UUID IS NULL
          OR COALESCE(responsibility.ministry_id, event.ministry_id) = $2
        )
      ORDER BY
        required_level.rank_order DESC NULLS LAST,
        responsibility.sort_order,
        responsibility.id
    `,
    [eventId, targetMinistryId],
  )

  const assignmentIds: string[] = []
  for (const responsibility of fillOpenPositions ? responsibilities.rows : []) {
    if (
      responsibility.is_public_assignment ||
      event.participation_type === "volunteers" ||
      EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode) ||
      responsibility.preferred_assignee_user_id ||
      !responsibility.template_responsibility_id
    ) {
      continue
    }
    const responsibilityMinistry = await client.query(
      `SELECT slug FROM ministries WHERE id = $1`,
      [responsibility.ministry_id],
    )
    const isPriestResponsibility =
      responsibilityMinistry.rows[0]?.slug === "priests"
    let missing = Math.max(
      0,
      Number(responsibility.quantity_needed) -
        Number(responsibility.assigned_quantity),
    )
    while (missing > 0) {
      const candidateResult = await client.query(
        `
          SELECT
            member.id,
            member.first_name,
            member.last_name,
            granted_level.rank_order AS granted_level_rank,
            required_level.rank_order AS required_level_rank,
            membership.serving_preference,
            COALESCE(monthly.ministry_count, 0)::INT AS ministry_monthly_count,
            COALESCE(monthly.overall_count, 0)::INT AS overall_monthly_count,
            history.last_served_at,
            COALESCE(history.same_position_count, 0)::INT AS same_position_count
          FROM ministry_members membership
          JOIN ministry_accounts member ON member.id = membership.user_id
          LEFT JOIN ministry_levels required_level
            ON required_level.id = $7
          LEFT JOIN ministry_levels granted_level
            ON granted_level.id = membership.highest_level_id
          LEFT JOIN LATERAL (
            SELECT
              count(*) FILTER (
                WHERE COALESCE(monthly_responsibility.ministry_id, monthly_event.ministry_id) = $1
              ) AS ministry_count,
              count(*) AS overall_count
            FROM responsibility_assignments monthly_assignment
            JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
            JOIN event_responsibilities monthly_responsibility
              ON monthly_responsibility.id = monthly_assignment.responsibility_id
            WHERE monthly_assignment.user_id = member.id
              AND monthly_assignment.status = ANY($3)
              AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
                = date_trunc('month', $5::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
          ) monthly ON true
          LEFT JOIN LATERAL (
            SELECT
              max(history_event.start_time) AS last_served_at,
              count(*) FILTER (
                WHERE history_responsibility.template_responsibility_id = $9
              ) AS same_position_count
            FROM responsibility_assignments history_assignment
            JOIN events history_event ON history_event.id = history_assignment.event_id
            JOIN event_responsibilities history_responsibility
              ON history_responsibility.id = history_assignment.responsibility_id
            WHERE history_assignment.user_id = member.id
              AND history_assignment.status IN ('assigned', 'confirmed', 'completed')
              AND history_event.start_time < $5
          ) history ON true
          WHERE membership.ministry_id = $1
            AND membership.status = 'active'
            AND membership.serving_preference <> 'cannot_serve'
            AND ($10::UUID IS NULL OR EXISTS (SELECT 1 FROM ministry_group_members group_member WHERE group_member.ministry_member_id = membership.id AND group_member.group_id = $10))
            AND COALESCE(member.is_volunteer_profile, false) = false
            AND (
              required_level.id IS NULL
              OR (
                granted_level.ministry_id = $1
                AND granted_level.rank_order >= required_level.rank_order
              )
            )
            AND (
              membership.monthly_frequency_limit IS NULL
              OR COALESCE(monthly.ministry_count, 0) < membership.monthly_frequency_limit
            )
            AND (
              member.automatic_assignment_monthly_limit IS NULL
              OR COALESCE(monthly.overall_count, 0) < member.automatic_assignment_monthly_limit
            )
            AND NOT EXISTS (
              SELECT 1
              FROM availability_blocks block
              WHERE block.user_id = member.id
                AND block.status = 'active'
                AND (block.ministry_id IS NULL OR block.ministry_id = $1)
                AND block.start_date <= $2::DATE
                AND block.end_date >= $2::DATE
            )
            AND NOT EXISTS (
              SELECT 1
              FROM responsibility_assignments event_assignment
              JOIN event_responsibilities event_assignment_responsibility
                ON event_assignment_responsibility.id = event_assignment.responsibility_id
              WHERE event_assignment.user_id = member.id
                AND event_assignment.event_id = $4
                AND event_assignment.status = ANY($3)
                AND event_assignment_responsibility.assignment_mode = 'standard'
            )
            AND NOT EXISTS (
              SELECT 1
              FROM responsibility_assignments other_assignment
              JOIN events other_event ON other_event.id = other_assignment.event_id
              JOIN event_responsibilities other_responsibility
                ON other_responsibility.id = other_assignment.responsibility_id
              WHERE other_assignment.user_id = member.id
                AND other_assignment.status = ANY($3)
                AND other_event.id <> $4
                AND other_event.status NOT IN ('cancelled', 'archived')
                AND other_event.start_time
                  + COALESCE(other_responsibility.relative_start_minutes, 0)
                    * INTERVAL '1 minute' < $6
                AND other_event.end_time >
                  $5::TIMESTAMPTZ + COALESCE($8::INT, 0) * INTERVAL '1 minute'
            )
          ORDER BY
            CASE
              WHEN required_level.rank_order IS NULL THEN 0
              ELSE granted_level.rank_order - required_level.rank_order
            END,
            CASE membership.serving_preference
              WHEN 'prefer' THEN 0
              WHEN 'sometimes' THEN 1
              WHEN 'if_necessary' THEN 2
              ELSE 3
            END,
            COALESCE(monthly.ministry_count, 0),
            COALESCE(monthly.overall_count, 0),
            history.last_served_at NULLS FIRST,
            history.same_position_count,
            lower(member.last_name),
            lower(member.first_name)
          LIMIT 50
        `,
        [
          responsibility.ministry_id,
          toChapelDateKey(event.start_time),
          ACTIVE_ASSIGNMENT_STATUSES,
          event.id,
          event.start_time,
          event.end_time,
          responsibility.required_ministry_level_id,
          Number(responsibility.relative_start_minutes || 0),
          responsibility.template_responsibility_id,
          responsibility.required_group_id,
        ],
      )
      const availableCandidateIds = new Set(
        await filterAvailableMemberIds(
          client,
          candidateResult.rows.map((item) => item.id),
          responsibility.ministry_id,
          event.start_time,
          event.end_time,
        ),
      )
      const candidateReliability = await loadReliabilitySummaries(
        client,
        [...availableCandidateIds],
        [responsibility.ministry_id],
      )
      const automaticPreferenceRank: Record<string, number> = {
        prefer: 0,
        sometimes: 1,
        if_necessary: 2,
        not_specified: 3,
      }
      const orderedCandidates = candidateResult.rows
        .filter((item) => availableCandidateIds.has(item.id))
        .map((item, originalIndex) => ({
          ...item,
          originalIndex,
          reliability:
            candidateReliability.get(`${responsibility.ministry_id}:${item.id}`) ||
            emptyReliabilitySummary(),
        }))
        .sort((a, b) =>
          (Number(a.granted_level_rank || 0) - Number(a.required_level_rank || 0)) -
            (Number(b.granted_level_rank || 0) - Number(b.required_level_rank || 0)) ||
          (automaticPreferenceRank[a.serving_preference] ?? 3) -
            (automaticPreferenceRank[b.serving_preference] ?? 3) ||
          b.reliability.score - a.reliability.score ||
          b.reliability.recentTrend - a.reliability.recentTrend ||
          Number(a.ministry_monthly_count || 0) - Number(b.ministry_monthly_count || 0) ||
          Number(a.overall_monthly_count || 0) - Number(b.overall_monthly_count || 0) ||
          a.originalIndex - b.originalIndex,
        )
      let candidate = orderedCandidates[0]
      let prioryAllocationId: string | null = null
      if (isPriestResponsibility) {
        candidate = null
        for (const possible of orderedCandidates) {
          const allocation = await checkPrioryAllocation(
            client,
            possible.id,
            new Date(
              new Date(event.start_time).getTime() +
                Number(responsibility.relative_start_minutes || 0) * 60_000,
            ),
            new Date(event.end_time),
          )
          if (allocation.allowed) {
            candidate = possible
            prioryAllocationId = allocation.allocationId || null
            break
          }
        }
      }
      if (!candidate) break

      const assignmentResult = await client.query(
        `
          INSERT INTO responsibility_assignments (
            event_id, responsibility_id, user_id, quantity, status,
            assigned_by, signup_source, notify_email,
            priory_allocation_id, priory_allocation_conflict,
            priory_allocation_checked_at
          )
          VALUES ($1, $2, $3, 1, 'assigned', $4, 'admin_assignment', true,
            $5, false, CASE WHEN $5 IS NULL THEN NULL ELSE now() END)
          RETURNING id
        `,
        [
          event.id,
          responsibility.id,
          candidate.id,
          context.actor.id,
          prioryAllocationId,
        ],
      )
      const assignmentId = assignmentResult.rows[0].id
      assignmentIds.push(assignmentId)
      await writeSchedulingAudit(client, context, {
        action: "responsibility_assignment.auto_assigned",
        entityType: "responsibility_assignment",
        entityId: assignmentId,
        ministryId: responsibility.ministry_id,
        afterData: {
          eventId: event.id,
          responsibilityId: responsibility.id,
          userId: candidate.id,
          status: "assigned",
        },
        metadata: {
          generation,
          responsibilityName: responsibility.name,
          memberName: `${candidate.first_name} ${candidate.last_name}`,
        },
      })
      missing -= 1
    }
  }

  await client.query(
    `
      UPDATE event_responsibilities responsibility
      SET status = CASE
            WHEN responsibility.unlimited_capacity THEN 'open'
            WHEN (
              SELECT COALESCE(sum(assignment.quantity), 0)
              FROM responsibility_assignments assignment
              WHERE assignment.responsibility_id = responsibility.id
                AND assignment.status NOT IN ('declined', 'cancelled')
            ) >= responsibility.quantity_needed THEN 'filled'
            ELSE 'open'
          END,
          updated_at = now()
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
    `,
    [event.id],
  )

  const shortageResult = await client.query(
    `
      SELECT
        responsibility.id AS responsibility_id,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        GREATEST(
          responsibility.quantity_needed - COALESCE(sum(assignment.quantity), 0),
          0
        )::INT AS missing
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      LEFT JOIN responsibility_assignments assignment
        ON assignment.responsibility_id = responsibility.id
       AND assignment.status NOT IN ('declined', 'cancelled')
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
        AND responsibility.is_required = true
        AND responsibility.is_public_assignment = false
        AND responsibility.assignment_mode = 'standard'
        AND event.participation_type <> 'volunteers'
      GROUP BY responsibility.id, responsibility.name, responsibility.ministry_id,
        event.ministry_id, responsibility.quantity_needed
      HAVING COALESCE(sum(assignment.quantity), 0) < responsibility.quantity_needed
      ORDER BY responsibility.name
    `,
    [event.id],
  )
  const shortages = shortageResult.rows.map((row) => ({
    responsibilityId: row.responsibility_id,
    responsibilityName: row.responsibility_name,
    ministryId: row.ministry_id,
    missing: Number(row.missing),
  }))
  const published = reviewPublication
    ? shortages.length === 0 && eventConflicts.length === 0
    : event.status === "published"
  if (reviewPublication) {
    await client.query(
    `
      UPDATE events
      SET status = $2,
          published_at = CASE
            WHEN $2 = 'published' THEN COALESCE(published_at, now())
            ELSE NULL
          END,
          version = version + 1,
          updated_at = now()
      WHERE id = $1
    `,
    [event.id, published ? "published" : "draft"],
  )
    await client.query(
    `
      UPDATE event_ministries
      SET schedule_status = $2,
          published_at = CASE
            WHEN $2 = 'published' THEN COALESCE(published_at, now())
            ELSE published_at
          END,
          updated_at = now()
      WHERE event_id = $1
    `,
    [event.id, published ? "published" : "incomplete"],
  )
    await writeSchedulingAudit(client, context, {
    action: published ? "event.auto_published" : "event.auto_publish_held",
    entityType: "event",
    entityId: event.id,
    ministryId: event.ministry_id,
    afterData: {
      status: published ? "published" : "draft",
      automaticAssignments: assignmentIds.length,
      shortages,
      conflicts: eventConflicts,
    },
    metadata: { generation },
  })
    if (!published) {
      const adminResult = await client.query(
      `
        SELECT DISTINCT administrator.id
        FROM ministry_accounts administrator
        LEFT JOIN ministry_members membership
          ON membership.user_id = administrator.id
         AND membership.status = 'active'
        WHERE administrator.status = 'active'
          AND (
            administrator.global_role IN ('owner', 'super_admin')
            OR (
              membership.level IN ('owner', 'admin')
              AND membership.ministry_id = ANY($1::UUID[])
            )
          )
      `,
      [Array.from(new Set([
        event.ministry_id,
        ...shortages.map((shortage) => shortage.ministryId),
      ])).filter(Boolean)],
    )
      const issueSummary = [
      shortages.length
        ? `${shortages.length} unfilled required position${shortages.length === 1 ? "" : "s"}`
        : null,
      eventConflicts.length
        ? `${eventConflicts.length} overlapping event${eventConflicts.length === 1 ? "" : "s"}`
        : null,
    ].filter(Boolean).join(" and ")
      for (const administrator of adminResult.rows) {
        await client.query(
        `
          INSERT INTO ministry_alerts (
            subject_user_id, recipient_user_id, kind, title, message,
            event_id, ministry_id, dedupe_key, metadata
          )
          VALUES ($1, $1, 'schedule_review', 'Schedule needs review', $2,
            $3, $4, $5, $6::JSONB)
          ON CONFLICT (dedupe_key) DO UPDATE
          SET message = excluded.message,
              event_id = excluded.event_id,
              read_at = NULL,
              delivery_status = 'pending',
              digest_after = now(),
              updated_at = now()
        `,
        [
          administrator.id,
          `${event.title} has ${issueSummary || "an unresolved scheduling issue"}. Open the app to review the affected dates.`,
          event.id,
          event.ministry_id,
          `schedule-review:${administrator.id}:${event.recurrence_group_id || event.id}`,
          JSON.stringify({
            notificationCategory: "changes",
            notificationUrl: `/?event=${event.id}`,
            recurrenceGroupId: event.recurrence_group_id || null,
            shortageCount: shortages.length,
            conflictCount: eventConflicts.length,
          }),
        ],
      )
      }
    }
  } else {
    await writeSchedulingAudit(client, context, {
      action: "event.assignments_auto_filled",
      entityType: "event",
      entityId: event.id,
      ministryId: targetMinistryId || event.ministry_id,
      afterData: {
        status: event.status,
        automaticAssignments: assignmentIds.length,
        shortages,
      },
      metadata: { generation },
    })
  }
  return {
    eventId: event.id,
    published,
    assignmentIds,
    shortages,
    conflicts: eventConflicts,
  }
}

const defaultVolunteerSignupCode = (eventId: string) => `event-${eventId}`

const openDefaultVolunteerSignup = (client: PoolClient, eventId: string) =>
  client.query(
    `UPDATE events
     SET signup_code = $2, signup_open = true
     WHERE id = $1 AND signup_code IS NULL
       AND status = 'published' AND COALESCE(visibility, 'public') = 'public'
       AND participation_type IN ('volunteers', 'both') AND end_time > now()`,
    [eventId, defaultVolunteerSignupCode(eventId)],
  )

const ensureDefaultGeneralVolunteer = async (
  client: PoolClient,
  eventId: string,
) => {
  if ((await client.query("SELECT 1 FROM event_responsibilities WHERE event_id = $1 AND is_public_assignment AND status <> 'cancelled' LIMIT 1", [eventId])).rowCount) return
  const existing = await client.query(
    `
      UPDATE event_responsibilities
      SET is_public_assignment = true,
          unlimited_capacity = CASE
            WHEN is_public_assignment THEN unlimited_capacity
            ELSE true
          END,
          status = CASE WHEN is_public_assignment THEN status ELSE 'open' END,
          updated_at = now()
      WHERE event_id = $1
        AND lower(btrim(name)) = 'general volunteer'
        AND status <> 'cancelled'
      RETURNING id
    `,
    [eventId],
  )
  if (existing.rowCount) return
  await client.query(
    `
      INSERT INTO event_responsibilities (
        event_id, ministry_id, name, description, responsibility_type,
        quantity_needed, approval_required, is_required,
        relative_start_minutes, sort_order, status,
        is_public_assignment, unlimited_capacity
      )
      VALUES (
        $1, NULL, 'General Volunteer',
        'Sign up to help. Your specific task will be assigned by email or during the event.',
        'task', 1, false, true, 0, -100, 'open', true, true
      )
    `,
    [eventId],
  )
}

export const syncAllAvailableMemberAssignments = async (
  client: PoolClient,
  context: any,
  eventId: string,
  queueRegistrationAlert = true,
) => {
  const eventResult = await client.query(
    `SELECT event.id, event.ministry_id, event.title, event.start_time,
      event.end_time, event.status, event.recurrence_group_id, event.confirmation_deadline_at,
      event.source_event_id, ministry.slug AS ministry_slug
     FROM events event
     JOIN ministries ministry ON ministry.id = event.ministry_id
     WHERE event.id = $1 LIMIT 1`,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event || ["cancelled", "archived", "completed"].includes(event.status)) {
    return { added: 0, removed: 0 }
  }
  await syncAttendanceCallRosters(client, event.id)
  const responsibilities = await client.query(
    `
      SELECT id, COALESCE(ministry_id, $2) AS ministry_id,
        assignment_mode, required_ministry_level_id, required_group_id
      FROM event_responsibilities responsibility
      WHERE event_id = $1
        AND assignment_mode = ANY($3)
        AND status <> 'cancelled'
        AND NOT (${isAttendanceCall})
    `,
    [event.id, event.ministry_id, EXPECTED_ATTENDANCE_MODES],
  )
  let added = 0
  let removed = 0
  const newlyRegisteredUserIds = new Set<string>()
  for (const responsibility of responsibilities.rows) {
    const eligible = responsibility.assignment_mode === "source_event_assignees"
      ? await client.query(
        `
        SELECT DISTINCT account.id
        FROM responsibility_assignments source_assignment
        JOIN event_responsibilities source_responsibility
          ON source_responsibility.id = source_assignment.responsibility_id
        JOIN events source_event ON source_event.id = source_assignment.event_id
        JOIN ministry_accounts account ON account.id = source_assignment.user_id
        WHERE source_assignment.event_id = $1
          AND source_assignment.user_id IS NOT NULL
          AND source_assignment.status NOT IN ('declined', 'cancelled', 'replaced')
          AND account.status = 'active'
          AND COALESCE(account.is_volunteer_profile, false) = false
          AND NOT EXISTS (
            SELECT 1 FROM availability_blocks block
            WHERE block.user_id = account.id
              AND block.status = 'active'
              AND (
                block.ministry_id IS NULL
                OR block.ministry_id = COALESCE(
                  source_responsibility.ministry_id,
                  source_event.ministry_id
                )
              )
              AND block.start_date <= $2::DATE
              AND block.end_date >= $2::DATE
          )
          AND NOT EXISTS (
            SELECT 1
            FROM responsibility_assignments other_assignment
            JOIN events other_event ON other_event.id = other_assignment.event_id
            JOIN event_responsibilities other_responsibility
              ON other_responsibility.id = other_assignment.responsibility_id
            WHERE other_assignment.user_id = account.id
              AND other_assignment.status = ANY($3)
              AND other_event.id <> $4
              AND other_event.status NOT IN ('cancelled', 'archived')
              AND other_event.start_time
                + COALESCE(other_responsibility.relative_start_minutes, 0)
                  * INTERVAL '1 minute' < $6
              AND other_event.end_time > $5::TIMESTAMPTZ
          )
        ORDER BY account.id
        `,
        [
          event.source_event_id,
          toChapelDateKey(event.start_time),
          ACTIVE_ASSIGNMENT_STATUSES,
          event.id,
          event.start_time,
          event.end_time,
        ],
      )
      : responsibility.assignment_mode === "all_active_members"
        ? await client.query(
          `
          SELECT account.id
          FROM ministry_accounts account
          WHERE account.status = 'active'
            AND COALESCE(account.is_volunteer_profile, false) = false
            AND EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = account.id
                AND membership.status = 'active'
                AND membership.can_serve = true
                AND membership.serving_preference <> 'cannot_serve'
            )
            AND NOT EXISTS (
              SELECT 1 FROM availability_blocks block
              WHERE block.user_id = account.id
                AND block.status = 'active'
                AND block.start_date <= $1::DATE
                AND block.end_date >= $1::DATE
            )
            AND NOT EXISTS (
              SELECT 1
              FROM responsibility_assignments other_assignment
              JOIN events other_event ON other_event.id = other_assignment.event_id
              JOIN event_responsibilities other_responsibility
                ON other_responsibility.id = other_assignment.responsibility_id
              WHERE other_assignment.user_id = account.id
                AND other_assignment.status = ANY($2)
                AND other_event.id <> $3
                AND other_event.status NOT IN ('cancelled', 'archived')
                AND other_event.start_time
                  + COALESCE(other_responsibility.relative_start_minutes, 0)
                    * INTERVAL '1 minute' < $5
                AND other_event.end_time > $4::TIMESTAMPTZ
            )
          ORDER BY lower(account.last_name), lower(account.first_name), account.id
          `,
          [
            toChapelDateKey(event.start_time),
            ACTIVE_ASSIGNMENT_STATUSES,
            event.id,
            event.start_time,
            event.end_time,
          ],
        )
      : await client.query(
        `
        SELECT account.id
        FROM ministry_members membership
        JOIN ministry_accounts account ON account.id = membership.user_id
        LEFT JOIN ministry_levels required_level
          ON required_level.id = $7
        LEFT JOIN ministry_levels granted_level
          ON granted_level.id = membership.highest_level_id
        WHERE membership.ministry_id = $1
          AND membership.status = 'active'
          AND membership.can_serve = true
          AND membership.serving_preference <> 'cannot_serve'
          AND account.status = 'active'
          AND COALESCE(account.is_volunteer_profile, false) = false
          AND (
            required_level.id IS NULL
            OR (
              granted_level.ministry_id = $1
              AND granted_level.rank_order >= required_level.rank_order
            )
          )
          AND (
            $8::UUID IS NULL
            OR EXISTS (
              SELECT 1
              FROM ministry_group_members group_member
              WHERE group_member.ministry_member_id = membership.id
                AND group_member.group_id = $8
            )
          )
          AND ${inEventAudience("$4")}
          AND NOT EXISTS (
            SELECT 1 FROM availability_blocks block
            WHERE block.user_id = account.id
              AND block.status = 'active'
              AND (block.ministry_id IS NULL OR block.ministry_id = $1)
              AND block.start_date <= $2::DATE
              AND block.end_date >= $2::DATE
          )
          AND NOT EXISTS (
            SELECT 1
            FROM responsibility_assignments other_assignment
            JOIN events other_event ON other_event.id = other_assignment.event_id
            JOIN event_responsibilities other_responsibility
              ON other_responsibility.id = other_assignment.responsibility_id
            WHERE other_assignment.user_id = account.id
              AND other_assignment.status = ANY($3)
              AND other_event.id <> $4
              AND other_event.status NOT IN ('cancelled', 'archived')
              AND other_event.start_time
                + COALESCE(other_responsibility.relative_start_minutes, 0)
                  * INTERVAL '1 minute' < $6
              AND other_event.end_time > $5::TIMESTAMPTZ
          )
        ORDER BY lower(account.last_name), lower(account.first_name), account.id
      `,
      [
        responsibility.ministry_id,
        toChapelDateKey(event.start_time),
        ACTIVE_ASSIGNMENT_STATUSES,
        event.id,
        event.start_time,
        event.end_time,
        responsibility.required_ministry_level_id,
        responsibility.required_group_id,
      ],
      )
    const eligibleIds = await filterAvailableMemberIds(
      client,
      eligible.rows.map((row) => row.id),
      responsibility.ministry_id,
      event.start_time,
      event.end_time,
    )
    const existing = await client.query(
      `
        SELECT id, user_id, status
        FROM responsibility_assignments
        WHERE responsibility_id = $1
          AND user_id IS NOT NULL
        FOR UPDATE
      `,
      [responsibility.id],
    )
    const existingByUser = new Map(existing.rows.map((row) => [row.user_id, row]))
    for (const userId of eligibleIds) {
      const current = existingByUser.get(userId)
      if (current?.status === "declined") continue
      if (current) {
        if (["cancelled", "replaced"].includes(current.status)) {
          await client.query(
            `UPDATE responsibility_assignments SET status = 'assigned', quantity = 1, signup_source = 'admin_assignment', confirmed_at = NULL, updated_at = now() WHERE id = $1`,
            [current.id],
          )
          added += 1
          newlyRegisteredUserIds.add(userId)
        }
        continue
      }
      await client.query(
        `
          INSERT INTO responsibility_assignments (
            event_id, responsibility_id, user_id, quantity, status,
            assigned_by, signup_source, notify_email
          )
          VALUES ($1, $2, $3, 1, 'assigned', $4, 'admin_assignment', true)
        `,
        [event.id, responsibility.id, userId, context.actor.id],
      )
      added += 1
      newlyRegisteredUserIds.add(userId)
    }
    const eligibleSet = new Set(eligibleIds)
    for (const current of existing.rows) {
      if (
        !eligibleSet.has(current.user_id) &&
        !["declined", "cancelled", "replaced", "completed"].includes(current.status)
      ) {
        await client.query(
          `UPDATE responsibility_assignments SET status = 'cancelled', updated_at = now() WHERE id = $1`,
          [current.id],
        )
        removed += 1
      }
    }
  }
  if (added || removed) {
    await writeSchedulingAudit(client, context, {
      action: "event.all_members_synchronized",
      entityType: "event",
      entityId: event.id,
      ministryId: event.ministry_id,
      afterData: { added, removed },
    })
  }
  if (queueRegistrationAlert && newlyRegisteredUserIds.size) {
    const seriesKey = event.recurrence_group_id || event.id
    const recipients = await client.query(
      `SELECT subject.id AS subject_user_id,
          COALESCE(guardian.guardian_user_id, subject.id) AS recipient_user_id
       FROM ministry_accounts subject
       LEFT JOIN managed_profiles guardian
         ON guardian.child_user_id = subject.id
        AND guardian.status IN ('active', 'separation_pending')
       WHERE subject.id = ANY($1::UUID[])`,
      [Array.from(newlyRegisteredUserIds)],
    )
    for (const recipient of recipients.rows) {
      const seriesCountResult = await client.query(
        `SELECT count(DISTINCT assignment.event_id)::INT AS occurrence_count
         FROM responsibility_assignments assignment
         JOIN events series_event ON series_event.id = assignment.event_id
         JOIN event_responsibilities series_responsibility
           ON series_responsibility.id = assignment.responsibility_id
         WHERE assignment.user_id = $1
           AND series_responsibility.assignment_mode = ANY($3)
           AND assignment.status IN ('assigned', 'confirmed')
           AND COALESCE(series_event.recurrence_group_id, series_event.id) = $2::UUID`,
        [recipient.subject_user_id, seriesKey, EXPECTED_ATTENDANCE_MODES],
      )
      const occurrenceCount = Number(
        seriesCountResult.rows[0]?.occurrence_count || 1,
      )
      await client.query(
        `INSERT INTO ministry_alerts (
           subject_user_id, recipient_user_id, kind, title, message,
           event_id, ministry_id, dedupe_key, metadata, digest_after
         )
         VALUES ($1, $2, 'all_members_series_registered', $3, $4, $5, $6, $7,
           $8::JSONB, now())
         ON CONFLICT (dedupe_key) DO UPDATE SET
           message = excluded.message,
           event_id = excluded.event_id,
           metadata = excluded.metadata,
           updated_at = now()`,
        [
          recipient.subject_user_id,
          recipient.recipient_user_id,
          `Expected attendance: ${event.title}`,
          !event.confirmation_deadline_at
            ? "Attendance is expected when available. No RSVP needed. Update your availability if your plans change."
            : event.recurrence_group_id
            ? `You are expected at ${occurrenceCount} currently available occurrences in this series. Use Can’t attend on any date you cannot make.`
            : "You are expected at this event. Use Can’t attend if you cannot make it.",
          event.id,
          event.ministry_id,
          `all-members-series:${seriesKey}:${recipient.subject_user_id}:${recipient.recipient_user_id}`,
          JSON.stringify({
            notificationCategory: "schedule_changes",
            notificationUrl: `/${event.ministry_slug}?event=${event.id}`,
            privacySafeMessage: "You were added to a ministry event series.",
            recurrenceGroupId: event.recurrence_group_id,
          }),
        ],
      )
    }
  }
  return { added, removed }
}

export const syncFutureAllMemberAssignmentsForMinistry = async (
  client: PoolClient,
  context: any,
  ministryId: string,
) => {
  const events = await client.query(
    `
      SELECT DISTINCT event.id
      FROM events event
      JOIN event_responsibilities responsibility ON responsibility.event_id = event.id
      WHERE responsibility.assignment_mode = ANY($2)
        AND responsibility.status <> 'cancelled'
        AND event.status = 'published'
        AND event.end_time >= now()
        AND (
          responsibility.assignment_mode = 'all_active_members'
          OR
          COALESCE(responsibility.ministry_id, event.ministry_id) = $1
          OR (
            responsibility.assignment_mode = 'source_event_assignees'
            AND EXISTS (
              SELECT 1
              FROM responsibility_assignments source_assignment
              JOIN event_responsibilities source_responsibility
                ON source_responsibility.id = source_assignment.responsibility_id
              JOIN events source_event ON source_event.id = source_assignment.event_id
              WHERE source_assignment.event_id = event.source_event_id
                AND source_assignment.status NOT IN ('declined', 'cancelled', 'replaced')
                AND COALESCE(
                  source_responsibility.ministry_id,
                  source_event.ministry_id
                ) = $1
            )
          )
        )
      ORDER BY event.id
    `,
    [ministryId, EXPECTED_ATTENDANCE_MODES],
  )
  for (const event of events.rows) {
    await syncAllAvailableMemberAssignments(client, context, event.id)
  }
}

const alertLeadersForUnfilledFixedPosition = async (
  client: PoolClient,
  eventId: string,
  responsibilityId: string,
) => {
  const result = await client.query(
    `
      SELECT event.title, event.recurrence_group_id,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        ministry.slug AS ministry_slug
      FROM events event
      JOIN event_responsibilities responsibility
        ON responsibility.event_id = event.id
      JOIN ministries ministry
        ON ministry.id = COALESCE(responsibility.ministry_id, event.ministry_id)
      WHERE event.id = $1 AND responsibility.id = $2
      LIMIT 1
    `,
    [eventId, responsibilityId],
  )
  const item = result.rows[0]
  if (!item) return
  const leaders = await client.query(
    `
      SELECT DISTINCT account.id
      FROM ministry_accounts account
      LEFT JOIN ministry_members membership
        ON membership.user_id = account.id
       AND membership.ministry_id = $1
       AND membership.status = 'active'
      WHERE account.status = 'active'
        AND (
          account.global_role IN ('owner', 'super_admin')
          OR membership.level IN ('owner', 'admin')
        )
    `,
    [item.ministry_id],
  )
  for (const leader of leaders.rows) {
    await client.query(
      `
        INSERT INTO ministry_alerts (
          subject_user_id, recipient_user_id, kind, title, message,
          event_id, ministry_id, dedupe_key, metadata
        )
        VALUES ($1, $1, 'schedule_review', 'Assigned position needs attention',
          $2, $3, $4, $5, $6::JSONB)
        ON CONFLICT (dedupe_key) DO UPDATE SET
          message = excluded.message,
          read_at = NULL,
          delivery_status = 'pending',
          digest_after = now(),
          updated_at = now()
      `,
      [
        leader.id,
        `${item.responsibility_name} is unfilled for ${item.title} because the selected member is unavailable.`,
        eventId,
        item.ministry_id,
        `fixed-position-unfilled:${leader.id}:${item.recurrence_group_id || eventId}:${responsibilityId}`,
        JSON.stringify({
          notificationCategory: "schedule_changes",
          notificationUrl: `/${item.ministry_slug}?event=${eventId}`,
          responsibilityId,
        }),
      ],
    )
  }
}

function isPublicTask(row: any, participation: string, visibility: string) {
  if (typeof row.is_public_assignment === "boolean") return row.is_public_assignment
  return visibility === "public" && row.assignment_mode === "standard" &&
    (participation === "volunteers" || (participation === "both" &&
      (row.volunteer_options?.open || row.volunteer_options?.minutes || row.volunteer_options?.unit)))
}

const createEventFromStructure = async (
  client: PoolClient,
  context: any,
  {
    structure,
    title,
    description,
    location,
    notes,
    start,
    end,
    status,
    recurrenceGroupId,
    recurrenceRule,
    recurrenceAnchorAt = null,
    recurrenceParentGroupId = null,
    participationType,
    visibility = "public",
    confirmationDeadline = null,
    sourceEventId = null,
    conflictOverride = false,
    conflictOverrideReason = null,
    contributionsEnabled = false,
    roomIds = [],
  }: any,
) => {
  const resolvedParticipationType = PARTICIPATION_TYPES.has(participationType)
    ? participationType
    : structure.template.participation_type || "members"
  const eventResult = await client.query(
    `
      INSERT INTO events (
        ministry_id,
        template_id,
        template_version,
        title,
        description,
        location,
        start_time,
        end_time,
        participation_type,
        visibility,
        status,
        published_at,
        confirmation_deadline_at,
        version,
        source_event_id,
        recurrence_group_id,
        recurrence_rule,
        recurrence_anchor_at,
        recurrence_parent_group_id,
        conflict_override,
        conflict_override_reason,
        conflict_override_by,
        conflict_override_at,
        created_by
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, CASE WHEN $11 = 'published' THEN now() ELSE NULL END,
        $12, 1, $13, $14, $15::JSONB, $16, $17,
        $18, $19,
        CASE WHEN $18 THEN $20 ELSE NULL END,
        CASE WHEN $18 THEN now() ELSE NULL END,
        $20
      )
      RETURNING id
    `,
    [
      structure.template.ministry_id,
      structure.template.id,
      structure.template.version,
      title,
      description || null,
      location || null,
      start,
      end,
      resolvedParticipationType,
      visibility,
      status,
      confirmationDeadline,
      sourceEventId,
      recurrenceGroupId,
      recurrenceRule ? JSON.stringify(recurrenceRule) : null,
      recurrenceAnchorAt,
      recurrenceParentGroupId,
      Boolean(conflictOverride),
      conflictOverrideReason || null,
      context.user.id,
    ],
  )
  const eventId = eventResult.rows[0].id
  if (contributionsEnabled) await client.query("UPDATE events SET contributions_enabled = true WHERE id = $1", [eventId])
  if (visibility !== "private" && notes) await saveEventNotes(client, eventId, notes)
  await replaceEventRooms(client, eventId, roomIds, context.actor.id)

  for (const block of structure.blocks) {
    const eventBlockResult = await client.query(
      `
        INSERT INTO event_ministries (
          event_id,
          ministry_id,
          template_ministry_id,
          is_required,
          schedule_status,
          instructions
        )
        VALUES ($1, $2, $3, $4, 'generated', $5)
        RETURNING id
      `,
      [
        eventId,
        block.ministry_id,
        block.id,
        block.is_required !== false,
        block.instructions || null,
      ],
    )
    for (const groupId of block.group_ids || []) {
      await client.query(`INSERT INTO event_ministry_groups (event_ministry_id, group_id) VALUES ($1, $2)`, [eventBlockResult.rows[0].id, groupId])
    }
  }

  for (const responsibility of expandShifts(structure.responsibilities)) {
    await client.query(
      `
        INSERT INTO event_responsibilities (
          event_id,
          ministry_id,
          template_responsibility_id,
          name,
          description,
          responsibility_type,
          quantity_needed,
          approval_required,
          substitution_allowed,
          assignment_mode,
          preferred_assignee_user_id,
          is_required,
          required_ministry_level_id,
          required_group_id,
          relative_start_minutes,
          instructions,
          sort_order,
          status,
          is_public_assignment,
          unlimited_capacity, volunteer_options
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'open', $18, $19, $20
        )
      `,
      [
        eventId,
        responsibility.ministry_id,
        responsibility.id,
        responsibility.name,
        responsibility.description || null,
        responsibility.responsibility_type || "position",
        Number(responsibility.quantity_needed) || 1,
        Boolean(responsibility.approval_required),
        responsibility.substitution_allowed !== false,
        responsibility.assignment_mode || "standard",
        responsibility.preferred_assignee_user_id || null,
        responsibility.is_required !== false,
        responsibility.required_ministry_level_id || null,
        responsibility.required_group_id || null,
        Number(responsibility.relative_start_minutes) || 0,
        responsibility.instructions || null,
        Number(responsibility.sort_order) || 0,
        isPublicTask(responsibility, resolvedParticipationType, visibility),
        Boolean(responsibility.unlimited_capacity),
        JSON.stringify(responsibility.volunteer_options || {}),
      ],
    )
  }

  if (["volunteers", "both"].includes(resolvedParticipationType)) {
    await ensureDefaultGeneralVolunteer(client, eventId)
    await openDefaultVolunteerSignup(client, eventId)
  }

  await writeSchedulingAudit(client, context, {
    action: "event.created",
    entityType: "event",
    entityId: eventId,
    ministryId: structure.template.ministry_id,
    afterData: {
      templateId: structure.template.id,
      templateVersion:
        structure.template.version == null
          ? null
          : Number(structure.template.version),
      title,
      startTime: start,
      endTime: end,
      status,
      participatingMinistries: structure.blocks.map(
        (block: any) => block.ministry_id,
      ),
      generatedResponsibilities: structure.responsibilities.length,
      conflictOverride: Boolean(conflictOverride),
      conflictOverrideReason: conflictOverrideReason || null,
      roomIds,
    },
  })
  return eventId
}

const loadEventList = async (
  client: PoolClient,
  context: any,
  ministryId: string,
) => {
  const access = await requireMinistryAccess(
    client,
    context.user,
    ministryId,
    false,
  )
  const result = await client.query(
    `
      SELECT DISTINCT
        event.id,
        event.ministry_id AS coordinator_ministry_id,
        COALESCE(coordinator.name, 'Volunteer Event') AS coordinator_ministry_name,
        event.template_id,
        template.name AS template_name,
        event.template_version,
        event.title,
        event.description,
        (SELECT notes FROM event_public_notes WHERE event_id = event.id) AS public_notes,
        event.location,
        event.start_time,
        event.end_time,
        event.confirmation_deadline_at,
        event.published_at,
        event.participation_type,
        event.visibility,
        event.signup_code,
        event.signup_open, event.contributions_enabled,
        event.status,
        event.version,
        event.recurrence_group_id,
        event.recurrence_rule,
        event.recurrence_anchor_at,
        event.recurrence_parent_group_id,
        event.conflict_override,
        event.conflict_override_reason,
        event.updated_at,
        (
          SELECT count(*)
          FROM event_responsibilities responsibility
          WHERE responsibility.event_id = event.id
            AND responsibility.status <> 'cancelled'
        ) AS responsibility_count
      FROM events event
      LEFT JOIN ministries coordinator ON coordinator.id = event.ministry_id
      LEFT JOIN templates template ON template.id = event.template_id
      LEFT JOIN event_ministries event_ministry
        ON event_ministry.event_id = event.id
      WHERE (
          event.ministry_id = $1
          OR event_ministry.ministry_id = $1
        )
        AND (
          $2 = true
          OR event.status IN ('published', 'cancelled', 'completed')
        )
        AND ($2 = false OR event.status <> 'archived')
        AND (
          $2 = true
          OR EXISTS (SELECT 1 FROM responsibility_assignments assignment WHERE assignment.event_id = event.id AND assignment.user_id = $3 AND assignment.status NOT IN ('declined', 'cancelled'))
          OR NOT EXISTS (
            SELECT 1 FROM event_ministries scoped_block
            JOIN event_ministry_groups scoped ON scoped.event_ministry_id = scoped_block.id
            WHERE scoped_block.event_id = event.id AND scoped_block.ministry_id = $1
          )
          OR EXISTS (
            SELECT 1 FROM event_ministries scoped_block
            JOIN event_ministry_groups scoped ON scoped.event_ministry_id = scoped_block.id
            JOIN ministry_members membership ON membership.ministry_id = scoped_block.ministry_id AND membership.user_id = $3 AND membership.status = 'active'
            JOIN ministry_group_members group_member ON group_member.ministry_member_id = membership.id AND group_member.group_id = scoped.group_id
            WHERE scoped_block.event_id = event.id AND scoped_block.ministry_id = $1
          )
        )
      ORDER BY event.start_time
    `,
    [ministryId, access.canManage, context.user.id],
  )
  const eventIds = result.rows.map((event) => event.id)
  const roomResult = eventIds.length
    ? await client.query(
        `
          SELECT reservation.event_id, room.id, room.name
          FROM event_room_reservations reservation
          JOIN chapel_rooms room ON room.id = reservation.room_id
          WHERE reservation.event_id = ANY($1::UUID[])
          ORDER BY room.sort_order, lower(room.name)
        `,
        [eventIds],
      )
    : { rows: [] }
  const roomsByEvent = new Map<string, any[]>()
  for (const room of roomResult.rows) {
    const rooms = roomsByEvent.get(room.event_id) || []
    rooms.push({ id: room.id, name: room.name })
    roomsByEvent.set(room.event_id, rooms)
  }
  return Promise.all(result.rows.map(async (event) => {
    const privacy = await getPriestPrivacyAccess(client, context.user, event)
    if (!privacy.canSeeEvent) return null
    return {
      ...event,
      public_notes: event.visibility === "private" ? null : event.public_notes,
      description:
        event.visibility === "private" && !privacy.canSeeProtectedDetails
          ? null
          : event.description,
      location:
        event.visibility === "private" && !privacy.canSeeProtectedDetails
          ? null
          : event.location,
      canSeeProtectedDetails: privacy.canSeeProtectedDetails,
      template_version: Number(event.template_version || 0) || null,
      version: Number(event.version),
      responsibility_count: Number(event.responsibility_count),
      rooms:
        event.visibility === "private" && !privacy.canSeeProtectedDetails
          ? []
          : roomsByEvent.get(event.id) || [],
      room_ids:
        event.visibility === "private" && !privacy.canSeeProtectedDetails
          ? []
          : (roomsByEvent.get(event.id) || []).map((room) => room.id),
    }
  })).then((events) => events.filter(Boolean))
}

const loadEventDetails = async (
  client: PoolClient,
  context: any,
  eventId: string,
) => {
  const eventResult = await client.query(
    `
      SELECT
        event.*,
        (SELECT notes FROM event_public_notes WHERE event_id = event.id) AS public_notes,
        COALESCE(coordinator.name, 'Volunteer Event') AS coordinator_ministry_name,
        template.name AS template_name
      FROM events event
      LEFT JOIN ministries coordinator ON coordinator.id = event.ministry_id
      LEFT JOIN templates template ON template.id = event.template_id
      WHERE event.id = $1
      LIMIT 1
    `,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event) throw Object.assign(new Error("Event not found"), { status: 404 })
  const privacyAccess = await getPriestPrivacyAccess(client, context.user, event)
  if (!privacyAccess.canSeeEvent) {
    throw Object.assign(new Error("You do not have access to this private event"), {
      status: 403,
    })
  }
  if (event.visibility === "private" && !privacyAccess.canSeeProtectedDetails) {
    event.description = null
    event.location = null
  }

  const ministryGroupSchemaResult = await client.query(
    `
      SELECT
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'event_responsibilities'
            AND column_name = 'required_group_id'
        )
        AND to_regclass(current_schema() || '.event_ministry_groups') IS NOT NULL
        AND to_regclass(current_schema() || '.ministry_group_members') IS NOT NULL
          AS is_available
    `,
  )
  const hasMinistryGroupSchema = Boolean(
    ministryGroupSchemaResult.rows[0]?.is_available,
  )

  const participantResult = await client.query(
    hasMinistryGroupSchema
      ? `
      SELECT
        event_ministry.ministry_id,
        ministry.name AS ministry_name,
        event_ministry.is_required,
        event_ministry.schedule_status,
        event_ministry.instructions,
        event_ministry.reviewed_at,
        event_ministry.published_at,
        ARRAY(SELECT scoped.group_id FROM event_ministry_groups scoped WHERE scoped.event_ministry_id = event_ministry.id) AS group_ids,
        EXISTS (
          SELECT 1 FROM ministry_members membership
          JOIN ministry_group_members group_member ON group_member.ministry_member_id = membership.id
          JOIN event_ministry_groups scoped ON scoped.group_id = group_member.group_id
          WHERE membership.user_id = $2 AND membership.status = 'active'
            AND membership.ministry_id = event_ministry.ministry_id
            AND scoped.event_ministry_id = event_ministry.id
        ) AS belongs_to_scoped_group
      FROM event_ministries event_ministry
      JOIN ministries ministry ON ministry.id = event_ministry.ministry_id
      WHERE event_ministry.event_id = $1
      ORDER BY lower(ministry.name)
    `
      : `
      SELECT
        event_ministry.ministry_id,
        ministry.name AS ministry_name,
        event_ministry.is_required,
        event_ministry.schedule_status,
        event_ministry.instructions,
        event_ministry.reviewed_at,
        event_ministry.published_at,
        ARRAY[]::UUID[] AS group_ids,
        true AS belongs_to_scoped_group
      FROM event_ministries event_ministry
      JOIN ministries ministry ON ministry.id = event_ministry.ministry_id
      WHERE event_ministry.event_id = $1
      ORDER BY lower(ministry.name)
    `,
    hasMinistryGroupSchema
      ? [eventId, context.user.id]
      : [eventId],
  )
  const rawAccessChecks = await Promise.all(
    participantResult.rows.map((participant) =>
      getMinistryAccess(client, context.user, participant.ministry_id),
    ),
  )
  const accessChecks = rawAccessChecks.map((access, index) => {
    const participant = participantResult.rows[index]
    const restricted = Array.isArray(participant.group_ids) && participant.group_ids.length > 0
    return restricted && !participant.belongs_to_scoped_group && !access.canManage
      ? { ...access, canView: false }
      : access
  })
  const coordinatorAccess = event.ministry_id
    ? await getMinistryAccess(client, context.user, event.ministry_id)
    : { canView: false, canManage: false }
  const eventParticipantResult = await client.query(
    `
      SELECT EXISTS (
        SELECT 1
        FROM responsibility_assignments assignment
        WHERE assignment.event_id = $1
          AND assignment.user_id = $2
          AND assignment.status NOT IN ('declined', 'cancelled')
      ) AS is_participant
    `,
    [eventId, context.user.id],
  )
  const isEventParticipant = Boolean(
    eventParticipantResult.rows[0]?.is_participant,
  )
  const isPublicEvent = event.ministry_id === null
  const canViewAny =
    isEventParticipant ||
    coordinatorAccess.canView ||
    accessChecks.some((access) => access.canView)
  const canManageAny = accessChecks.some((access) => access.canManage)
  const canManageEvent = isPublicEvent
    ? ["owner", "super_admin"].includes(context.user.global_role)
    : coordinatorAccess.canManage
  const canForceRsvpReminder = canManageEvent && event.status === "published" &&
    new Date(event.start_time).getTime() > Date.now()
  const rsvpReminderQueuedToday = canForceRsvpReminder && Boolean((await client.query(
    `SELECT 1 FROM event_rsvp_reminder_runs WHERE event_id = $1 AND reminder_date = ${RSVP_REMINDER_DAY}`,
    [event.id],
  )).rowCount)
  const canManageAllResponsibilities = ["owner", "super_admin"].includes(
    context.user.global_role,
  )
  const publicView = !canViewAny && !canManageEvent
  if (
    publicView &&
    !["published", "cancelled", "completed"].includes(event.status)
  ) {
    throw Object.assign(new Error("You do not have access to this event"), {
      status: 403,
    })
  }
  if (
    !canManageEvent &&
    !canManageAny &&
    !["published", "cancelled", "completed"].includes(event.status)
  ) {
    throw Object.assign(new Error("This event is not published"), {
      status: 403,
    })
  }

  const responsibilityResult = await client.query(
    hasMinistryGroupSchema
      ? `
      SELECT
        responsibility.id,
        responsibility.ministry_id,
        responsibility.template_responsibility_id,
        ministry.name AS ministry_name,
        responsibility.name,
        responsibility.description,
        responsibility.responsibility_type,
        responsibility.quantity_needed,
        responsibility.is_public_assignment,
        responsibility.unlimited_capacity,
        responsibility.approval_required,
        responsibility.substitution_allowed,
        responsibility.assignment_mode,
        responsibility.preferred_assignee_user_id,
        responsibility.is_required,
        responsibility.required_ministry_level_id,
        required_level.name AS required_level_name,
        required_level.rank_order AS required_level_rank,
        responsibility.required_group_id,
        required_group.name AS required_group_name,
        responsibility.required_qualification,
        responsibility.relative_start_minutes, responsibility.volunteer_options,
        responsibility.instructions,
        responsibility.status,
        responsibility.sort_order,
        (
          SELECT coalesce(sum(assignment.quantity), 0)
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status IN (
              'interested', 'pending', 'assigned', 'confirmed',
              'change_requested', 'completed'
            )
        ) AS assigned_quantity
      FROM event_responsibilities responsibility
      LEFT JOIN ministries ministry ON ministry.id = responsibility.ministry_id
      LEFT JOIN ministry_levels required_level
        ON required_level.id = responsibility.required_ministry_level_id
      LEFT JOIN ministry_groups required_group
        ON required_group.id = responsibility.required_group_id
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
      ORDER BY lower(ministry.name), responsibility.sort_order, lower(responsibility.name)
    `
      : `
      SELECT
        responsibility.id,
        responsibility.ministry_id,
        responsibility.template_responsibility_id,
        ministry.name AS ministry_name,
        responsibility.name,
        responsibility.description,
        responsibility.responsibility_type,
        responsibility.quantity_needed,
        responsibility.is_public_assignment,
        responsibility.unlimited_capacity,
        responsibility.approval_required,
        responsibility.substitution_allowed,
        responsibility.assignment_mode,
        responsibility.preferred_assignee_user_id,
        responsibility.is_required,
        responsibility.required_ministry_level_id,
        required_level.name AS required_level_name,
        required_level.rank_order AS required_level_rank,
        NULL::UUID AS required_group_id,
        NULL::STRING AS required_group_name,
        responsibility.required_qualification,
        responsibility.relative_start_minutes, responsibility.volunteer_options,
        responsibility.instructions,
        responsibility.status,
        responsibility.sort_order,
        (
          SELECT coalesce(sum(assignment.quantity), 0)
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status IN (
              'interested', 'pending', 'assigned', 'confirmed',
              'change_requested', 'completed'
            )
        ) AS assigned_quantity
      FROM event_responsibilities responsibility
      LEFT JOIN ministries ministry ON ministry.id = responsibility.ministry_id
      LEFT JOIN ministry_levels required_level
        ON required_level.id = responsibility.required_ministry_level_id
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
      ORDER BY lower(ministry.name), responsibility.sort_order, lower(responsibility.name)
    `,
    [eventId],
  )
  const responsibilityMinistryIds = Array.from(new Set(
    responsibilityResult.rows
      .map((responsibility) =>
        responsibility.is_public_assignment
          ? null
          : responsibility.ministry_id || event.ministry_id,
      )
      .filter(Boolean),
  ))
  const responsibilityAccessChecks = await Promise.all(
    responsibilityMinistryIds.map((ministryId) =>
      getMinistryAccess(client, context.user, ministryId),
    ),
  )
  const responsibilityAccessByMinistry = new Map(
    responsibilityMinistryIds.map((ministryId, index) => [
      ministryId,
      responsibilityAccessChecks[index],
    ]),
  )
  const visibleResponsibilities = responsibilityResult.rows.filter(
    (responsibility) => {
      const ministryId = responsibility.is_public_assignment
        ? null
        : responsibility.ministry_id || event.ministry_id
      return canManageEvent || isEventParticipant || !ministryId || responsibilityAccessByMinistry.get(ministryId)?.canView
    },
  )
  const manageableMinistryIds = participantResult.rows
        .filter((_, index) => accessChecks[index].canManage)
        .map((participant) => participant.ministry_id)
  if (
    canManageEvent &&
    event.ministry_id &&
    !manageableMinistryIds.includes(event.ministry_id)
  ) {
    manageableMinistryIds.push(event.ministry_id)
  }
  if (canManageAllResponsibilities) {
    for (const ministryId of responsibilityMinistryIds) {
      if (!manageableMinistryIds.includes(ministryId)) {
        manageableMinistryIds.push(ministryId)
      }
    }
  }

  const assignmentResult = await client.query(
        `
          SELECT
            assignment.id,
            assignment.responsibility_id,
            assignment.user_id,
            assignment.status,
            assignment.quantity, assignment.contribution,
            assignment.confirmed_at,
            assignment.confirmation_overdue_at,
            assignment.service_outcome,
            assignment.outcome_recorded_at,
            assignment.outcome_note,
            assignment.volunteer_name,
            assignment.volunteer_email,
            assignment.volunteer_phone,
            assignment.signup_source,
            assignment.replaces_assignment_id,
            assignment.created_at,
            COALESCE(member.first_name, assignment.volunteer_name) AS first_name,
            member.last_name,
            COALESCE(member.is_volunteer_profile, false) AS is_volunteer_profile
          FROM responsibility_assignments assignment
          JOIN event_responsibilities assigned_responsibility
            ON assigned_responsibility.id = assignment.responsibility_id
          LEFT JOIN ministry_accounts member ON member.id = assignment.user_id
          WHERE assignment.event_id = $1
            AND assignment.status NOT IN ('cancelled', 'replaced')
          ORDER BY lower(COALESCE(member.last_name, '')), lower(COALESCE(member.first_name, assignment.volunteer_name))
        `,
        [eventId],
      )
  const substitutionState = await loadEventSubstitutionState(
    client,
    context,
    eventId,
  )
  const candidateResult = manageableMinistryIds.length
    ? await client.query(
        hasMinistryGroupSchema
          ? `
          SELECT
            responsibility.id AS responsibility_id,
            COALESCE(responsibility.ministry_id, $2) AS ministry_id,
            member.id AS user_id,
            member.first_name,
            member.last_name,
            granted_level.name AS highest_level_name,
            granted_level.rank_order AS highest_level_rank,
            membership.serving_preference,
            membership.monthly_frequency_limit,
            member.automatic_assignment_monthly_limit,
            (
              SELECT count(*)
              FROM responsibility_assignments monthly_assignment
              JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
              JOIN event_responsibilities monthly_responsibility
                ON monthly_responsibility.id = monthly_assignment.responsibility_id
              WHERE monthly_assignment.user_id = member.id
                AND monthly_assignment.status = ANY($4)
                AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
                  = date_trunc('month', $5::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
                AND COALESCE(monthly_responsibility.ministry_id, monthly_event.ministry_id)
                  = COALESCE(responsibility.ministry_id, $2)
            )::INT AS ministry_monthly_count,
            (
              SELECT count(*)
              FROM responsibility_assignments monthly_assignment
              JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
              WHERE monthly_assignment.user_id = member.id
                AND monthly_assignment.status = ANY($4)
                AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
                  = date_trunc('month', $5::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
            )::INT AS overall_monthly_count
          FROM event_responsibilities responsibility
          JOIN ministry_members membership
            ON membership.ministry_id =
              COALESCE(responsibility.ministry_id, $2)
           AND membership.status = 'active'
           AND membership.serving_preference <> 'cannot_serve'
           AND (
             responsibility.required_group_id IS NULL
             OR EXISTS (SELECT 1 FROM ministry_group_members group_member WHERE group_member.ministry_member_id = membership.id AND group_member.group_id = responsibility.required_group_id)
           )
          JOIN ministry_accounts member ON member.id = membership.user_id
          LEFT JOIN ministry_levels required_level
            ON required_level.id =
              responsibility.required_ministry_level_id
          LEFT JOIN ministry_levels granted_level
            ON granted_level.id = membership.highest_level_id
          WHERE responsibility.event_id = $1
            AND responsibility.status <> 'cancelled'
            AND COALESCE(member.is_volunteer_profile, false) = false
            AND COALESCE(responsibility.ministry_id, $2)
              = ANY($3::UUID[])
            AND (
              required_level.id IS NULL
              OR (
                granted_level.ministry_id =
                  COALESCE(responsibility.ministry_id, $2)
                AND granted_level.rank_order >= required_level.rank_order
              )
            )
          ORDER BY
            responsibility.id,
            CASE membership.serving_preference
              WHEN 'prefer' THEN 0
              WHEN 'sometimes' THEN 1
              WHEN 'if_necessary' THEN 2
              ELSE 3
            END,
            granted_level.rank_order DESC NULLS LAST,
            ministry_monthly_count,
            overall_monthly_count,
            lower(member.last_name),
            lower(member.first_name)
        `
          : `
          SELECT
            responsibility.id AS responsibility_id,
            COALESCE(responsibility.ministry_id, $2) AS ministry_id,
            member.id AS user_id,
            member.first_name,
            member.last_name,
            granted_level.name AS highest_level_name,
            granted_level.rank_order AS highest_level_rank,
            membership.serving_preference,
            membership.monthly_frequency_limit,
            member.automatic_assignment_monthly_limit,
            (
              SELECT count(*)
              FROM responsibility_assignments monthly_assignment
              JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
              JOIN event_responsibilities monthly_responsibility
                ON monthly_responsibility.id = monthly_assignment.responsibility_id
              WHERE monthly_assignment.user_id = member.id
                AND monthly_assignment.status = ANY($4)
                AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
                  = date_trunc('month', $5::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
                AND COALESCE(monthly_responsibility.ministry_id, monthly_event.ministry_id)
                  = COALESCE(responsibility.ministry_id, $2)
            )::INT AS ministry_monthly_count,
            (
              SELECT count(*)
              FROM responsibility_assignments monthly_assignment
              JOIN events monthly_event ON monthly_event.id = monthly_assignment.event_id
              WHERE monthly_assignment.user_id = member.id
                AND monthly_assignment.status = ANY($4)
                AND date_trunc('month', monthly_event.start_time AT TIME ZONE 'America/New_York')
                  = date_trunc('month', $5::TIMESTAMPTZ AT TIME ZONE 'America/New_York')
            )::INT AS overall_monthly_count
          FROM event_responsibilities responsibility
          JOIN ministry_members membership
            ON membership.ministry_id = COALESCE(responsibility.ministry_id, $2)
           AND membership.status = 'active'
           AND membership.serving_preference <> 'cannot_serve'
          JOIN ministry_accounts member ON member.id = membership.user_id
          LEFT JOIN ministry_levels required_level
            ON required_level.id = responsibility.required_ministry_level_id
          LEFT JOIN ministry_levels granted_level
            ON granted_level.id = membership.highest_level_id
          WHERE responsibility.event_id = $1
            AND responsibility.status <> 'cancelled'
            AND COALESCE(member.is_volunteer_profile, false) = false
            AND COALESCE(responsibility.ministry_id, $2) = ANY($3::UUID[])
            AND (
              required_level.id IS NULL
              OR (
                granted_level.ministry_id = COALESCE(responsibility.ministry_id, $2)
                AND granted_level.rank_order >= required_level.rank_order
              )
            )
          ORDER BY
            responsibility.id,
            CASE membership.serving_preference
              WHEN 'prefer' THEN 0
              WHEN 'sometimes' THEN 1
              WHEN 'if_necessary' THEN 2
              ELSE 3
            END,
            granted_level.rank_order DESC NULLS LAST,
            ministry_monthly_count,
            overall_monthly_count,
            lower(member.last_name),
            lower(member.first_name)
        `,
        [
          eventId,
          event.ministry_id,
          manageableMinistryIds,
          ACTIVE_ASSIGNMENT_STATUSES,
          event.start_time,
        ],
      )
    : { rows: [] }

  const [rosterDuties, signupMemberships] = await Promise.all([
    loadAssignedDuties(
      client,
      [...new Set<string>([
        context.user.id,
        ...assignmentResult.rows.map((assignment) => assignment.user_id).filter(Boolean),
      ])],
      new Date(event.start_time).getTime() - 2 * 60 * 60_000,
      new Date(event.end_time).getTime(),
      ACTIVE_ASSIGNMENT_STATUSES,
    ),
    event.status === "published" && event.visibility !== "private" &&
      event.participation_type !== "volunteers" && responsibilityResult.rows.some(isMemberSignupPosition)
      ? client.query(
          `SELECT membership.ministry_id, level.rank_order,
             ${hasMinistryGroupSchema ? `ARRAY(
               SELECT group_member.group_id FROM ministry_group_members group_member
               WHERE group_member.ministry_member_id = membership.id
             )` : "ARRAY[]::UUID[]"} AS group_ids
           FROM ministry_members membership
           JOIN ministry_accounts account ON account.id = membership.user_id
           JOIN ministries ministry ON ministry.id = membership.ministry_id AND ministry.status = 'active'
           LEFT JOIN ministry_levels level ON level.id = membership.highest_level_id
           WHERE membership.user_id = $1 AND membership.status = 'active'
             AND membership.serving_preference <> 'cannot_serve'
             AND COALESCE(account.is_volunteer_profile, false) = false
             AND membership.ministry_id = ANY($2::UUID[])`,
          [context.user.id, [...new Set(responsibilityResult.rows
            .filter(isMemberSignupPosition)
            .map((responsibility) => responsibility.ministry_id || event.ministry_id)
            .filter(Boolean))]],
        )
      : Promise.resolve({ rows: [] }),
  ])
  const signupMinistries = new Map(await Promise.all(signupMemberships.rows.map(async (membership) => [
    membership.ministry_id,
    { ...membership, availability: await loadAvailabilityConfiguration(client, context.user.id, membership.ministry_id) },
  ] as const)))
  const assignmentsByResponsibility = new Map<string, any[]>()
  const responsibilityById = new Map(
    responsibilityResult.rows.map((responsibility) => [
      responsibility.id,
      responsibility,
    ]),
  )
  for (const assignment of assignmentResult.rows) {
    const responsibility = responsibilityById.get(
      assignment.responsibility_id,
    )
    const responsibilityMinistryId =
      responsibility?.is_public_assignment
        ? null
        : responsibility?.ministry_id || event.ministry_id
    const canManageAssignment = canManageAllResponsibilities || (responsibilityMinistryId
      ? Boolean(
          responsibilityAccessByMinistry.get(responsibilityMinistryId)
            ?.canManage,
        )
      : canManageEvent)
    const assignments =
      assignmentsByResponsibility.get(assignment.responsibility_id) || []
    const substitutionRequest = substitutionState.requests.find(
      (request) => request.assignment_id === assignment.id,
    )
    const canSeeSubstitutionRequest =
      assignment.user_id === context.user.id || canManageAssignment
    const canSeeAssignmentDetails =
      canManageAssignment || assignment.user_id === context.user.id
    if (!canSeeAssignmentDetails) {
      assignments.push({
        id: assignment.id,
        firstName: assignment.first_name,
        contribution: acceptsText(event, responsibility) && !["declined","cancelled","replaced"].includes(assignment.status) ? assignment.contribution : null,
        quantity: Number(assignment.quantity),
        lastName: assignment.last_name || "",
        status: assignment.status,
        substitutionRequest:
          substitutionRequest?.status === "pending"
            ? { status: "pending" }
            : null,
      })
      assignmentsByResponsibility.set(
        assignment.responsibility_id,
        assignments,
      )
      continue
    }
    assignments.push({
      id: assignment.id,
      firstName: assignment.first_name,
      lastName: assignment.last_name || "",
      userId: assignment.user_id,
      isVolunteer:
        assignment.signup_source === "public_link" ||
        Boolean(assignment.is_volunteer_profile),
      ...(canManageEvent && assignment.signup_source === "public_link"
        ? { volunteerEmail: assignment.volunteer_email, volunteerPhone: assignment.volunteer_phone }
        : {}),
      status: assignment.status,
      isOwnPublicSignup: responsibility.is_public_assignment && assignment.user_id === context.user.id && assignment.signup_source === "member_signup",
      quantity: Number(assignment.quantity),
      contribution: acceptsText(event, responsibility) && !["declined","cancelled","replaced"].includes(assignment.status) ? assignment.contribution : null,
      confirmedAt: assignment.confirmed_at,
      confirmationOverdueAt: assignment.confirmation_overdue_at,
      serviceOutcome: assignment.service_outcome || "",
      outcomeRecordedAt: assignment.outcome_recorded_at,
      outcomeNote: assignment.outcome_note || "",
      prioryAllocationId: assignment.priory_allocation_id || null,
      prioryAllocationConflict: Boolean(
        assignment.priory_allocation_conflict,
      ),
      prioryAllocationCheckedAt:
        assignment.priory_allocation_checked_at || null,
      createdAt: assignment.created_at,
      conflictCount: canManageAssignment && ACTIVE_ASSIGNMENT_STATUSES.includes(assignment.status)
        ? Number(hasDutyConflict(
            rosterDuties.get(assignment.user_id) || [], event.id, responsibility.id,
            dutyWindow(event, responsibility),
          ))
        : 0,
      isMemberSlotSignup: assignment.user_id === context.user.id &&
        assignment.signup_source === "member_signup" && !assignment.replaces_assignment_id &&
        isMemberSignupPosition(responsibility) && ["interested", "confirmed"].includes(assignment.status),
      canConfirm:
        (Boolean(event.confirmation_deadline_at) || !EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode)) &&
        assignment.user_id === context.user.id &&
        ["pending", "assigned"].includes(assignment.status) &&
        event.status === "published" &&
        new Date(event.start_time).getTime() > Date.now() &&
        !substitutionRequest,
      canRequestSubstitute:
        assignment.user_id === context.user.id &&
        !EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode) &&
        !responsibility.is_public_assignment &&
        responsibility.substitution_allowed !== false &&
        ["pending", "assigned", "confirmed"].includes(assignment.status) &&
        event.status === "published" &&
        new Date(event.start_time).getTime() > Date.now() &&
        !substitutionRequest,
      canDeclineAssignment:
        assignment.user_id === context.user.id &&
        !EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode) &&
        (responsibility.is_public_assignment ||
          responsibility.substitution_allowed === false) &&
        ["pending", "assigned", "confirmed"].includes(assignment.status) &&
        event.status === "published" &&
        new Date(event.start_time).getTime() > Date.now() &&
        !substitutionRequest,
      canDeclineExpectation:
        assignment.user_id === context.user.id &&
        EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode) &&
        ["pending", "assigned", "confirmed"].includes(assignment.status) &&
        event.status === "published" &&
        new Date(event.start_time).getTime() > Date.now(),
      substitutionRequest: canSeeSubstitutionRequest && substitutionRequest
        ? {
            id: substitutionRequest.id,
            reason: substitutionRequest.reason || "",
            status: substitutionRequest.status,
            expiresAt: substitutionRequest.expires_at,
            minimumLevelRank: Number(
              substitutionRequest.minimum_level_rank || 0,
            ),
            acceptedByUserId:
              substitutionRequest.accepted_by_user_id || null,
            replacementAssignmentId:
              substitutionRequest.replacement_assignment_id || null,
            createdAt: substitutionRequest.created_at,
          }
        : null,
    })
    assignmentsByResponsibility.set(
      assignment.responsibility_id,
      assignments,
    )
  }
  const candidatesByResponsibility = new Map<string, any[]>()
  const candidateIds = Array.from(
    new Set(candidateResult.rows.map((candidate) => candidate.user_id)),
  )
  const scheduledDuties = await loadAssignedDuties(
    client, candidateIds, new Date(event.start_time).getTime() - 120 * 60_000,
    new Date(event.end_time).getTime(), ACTIVE_ASSIGNMENT_STATUSES,
  )
  const candidateAvailability = new Map<string, Set<string>>()
  const candidatesBySlot = new Map<string, any[]>()
  for (const candidate of candidateResult.rows) {
    const candidates = candidatesBySlot.get(candidate.responsibility_id) || []
    candidates.push(candidate)
    candidatesBySlot.set(candidate.responsibility_id, candidates)
  }
  for (const [responsibilityId, candidates] of candidatesBySlot) {
    const responsibility = responsibilityById.get(responsibilityId)
    if (!responsibility) continue
    const window = dutyWindow(event, responsibility)
    if (window.end <= window.start) continue
    const available = await filterAvailableMemberIds(
      client,
      candidates.filter(candidate => !hasDutyConflict(
        scheduledDuties.get(candidate.user_id) || [], event.id, responsibilityId, window,
      )).map(candidate => candidate.user_id),
      candidates[0].ministry_id,
      new Date(window.start), new Date(window.end),
    )
    candidateAvailability.set(responsibilityId, new Set(available))
  }
  const reliabilitySummaries = await loadReliabilitySummaries(
    client,
    candidateIds,
    manageableMinistryIds,
  )
  for (const candidate of candidateResult.rows) {
    if (
      !candidateAvailability
        .get(candidate.responsibility_id)
        ?.has(candidate.user_id)
    ) {
      continue
    }
    const candidates =
      candidatesByResponsibility.get(candidate.responsibility_id) || []
    const reliability =
      reliabilitySummaries.get(`${candidate.ministry_id}:${candidate.user_id}`) ||
      emptyReliabilitySummary()
    candidates.push({
      userId: candidate.user_id,
      firstName: candidate.first_name,
      lastName: candidate.last_name,
      highestLevelName: candidate.highest_level_name || "",
      highestLevelRank: Number(candidate.highest_level_rank) || null,
      servingPreference: candidate.serving_preference || "prefer",
      monthlyFrequencyLimit:
        candidate.monthly_frequency_limit == null
          ? null
          : Number(candidate.monthly_frequency_limit),
      automaticAssignmentMonthlyLimit:
        candidate.automatic_assignment_monthly_limit == null
          ? null
          : Number(candidate.automatic_assignment_monthly_limit),
      ministryMonthlyCount: Number(candidate.ministry_monthly_count || 0),
      overallMonthlyCount: Number(candidate.overall_monthly_count || 0),
      automaticEligible:
        (candidate.monthly_frequency_limit == null ||
          Number(candidate.ministry_monthly_count || 0) <
            Number(candidate.monthly_frequency_limit)) &&
        (candidate.automatic_assignment_monthly_limit == null ||
          Number(candidate.overall_monthly_count || 0) <
            Number(candidate.automatic_assignment_monthly_limit)),
      reliability,
    })
    candidatesByResponsibility.set(candidate.responsibility_id, candidates)
  }
  const preferenceRank: Record<string, number> = {
    prefer: 0,
    sometimes: 1,
    if_necessary: 2,
    not_specified: 3,
  }
  for (const candidates of candidatesByResponsibility.values()) {
    candidates.sort((a, b) =>
      Number(b.automaticEligible) - Number(a.automaticEligible) ||
      (preferenceRank[a.servingPreference] ?? 3) -
        (preferenceRank[b.servingPreference] ?? 3) ||
      b.reliability.score - a.reliability.score ||
      b.reliability.recentTrend - a.reliability.recentTrend ||
      (b.highestLevelRank || 0) - (a.highestLevelRank || 0) ||
      a.ministryMonthlyCount - b.ministryMonthlyCount ||
      a.overallMonthlyCount - b.overallMonthlyCount ||
      a.lastName.localeCompare(b.lastName) ||
      a.firstName.localeCompare(b.firstName),
    )
  }

  const levelResult = manageableMinistryIds.length
    ? await client.query(
        `
          SELECT id, ministry_id, name, description, rank_order
          FROM ministry_levels
          WHERE ministry_id = ANY($1::UUID[])
            AND status = 'active'
          ORDER BY ministry_id, rank_order
        `,
        [manageableMinistryIds],
      )
    : { rows: [] }
  const groupResult = manageableMinistryIds.length
    && hasMinistryGroupSchema
      ? await client.query(
        `SELECT id, ministry_id, name, description, automatic_membership FROM ministry_groups WHERE ministry_id = ANY($1::UUID[]) AND status = 'active' ORDER BY ministry_id, sort_order, lower(name)`,
        [manageableMinistryIds],
      )
    : { rows: [] }

  const roomResult = await client.query(
    `
      SELECT room.id, room.name
      FROM event_room_reservations reservation
      JOIN chapel_rooms room ON room.id = reservation.room_id
      WHERE reservation.event_id = $1
      ORDER BY room.sort_order, lower(room.name)
    `,
    [eventId],
  )

  return {
    ...event,
    version: Number(event.version),
    template_version: Number(event.template_version || 0) || null,
    rooms:
      event.visibility === "private" && !privacyAccess.canSeeProtectedDetails
        ? []
        : roomResult.rows,
    room_ids:
      event.visibility === "private" && !privacyAccess.canSeeProtectedDetails
        ? []
        : roomResult.rows.map((room) => room.id),
    ministries: participantResult.rows.map((participant, index) => ({
      ministryId: participant.ministry_id,
      ministryName: participant.ministry_name,
      isRequired: participant.is_required,
      scheduleStatus: participant.schedule_status,
      instructions: accessChecks[index].canView
        ? participant.instructions || ""
        : "",
      reviewedAt: participant.reviewed_at,
      publishedAt: participant.published_at,
      canManage: accessChecks[index].canManage,
    })),
    responsibilities: visibleResponsibilities.map((responsibility) => {
      const responsibilityMinistryId = responsibility.is_public_assignment
        ? null
        : responsibility.ministry_id || event.ministry_id
      const canSeeResponsibilityDetails =
        canManageEvent ||
        !responsibilityMinistryId ||
        Boolean(
          responsibilityAccessByMinistry.get(responsibilityMinistryId)?.canView,
        )
      const assignments =
        assignmentsByResponsibility.get(responsibility.id) || []
      if (!canSeeResponsibilityDetails) {
        return {
          id: responsibility.id,
          ministryId: responsibility.ministry_id,
          ministryName: responsibility.ministry_name,
          name: responsibility.name,
          summaryOnly: true,
          canManage: false,
          assignments,
        }
      }
      const window = dutyWindow(event, responsibility)
      const signupMembership = signupMinistries.get(responsibilityMinistryId)
      const ownPublicAssignment = responsibility.is_public_assignment && assignments.find((assignment) => assignment.userId === context.user.id && !["declined", "cancelled"].includes(assignment.status))
      const slotClaimed = Boolean(ownPublicAssignment) || assignments.some((assignment) => assignment.isMemberSlotSignup)
      const ministryGroups = participantResult.rows.find((participant) =>
        participant.ministry_id === responsibilityMinistryId,
      )?.group_ids || []
      const isSignupPosition = responsibility.is_public_assignment || isMemberSignupPosition(responsibility)
      const canClaimSlot = responsibility.is_public_assignment
        ? event.status === "published" && event.signup_open && event.visibility !== "private" && new Date(event.end_time).getTime() > Date.now() && !slotClaimed && (responsibility.unlimited_capacity || Number(responsibility.assigned_quantity) < Number(responsibility.quantity_needed))
        : isSignupPosition && signupMembership?.availability &&
        (!responsibility.preferred_assignee_user_id || responsibility.preferred_assignee_user_id === context.user.id) &&
        (!ministryGroups.length || ministryGroups.some((group: string) => signupMembership.group_ids.includes(group))) &&
        window.start > Date.now() && window.start < window.end &&
        (!responsibility.required_ministry_level_id ||
          Number(signupMembership.rank_order || 0) >= Number(responsibility.required_level_rank || 0)) &&
        (!responsibility.required_group_id || signupMembership.group_ids.includes(responsibility.required_group_id)) &&
        eventFits({ ...signupMembership.availability, start: new Date(window.start), end: new Date(window.end) }) &&
        ((responsibility.responsibility_type === "time_slot" && responsibilityAccessByMinistry.get(responsibilityMinistryId)?.canManage) ||
          !hasDutyConflict(rosterDuties.get(context.user.id) || [], event.id, responsibility.id, window)) &&
        (responsibility.unlimited_capacity ||
          Number(responsibility.assigned_quantity) < Number(responsibility.quantity_needed)) &&
        !assignments.some((assignment) => assignment.userId === context.user.id &&
          !["declined", "cancelled"].includes(assignment.status))
      const canManageResponsibility =
        canManageAllResponsibilities ||
        (responsibilityMinistryId
          ? Boolean(
              responsibilityAccessByMinistry.get(responsibilityMinistryId)
                ?.canManage,
            )
          : canManageEvent)
      return {
      id: responsibility.id,
      ministryId: responsibility.ministry_id,
      templateResponsibilityId: responsibility.template_responsibility_id,
      ministryName: responsibility.ministry_name,
      name: responsibility.name,
      description: responsibility.description || "",
      responsibilityType: responsibility.responsibility_type,
      quantityNeeded: Number(responsibility.quantity_needed),
      isPublicAssignment: Boolean(responsibility.is_public_assignment),
      acceptsText: acceptsText(event, responsibility),
      volunteerOptions: responsibility.volunteer_options,
      unit: responsibility.volunteer_options?.unit,
      dutyStartTime: new Date(window.start).toISOString(),
      dutyEndTime: new Date(window.end).toISOString(),
      unlimitedCapacity: Boolean(responsibility.unlimited_capacity),
      assignedQuantity: Number(responsibility.assigned_quantity),
      approvalRequired: responsibility.approval_required,
      substitutionAllowed: responsibility.substitution_allowed !== false,
      assignmentMode: responsibility.assignment_mode || "standard",
      preferredAssigneeUserId:
        responsibility.preferred_assignee_user_id || "",
      isRequired: responsibility.is_required,
      requiredLevelId: responsibility.required_ministry_level_id || "",
      requiredLevelName: responsibility.required_level_name || "",
      requiredLevelRank: Number(responsibility.required_level_rank) || null,
      requiredGroupId: responsibility.required_group_id || "",
      requiredGroupName: responsibility.required_group_name || "",
      relativeStartMinutes: Number(responsibility.relative_start_minutes),
      instructions: responsibility.instructions || "",
      status: responsibility.status,
      sortOrder: Number(responsibility.sort_order),
      canManage: canManageResponsibility,
      isSignupPosition,
      slotClaimed,
      canClaimSlot: Boolean(canClaimSlot),
      canReleaseSlot: slotClaimed && event.status === "published" &&
        (responsibility.is_public_assignment
          ? Boolean(ownPublicAssignment?.isOwnPublicSignup) && event.signup_open && new Date(event.end_time).getTime() > Date.now()
          : window.start > Date.now()),
      assignments,
      availableMembers:
        candidatesByResponsibility.get(responsibility.id) || [],
      }
    }),
    levels: levelResult.rows.map((level) => ({
      id: level.id,
      ministryId: level.ministry_id,
      name: level.name,
      description: level.description || "",
      rankOrder: Number(level.rank_order),
    })),
    groups: groupResult.rows.map((group) => ({
      id: group.id,
      ministryId: group.ministry_id,
      name: group.name,
      description: group.description || "",
      automaticMembership: Boolean(group.automatic_membership),
    })),
    canManageEvent: publicView ? false : canManageEvent,
    canForceRsvpReminder,
    rsvpReminderQueuedToday,
    canSeeProtectedDetails: privacyAccess.canSeeProtectedDetails,
    isPublicView: publicView,
    assignmentVisibilityRestricted:
      visibleResponsibilities.length < responsibilityResult.rows.length,
    currentUserId: context.user.id,
    substitutionOffers: substitutionState.offers.map((offer) => ({
      requestId: offer.request_id,
      assignmentId: offer.assignment_id,
      responsibilityId: offer.responsibility_id,
      responsibilityName: offer.responsibility_name,
      reason: offer.reason || "",
      expiresAt: offer.expires_at,
      minimumLevelRank: Number(offer.minimum_level_rank || 0),
      relativeStartMinutes: Number(offer.relative_start_minutes || 0),
      eventStartTime: offer.start_time,
      requesterFirstName: offer.first_name,
      requesterLastName: offer.last_name || "",
    })),
  }
}

const recordServiceOutcome = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  const assignmentId = cleanText(body.assignmentId, 100)
  const outcome = cleanText(body.outcome, 40)
  const note = cleanText(body.note, 1000) || null
  if (!SERVICE_OUTCOMES.has(outcome)) {
    throw Object.assign(new Error("Choose a valid service outcome"), {
      status: 400,
    })
  }
  if (new Date(event.start_time).getTime() > Date.now()) {
    throw Object.assign(
      new Error("Service outcomes can be recorded after the event begins"),
      { status: 409 },
    )
  }
  const assignmentResult = await client.query(
    `
      SELECT
        assignment.*,
        COALESCE(responsibility.ministry_id, $3) AS ministry_id
      FROM responsibility_assignments assignment
      JOIN event_responsibilities responsibility
        ON responsibility.id = assignment.responsibility_id
      WHERE assignment.id = $1
        AND assignment.event_id = $2
      LIMIT 1
      FOR UPDATE
    `,
    [assignmentId, event.id, event.ministry_id],
  )
  const assignment = assignmentResult.rows[0]
  if (!assignment) {
    throw Object.assign(new Error("Assignment not found"), { status: 404 })
  }
  await requireMinistryAccess(
    client,
    context.user,
    assignment.ministry_id,
    true,
  )
  await client.query(
    `
      UPDATE responsibility_assignments
      SET service_outcome = $2,
          outcome_recorded_at = now(),
          outcome_recorded_by = $3,
          outcome_note = $4,
          updated_at = now()
      WHERE id = $1
    `,
    [assignment.id, outcome, context.actor.id, note],
  )
  await writeSchedulingAudit(client, context, {
    action: "responsibility_assignment.outcome_recorded",
    entityType: "responsibility_assignment",
    entityId: assignment.id,
    ministryId: assignment.ministry_id,
    beforeData: {
      status: assignment.status,
      serviceOutcome: assignment.service_outcome,
      outcomeNote: assignment.outcome_note,
    },
    afterData: {
      status: assignment.status,
      serviceOutcome: outcome,
      outcomeNote: note,
    },
    metadata: { eventId: event.id },
  })
  return "Service outcome recorded"
}

const confirmMyEventAssignments = async (
  client: PoolClient,
  context: any,
  event: any,
  assignmentIds?: string[],
) => {
  if (
    event.status !== "published" ||
    new Date(event.start_time).getTime() <= Date.now()
  ) {
    throw Object.assign(new Error("Attendance can only be confirmed before a published event begins"), {
      status: 409,
    })
  }
  const confirmed = await client.query(
    `UPDATE responsibility_assignments
     SET status = 'confirmed', confirmed_at = now(),
         confirmation_overdue_at = NULL, updated_at = now()
     WHERE event_id = $1
       AND user_id = $2
       AND status IN ('pending', 'assigned')
       AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))
       AND NOT EXISTS (
         SELECT 1 FROM event_responsibilities task
         WHERE task.id = responsibility_assignments.responsibility_id
           AND ((task.approval_required AND responsibility_assignments.signup_source = 'member_signup')
             OR (task.assignment_mode = ANY($4::text[]) AND NOT $5::boolean))
       )
     RETURNING id`,
    [event.id, context.user.id, assignmentIds ?? null, EXPECTED_ATTENDANCE_MODES, Boolean(event.confirmation_deadline_at)],
  )
  if (!confirmed.rowCount) {
    throw Object.assign(new Error("There are no unconfirmed assignments for this event"), {
      status: 409,
    })
  }
  await writeSchedulingAudit(client, context, {
    action: "event.assignments_confirmed",
    entityType: "event",
    entityId: event.id,
    ministryId: event.ministry_id,
    beforeData: { status: "assigned" },
    afterData: {
      status: "confirmed",
      assignmentIds: confirmed.rows.map((assignment) => assignment.id),
    },
  })
  return {
    message: confirmed.rowCount === 1
      ? "Assignment confirmed"
      : `${confirmed.rowCount} assignments confirmed`,
  }
}

const declineAssignment = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  const assignmentId = cleanText(body.assignmentId, 100)
  const assignmentResult = await client.query(
    `SELECT assignment.id, assignment.status, assignment.responsibility_id,
        responsibility.assignment_mode, responsibility.is_public_assignment,
        responsibility.substitution_allowed,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id
     FROM responsibility_assignments assignment
     JOIN event_responsibilities responsibility
       ON responsibility.id = assignment.responsibility_id
     JOIN events event ON event.id = assignment.event_id
     WHERE assignment.id = $1
       AND assignment.event_id = $2
       AND assignment.user_id = $3
     LIMIT 1
     FOR UPDATE OF assignment`,
    [assignmentId, event.id, context.user.id],
  )
  const assignment = assignmentResult.rows[0]
  if (!assignment) {
    throw Object.assign(new Error("Assignment not found"), { status: 404 })
  }
  const requiresSubstitute =
    !EXPECTED_ATTENDANCE_MODES.includes(assignment.assignment_mode) &&
    !assignment.is_public_assignment &&
    assignment.substitution_allowed !== false
  if (requiresSubstitute) {
    throw Object.assign(new Error("This position requires a substitute request"), {
      status: 409,
    })
  }
  if (!['pending', 'assigned', 'confirmed'].includes(assignment.status)) {
    throw Object.assign(new Error("This attendance response is already recorded"), {
      status: 409,
    })
  }
  if (
    event.status !== "published" ||
    new Date(event.start_time).getTime() <= Date.now()
  ) {
    throw Object.assign(new Error("Attendance changes close when the event begins"), {
      status: 409,
    })
  }
  await client.query(
    `UPDATE responsibility_assignments
     SET status = 'declined', updated_at = now()
     WHERE id = $1`,
    [assignment.id],
  )
  await client.query(
    `UPDATE event_responsibilities responsibility
     SET status = CASE
           WHEN responsibility.unlimited_capacity THEN 'open'
           WHEN (
             SELECT COALESCE(sum(quantity), 0)
             FROM responsibility_assignments current_assignment
             WHERE current_assignment.responsibility_id = responsibility.id
               AND current_assignment.status NOT IN ('declined', 'cancelled', 'replaced')
           ) >= responsibility.quantity_needed THEN 'filled'
           ELSE 'open'
         END,
         updated_at = now()
     WHERE responsibility.id = $1`,
    [assignment.responsibility_id],
  )
  await writeSchedulingAudit(client, context, {
    action: "assignment.cannot_attend",
    entityType: "responsibility_assignment",
    entityId: assignment.id,
    ministryId: assignment.ministry_id,
    beforeData: { status: assignment.status },
    afterData: { status: "declined" },
    metadata: { eventId: event.id },
  })
  return { message: "Attendance updated" }
}

const declineAllMemberExpectation = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  const assignmentId = cleanText(body.assignmentId, 100)
  const assignmentResult = await client.query(
    `
      SELECT assignment.id, assignment.status,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id
      FROM responsibility_assignments assignment
      JOIN event_responsibilities responsibility
        ON responsibility.id = assignment.responsibility_id
      JOIN events event ON event.id = assignment.event_id
      WHERE assignment.id = $1
        AND assignment.event_id = $2
        AND assignment.user_id = $3
        AND responsibility.assignment_mode = ANY($4)
      LIMIT 1
      FOR UPDATE
    `,
    [assignmentId, event.id, context.user.id, EXPECTED_ATTENDANCE_MODES],
  )
  const assignment = assignmentResult.rows[0]
  if (!assignment) {
    throw Object.assign(new Error("Expected attendance assignment not found"), {
      status: 404,
    })
  }
  if (!["pending", "assigned", "confirmed"].includes(assignment.status)) {
    throw Object.assign(new Error("This attendance response is already recorded"), {
      status: 409,
    })
  }
  await client.query(
    `UPDATE responsibility_assignments SET status = 'declined', updated_at = now() WHERE id = $1`,
    [assignment.id],
  )
  await writeSchedulingAudit(client, context, {
    action: "event.expected_member_cannot_attend",
    entityType: "responsibility_assignment",
    entityId: assignment.id,
    ministryId: assignment.ministry_id,
    beforeData: { status: assignment.status },
    afterData: { status: "declined" },
    metadata: { eventId: event.id },
  })
  return "You are no longer expected at this event"
}

export const createEvents = async (
  client: PoolClient,
  context: any,
  body: any,
  continuation?: { id: string; occurrences: Date[] },
) => {
  const templateId = cleanText(body.templateId, 100)
  const ministryId = cleanText(body.ministryId, 100)
  if (!templateId && !ministryId) {
    throw Object.assign(new Error("Ministry is required"), { status: 400 })
  }
  const structure = templateId
    ? await loadTemplateStructure(client, templateId)
    : {
        template: {
          id: null,
          version: null,
          ministry_id: ministryId,
          name: "",
          description: "",
          participation_type: "members",
        },
        blocks: [
          {
            id: null,
            ministry_id: ministryId,
            is_required: true,
            instructions: null,
            sort_order: 0,
            group_ids: [],
          },
        ],
        responsibilities: [],
      }
  await requireMinistryAccess(
    client,
    context.user,
    structure.template.ministry_id,
    true,
  )
  const additionalMinistryIds = await loadAdditionalEventMinistries(client, context, body)
  const existingMinistryIds = new Set(structure.blocks.map((block: any) => block.ministry_id))
  for (const id of additionalMinistryIds) {
    if (!existingMinistryIds.has(id)) {
      structure.blocks.push({ id: null, ministry_id: id, is_required: false, instructions: null, sort_order: 0, group_ids: [] })
    }
  }
  // Only the lead ministry and explicitly authorized participants can be edited here.
  const managedIds = new Set([structure.template.ministry_id, ...additionalMinistryIds])
  const checkMinistry = (id: string) => {
    if (!managedIds.has(id)) throw Object.assign(new Error("Select the ministry for this responsibility"), { status: 403 })
  }
  for (const settings of Array.isArray(body.ministryBlocks) ? body.ministryBlocks : []) {
    const id = cleanText(settings?.ministryId, 100)
    checkMinistry(id)
    const block = structure.blocks.find((item: any) => item.ministry_id === id)
    if (!block) throw Object.assign(new Error("Ministry block unavailable"), { status: 400 })
    if (typeof settings.isRequired === "boolean") block.is_required = settings.isRequired
    if (typeof settings.instructions === "string") block.instructions = cleanText(settings.instructions) || null
    if (Array.isArray(settings.groupIds)) {
      const groups = [...new Set<string>(settings.groupIds.map((group: unknown) => cleanText(group, 100)).filter(Boolean))]
      for (const group of groups) await validateRequiredGroup(client, group, id)
      block.group_ids = groups
    }
  }
  const inlineResponsibilities = normalizeInlineResponsibilities(
    body.inlineResponsibilities,
    structure.template.ministry_id,
  ).flatMap((responsibility, index) => responsibility.assignment_mode === "all_available_members" &&
    !body.inlineResponsibilities[index]?.ministryId
    ? [...managedIds].map(id => ({ ...responsibility, ministry_id: id }))
    : [responsibility])
  for (const item of inlineResponsibilities) {
    if (!item.ministry_id && item.is_public_assignment) continue
    checkMinistry(item.ministry_id)
    await validateRequiredMinistryLevel(client, item.required_ministry_level_id, item.ministry_id)
    await validateRequiredGroup(client, item.required_group_id, item.ministry_id)
  }
  if (
    inlineResponsibilities.some(
      (responsibility: any) =>
        responsibility.assignment_mode === "all_active_members",
    ) &&
    !["owner", "super_admin"].includes(context.user.global_role)
  ) {
    throw Object.assign(
      new Error("Only a Super Admin can call all active members"),
      { status: 403 },
    )
  }
  structure.responsibilities = [
    ...structure.responsibilities.filter((responsibility: any) =>
      body.useTemplatePositions !== false || responsibility.assignment_mode !== "standard"),
    ...inlineResponsibilities,
  ]

  const title = cleanText(body.title, 250) || structure.template.name
  if (!title) {
    throw Object.assign(new Error("Event title is required"), { status: 400 })
  }
  let description =
    body.description === undefined ? structure.template.description || "" : cleanText(body.description)
  let location = cleanText(body.location, 500)
  const start = parseDate(body.startTime, "Start time")
  const end = shiftEnd(start, eventEndOrDefault(body.endTime, start), structure.responsibilities)
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const duration = end.getTime() - start.getTime()
  const confirmationDeadline = body.confirmationDeadline
    ? parseDate(body.confirmationDeadline, "Confirmation deadline")
    : null
  if (confirmationDeadline && confirmationDeadline >= start) {
    throw Object.assign(
      new Error("Confirmation deadline must be before the event starts"),
      { status: 400 },
    )
  }
  const confirmationOffset = confirmationDeadline
    ? confirmationDeadline.getTime() - start.getTime()
    : null
  const ongoing = body.recurrence?.ongoing === true
  if (ongoing && normalizeRecurrence(body.recurrence).frequency === "none") {
    throw Object.assign(new Error("Choose a repeating-event rule"), { status: 400 })
  }
  const initialPlan = ongoing && !continuation
    ? planOngoingOccurrences(start, body.recurrence, 0, Date.now())
    : null
  const occurrenceStarts = continuation?.occurrences || initialPlan?.occurrences ||
    getOccurrenceStarts(start, body.recurrence)
  if (
    (ongoing || occurrenceStarts.length > 1) &&
    !["owner", "super_admin"].includes(context.user.global_role)
  ) {
    throw Object.assign(
      new Error("Only a Super Admin can create repeating events"),
      { status: 403 },
    )
  }
  const recurrenceGroupId =
    continuation?.id || (ongoing || occurrenceStarts.length > 1 ? randomUUID() : null)
  const recurrenceRule =
    recurrenceGroupId
      ? { ...normalizeRecurrence(body.recurrence), ongoing, effectiveFrom: start.toISOString() }
      : null
  const status = "published"
  const participationType = PARTICIPATION_TYPES.has(body.participationType)
    ? body.participationType
    : structure.template.participation_type || "members"
  const privateByDefault = /sick call|private appointment|travel/i.test(
    structure.template.name || "",
  )
  const visibility = EVENT_VISIBILITIES.has(body.visibility)
    ? body.visibility
    : privateByDefault
      ? "private"
      : "public"
  if (inlineResponsibilities.some(item => item.is_public_assignment) &&
      (visibility !== "public" || participationType === "members")) {
    throw Object.assign(new Error("Public volunteer positions require a public event that allows volunteers"), { status: 400 })
  }
  if (inlineResponsibilities.some((item) =>
    (item.assignment_mode === "all_active_members" && visibility !== "public") ||
    (item.assignment_mode === "all_available_members" && visibility === "private"),
  )) {
    throw Object.assign(new Error("The attendance audience is too broad for this event’s visibility"), { status: 400 })
  }
  const roomIds = normalizeRoomIds(body.roomIds)
  await validateRoomIds(client, roomIds)
  if (visibility === "private") {
    description = ""
    location = ""
  }
  let ministryIds = Array.from(
    new Set([
      structure.template.ministry_id,
      ...structure.blocks.map((block: any) => block.ministry_id),
    ]),
  ).filter(Boolean) as string[]
  ministryIds = await excludeReservationMinistry(client, ministryIds)
  const conflictOverride = body.conflictOverride === true
  const conflictOverrideReason = conflictOverride
    ? cleanText(body.conflictOverrideReason, 500) || "Overlap reviewed by ministry administrator"
    : null
  const eventIds: string[] = []
  const assignmentIds: string[] = []
  const generatedSchedules: AutomaticScheduleResult[] = []
  const requestedAssignments = Array.isArray(body.assignments)
    ? body.assignments
        .map((assignment: any) => ({
          templateResponsibilityId: cleanText(
            assignment.templateResponsibilityId,
            100,
          ),
          userId: cleanText(assignment.userId, 100),
        }))
        .filter(
          (assignment: any) =>
            assignment.templateResponsibilityId && assignment.userId,
        )
    : []
  if (new Set(requestedAssignments.map((assignment: any) =>
    assignment.templateResponsibilityId
  )).size !== requestedAssignments.length) {
    throw Object.assign(new Error("Select one preferred member per template position"), { status: 409 })
  }
  if (participationType === "volunteers" && requestedAssignments.length) {
    throw Object.assign(
      new Error("Volunteer events cannot use automatic member assignments"),
      { status: 409 },
    )
  }

  const prioryEnabled = await client.query(
    `SELECT enabled FROM priory_integration_settings WHERE setting_key='primary'`,
  )
  let requiresPrioryReview = false
  if (prioryEnabled.rows[0]?.enabled && status === "published") {
    const priestMinistry = await client.query(
      `SELECT id FROM ministries WHERE slug='priests' LIMIT 1`,
    )
    const priestMinistryId = priestMinistry.rows[0]?.id
    const priestResponsibilities = structure.responsibilities.filter(
      (responsibility: any) =>
        (responsibility.ministry_id || structure.template.ministry_id) ===
        priestMinistryId,
    )
    requiresPrioryReview = priestResponsibilities.length > 0
    if (requiresPrioryReview && !continuation) {
      const requestedByResponsibility = new Map(
        requestedAssignments.map((assignment: any) => [
          assignment.templateResponsibilityId,
          assignment.userId,
        ]),
      )
      const selectedPriestAssignments = priestResponsibilities.filter(
        (responsibility: any) => requestedByResponsibility.has(responsibility.id),
      )
      if (!selectedPriestAssignments.length) {
        throw Object.assign(
          new Error(
            "Select a priest covered by the Priory allocation before publishing",
          ),
          { status: 409, prioryAllocationRequired: true },
        )
      }
      for (const responsibility of selectedPriestAssignments) {
        await assertPriestAllocation(
          client,
          priestMinistryId,
          String(requestedByResponsibility.get(responsibility.id) || ""),
          new Date(
            start.getTime() +
              Number(responsibility.relative_start_minutes || 0) * 60_000,
          ),
          end,
        )
      }
    }
  }

  const allDayDuration = body.allDay === true
    ? toChapelWallClock(end).getTime() - toChapelWallClock(start).getTime()
    : null
  for (const occurrenceStart of occurrenceStarts) {
    const occurrenceEnd = allDayDuration === null
      ? new Date(occurrenceStart.getTime() + duration)
      : fromChapelWallClock(new Date(toChapelWallClock(occurrenceStart).getTime() + allDayDuration))
    const [scheduleConflicts, roomConflicts] = await Promise.all([
      findEventConflicts(
        client,
        ministryIds,
        occurrenceStart,
        occurrenceEnd,
        [],
      ),
      findRoomConflicts(
        client,
        roomIds,
        occurrenceStart,
        occurrenceEnd,
        [],
      ),
    ])
    const conflicts = [...scheduleConflicts, ...roomConflicts]
    if (
      conflicts.length &&
      !conflictOverride && !continuation
    ) {
      throw Object.assign(
        new Error("This event overlaps another event. Fix the time or explicitly ignore the warning."),
        { status: 409, conflicts },
      )
    }
    const eventId = await createEventFromStructure(client, context, {
        structure,
        title,
        description,
        location,
        notes: body.notes,
        contributionsEnabled: body.contributionsEnabled === true,
        start: occurrenceStart,
        end: occurrenceEnd,
        status,
        recurrenceGroupId,
        recurrenceRule,
        recurrenceAnchorAt:
          recurrenceGroupId ? occurrenceStart : null,
        participationType,
        visibility,
        confirmationDeadline:
          confirmationOffset === null
            ? null
            : new Date(occurrenceStart.getTime() + confirmationOffset),
        conflictOverride: conflicts.length > 0 && conflictOverride,
        conflictOverrideReason,
        roomIds,
      })
    eventIds.push(eventId)
    if (requestedAssignments.length) {
      const generatedResponsibilities = await client.query(
        `
          SELECT id, template_responsibility_id
          FROM event_responsibilities
          WHERE event_id = $1
            AND template_responsibility_id IS NOT NULL
        `,
        [eventId],
      )
      const generatedByTemplateId = new Map(
        generatedResponsibilities.rows.map((responsibility) => [
          responsibility.template_responsibility_id,
          responsibility.id,
        ]),
      )
      for (const assignment of requestedAssignments) {
        const responsibilityId = generatedByTemplateId.get(
          assignment.templateResponsibilityId,
        )
        if (!responsibilityId) {
          if (continuation) continue
          throw Object.assign(
            new Error("One of the selected positions is no longer in this template"),
            { status: 409 },
          )
        }
        await client.query(
          `UPDATE event_responsibilities SET preferred_assignee_user_id = $2 WHERE id = $1`,
          [responsibilityId, assignment.userId],
        )
        try {
          const assigned = await assignMemberToResponsibility(
            client,
            context,
            {
              id: eventId,
              ministry_id: structure.template.ministry_id,
              status,
              start_time: occurrenceStart,
              end_time: occurrenceEnd,
            },
            { responsibilityId, userId: assignment.userId },
          )
          assignmentIds.push(assigned.assignmentId)
        } catch (error: any) {
          if (error?.status !== 409) throw error
          await alertLeadersForUnfilledFixedPosition(
            client,
            eventId,
            responsibilityId,
          )
        }
      }
    }
    const inlineFixed = await client.query(
      `
        SELECT id, preferred_assignee_user_id
        FROM event_responsibilities
        WHERE event_id = $1
          AND template_responsibility_id IS NULL
          AND assignment_mode = 'standard'
          AND preferred_assignee_user_id IS NOT NULL
          AND status <> 'cancelled'
      `,
      [eventId],
    )
    for (const responsibility of inlineFixed.rows) {
      try {
        const assigned = await assignMemberToResponsibility(
          client,
          context,
          {
            id: eventId,
            ministry_id: structure.template.ministry_id,
            status,
            start_time: occurrenceStart,
            end_time: occurrenceEnd,
          },
          {
            responsibilityId: responsibility.id,
            userId: responsibility.preferred_assignee_user_id,
          },
        )
        assignmentIds.push(assigned.assignmentId)
      } catch (error: any) {
        if (error?.status !== 409) throw error
        await alertLeadersForUnfilledFixedPosition(
          client,
          eventId,
          responsibility.id,
        )
      }
    }
    await syncAllAvailableMemberAssignments(
      client,
      context,
      eventId,
      !inlineResponsibilities.some((item) => EXPECTED_ATTENDANCE_MODES.includes(item.assignment_mode)),
    )
    if (recurrenceGroupId) {
      // Leave open positions for ministry admins. Only review blocked renewals.
      if (continuation && (conflicts.length || requiresPrioryReview)) {
        generatedSchedules.push(await fillAndReviewAutomaticSchedule(
          client, context, eventId, conflicts, null, "repeating_schedule", true, false,
        ))
      } else {
        generatedSchedules.push({
          eventId, published: true, assignmentIds: [], shortages: [], conflicts,
        })
      }
    }
  }
  if (initialPlan) {
    await client.query(
      `INSERT INTO event_recurring_series (id, created_by, event_input, next_ordinal, extend_at)
       VALUES ($1, $2, $3::JSONB, $4, $5)`,
      [recurrenceGroupId, context.actor.id, JSON.stringify(body), initialPlan.nextOrdinal, initialPlan.extendAt],
    )
  }
  return { eventIds, assignmentIds, generatedSchedules }
}

export const extendOngoingEventSeries = async () => {
  const pool = getPool()
  const due = await pool.query(
    `SELECT id FROM event_recurring_series
     WHERE stopped_at IS NULL AND extend_at <= now()
     ORDER BY extend_at, id LIMIT 3`,
  )
  let created = 0
  for (const { id } of due.rows) {
    const client = await pool.connect()
    let publishedEvents: string[] = []
    try {
      await client.query("BEGIN")
      const { rows: [series] } = await client.query(
        `SELECT * FROM event_recurring_series
         WHERE id = $1 AND stopped_at IS NULL AND extend_at <= now() FOR UPDATE`,
        [id],
      )
      if (!series) {
        await client.query("ROLLBACK")
        continue
      }
      const { rows: [administrator] } = await client.query(
        `SELECT id, global_role FROM ministry_accounts
         WHERE status = 'active' AND global_role IN ('owner', 'super_admin')
         ORDER BY (id = $1) DESC, id LIMIT 1`,
        [series.created_by],
      )
      if (!administrator) throw new Error("A global administrator is required to extend an event series")
      const context = { actor: administrator, user: administrator, authMethod: "scheduler" }
      const input = series.event_input
      const plan = planOngoingOccurrences(new Date(input.startTime), input.recurrence, Number(series.next_ordinal), Date.now())
      const result = await createEvents(client, context, { ...input, conflictOverride: false }, { id, occurrences: plan.occurrences })
      await client.query(
        `UPDATE event_recurring_series SET next_ordinal = $2, extend_at = $3 WHERE id = $1`,
        [id, plan.nextOrdinal, plan.extendAt],
      )
      await client.query("COMMIT")
      created += result.eventIds.length
      publishedEvents = result.generatedSchedules.filter((event) => event.published).map((event) => event.eventId)
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      console.error("Unable to extend event series", id, error instanceof Error ? error.message : error)
      await client.query(
        `UPDATE event_recurring_series SET extend_at = now() + INTERVAL '1 hour'
         WHERE id = $1 AND stopped_at IS NULL AND extend_at <= now()`,
        [id],
      )
    } finally {
      client.release()
    }
    for (const eventId of publishedEvents) {
      await sendEventScheduleNotifications(eventId, "published")
        .catch((error) => console.error("Recurring event schedule alert failed", eventId, error))
      await queueAttendanceCall(eventId)
        .catch((error) => console.error("Recurring event attendance alert failed", eventId, error))
    }
  }
  return created
}

const configureVolunteerSignup = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  await requireMinistryAccess(client, context.user, event.ministry_id, true)
  if (!["volunteers", "both"].includes(event.participation_type)) {
    throw Object.assign(
      new Error("Set event participation to Volunteers or Members and volunteers first"),
      { status: 409 },
    )
  }
  const code = normalizeSignupCode(body.signupCode) || event.signup_code || defaultVolunteerSignupCode(event.id)
  const signupOpen = body.signupOpen === true
  const generalVolunteerUnlimited = body.generalVolunteerUnlimited !== false
  const parsedGeneralVolunteerLimit = Number.parseInt(
    body.generalVolunteerLimit,
    10,
  )
  if (
    !generalVolunteerUnlimited &&
    (!Number.isInteger(parsedGeneralVolunteerLimit) ||
      parsedGeneralVolunteerLimit < 1 ||
      parsedGeneralVolunteerLimit > 10000)
  ) {
    throw Object.assign(
      new Error("General Volunteer spots must be between 1 and 10,000"),
      { status: 400 },
    )
  }
  const generalVolunteerLimit = generalVolunteerUnlimited
    ? 1
    : parsedGeneralVolunteerLimit
  if (
    code.length < 4 ||
    !SIGNUP_CODE_PATTERN.test(code) ||
    RESERVED_SIGNUP_CODES.has(code)
  ) {
    throw Object.assign(
      new Error("Choose 4–64 lowercase letters, numbers, or hyphens for the link"),
      { status: 400 },
    )
  }
  if (signupOpen && event.visibility === "private") {
    throw Object.assign(new Error("Private events cannot open a public volunteer signup"), { status: 409 })
  }
  if (signupOpen && event.status !== "published") {
    throw Object.assign(new Error("Publish the event before opening volunteer signups"), {
      status: 409,
    })
  }
  const existingGeneralVolunteer = await client.query(
    `
      SELECT id
      FROM event_responsibilities
      WHERE event_id = $1
        AND lower(btrim(name)) = 'general volunteer'
        AND status <> 'cancelled'
      ORDER BY created_at
      LIMIT 1
      FOR UPDATE
    `,
    [event.id],
  )
  if (existingGeneralVolunteer.rowCount) {
    await client.query(
      `
        UPDATE event_responsibilities responsibility
        SET quantity_needed = $2,
            unlimited_capacity = $3,
            is_public_assignment = true,
            status = CASE
              WHEN $3 THEN 'open'
              WHEN (
                SELECT COALESCE(sum(quantity), 0)
                FROM responsibility_assignments assignment
                WHERE assignment.responsibility_id = responsibility.id
                  AND assignment.status NOT IN ('declined', 'cancelled')
              ) >= $2 THEN 'filled'
              ELSE 'open'
            END,
            updated_at = now()
        WHERE id = $1
      `,
      [
        existingGeneralVolunteer.rows[0].id,
        generalVolunteerLimit,
        generalVolunteerUnlimited,
      ],
    )
  } else {
    await client.query(
      `
        INSERT INTO event_responsibilities (
          event_id, ministry_id, name, description, responsibility_type,
          quantity_needed, approval_required, is_required,
          relative_start_minutes, sort_order, status,
          is_public_assignment, unlimited_capacity
        )
        VALUES (
          $1, NULL, 'General Volunteer',
          'Sign up to help. Your specific task will be assigned by email or during the event.',
          'task', $2, false, true, 0, -100, 'open', true, $3
        )
      `,
      [event.id, generalVolunteerLimit, generalVolunteerUnlimited],
    )
  }
  try {
    await client.query(
      `
        UPDATE events
        SET signup_code = $2,
            signup_open = $3,
            version = version + 1,
            updated_at = now()
        WHERE id = $1
      `,
      [event.id, code, signupOpen],
    )
  } catch (error: any) {
    if (error?.code === "23505") {
      throw Object.assign(new Error("That volunteer URL is already in use"), {
        status: 409,
      })
    }
    throw error
  }
  await writeSchedulingAudit(client, context, {
    action: "event.volunteer_signup_configured",
    entityType: "event",
    entityId: event.id,
    ministryId: event.ministry_id,
    beforeData: {
      signupCode: event.signup_code,
      signupOpen: event.signup_open,
    },
    afterData: {
      signupCode: code,
      signupOpen,
      generalVolunteerUnlimited,
      generalVolunteerLimit: generalVolunteerUnlimited
        ? null
        : generalVolunteerLimit,
    },
  })
  return signupOpen ? "Volunteer signup link is open" : "Volunteer signup link saved and closed"
}

const cloneEvent = async (
  client: PoolClient,
  context: any,
  body: any,
  previewOnly = false,
) => {
  const sourceEventId = cleanText(body.sourceEventId, 100)
  const sourceResult = await client.query(
    previewOnly
      ? `SELECT e.*, (SELECT notes FROM event_public_notes WHERE event_id = e.id) AS public_notes FROM events e WHERE e.id = $1`
      : `SELECT e.*, (SELECT notes FROM event_public_notes WHERE event_id = e.id) AS public_notes FROM events e WHERE e.id = $1 FOR UPDATE`,
    [sourceEventId],
  )
  const source = sourceResult.rows[0]
  if (!source) throw Object.assign(new Error("Event not found"), { status: 404 })
  await requireMinistryAccess(client, context.user, source.ministry_id, true)

  const [blocks, responsibilities, sourceRooms] = await Promise.all([
    client.query(
      `SELECT event_ministries.*, ARRAY(SELECT scoped.group_id FROM event_ministry_groups scoped WHERE scoped.event_ministry_id = event_ministries.id) AS group_ids FROM event_ministries WHERE event_id = $1 ORDER BY created_at`,
      [sourceEventId],
    ),
    client.query(
      `
        SELECT *
        FROM event_responsibilities
        WHERE event_id = $1
          AND status <> 'cancelled'
        ORDER BY sort_order
      `,
      [sourceEventId],
    ),
    client.query(
      `SELECT room_id FROM event_room_reservations WHERE event_id = $1`,
      [sourceEventId],
    ),
  ])
  const start = parseDate(body.startTime, "Start time")
  const end = parseDate(body.endTime, "End time")
  const copyCount = Number(body.copyCount ?? 1)
  if (!Number.isInteger(copyCount) || copyCount < 1 || copyCount > 52) {
    throw Object.assign(new Error("Choose between 1 and 52 copies"), { status: 400 })
  }
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const confirmationDeadline = body.confirmationDeadline
    ? parseDate(body.confirmationDeadline, "Confirmation deadline")
    : null
  if (confirmationDeadline && confirmationDeadline >= start) {
    throw Object.assign(
      new Error("Confirmation deadline must be before the event starts"),
      { status: 400 },
    )
  }

  const structure = {
    template: {
      id: copyCount > 1 ? source.template_id : null,
      version: copyCount > 1 ? source.template_version : null,
      ministry_id: source.ministry_id,
      participation_type: source.participation_type,
    },
    blocks: blocks.rows.map((block) => ({
      id: block.template_ministry_id,
      ministry_id: block.ministry_id,
      is_required: block.is_required,
      instructions: block.instructions,
      group_ids: block.group_ids || [],
    })),
    responsibilities: responsibilities.rows
      .filter(
        (responsibility) =>
          !EXPECTED_ATTENDANCE_MODES.includes(
            responsibility.assignment_mode || "standard",
          ),
      )
      .map((responsibility) => ({
      id: responsibility.template_responsibility_id,
      ministry_id: responsibility.ministry_id,
      name: responsibility.name,
      description: responsibility.description,
      responsibility_type: responsibility.responsibility_type,
      quantity_needed: responsibility.quantity_needed,
      approval_required: responsibility.approval_required,
      is_required: responsibility.is_required,
      is_public_assignment: responsibility.is_public_assignment,
      unlimited_capacity: responsibility.unlimited_capacity,
      substitution_allowed: responsibility.substitution_allowed,
      required_ministry_level_id:
        responsibility.required_ministry_level_id,
      required_group_id: responsibility.required_group_id,
      required_qualification: responsibility.required_qualification,
      assignment_mode: responsibility.assignment_mode || "standard",
      preferred_assignee_user_id:
        responsibility.preferred_assignee_user_id || null,
      relative_start_minutes: responsibility.relative_start_minutes,
      volunteer_options: responsibility.volunteer_options,
      instructions: responsibility.instructions,
      sort_order: responsibility.sort_order,
    })),
  }
  if (body.copySourceRoster !== false) {
    structure.responsibilities.push({
      id: null,
      volunteer_options: {},
      is_public_assignment: false,
      unlimited_capacity: false,
      substitution_allowed: false,
      ministry_id: source.ministry_id,
      name: "Expected source event roster",
      description: `Members assigned to ${source.title} are expected to attend unless unavailable.`,
      responsibility_type: "position",
      quantity_needed: 1,
      approval_required: false,
      is_required: false,
      required_ministry_level_id: null,
      required_group_id: null,
      required_qualification: null,
      assignment_mode: "source_event_assignees",
      preferred_assignee_user_id: null,
      relative_start_minutes: 0,
      instructions: null,
      sort_order: -90,
    })
  }
  let ministryIds = Array.from(
    new Set([
      source.ministry_id,
      ...blocks.rows.map((block) => block.ministry_id),
    ]),
  ).filter(Boolean) as string[]
  ministryIds = await excludeReservationMinistry(client, ministryIds)
  const roomIds = body.roomIds === undefined
    ? sourceRooms.rows.map((room) => room.room_id)
    : normalizeRoomIds(body.roomIds)
  await validateRoomIds(client, roomIds)
  const duration = end.getTime() - start.getTime()
  const copies = getOccurrenceStarts(
    start,
    { frequency: "weekly", interval: 1, count: copyCount },
    1,
  ).map((occurrence, index) => {
    const copyStart = index === 0 ? start : occurrence
    return { start: copyStart, end: new Date(copyStart.getTime() + duration) }
  })
  if (copies.some((copy, index) => index > 0 && copies[index - 1].end > copy.start)) {
    throw Object.assign(new Error("The weekly copies would overlap each other"), { status: 400 })
  }
  if (copyCount > 1) {
    const existing = await client.query(
      `SELECT 1 FROM events
       WHERE source_event_id = $1 AND start_time = ANY($2::TIMESTAMPTZ[])
         AND status NOT IN ('cancelled', 'archived')
       LIMIT 1`,
      [sourceEventId, copies.map((copy) => copy.start.toISOString())],
    )
    if (existing.rowCount) {
      throw Object.assign(new Error("A copy already exists at one of the selected times"), { status: 409 })
    }
  }
  const conflicts = []
  for (const copy of copies) {
    const [scheduleConflicts, roomConflicts] = await Promise.all([
      findEventConflicts(client, ministryIds, copy.start, copy.end, []),
      findRoomConflicts(client, roomIds, copy.start, copy.end, []),
    ])
    conflicts.push(...[...scheduleConflicts, ...roomConflicts].map((conflict) => ({
      ...conflict,
      copyStartTime: copy.start.toISOString(),
    })))
  }
  if (previewOnly) return { conflicts, eventIds: [] }
  const conflictOverride = body.conflictOverride === true
  if (conflicts.length && !conflictOverride) {
    throw Object.assign(
      new Error("This event overlaps another event. Fix the time or explicitly ignore the warning."),
      { status: 409, conflicts },
    )
  }
  const deadlineOffset = confirmationDeadline
    ? start.getTime() - confirmationDeadline.getTime()
    : null
  const eventIds: string[] = []
  for (const copy of copies) {
    const clonedEventId = await createEventFromStructure(client, context, {
      structure,
      title: cleanText(body.title, 250) || source.title,
      description:
        body.description === undefined
          ? source.description
          : cleanText(body.description),
      location:
        body.location === undefined ? source.location : cleanText(body.location),
      notes: body.notes === undefined ? source.public_notes : body.notes,
      contributionsEnabled: body.contributionsEnabled ?? source.contributions_enabled,
      start: copy.start,
      end: copy.end,
      visibility: source.visibility || "public",
      status: "published",
      recurrenceGroupId: null,
      recurrenceRule: null,
      confirmationDeadline: deadlineOffset === null
        ? null
        : new Date(copy.start.getTime() - deadlineOffset),
      sourceEventId,
      conflictOverride: conflictOverride && conflicts.some(
        (conflict) => conflict.copyStartTime === copy.start.toISOString(),
      ),
      conflictOverrideReason: conflictOverride
        ? cleanText(body.conflictOverrideReason, 500) || "Overlap reviewed by ministry administrator"
        : null,
      roomIds,
    })
    await syncAllAvailableMemberAssignments(client, context, clonedEventId)
    eventIds.push(clonedEventId)
  }
  return { conflicts, eventIds }
}

const previewTemplateReplacement = async (
  client: PoolClient,
  context: any,
  body: any,
): Promise<any> => {
  const eventId = cleanText(body.eventId, 100)
  const templateId = cleanText(body.templateId, 100)
  const eventResult = await client.query(
    `SELECT id, ministry_id, template_id, template_version, recurrence_group_id,
      recurrence_anchor_at, start_time FROM events WHERE id = $1`,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event) throw Object.assign(new Error("Event not found"), { status: 404 })
  if (body.updateScope === "this_and_future") {
    if (!event.recurrence_group_id) {
      throw Object.assign(new Error("This event is not part of a repeating series"), {
        status: 409,
      })
    }
    if (!["owner", "super_admin"].includes(context.user.global_role)) {
      throw Object.assign(
        new Error("Only a Super Admin can change a repeating-event rule"),
        { status: 403 },
      )
    }
    const futureEvents = await client.query(
      `
        SELECT id, recurrence_rule
        FROM events
        WHERE recurrence_group_id = $1
          AND COALESCE(recurrence_anchor_at, start_time) >= $2
          AND status <> 'archived'
        ORDER BY COALESCE(recurrence_anchor_at, start_time), id
      `,
      [event.recurrence_group_id, event.recurrence_anchor_at || event.start_time],
    )
    const previews: any[] = []
    for (const futureEvent of futureEvents.rows) {
      previews.push(
        await previewTemplateReplacement(client, context, {
          ...body,
          eventId: futureEvent.id,
          updateScope: "this_event",
        }),
      )
    }
    const first = previews[0]
    return {
      ...first,
      affectedEvents: previews.length,
      preserved: previews.flatMap((preview) => preview.preserved),
      added: previews.flatMap((preview) => preview.added),
      removed: previews.flatMap((preview) => preview.removed),
      affectedAssignments: previews.reduce(
        (total, preview) => total + Number(preview.affectedAssignments || 0),
        0,
      ),
    }
  }
  await requireMinistryAccess(client, context.user, event.ministry_id, true)
  const structure = await loadTemplateStructure(client, templateId)
  await requireMinistryAccess(
    client,
    context.user,
    structure.template.ministry_id,
    true,
  )
  const currentResult = await client.query(
    `
      SELECT
        responsibility.id,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        responsibility.template_responsibility_id,
        responsibility.name,
        responsibility.responsibility_type,
        EXISTS (
          SELECT 1
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status NOT IN ('cancelled', 'declined')
        ) AS has_assignments
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
    `,
    [eventId],
  )
  const nextKeys = new Set(
    structure.responsibilities.map((responsibility: any) =>
      [
        responsibility.ministry_id,
        responsibility.name.toLowerCase(),
        responsibility.responsibility_type,
      ].join("|"),
    ),
  )
  const currentKeys = new Set(
    currentResult.rows.map((responsibility) =>
      [
        responsibility.ministry_id,
        responsibility.name.toLowerCase(),
        responsibility.responsibility_type,
      ].join("|"),
    ),
  )
  const preserved = currentResult.rows.filter(
    (responsibility) =>
      !responsibility.template_responsibility_id ||
      nextKeys.has(
        [
          responsibility.ministry_id,
          responsibility.name.toLowerCase(),
          responsibility.responsibility_type,
        ].join("|"),
      ),
  )
  const removed = currentResult.rows.filter(
    (responsibility) =>
      responsibility.template_responsibility_id &&
      !nextKeys.has(
        [
          responsibility.ministry_id,
          responsibility.name.toLowerCase(),
          responsibility.responsibility_type,
        ].join("|"),
      ),
  )
  const added = structure.responsibilities.filter(
    (responsibility: any) =>
      !currentKeys.has(
        [
          responsibility.ministry_id,
          responsibility.name.toLowerCase(),
          responsibility.responsibility_type,
        ].join("|"),
      ),
  )
  return {
    currentTemplateId: event.template_id,
    currentTemplateVersion: event.template_version,
    nextTemplateId: structure.template.id,
    nextTemplateName: structure.template.name,
    nextTemplateVersion: Number(structure.template.version),
    preserved: preserved.map((responsibility) => ({
      name: responsibility.name,
      ministryId: responsibility.ministry_id,
      hasAssignments: responsibility.has_assignments,
    })),
    added: added.map((responsibility: any) => ({
      name: responsibility.name,
      ministryId: responsibility.ministry_id,
    })),
    removed: removed.map((responsibility) => ({
      name: responsibility.name,
      ministryId: responsibility.ministry_id,
      hasAssignments: responsibility.has_assignments,
    })),
    affectedAssignments: removed.filter(
      (responsibility) => responsibility.has_assignments,
    ).length,
  }
}

const markEventMinistryChanged = async (
  client: PoolClient,
  eventId: string,
  _ministryId: string,
) => {
  await client.query(
    `
      UPDATE events
      SET version = version + 1,
          updated_at = now()
      WHERE id = $1
    `,
    [eventId],
  )
}

const refreshResponsibilityCoverage = (client: PoolClient, responsibilityId: string) =>
  client.query(
    `
      UPDATE event_responsibilities responsibility
      SET status = CASE
            WHEN responsibility.unlimited_capacity THEN 'open'
            WHEN (
              SELECT COALESCE(sum(quantity), 0)
              FROM responsibility_assignments assignment
              WHERE assignment.responsibility_id = responsibility.id
                AND assignment.status NOT IN ('declined', 'cancelled', 'replaced')
            ) >= responsibility.quantity_needed
              THEN 'filled'
            ELSE 'open'
          END,
          updated_at = now()
      WHERE responsibility.id = $1
    `,
    [responsibilityId],
  )

const assignMemberToResponsibility = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
  selfSignup = false,
) => {
  if (["cancelled", "completed", "archived"].includes(event.status)) {
    throw Object.assign(
      new Error("Members cannot be assigned to this event"),
      { status: 409 },
    )
  }

  // Serialize every assignment change for this event so two administrators
  // cannot place the same member into different positions concurrently.
  await client.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [event.id])

  const responsibilityId = cleanText(body.responsibilityId, 100)
  const userId = selfSignup ? context.user.id : cleanText(body.userId, 100)
  if (!responsibilityId || !userId) {
    throw Object.assign(
      new Error("Responsibility and member are required"),
      { status: 400 },
    )
  }

  const ministryGroupSchemaResult = await client.query(
    `
      SELECT
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'event_responsibilities'
            AND column_name = 'required_group_id'
        )
        AND to_regclass(current_schema() || '.ministry_group_members') IS NOT NULL
          AS is_available
    `,
  )
  const hasMinistryGroupSchema = Boolean(
    ministryGroupSchemaResult.rows[0]?.is_available,
  )

  const responsibilityResult = await client.query(
    hasMinistryGroupSchema
      ? `
      SELECT
        responsibility.id,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        responsibility.name,
        responsibility.responsibility_type,
        responsibility.is_public_assignment,
        responsibility.quantity_needed,
        responsibility.unlimited_capacity,
        responsibility.required_ministry_level_id,
        responsibility.required_group_id,
        responsibility.required_qualification,
        responsibility.relative_start_minutes, responsibility.volunteer_options,
        responsibility.preferred_assignee_user_id,
        responsibility.assignment_mode,
        responsibility.status
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      WHERE responsibility.id = $1
        AND responsibility.event_id = $2
      LIMIT 1
      FOR UPDATE
    `
      : `
      SELECT
        responsibility.id,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        responsibility.name,
        responsibility.responsibility_type,
        responsibility.is_public_assignment,
        responsibility.quantity_needed,
        responsibility.unlimited_capacity,
        responsibility.required_ministry_level_id,
        NULL::UUID AS required_group_id,
        responsibility.required_qualification,
        responsibility.relative_start_minutes, responsibility.volunteer_options,
        responsibility.preferred_assignee_user_id,
        responsibility.assignment_mode,
        responsibility.status
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      WHERE responsibility.id = $1
        AND responsibility.event_id = $2
      LIMIT 1
      FOR UPDATE
    `,
    [responsibilityId, event.id],
  )
  const responsibility = responsibilityResult.rows[0]
  if (!responsibility || responsibility.status === "cancelled") {
    throw Object.assign(new Error("Responsibility is unavailable"), {
      status: 404,
    })
  }
  if (EXPECTED_ATTENDANCE_MODES.includes(responsibility.assignment_mode)) {
    throw Object.assign(
      new Error("Expected-member registrations are managed automatically"),
      { status: 409 },
    )
  }
  const window = dutyWindow(event, responsibility)
  if (selfSignup && (
    event.status !== "published" || event.visibility === "private" ||
    event.participation_type === "volunteers" || !isMemberSignupPosition(responsibility) ||
    !responsibility.ministry_id || window.start <= Date.now() ||
    (responsibility.preferred_assignee_user_id && responsibility.preferred_assignee_user_id !== userId)
  )) {
    throw Object.assign(new Error("This slot is unavailable for member signup"), { status: 409 })
  }
  await requireMinistryAccess(client, context.user, responsibility.ministry_id, !selfSignup)

  if (hasMinistryGroupSchema) {
    const groupAccess = await client.query(
      `SELECT 1
       FROM event_ministries event_ministry
       JOIN event_ministry_groups scope ON scope.event_ministry_id = event_ministry.id
       WHERE event_ministry.event_id = $1 AND event_ministry.ministry_id = $2
       GROUP BY event_ministry.id
       HAVING NOT EXISTS (
         SELECT 1 FROM event_ministry_groups eligible_scope
         JOIN ministry_group_members group_member ON group_member.group_id = eligible_scope.group_id
         JOIN ministry_members membership ON membership.id = group_member.ministry_member_id
         WHERE eligible_scope.event_ministry_id = event_ministry.id
           AND membership.user_id = $3 AND membership.ministry_id = $2 AND membership.status = 'active'
       )`,
      [event.id, responsibility.ministry_id, userId],
    )
    if (groupAccess.rowCount) {
      throw Object.assign(new Error("This position is reserved for a ministry group"), { status: 403 })
    }
  }

  const eligibleResult = await client.query(
    hasMinistryGroupSchema
      ? `
      SELECT member.id, member.first_name, member.last_name
      FROM ministry_members membership
      JOIN ministry_accounts member ON member.id = membership.user_id
      LEFT JOIN ministry_levels required_level
        ON required_level.id = $3
      LEFT JOIN ministry_levels granted_level
        ON granted_level.id = membership.highest_level_id
      WHERE membership.ministry_id = $1
        AND membership.user_id = $2
        AND membership.status = 'active'
        AND ($5::BOOL = false OR EXISTS (
          SELECT 1 FROM ministries ministry WHERE ministry.id = membership.ministry_id AND ministry.status = 'active'
        ))
        AND COALESCE(member.is_volunteer_profile, false) = false
        AND membership.serving_preference <> 'cannot_serve'
        AND ($4::UUID IS NULL OR EXISTS (SELECT 1 FROM ministry_group_members group_member WHERE group_member.ministry_member_id = membership.id AND group_member.group_id = $4))
        AND (
          required_level.id IS NULL
          OR (
            granted_level.ministry_id = $1
            AND granted_level.rank_order >= required_level.rank_order
          )
        )
      LIMIT 1
    `
      : `
      SELECT member.id, member.first_name, member.last_name
      FROM ministry_members membership
      JOIN ministry_accounts member ON member.id = membership.user_id
      LEFT JOIN ministry_levels required_level ON required_level.id = $3
      LEFT JOIN ministry_levels granted_level ON granted_level.id = membership.highest_level_id
      WHERE membership.ministry_id = $1
        AND membership.user_id = $2
        AND membership.status = 'active'
        AND ($4::BOOL = false OR EXISTS (
          SELECT 1 FROM ministries ministry WHERE ministry.id = membership.ministry_id AND ministry.status = 'active'
        ))
        AND COALESCE(member.is_volunteer_profile, false) = false
        AND membership.serving_preference <> 'cannot_serve'
        AND (
          required_level.id IS NULL
          OR (
            granted_level.ministry_id = $1
            AND granted_level.rank_order >= required_level.rank_order
          )
        )
      LIMIT 1
    `,
    [responsibility.ministry_id, userId, responsibility.required_ministry_level_id,
      ...(hasMinistryGroupSchema ? [responsibility.required_group_id] : []), selfSignup],
  )
  await client.query("SELECT id FROM ministry_accounts WHERE id = $1 FOR UPDATE", [userId])
  const duties = await loadAssignedDuties(client, [userId], window.start, window.end, ACTIVE_ASSIGNMENT_STATUSES)
  const available = window.start < window.end && (await filterAvailableMemberIds(
    client, [userId], responsibility.ministry_id, new Date(window.start), new Date(window.end),
  )).includes(userId)
  const member = eligibleResult.rows[0]
  const override = body.forceConflict === true
  if (override) await requireMinistryAccess(client, context.user, responsibility.ministry_id, true)
  if (!member || !available || (!override && hasDutyConflict(duties.get(userId) || [], event.id, responsibility.id, window))) {
    throw Object.assign(
      new Error(
        "This member is unavailable, already scheduled, or no longer eligible for this ministry",
      ),
      { status: 409 },
    )
  }

  const prioryAllocationId = await assertPriestAllocation(
    client,
    responsibility.ministry_id,
    userId,
    new Date(window.start),
    new Date(window.end),
  )

  const existingResult = await client.query(
    `
      SELECT id, status, signup_source, replaces_assignment_id
      FROM responsibility_assignments
      WHERE responsibility_id = $1
        AND user_id = $2
      LIMIT 1
      FOR UPDATE
    `,
    [responsibility.id, userId],
  )
  const existing = existingResult.rows[0]
  if (selfSignup && existing?.signup_source === "member_signup" && !existing.replaces_assignment_id &&
      ["interested", "confirmed"].includes(existing.status)) {
    return { message: "Slot confirmed", assignmentId: existing.id }
  }
  if (existing && !["declined", "cancelled"].includes(existing.status)) {
    throw Object.assign(
      new Error("This member is already assigned to the responsibility"),
      { status: 409 },
    )
  }

  const { quantity, contribution } = signupDetails(event, responsibility, selfSignup ? body : {})
  const coverageResult = await client.query(
    `
      SELECT COALESCE(sum(quantity), 0)::INT AS assigned_quantity
      FROM responsibility_assignments
      WHERE responsibility_id = $1
        AND status NOT IN ('declined', 'cancelled', 'replaced')
    `,
    [responsibility.id],
  )
  if (
    !(selfSignup && responsibility.unlimited_capacity) &&
    Number(coverageResult.rows[0].assigned_quantity) + quantity >
    Number(responsibility.quantity_needed)
  ) {
    throw Object.assign(new Error("This responsibility is already filled"), {
      status: 409,
    })
  }

  const status = selfSignup ? "confirmed" : "assigned"
  const signupSource = selfSignup ? "member_signup" : "admin_assignment"
  const assignedBy = selfSignup ? null : context.actor.id
  let assignment
  if (existing) {
    const updatedResult = await client.query(
      `
        UPDATE responsibility_assignments
        SET status = $4,
            quantity = $7, contribution = $8,
            assigned_by = $2,
            signup_source = $5,
            replaces_assignment_id = NULL,
            notify_email = $6,
            confirmed_at = CASE WHEN $4 = 'confirmed' THEN now() ELSE NULL END,
            priory_allocation_id = $3,
            priory_allocation_conflict = false,
            priory_allocation_checked_at = CASE
              WHEN $3::UUID IS NULL THEN NULL ELSE now()
            END,
            confirmation_overdue_at = NULL,
            updated_at = now()
        WHERE id = $1
        RETURNING *
      `,
      [existing.id, assignedBy, prioryAllocationId, status, signupSource, !selfSignup, quantity, contribution],
    )
    assignment = updatedResult.rows[0]
  } else {
    const createdResult = await client.query(
      `
        INSERT INTO responsibility_assignments (
          event_id,
          responsibility_id,
          user_id,
          quantity, contribution,
          status,
          assigned_by,
          signup_source,
          notify_email,
          confirmed_at,
          priory_allocation_id,
          priory_allocation_conflict,
          priory_allocation_checked_at
        )
        VALUES ($1, $2, $3, $9, $10, $6, $4, $7, $8,
          CASE WHEN $6 = 'confirmed' THEN now() ELSE NULL END,
          $5, false, CASE WHEN $5::UUID IS NULL THEN NULL ELSE now() END)
        RETURNING *
      `,
      [
        event.id,
        responsibility.id,
        userId,
        assignedBy,
        prioryAllocationId,
        status,
        signupSource,
        !selfSignup, quantity, contribution,
      ],
    )
    assignment = createdResult.rows[0]
  }

  await refreshResponsibilityCoverage(client, responsibility.id)
  if (!selfSignup) await markEventMinistryChanged(client, event.id, responsibility.ministry_id)
  await writeSchedulingAudit(client, context, {
    action: selfSignup ? "responsibility_assignment.claimed" : "responsibility_assignment.assigned",
    entityType: "responsibility_assignment",
    entityId: assignment.id,
    ministryId: responsibility.ministry_id,
    afterData: {
      userId,
      status,
      responsibilityId: responsibility.id,
    },
    metadata: {
      eventId: event.id,
      eventDate: toChapelDateKey(event.start_time),
      responsibilityName: responsibility.name,
      memberName: `${member.first_name} ${member.last_name}`,
      ...(selfSignup ? {} : { notificationStatus: "delivery_requested" }),
    },
  })
  return { message: selfSignup ? "Slot confirmed" : "Member assigned", assignmentId: assignment.id }
}

const releaseMemberPosition = async (client: PoolClient, context: any, event: any, body: any) => {
  const responsibilityId = cleanText(body.responsibilityId, 100)
  if (!responsibilityId) throw Object.assign(new Error("Choose a slot"), { status: 400 })
  const result = await client.query(
    `SELECT assignment.id, assignment.status, responsibility.name,
        responsibility.responsibility_type, responsibility.relative_start_minutes, responsibility.volunteer_options,
        COALESCE(responsibility.ministry_id, $4) AS ministry_id
     FROM responsibility_assignments assignment
     JOIN event_responsibilities responsibility ON responsibility.id = assignment.responsibility_id
     WHERE assignment.event_id = $1 AND assignment.responsibility_id = $2
       AND assignment.user_id = $3 AND assignment.signup_source = 'member_signup'
       AND assignment.status IN ('interested', 'confirmed')
       AND assignment.replaces_assignment_id IS NULL
       AND COALESCE(responsibility.assignment_mode, 'standard') = 'standard'
       AND responsibility.status <> 'cancelled' AND responsibility.is_public_assignment = false
     FOR UPDATE`,
    [event.id, responsibilityId, context.user.id, event.ministry_id],
  )
  const assignment = result.rows[0]
  if (!assignment) return { message: "Slot is available" }
  if (event.status !== "published" || dutyWindow(event, assignment).start <= Date.now()) {
    throw Object.assign(new Error("This slot has already started or is unavailable"), { status: 409 })
  }
  await client.query("SELECT id FROM ministry_accounts WHERE id = $1 FOR UPDATE", [context.user.id])
  await client.query(
    `UPDATE responsibility_assignments
     SET status = 'cancelled', contribution = NULL, confirmed_at = NULL, updated_at = now()
     WHERE id = $1`,
    [assignment.id],
  )
  await refreshResponsibilityCoverage(client, responsibilityId)
  await writeSchedulingAudit(client, context, {
    action: "responsibility_assignment.released",
    entityType: "responsibility_assignment",
    entityId: assignment.id,
    ministryId: assignment.ministry_id,
    beforeData: { status: assignment.status },
    afterData: { status: "cancelled" },
  })
  return { message: "Slot released" }
}

const saveEventAssignments = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  if (["cancelled", "completed", "archived"].includes(event.status)) {
    throw Object.assign(new Error("Assignments cannot be changed for this event"), {
      status: 409,
    })
  }
  await client.query(`SELECT id FROM events WHERE id = $1 FOR UPDATE`, [event.id])
  const slots = Array.isArray(body.slots) ? body.slots : []
  if (!slots.length) {
    throw Object.assign(new Error("No assignment positions were supplied"), {
      status: 400,
    })
  }
  const normalizedSlots = slots.map((slot: any) => ({
    responsibilityId: cleanText(slot.responsibilityId, 100),
    assignmentId: cleanText(slot.assignmentId, 100) || null,
    userId: cleanText(slot.userId, 100) || null,
  }))
  if (normalizedSlots.some((slot: any) => !slot.responsibilityId)) {
    throw Object.assign(new Error("Every assignment slot needs a position"), {
      status: 400,
    })
  }
  const responsibilityIds = Array.from(
    new Set(normalizedSlots.map((slot: any) => slot.responsibilityId).filter(Boolean)),
  )
  const responsibilityResult = await client.query(
    `
      SELECT
        responsibility.id,
        responsibility.name,
        responsibility.responsibility_type,
        responsibility.relative_start_minutes, responsibility.volunteer_options,
        responsibility.quantity_needed,
        responsibility.is_public_assignment,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id
      FROM event_responsibilities responsibility
      JOIN events event ON event.id = responsibility.event_id
      WHERE responsibility.event_id = $1
        AND responsibility.id = ANY($2::UUID[])
        AND responsibility.status <> 'cancelled'
      FOR UPDATE
    `,
    [event.id, responsibilityIds],
  )
  if (responsibilityResult.rowCount !== responsibilityIds.length) {
    throw Object.assign(new Error("One or more positions are unavailable"), {
      status: 409,
    })
  }
  const responsibilityById = new Map(responsibilityResult.rows.map(row => [row.id, row]))
  const selectedWindows = new Map<string, ReturnType<typeof dutyWindow>[]>()
  for (const slot of normalizedSlots) {
    if (!slot.userId) continue
    const window = dutyWindow(event, responsibilityById.get(slot.responsibilityId))
    const windows = selectedWindows.get(slot.userId) || []
    if (windows.some(other => dutyWindowsOverlap(other, window))) {
      throw Object.assign(new Error("A member cannot fill overlapping positions"), { status: 409 })
    }
    windows.push(window)
    selectedWindows.set(slot.userId, windows)
  }
  for (const responsibility of responsibilityResult.rows) {
    if (responsibility.is_public_assignment) {
      throw Object.assign(
        new Error("Volunteer positions are managed through volunteer signups"),
        { status: 409 },
      )
    }
    await requireMinistryAccess(
      client,
      context.user,
      responsibility.ministry_id,
      true,
    )
    const positionSlots = normalizedSlots.filter(
      (slot: any) => slot.responsibilityId === responsibility.id,
    )
    if (positionSlots.length !== Number(responsibility.quantity_needed)) {
      throw Object.assign(
        new Error("Every position slot must be included, even when left blank"),
        { status: 400 },
      )
    }
  }

  const activeAssignments = await client.query(
    `
      SELECT assignment.id, assignment.responsibility_id, assignment.user_id
      FROM responsibility_assignments assignment
      LEFT JOIN ministry_accounts member ON member.id = assignment.user_id
      WHERE assignment.event_id = $1
        AND assignment.responsibility_id = ANY($2::UUID[])
        AND assignment.status = ANY($3)
        AND COALESCE(assignment.signup_source, '') <> 'public_link'
        AND COALESCE(member.is_volunteer_profile, false) = false
      FOR UPDATE
    `,
    [event.id, responsibilityIds, ACTIVE_ASSIGNMENT_STATUSES],
  )

  const activeById = new Map(
    activeAssignments.rows.map((assignment) => [assignment.id, assignment]),
  )
  const retainedAssignmentIds = new Set(
    normalizedSlots
      .filter((slot: any) => {
        const current = slot.assignmentId
          ? activeById.get(slot.assignmentId)
          : null
        return current &&
          current.responsibility_id === slot.responsibilityId &&
          current.user_id === slot.userId
      })
      .map((slot: any) => slot.assignmentId),
  )
  const cancelledIds = activeAssignments.rows
    .filter((assignment) => !retainedAssignmentIds.has(assignment.id))
    .map((assignment) => assignment.id)
  if (cancelledIds.length) {
    await client.query(
      `
        UPDATE responsibility_assignments
        SET status = 'cancelled', updated_at = now()
        WHERE id = ANY($1::UUID[])
      `,
      [cancelledIds],
    )
  }

  await client.query(
    `
      UPDATE event_responsibilities responsibility
      SET status = CASE
            WHEN responsibility.unlimited_capacity THEN 'open'
            WHEN (
              SELECT COALESCE(sum(quantity), 0)
              FROM responsibility_assignments assignment
              WHERE assignment.responsibility_id = responsibility.id
                AND assignment.status NOT IN ('declined', 'cancelled')
            ) >= responsibility.quantity_needed THEN 'filled'
            ELSE 'open'
          END,
          updated_at = now()
      WHERE responsibility.id = ANY($1::UUID[])
    `,
    [responsibilityIds],
  )

  const assignmentIds: string[] = []
  for (const slot of normalizedSlots) {
    if (!slot.userId || retainedAssignmentIds.has(slot.assignmentId)) continue
    const result = await assignMemberToResponsibility(client, context, event, {
      responsibilityId: slot.responsibilityId,
      userId: slot.userId,
    })
    assignmentIds.push(result.assignmentId)
  }
  await writeSchedulingAudit(client, context, {
    action: "event.assignments_saved",
    entityType: "event",
    entityId: event.id,
    ministryId: event.ministry_id,
    beforeData: { cancelledAssignmentIds: cancelledIds },
    afterData: {
      positions: normalizedSlots.map((slot: any) => ({
        responsibilityId: slot.responsibilityId,
        userId: slot.userId,
      })),
    },
  })
  const automaticReview =
    event.recurrence_group_id && event.status === "draft"
      ? await fillAndReviewAutomaticSchedule(client, context, event.id)
      : null
  return {
    message: "Assignments saved",
    assignmentIds,
    eventIds: [event.id],
    publishedEventIds: automaticReview?.published ? [event.id] : [],
  }
}

const matchingConflictCandidates = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const sourceEventId = cleanText(body.eventId, 100)
  const responsibilityId = cleanText(body.responsibilityId, 100)
  const userId = cleanText(body.userId, 100)
  const replacedUserId = cleanText(body.replacedUserId, 100) || null
  if (!sourceEventId || !responsibilityId || !userId) {
    throw Object.assign(
      new Error("Event, responsibility, and replacement member are required"),
      { status: 400 },
    )
  }
  const sourceResult = await client.query(
    `
      SELECT
        event.id AS event_id,
        event.ministry_id AS event_ministry_id,
        event.recurrence_group_id,
        event.start_time,
        responsibility.template_responsibility_id,
        responsibility.name AS responsibility_name,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id
      FROM events event
      JOIN event_responsibilities responsibility
        ON responsibility.event_id = event.id
      WHERE event.id = $1
        AND responsibility.id = $2
        AND responsibility.status <> 'cancelled'
      LIMIT 1
    `,
    [sourceEventId, responsibilityId],
  )
  const source = sourceResult.rows[0]
  if (!source) {
    throw Object.assign(new Error("Position not found"), { status: 404 })
  }
  if (!source.recurrence_group_id || !source.template_responsibility_id) {
    throw Object.assign(
      new Error("This position is not part of a repeating template schedule"),
      { status: 409 },
    )
  }
  await requireMinistryAccess(client, context.user, source.ministry_id, true)

  const targetResult = await client.query(
    `
      SELECT
        event.id AS event_id,
        event.title,
        event.start_time,
        event.end_time,
        event.status,
        event.ministry_id AS event_ministry_id,
        responsibility.id AS responsibility_id,
        responsibility.name AS responsibility_name,
        responsibility.quantity_needed,
        responsibility.required_ministry_level_id,
        responsibility.relative_start_minutes,
        COALESCE(responsibility.ministry_id, event.ministry_id) AS ministry_id,
        COALESCE((
          SELECT sum(assignment.quantity)
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status NOT IN ('declined', 'cancelled')
        ), 0)::INT AS assigned_quantity,
        (
          SELECT assignment.id
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.user_id = $5
            AND assignment.status = ANY($6)
          LIMIT 1
        ) AS replace_assignment_id
      FROM events event
      JOIN event_responsibilities responsibility
        ON responsibility.event_id = event.id
       AND responsibility.template_responsibility_id = $3
      WHERE event.recurrence_group_id = $1
        AND event.id <> $2
        AND event.start_time >= $4
        AND event.status IN ('draft', 'published')
        AND responsibility.status <> 'cancelled'
      ORDER BY event.start_time
    `,
    [
      source.recurrence_group_id,
      source.event_id,
      source.template_responsibility_id,
      source.start_time,
      replacedUserId,
      ACTIVE_ASSIGNMENT_STATUSES,
    ],
  )
  const eligible: any[] = []
  const skipped: any[] = []
  for (const target of targetResult.rows) {
    if (
      Number(target.assigned_quantity) >= Number(target.quantity_needed) &&
      !target.replace_assignment_id
    ) {
      skipped.push({
        eventId: target.event_id,
        title: target.title,
        startTime: target.start_time,
        reason: "Position is already filled",
      })
      continue
    }
    const memberResult = await client.query(
      `
        SELECT member.id
        FROM ministry_members membership
        JOIN ministry_accounts member ON member.id = membership.user_id
        LEFT JOIN ministry_levels required_level ON required_level.id = $8
        LEFT JOIN ministry_levels granted_level ON granted_level.id = membership.highest_level_id
        WHERE membership.ministry_id = $1
          AND membership.user_id = $2
          AND membership.status = 'active'
          AND membership.serving_preference <> 'cannot_serve'
          AND COALESCE(member.is_volunteer_profile, false) = false
          AND (
            required_level.id IS NULL
            OR (
              granted_level.ministry_id = $1
              AND granted_level.rank_order >= required_level.rank_order
            )
          )
          AND NOT EXISTS (
            SELECT 1 FROM availability_blocks block
            WHERE block.user_id = member.id
              AND block.status = 'active'
              AND (block.ministry_id IS NULL OR block.ministry_id = $1)
              AND block.start_date <= $3::DATE
              AND block.end_date >= $3::DATE
          )
          AND NOT EXISTS (
            SELECT 1 FROM responsibility_assignments assignment
            WHERE assignment.user_id = member.id
              AND assignment.event_id = $5
              AND assignment.status = ANY($4)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM responsibility_assignments assignment
            JOIN events other_event ON other_event.id = assignment.event_id
            JOIN event_responsibilities other_responsibility
              ON other_responsibility.id = assignment.responsibility_id
            WHERE assignment.user_id = member.id
              AND assignment.status = ANY($4)
              AND other_event.id <> $5
              AND other_event.status NOT IN ('cancelled', 'archived')
              AND other_event.start_time
                + COALESCE(other_responsibility.relative_start_minutes, 0)
                  * INTERVAL '1 minute' < $7
              AND other_event.end_time >
                $6::TIMESTAMPTZ + COALESCE($9::INT, 0) * INTERVAL '1 minute'
          )
        LIMIT 1
      `,
      [
        target.ministry_id,
        userId,
        toChapelDateKey(target.start_time),
        ACTIVE_ASSIGNMENT_STATUSES,
        target.event_id,
        target.start_time,
        target.end_time,
        target.required_ministry_level_id,
        Number(target.relative_start_minutes || 0),
      ],
    )
    const item = {
      eventId: target.event_id,
      title: target.title,
      startTime: target.start_time,
      responsibilityId: target.responsibility_id,
      responsibilityName: target.responsibility_name,
      replaceAssignmentId: target.replace_assignment_id || null,
    }
    if (memberResult.rowCount) eligible.push(item)
    else skipped.push({ ...item, reason: "Member is unavailable, already scheduled, or below the required level" })
  }
  return { source, userId, replacedUserId, eligible, skipped }
}

const applyMatchingConflictResolution = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const preview = await matchingConflictCandidates(client, context, body)
  const applied: any[] = []
  const skipped = [...preview.skipped]
  const bulkResolutionId = randomUUID()
  const publishedEventIds: string[] = []
  for (const target of preview.eligible) {
    const eventResult = await client.query(
      `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
      [target.eventId],
    )
    if (target.replaceAssignmentId) {
      await client.query(
        `
          UPDATE responsibility_assignments
          SET status = 'cancelled', updated_at = now()
          WHERE id = $1
            AND event_id = $2
        `,
        [target.replaceAssignmentId, target.eventId],
      )
      await writeSchedulingAudit(client, context, {
        action: "responsibility_assignment.replaced_across_series",
        entityType: "responsibility_assignment",
        entityId: target.replaceAssignmentId,
        ministryId: preview.source.ministry_id,
        beforeData: {
          userId: preview.replacedUserId,
          status: "assigned",
        },
        afterData: { status: "cancelled" },
        metadata: {
          bulkResolutionId,
          eventId: target.eventId,
          replacementUserId: preview.userId,
        },
      })
    }
    const result = await assignMemberToResponsibility(
      client,
      context,
      eventResult.rows[0],
      {
        responsibilityId: target.responsibilityId,
        userId: preview.userId,
      },
    )
    const schedule = await fillAndReviewAutomaticSchedule(
      client,
      context,
      target.eventId,
    )
    if (eventResult.rows[0].status === "draft" && schedule.published) {
      publishedEventIds.push(target.eventId)
    }
    applied.push({ ...target, assignmentId: result.assignmentId })
  }
  await writeSchedulingAudit(client, context, {
    action: "event.matching_conflicts_resolved",
    entityType: "event",
    entityId: preview.source.event_id,
    ministryId: preview.source.ministry_id,
    afterData: {
      replacementUserId: preview.userId,
      appliedEventIds: applied.map((item) => item.eventId),
      skippedEventIds: skipped.map((item) => item.eventId),
    },
    metadata: {
      bulkResolutionId,
      templateResponsibilityId: preview.source.template_responsibility_id,
      responsibilityName: preview.source.responsibility_name,
    },
  })
  return {
    message: `${applied.length} matching schedule${applied.length === 1 ? "" : "s"} updated`,
    applied,
    skipped,
    publishedEventIds,
  }
}

const validateRequiredMinistryLevel = async (
  client: PoolClient,
  requiredLevelId: string | null,
  ministryId: string,
) => {
  if (!requiredLevelId) return
  const result = await client.query(
    `
      SELECT id
      FROM ministry_levels
      WHERE id = $1
        AND ministry_id = $2
        AND status = 'active'
      LIMIT 1
    `,
    [requiredLevelId, ministryId],
  )
  if (!result.rowCount) {
    throw Object.assign(
      new Error("Select an active level from this responsibility's ministry"),
      { status: 400 },
    )
  }
}

const validateRequiredGroup = async (
  client: PoolClient,
  requiredGroupId: string | null,
  ministryId: string,
) => {
  if (!requiredGroupId) return
  const result = await client.query(
    `SELECT 1 FROM ministry_groups WHERE id = $1 AND ministry_id = $2 AND status = 'active'`,
    [requiredGroupId, ministryId],
  )
  if (!result.rowCount) {
    throw Object.assign(new Error("Select an active group from this responsibility's ministry"), { status: 400 })
  }
}

const normalizeResponsibilityForAudience = (body: any, isPublicAssignment: boolean) =>
  normalizeEventResponsibility(isPublicAssignment ? {
    ...body,
    assignmentMode: "standard",
    isRequired: false,
    substitutionAllowed: false,
    requiredLevelId: null,
    requiredGroupId: null,
    preferredAssigneeUserId: null,
  } : { ...body, approvalRequired: false })

const mutateEventResponsibility = async (
  client: PoolClient,
  context: any,
  event: any,
  body: any,
) => {
  if (["cancelled", "completed", "archived"].includes(event.status)) {
    throw Object.assign(
      new Error("Responsibilities cannot be changed for this event"),
      { status: 409 },
    )
  }

  if (body.action === "add_responsibility") {
    const isPublicAssignment = body.isPublicAssignment === true
    const ministryId = isPublicAssignment ? null : cleanText(body.ministryId, 100)
    if (isPublicAssignment) {
      await requireMinistryAccess(client, context.user, event.ministry_id, true)
      if (!["volunteers", "both"].includes(event.participation_type) || event.visibility === "private") {
        throw Object.assign(new Error("This event does not accept public volunteers"), { status: 400 })
      }
    } else if (!ministryId) {
      throw Object.assign(new Error("Ministry is required"), { status: 400 })
    }
    if (ministryId) {
      await requireMinistryAccess(client, context.user, ministryId, true)
      const participantResult = await client.query(
        `
          SELECT ministry_id
          FROM event_ministries
          WHERE event_id = $1
            AND ministry_id = $2
            AND schedule_status <> 'cancelled'
          FOR UPDATE
        `,
        [event.id, ministryId],
      )
      if (!participantResult.rowCount) {
        throw Object.assign(
          new Error("This ministry is not participating in the event"),
          { status: 400 },
        )
      }
    }

    const input = normalizeResponsibilityForAudience(body, isPublicAssignment)
    if (
      input.assignmentMode === "all_active_members" &&
      !["owner", "super_admin"].includes(context.user.global_role)
    ) {
      throw Object.assign(
        new Error("Only a Super Admin can call all active members"),
        { status: 403 },
      )
    }
    if (ministryId) {
      await validateRequiredMinistryLevel(client, input.requiredLevelId, ministryId)
      await validateRequiredGroup(client, input.requiredGroupId, ministryId)
    }
    const options = isPublicAssignment || input.responsibilityType === "time_slot" ? volunteerOptions(body) : {}
    const rows = expandShifts([{ responsibility_type: input.responsibilityType, quantity_needed: input.quantityNeeded,
      relative_start_minutes: input.relativeStartMinutes, volunteer_options: options }])
    const createdRows = []
    for (const row of rows) {
      const createdResult = await client.query(
        `
          INSERT INTO event_responsibilities (
            event_id,
            ministry_id,
            template_responsibility_id,
            name,
            responsibility_type,
            quantity_needed,
            approval_required,
            substitution_allowed,
            assignment_mode,
            preferred_assignee_user_id,
            is_required,
            required_ministry_level_id,
            required_group_id,
            relative_start_minutes,
            instructions,
            sort_order,
            status,
            is_public_assignment,
            description, volunteer_options
          )
          VALUES (
            $1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
            (
              SELECT COALESCE(max(sort_order), -1) + 1
              FROM event_responsibilities
              WHERE event_id = $1
                AND ministry_id IS NOT DISTINCT FROM $2::UUID
            ),
            'open', $15, $16, $17
          )
          RETURNING *
        `,
        [
          event.id,
          ministryId,
          input.name,
          input.responsibilityType,
          row.quantity_needed,
          input.approvalRequired,
          input.substitutionAllowed,
          input.assignmentMode,
          input.preferredAssigneeUserId,
          input.isRequired,
          input.requiredLevelId,
          input.requiredGroupId,
          row.relative_start_minutes,
          isPublicAssignment ? null : input.instructions,
          isPublicAssignment,
          isPublicAssignment ? input.instructions : null,
          JSON.stringify(row.volunteer_options),
        ],
      )
      createdRows.push(createdResult.rows[0])
    }
    const created = createdRows[0]
    if (rows.length > 1 || rows[0].volunteer_options.minutes) {
      await client.query("UPDATE events SET end_time = greatest(end_time, $2) WHERE id = $1",
        [event.id, shiftEnd(new Date(event.start_time), new Date(event.end_time), rows)])
    }
    if (ministryId) {
      await syncAllAvailableMemberAssignments(client, context, event.id)
      await markEventMinistryChanged(client, event.id, ministryId)
    }
    await writeSchedulingAudit(client, context, {
      action: "event_responsibility.created",
      entityType: "event_responsibility",
      entityId: created.id,
      ministryId,
      afterData: created,
      metadata: {
        eventId: event.id,
        source: "event_override",
      },
    })
    return "Responsibility added to this event"
  }

  const responsibilityId = cleanText(body.responsibilityId, 100)
  if (!responsibilityId) {
    throw Object.assign(new Error("Responsibility is required"), {
      status: 400,
    })
  }
  const responsibilityResult = await client.query(
    `
      SELECT
        responsibility.*,
        (
          SELECT COALESCE(sum(assignment.quantity),0)::INT
          FROM responsibility_assignments assignment
          WHERE assignment.responsibility_id = responsibility.id
            AND assignment.status IN (
              'interested', 'pending', 'assigned', 'confirmed',
              'change_requested', 'completed'
            )
        ) AS assigned_quantity
      FROM event_responsibilities responsibility
      WHERE responsibility.id = $1
        AND responsibility.event_id = $2
      FOR UPDATE
    `,
    [responsibilityId, event.id],
  )
  const responsibility = responsibilityResult.rows[0]
  if (!responsibility) {
    throw Object.assign(new Error("Responsibility not found"), {
      status: 404,
    })
  }
  const isPublicAssignment = responsibility.is_public_assignment
  await requireMinistryAccess(
    client, context.user,
    isPublicAssignment ? event.ministry_id : responsibility.ministry_id,
    true,
  )
  if (responsibility.status === "cancelled") {
    throw Object.assign(new Error("Responsibility is already cancelled"), {
      status: 409,
    })
  }

  if (body.action === "update_responsibility") {
    const input = normalizeResponsibilityForAudience(body, isPublicAssignment)
    if (
      input.assignmentMode === "all_active_members" &&
      !["owner", "super_admin"].includes(context.user.global_role)
    ) {
      throw Object.assign(
        new Error("Only a Super Admin can call all active members"),
        { status: 403 },
      )
    }
    await validateRequiredMinistryLevel(
      client,
      input.requiredLevelId,
      responsibility.ministry_id,
    )
    await validateRequiredGroup(
      client,
      input.requiredGroupId,
      responsibility.ministry_id,
    )
    const updateScope =
      body.updateScope === "this_and_future"
        ? "this_and_future"
        : "this_event"
    let responsibilitiesToUpdate = [responsibility]
    if (updateScope === "this_and_future") {
      if (!event.recurrence_group_id) {
        throw Object.assign(
          new Error("This event is not part of a repeating series"),
          { status: 409 },
        )
      }
      const futureResult = await client.query(
        `
          SELECT responsibility.*,
            (
              SELECT COALESCE(sum(assignment.quantity),0)::INT
              FROM responsibility_assignments assignment
              WHERE assignment.responsibility_id = responsibility.id
                AND assignment.status IN (
                  'interested', 'pending', 'assigned', 'confirmed',
                  'change_requested', 'completed'
                )
            ) AS assigned_quantity
          FROM events future_event
          JOIN event_responsibilities responsibility
            ON responsibility.event_id = future_event.id
          WHERE future_event.recurrence_group_id = $1
            AND COALESCE(future_event.recurrence_anchor_at, future_event.start_time) > $2
            AND future_event.status IN ('draft', 'published')
            AND responsibility.status <> 'cancelled'
            AND responsibility.is_public_assignment = $8
            AND (
              ($3::UUID IS NOT NULL
                AND responsibility.template_responsibility_id = $3)
              OR
              ($3::UUID IS NULL
                AND responsibility.template_responsibility_id IS NULL
                AND responsibility.ministry_id IS NOT DISTINCT FROM $4::UUID
                AND responsibility.sort_order = $5
                AND responsibility.name = $6
                AND responsibility.responsibility_type = $7)
            )
          ORDER BY COALESCE(future_event.recurrence_anchor_at, future_event.start_time),
            future_event.id
          FOR UPDATE
        `,
        [
          event.recurrence_group_id,
          event.recurrence_anchor_at || event.start_time,
          responsibility.template_responsibility_id,
          responsibility.ministry_id,
          responsibility.sort_order,
          responsibility.name,
          responsibility.responsibility_type,
          isPublicAssignment,
        ],
      )
      responsibilitiesToUpdate = [
        responsibility,
        ...futureResult.rows.filter(row => row.volunteer_options?.index === responsibility.volunteer_options?.index),
      ]
    }

    for (const target of responsibilitiesToUpdate) {
      if (
        !target.unlimited_capacity &&
        !EXPECTED_ATTENDANCE_MODES.includes(input.assignmentMode) &&
        input.assignmentMode === target.assignment_mode &&
        input.quantityNeeded < Number(target.assigned_quantity)
      ) {
        throw Object.assign(
          new Error(
            `Quantity cannot be lower than the number of active assignments for one of the affected events`,
          ),
          { status: 409 },
        )
      }
    }

    for (const target of responsibilitiesToUpdate) {
      const updatedResult = await client.query(
        `
          UPDATE event_responsibilities
          SET name = $2,
              responsibility_type = $3,
              quantity_needed = $4,
              approval_required = $5,
              substitution_allowed = $6,
              assignment_mode = $7,
              preferred_assignee_user_id = $8,
              is_required = $9,
              required_ministry_level_id = $10,
              required_group_id = $11,
              relative_start_minutes = $12,
              instructions = CASE WHEN is_public_assignment THEN instructions ELSE $13 END,
              description = CASE WHEN is_public_assignment THEN $13 ELSE description END,
              volunteer_options = $14,
              updated_at = now()
          WHERE id = $1
          RETURNING *
        `,
        [
          target.id,
          input.name,
          input.responsibilityType,
          input.quantityNeeded,
          input.approvalRequired,
          input.substitutionAllowed,
          input.assignmentMode,
          input.preferredAssigneeUserId,
          input.isRequired,
          input.requiredLevelId,
          input.requiredGroupId,
          input.relativeStartMinutes,
          input.instructions,
          JSON.stringify(input.responsibilityType === "time_slot"
            ? { ...volunteerOptions({ ...body, peoplePerSlot: input.quantityNeeded }), index: target.volunteer_options?.index ?? 0 }
            : isPublicAssignment ? volunteerOptions(body) : {}),
        ],
      )
      const updated = updatedResult.rows[0]
      if (input.assignmentMode !== target.assignment_mode) {
        await client.query(
          `UPDATE responsibility_assignments
           SET status = 'cancelled', updated_at = now()
           WHERE responsibility_id = $1
             AND status NOT IN ('declined', 'cancelled', 'replaced', 'completed')`,
          [target.id],
        )
      }
      if (!isPublicAssignment) {
        await syncAllAvailableMemberAssignments(client, context, target.event_id)
        await markEventMinistryChanged(client, target.event_id, target.ministry_id)
      }
      await writeSchedulingAudit(client, context, {
        action: "event_responsibility.updated",
        entityType: "event_responsibility",
        entityId: target.id,
        ministryId: target.ministry_id,
        beforeData: target,
        afterData: updated,
        metadata: {
          eventId: target.event_id,
          updateScope,
          effectiveFromEventId: event.id,
        },
      })
    }
    return updateScope === "this_and_future"
      ? `${responsibilitiesToUpdate.length} event responsibilities updated`
      : "Event responsibility updated"
  }

  await client.query(
    `
      UPDATE event_responsibilities
      SET status = 'cancelled',
          updated_at = now()
      WHERE id = $1
    `,
    [responsibilityId],
  )
  await client.query(
    `
      UPDATE responsibility_assignments
      SET status = 'cancelled',
          updated_at = now()
      WHERE responsibility_id = $1
        AND status NOT IN ('cancelled', 'completed')
    `,
    [responsibilityId],
  )
  if (!isPublicAssignment) {
    await markEventMinistryChanged(client, event.id, responsibility.ministry_id)
  }
  await writeSchedulingAudit(client, context, {
    action: "event_responsibility.cancelled",
    entityType: "event_responsibility",
    entityId: responsibilityId,
    ministryId: responsibility.ministry_id,
    beforeData: responsibility,
    afterData: { ...responsibility, status: "cancelled" },
    metadata: { eventId: event.id },
  })
  return "Responsibility cancelled and retained in history"
}

export const updateEvent = async (
  client: PoolClient,
  context: any,
  body: any,
  internalOptions: { templatePropagation?: boolean } = {},
) => {
  const eventId = cleanText(body.eventId, 100)
  const eventResult = await client.query(
    `SELECT e.*, (SELECT notes FROM event_public_notes WHERE event_id = e.id) AS public_notes FROM events e WHERE e.id = $1 FOR UPDATE`,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event) throw Object.assign(new Error("Event not found"), { status: 404 })

  if (!internalOptions.templatePropagation && (
    RESPONSIBILITY_ACTIONS.has(body.action) ||
    ["assign_member", "save_assignments", "auto_fill_event", "apply_matching_conflicts",
      "record_service_outcome", "configure_volunteer_signup"].includes(body.action)
  )) {
    await requireMinistryAccess(client, context.user, event.ministry_id, true)
  }

  if (body.action === "force_rsvp_reminder") {
    await requireMinistryAccess(client, context.user, event.ministry_id, true)
    if (event.status !== "published" || new Date(event.start_time).getTime() <= Date.now()) {
      throw Object.assign(new Error("RSVP reminders are available for upcoming published events"), { status: 409 })
    }
    const { alreadyQueued, recipientCount } = await queueManualRsvpReminder(client, event.id)
    if (alreadyQueued) {
      return { message: "An RSVP reminder was already queued today", rsvpReminderQueuedToday: true }
    }
    if (recipientCount === 0) {
      return { message: "No one is awaiting an RSVP reminder", rsvpReminderQueuedToday: false }
    }
    await writeSchedulingAudit(client, context, {
      action: "event.rsvp_reminder_queued",
      entityType: "event",
      entityId: event.id,
      ministryId: event.ministry_id,
      metadata: { recipientCount },
    })
    return {
      message: `RSVP reminder queued for ${recipientCount} ${recipientCount === 1 ? "recipient" : "recipients"}`,
      rsvpReminderQueuedToday: true,
    }
  }

  if (body.action === "set_rsvp_deadline") {
    await requireMinistryAccess(client, context.user, event.ministry_id, true)
    if (["cancelled", "completed", "archived"].includes(event.status)) {
      throw Object.assign(new Error("This event’s RSVP deadline can no longer be changed"), { status: 409 })
    }
    const confirmationDeadline = body.confirmationDeadline === null
      ? null
      : parseDate(body.confirmationDeadline, "RSVP deadline")
    if (confirmationDeadline && confirmationDeadline >= new Date(event.start_time)) {
      throw Object.assign(new Error("The RSVP deadline must be before the event starts"), { status: 400 })
    }
    const previous = event.confirmation_deadline_at
    if ((previous ? new Date(previous).getTime() : null) !== (confirmationDeadline?.getTime() ?? null)) {
      await client.query(
        `UPDATE events SET confirmation_deadline_at = $2, version = version + 1, updated_at = now() WHERE id = $1`,
        [event.id, confirmationDeadline],
      )
      await syncAttendanceCallRosters(client, event.id)
      await writeSchedulingAudit(client, context, {
        action: "event.rsvp_deadline_updated",
        entityType: "event",
        entityId: event.id,
        ministryId: event.ministry_id,
        beforeData: { confirmationDeadline: previous },
        afterData: { confirmationDeadline },
      })
    }
    return { message: "RSVP deadline updated", eventIds: [event.id], confirmationDeadline }
  }

  if (
    body.action === "replace_template" &&
    body.updateScope === "this_and_future"
  ) {
    if (!event.recurrence_group_id) {
      throw Object.assign(new Error("This event is not part of a repeating series"), {
        status: 409,
      })
    }
    if (!["owner", "super_admin"].includes(context.user.global_role)) {
      throw Object.assign(
        new Error("Only a Super Admin can change a repeating-event rule"),
        { status: 403 },
      )
    }
    if (event.recurrence_rule?.ongoing === true) {
      await client.query("SELECT id FROM event_recurring_series WHERE id = $1 FOR UPDATE", [event.recurrence_group_id])
    }
    const futureEvents = await client.query(
      `
        SELECT id
        FROM events
        WHERE recurrence_group_id = $1
          AND COALESCE(recurrence_anchor_at, start_time) >= $2
          AND status <> 'archived'
        ORDER BY COALESCE(recurrence_anchor_at, start_time), id
      `,
      [
        event.recurrence_group_id,
        event.recurrence_anchor_at || event.start_time,
      ],
    )
    const nextGroupId = randomUUID()
    const nextRule = {
      ...(event.recurrence_rule || {}),
      effectiveFrom: new Date(event.start_time).toISOString(),
      previousGroupId: event.recurrence_group_id,
    }
    if (futureEvents.rowCount) {
      await client.query(
        `
          UPDATE events
          SET recurrence_group_id = $2,
              recurrence_rule = $3::JSONB,
              recurrence_parent_group_id = $1,
              updated_at = now()
          WHERE id = ANY($4::UUID[])
        `,
        [
          event.recurrence_group_id,
          nextGroupId,
          JSON.stringify(nextRule),
          futureEvents.rows.map((futureEvent) => futureEvent.id),
        ],
      )
    }
    for (const futureEvent of futureEvents.rows) {
      await updateEvent(client, context, {
        ...body,
        eventId: futureEvent.id,
        updateScope: "this_event",
      })
    }
    if (nextRule.ongoing) {
      await client.query(
        `UPDATE event_recurring_series
         SET id = $2, event_input = event_input || $3::JSONB
         WHERE id = $1 AND stopped_at IS NULL`,
        [event.recurrence_group_id, nextGroupId, JSON.stringify({
          templateId: body.templateId,
          useTemplatePositions: true,
          assignments: [],
        })],
      )
    }
    return {
      message: `Template applied to ${futureEvents.rowCount || 0} future events`,
      eventIds: futureEvents.rows.map((futureEvent) => futureEvent.id),
    }
  }

  if (body.action === "request_substitute") {
    return requestAssignmentSubstitute(client, context, event, body)
  }

  if (body.action === "accept_substitute") {
    return acceptAssignmentSubstitute(client, context, event, body)
  }

  if (body.action === "confirm_my_assignments") {
    return confirmMyEventAssignments(client, context, event, body.assignmentIds)
  }

  if (body.action === "decline_assignment") {
    return declineAssignment(client, context, event, body)
  }

  if (body.action === "request_time_slot" || body.action === "set_member_signup") {
    if (body.action === "set_member_signup") {
      const publicTask = await client.query(`SELECT id FROM event_responsibilities WHERE id = $1 AND event_id = $2 AND is_public_assignment = true`, [cleanText(body.responsibilityId, 100), event.id])
      if (publicTask.rowCount) {
        if (typeof body.selected !== "boolean") throw Object.assign(new Error("Choose a signup state"), { status: 400 })
        return setPublicMemberSignup(client, context, event.id, body.responsibilityId, body.selected, body)
      }
      if (body.selected === false) return releaseMemberPosition(client, context, event, body)
      if (body.selected !== true) {
        throw Object.assign(new Error("Choose whether to take this slot"), { status: 400 })
      }
    }
    return assignMemberToResponsibility(client, context, event, body, true)
  }
  if (body.action === "assign_member") {
    return assignMemberToResponsibility(client, context, event, body)
  }

  if (body.action === "save_assignments") {
    const hasNotes = Object.hasOwn(body, "notes")
    if (hasNotes) {
      await requireMinistryAccess(client, context.user, event.ministry_id, true)
      if (event.visibility === "private" || ["cancelled", "completed", "archived"].includes(event.status)) {
        throw Object.assign(new Error("Notes cannot be changed for this event"), { status: 409 })
      }
      if (typeof body.notes !== "string" || body.notes.length > 2000) {
        throw Object.assign(new Error("Enter up to 2,000 characters for notes"), { status: 400 })
      }
      const notes = cleanText(body.notes, 2000) || null
      if (notes !== event.public_notes) {
        await saveEventNotes(client, event.id, notes)
        await client.query(
          "UPDATE events SET version = version + 1, updated_at = now() WHERE id = $1",
          [event.id],
        )
        await writeSchedulingAudit(client, context, {
          action: "event.notes_updated", entityType: "event", entityId: event.id,
          ministryId: event.ministry_id,
          beforeData: { notes: event.public_notes }, afterData: { notes },
        })
      }
    }
    const hasTitle = Object.hasOwn(body, "title")
    const title = hasTitle ? cleanText(body.title, 250) : event.title
    if (hasTitle) {
      await requireMinistryAccess(client, context.user, event.ministry_id, true)
      if (["cancelled", "completed", "archived"].includes(event.status)) {
        throw Object.assign(new Error("This event can no longer be renamed"), { status: 409 })
      }
      if (!title) {
        throw Object.assign(new Error("Event name is required"), { status: 400 })
      }
      if (title !== event.title) {
        await client.query(
          `UPDATE events SET title = $2, version = version + 1 WHERE id = $1`,
          [event.id, title],
        )
        await writeSchedulingAudit(client, context, {
          action: "event.renamed",
          entityType: "event",
          entityId: event.id,
          ministryId: event.ministry_id,
          beforeData: { title: event.title },
          afterData: { title },
        })
      }
    }
    if ((hasTitle || hasNotes) && Array.isArray(body.slots) && body.slots.length === 0) {
      return { message: "Changes saved", eventIds: [event.id] }
    }
    const result = await saveEventAssignments(client, context, event, body)
    return hasTitle ? { ...result, message: "Changes saved" } : result
  }

  if (body.action === "auto_fill_event") {
    const targetMinistryId = cleanText(body.ministryId, 100)
    if (!targetMinistryId) {
      throw Object.assign(new Error("Ministry is required"), { status: 400 })
    }
    await requireMinistryAccess(
      client,
      context.user,
      targetMinistryId,
      true,
    )
    const eventMinistryResult = await client.query(
      `
        SELECT 1
        WHERE $1::UUID = $2::UUID
          OR EXISTS (
            SELECT 1
            FROM event_ministries
            WHERE event_id = $3
              AND ministry_id = $2
          )
          OR EXISTS (
            SELECT 1
            FROM event_responsibilities
            WHERE event_id = $3
              AND ministry_id = $2
          )
      `,
      [event.ministry_id, targetMinistryId, event.id],
    )
    if (!eventMinistryResult.rowCount) {
      throw Object.assign(
        new Error("This ministry does not participate in the event"),
        { status: 409 },
      )
    }
    const schedule = await fillAndReviewAutomaticSchedule(
      client,
      context,
      event.id,
      [],
      targetMinistryId,
      "ministry_overview_auto_fill",
      false,
    )
    return {
      ...schedule,
      shortages: schedule.shortages.filter(
        (shortage) => shortage.ministryId === targetMinistryId,
      ),
    }
  }

  if (body.action === "apply_matching_conflicts") {
    return applyMatchingConflictResolution(client, context, body)
  }

  if (body.action === "save_roster") return saveRoster(client, context, event, body.entries)

  if (body.action === "record_service_outcome") {
    return recordServiceOutcome(client, context, event, body)
  }

  if (body.action === "decline_all_member_expectation") {
    return declineAllMemberExpectation(client, context, event, body)
  }

  if (body.action === "configure_volunteer_signup") {
    return configureVolunteerSignup(client, context, event, body)
  }

  if (RESPONSIBILITY_ACTIONS.has(body.action)) {
    return mutateEventResponsibility(client, context, event, body)
  }

  if (!internalOptions.templatePropagation) {
    await requireMinistryAccess(client, context.user, event.ministry_id, true)
  }

  if (body.action === "replace_template") {
    const nextTemplateId = cleanText(body.templateId, 100)
    const structure = await loadTemplateStructure(client, nextTemplateId)
    if (!internalOptions.templatePropagation) {
      await requireMinistryAccess(
        client,
        context.user,
        structure.template.ministry_id,
        true,
      )
    }
    const currentResponsibilities = await client.query(
      `
        SELECT *
        FROM event_responsibilities
        WHERE event_id = $1
          AND status <> 'cancelled'
        ORDER BY sort_order
      `,
      [eventId],
    )
    const currentByTemplateId = new Map(
      currentResponsibilities.rows
        .filter((responsibility) => responsibility.template_responsibility_id)
        .map((responsibility) => [
          [responsibility.template_responsibility_id, responsibility.volunteer_options?.index ?? 0].join("|"),
          responsibility,
        ]),
    )
    const currentByKey = new Map(
      currentResponsibilities.rows.map((responsibility) => [
        [
          responsibility.ministry_id || event.ministry_id,
          responsibility.name.toLowerCase(), responsibility.volunteer_options?.index ?? 0,
          responsibility.responsibility_type,
        ].join("|"),
        responsibility,
      ]),
    )
    const retainedIds = new Set<string>()
    const added: string[] = []
    const preserved: string[] = []
    const cancelledAssignmentIds: string[] = []

    for (const responsibility of expandShifts(structure.responsibilities)) {
      const key = [
        responsibility.ministry_id,
        responsibility.name.toLowerCase(), responsibility.volunteer_options?.index ?? 0,
        responsibility.responsibility_type,
      ].join("|")
      const existing =
        currentByTemplateId.get([responsibility.id, responsibility.volunteer_options?.index ?? 0].join("|")) || currentByKey.get(key)
      if (existing) {
        if (
          (existing.assignment_mode || "standard") !==
          (responsibility.assignment_mode || "standard")
        ) {
          const incompatibleAssignments = await client.query(
            `SELECT id FROM responsibility_assignments
             WHERE responsibility_id = $1
               AND status = ANY($2)`,
            [existing.id, ACTIVE_ASSIGNMENT_STATUSES],
          )
          cancelledAssignmentIds.push(
            ...incompatibleAssignments.rows.map((assignment) => assignment.id),
          )
          await client.query(
            `UPDATE responsibility_assignments
             SET status = 'cancelled', updated_at = now()
             WHERE responsibility_id = $1
               AND status = ANY($2)`,
            [existing.id, ACTIVE_ASSIGNMENT_STATUSES],
          )
        }
        retainedIds.add(existing.id)
        preserved.push(existing.name)
        await client.query(
          `
            UPDATE event_responsibilities
            SET template_responsibility_id = $2,
                name = $3,
                description = $4,
                responsibility_type = $5,
                quantity_needed = $6,
                approval_required = $7,
                substitution_allowed = $8,
                assignment_mode = $9,
                is_required = $10,
                required_ministry_level_id = $11,
                required_group_id = $12,
                relative_start_minutes = $13,
                instructions = $14,
                sort_order = $15, volunteer_options = $16, is_public_assignment = $17,
                updated_at = now()
            WHERE id = $1
          `,
          [
            existing.id,
            responsibility.id,
            responsibility.name,
            responsibility.description || null,
            responsibility.responsibility_type || "position",
            Number(responsibility.quantity_needed) || 1,
            Boolean(responsibility.approval_required),
            responsibility.substitution_allowed !== false,
            responsibility.assignment_mode || "standard",
            responsibility.is_required !== false,
            responsibility.required_ministry_level_id || null,
            responsibility.required_group_id || null,
            Number(responsibility.relative_start_minutes) || 0,
            responsibility.instructions || null,
            Number(responsibility.sort_order) || 0,
            JSON.stringify(responsibility.volunteer_options || {}),
            isPublicTask(responsibility, structure.template.participation_type, event.visibility),
          ],
        )
      } else {
        added.push(responsibility.name)
        await client.query(
          `
            INSERT INTO event_responsibilities (
              event_id,
              ministry_id,
              template_responsibility_id,
              name,
              description,
              responsibility_type,
              quantity_needed,
              approval_required,
              substitution_allowed,
              assignment_mode,
              is_required,
              required_ministry_level_id,
              required_group_id,
              relative_start_minutes,
              instructions,
              sort_order,
              status, volunteer_options, is_public_assignment
            )
            VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'open', $17, $18
            )
          `,
          [
            eventId,
            responsibility.ministry_id,
            responsibility.id,
            responsibility.name,
            responsibility.description || null,
            responsibility.responsibility_type || "position",
            Number(responsibility.quantity_needed) || 1,
            Boolean(responsibility.approval_required),
            responsibility.substitution_allowed !== false,
            responsibility.assignment_mode || "standard",
            responsibility.is_required !== false,
            responsibility.required_ministry_level_id || null,
            responsibility.required_group_id || null,
            Number(responsibility.relative_start_minutes) || 0,
            responsibility.instructions || null,
            Number(responsibility.sort_order) || 0,
            JSON.stringify(responsibility.volunteer_options || {}),
            isPublicTask(responsibility, structure.template.participation_type, event.visibility),
          ],
        )
      }
    }

    const removed = currentResponsibilities.rows.filter(
      (responsibility) =>
        responsibility.template_responsibility_id &&
        !retainedIds.has(responsibility.id),
    )
    if (removed.length) {
      const removedIds = removed.map((responsibility) => responsibility.id)
      const cancelledAssignments = await client.query(
        `SELECT id FROM responsibility_assignments
         WHERE responsibility_id = ANY($1::UUID[])
           AND status = ANY($2)`,
        [removedIds, ACTIVE_ASSIGNMENT_STATUSES],
      )
      cancelledAssignmentIds.push(
        ...cancelledAssignments.rows.map((assignment) => assignment.id),
      )
      await client.query(
        `
          UPDATE event_responsibilities
          SET status = 'cancelled', updated_at = now()
          WHERE id = ANY($1::UUID[])
        `,
        [removedIds],
      )
      await client.query(
        `
          UPDATE responsibility_assignments
          SET status = 'cancelled', updated_at = now()
          WHERE responsibility_id = ANY($1::UUID[])
            AND status = ANY($2)
        `,
        [removedIds, ACTIVE_ASSIGNMENT_STATUSES],
      )
    }

    const nextMinistryIds = structure.blocks.map(
      (block: any) => block.ministry_id,
    )
    await client.query(
      `
        UPDATE event_ministries
        SET schedule_status = 'cancelled', updated_at = now()
        WHERE event_id = $1
          AND NOT (ministry_id = ANY($2::UUID[]))
      `,
      [eventId, nextMinistryIds],
    )
    for (const block of structure.blocks) {
      const replacedBlock = await client.query(
        `
          INSERT INTO event_ministries (
            event_id,
            ministry_id,
            template_ministry_id,
            is_required,
            schedule_status,
            instructions
          )
          VALUES ($1, $2, $3, $4, 'generated', $5)
          ON CONFLICT (event_id, ministry_id) DO UPDATE SET
            template_ministry_id = excluded.template_ministry_id,
            is_required = excluded.is_required,
            schedule_status = CASE
              WHEN event_ministries.schedule_status = 'cancelled'
                THEN 'generated'
              ELSE event_ministries.schedule_status
            END,
            instructions = excluded.instructions,
            updated_at = now()
          RETURNING id
        `,
        [
          eventId,
          block.ministry_id,
          block.id,
          block.is_required !== false,
          block.instructions || null,
        ],
      )
      await client.query(`DELETE FROM event_ministry_groups WHERE event_ministry_id = $1`, [replacedBlock.rows[0].id])
      for (const groupId of block.group_ids || []) {
        await client.query(`INSERT INTO event_ministry_groups (event_ministry_id, group_id) VALUES ($1, $2)`, [replacedBlock.rows[0].id, groupId])
      }
    }

    await client.query(
      `
        UPDATE events
        SET ministry_id = $2,
            template_id = $3,
            template_version = $4,
            title = $5,
            participation_type = $6,
            end_time = $7,
            version = version + 1,
            updated_at = now()
        WHERE id = $1
      `,
      [
        eventId,
        structure.template.ministry_id,
        structure.template.id,
        structure.template.version,
        structure.template.name,
        structure.template.participation_type,
        shiftEnd(new Date(event.start_time), new Date(event.end_time), structure.responsibilities),
      ],
    )
    if (["volunteers", "both"].includes(structure.template.participation_type)) {
      await ensureDefaultGeneralVolunteer(client, eventId)
      await openDefaultVolunteerSignup(client, eventId)
    }
    await syncAllAvailableMemberAssignments(client, context, eventId)
    await writeSchedulingAudit(client, context, {
      action: "event.template_replaced",
      entityType: "event",
      entityId: eventId,
      ministryId: structure.template.ministry_id,
      beforeData: {
        templateId: event.template_id,
        templateVersion: event.template_version,
      },
      afterData: {
        templateId: structure.template.id,
        templateVersion: Number(structure.template.version),
        preserved,
        added,
        removed: removed.map((responsibility) => responsibility.name),
      },
    })
    return {
      message: "Template applied",
      eventIds: [eventId],
      cancelledAssignmentIds,
      removedPositionCount: removed.length,
    }
  }

  if (body.action === "set_status" || body.action === "delete_event") {
    const deleteEvent = body.action === "delete_event"
    if (deleteEvent && event.status === "archived") {
      return { message: "Event deleted", eventIds: [eventId], affectedAssignmentIds: [] }
    }
    const status = deleteEvent ? "archived" : cleanText(body.status, 30)
    const stopAssignments = deleteEvent || status === "cancelled"
    if (!EVENT_STATUSES.has(status)) {
      throw Object.assign(new Error("Invalid event status"), { status: 400 })
    }
    if (status === "published") {
      const prioryEnabled = await client.query(
        `SELECT enabled FROM priory_integration_settings WHERE setting_key='primary'`,
      )
      if (prioryEnabled.rows[0]?.enabled) {
        const priestResponsibilities = await client.query(
          `SELECT responsibility.id, responsibility.relative_start_minutes,
             COALESCE(responsibility.ministry_id, $2) AS ministry_id,
             assignment.user_id
           FROM event_responsibilities responsibility
           JOIN ministries ministry ON ministry.id=COALESCE(responsibility.ministry_id, $2)
           LEFT JOIN responsibility_assignments assignment
             ON assignment.responsibility_id=responsibility.id
            AND assignment.status NOT IN ('declined','cancelled')
           WHERE responsibility.event_id=$1 AND responsibility.status <> 'cancelled'
             AND ministry.slug='priests'`,
          [eventId, event.ministry_id],
        )
        if (priestResponsibilities.rowCount &&
            priestResponsibilities.rows.some((responsibility) => !responsibility.user_id)) {
          throw Object.assign(
            new Error("Assign an allocated priest before publishing this event"),
            { status: 409, prioryAllocationRequired: true },
          )
        }
        for (const responsibility of priestResponsibilities.rows) {
          await assertPriestAllocation(
            client,
            responsibility.ministry_id,
            responsibility.user_id,
            new Date(
              new Date(event.start_time).getTime() +
                Number(responsibility.relative_start_minutes || 0) * 60_000,
            ),
            new Date(event.end_time),
          )
        }
      }
    }
    const affectedAssignmentIds = stopAssignments
      ? (await client.query(
          `SELECT id FROM responsibility_assignments
           WHERE event_id = $1 AND status = ANY($2)`,
          [eventId, ACTIVE_ASSIGNMENT_STATUSES],
        )).rows.map((assignment) => assignment.id)
      : []
    await client.query(
      `
      UPDATE events
        SET status = $2,
            published_at = CASE WHEN $2 = 'published' THEN now() ELSE published_at END,
            version = version + 1,
            updated_at = now()
        WHERE id = $1
      `,
      [eventId, status],
    )
    await client.query(
      `
        UPDATE event_ministries
        SET schedule_status = CASE
              WHEN $2 = 'published' THEN 'published'
              WHEN $2 = 'cancelled' OR $2 = 'archived' THEN 'cancelled'
              WHEN $2 = 'completed' THEN 'completed'
              ELSE 'generated'
            END,
            published_by = CASE
              WHEN $2 = 'published' THEN $3
              ELSE published_by
            END,
            published_at = CASE
              WHEN $2 = 'published' THEN now()
              ELSE published_at
            END,
            updated_at = now()
        WHERE event_id = $1
      `,
      [eventId, status, context.user.id],
    )
    if (status === "published") {
      await openDefaultVolunteerSignup(client, eventId)
    }
    if (stopAssignments) {
      await client.query(
        `
          UPDATE event_responsibilities
          SET status = 'cancelled', updated_at = now()
          WHERE event_id = $1
            AND status <> 'cancelled'
        `,
        [eventId],
      )
      await client.query(
        `
          UPDATE responsibility_assignments
          SET status = 'cancelled', updated_at = now()
          WHERE event_id = $1
            AND status NOT IN ('cancelled', 'completed')
        `,
        [eventId],
      )
      await client.query(
        `UPDATE ministry_alerts
         SET delivery_status = 'skipped', next_attempt_at = NULL, updated_at = now()
         WHERE event_id = $1
           AND kind IN ('attendance_call_published', 'day_before_schedule_reminder', 'final_schedule_reminder')
           AND delivery_status IN ('pending', 'retry', 'failed')`,
        [eventId],
      )
    }
    await writeSchedulingAudit(client, context, {
      action: `event.${status}`,
      entityType: "event",
      entityId: eventId,
      ministryId: event.ministry_id,
      beforeData: { status: event.status },
      afterData: { status },
    })
    return {
      message: deleteEvent ? "Event deleted" : `Event ${status}`,
      eventIds: [eventId],
      publishedEventIds: status === "published" ? [eventId] : [],
      affectedAssignmentIds,
    }
  }

  const title = Object.hasOwn(body, "title") ? cleanText(body.title, 250) : event.title
  const participationType = PARTICIPATION_TYPES.has(body.participationType)
    ? body.participationType
    : event.participation_type
  const visibility = EVENT_VISIBILITIES.has(body.visibility)
    ? body.visibility
    : event.visibility || "public"
  const start = parseDate(body.startTime, "Start time")
  const end = parseDate(body.endTime, "End time")
  if (!title) {
    throw Object.assign(new Error("Event title is required"), { status: 400 })
  }
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const confirmationDeadline = body.confirmationDeadline
    ? parseDate(body.confirmationDeadline, "Confirmation deadline")
    : null
  if (confirmationDeadline && confirmationDeadline >= start) {
    throw Object.assign(
      new Error("Confirmation deadline must be before the event starts"),
      { status: 400 },
    )
  }
  const roomIds = normalizeRoomIds(body.roomIds)
  await validateRoomIds(client, roomIds)
  const updateScope = body.updateScope === "this_and_future"
    ? "this_and_future"
    : "this_event"
  if (updateScope === "this_and_future") {
    if (!event.recurrence_group_id) {
      throw Object.assign(new Error("This event is not part of a repeating series"), {
        status: 409,
      })
    }
    if (!["owner", "super_admin"].includes(context.user.global_role)) {
      throw Object.assign(
        new Error("Only a Super Admin can change a repeating-event rule"),
        { status: 403 },
      )
    }
    if (event.recurrence_rule?.ongoing === true) {
      await client.query("SELECT id FROM event_recurring_series WHERE id = $1 FOR UPDATE", [event.recurrence_group_id])
    }
    const anchor = event.recurrence_anchor_at || event.start_time
    const affectedResult = await client.query(
      `
        SELECT *
        FROM events
        WHERE recurrence_group_id = $1
          AND COALESCE(recurrence_anchor_at, start_time) >= $2
          AND status <> 'archived'
        ORDER BY COALESCE(recurrence_anchor_at, start_time), id
        FOR UPDATE
      `,
      [event.recurrence_group_id, anchor],
    )
    const affected = affectedResult.rows
    if (!affected.length) {
      throw Object.assign(new Error("There are no events left to update in this series"), { status: 409 })
    }
    const normalizedRule = normalizeRecurrence({
      ...(event.recurrence_rule || {}),
      ...(body.recurrence || {}),
      count: affected.length,
    }, 1)
    if (normalizedRule.frequency === "none") {
      throw Object.assign(new Error("Choose a repeating-event rule"), {
        status: 400,
      })
    }
    const occurrenceStarts = getOccurrenceStarts(start, normalizedRule, 1)
    if (event.recurrence_rule?.ongoing === true && occurrenceStarts[0].getTime() <= Date.now()) {
      throw Object.assign(new Error("Choose a future date and time for the first updated occurrence"), { status: 400 })
    }
    const duration = end.getTime() - start.getTime()
    const confirmationOffset = confirmationDeadline
      ? confirmationDeadline.getTime() - start.getTime()
      : null
    const nextGroupId = randomUUID()
    const nextRule = {
      ...normalizedRule,
      ongoing: event.recurrence_rule?.ongoing === true,
      effectiveFrom: start.toISOString(),
      previousGroupId: event.recurrence_group_id,
    }
    const recurrenceConflictPreview = await previewRecurrenceChange(
      client,
      context,
      body,
    )
    const affectedEventIds = affected.map((item) => item.id)
    const roomConflictGroups = await Promise.all(
      occurrenceStarts.map((occurrenceStart) =>
        findRoomConflicts(
          client,
          roomIds,
          occurrenceStart,
          new Date(occurrenceStart.getTime() + duration),
          affectedEventIds,
        ),
      ),
    )
    const allConflicts = [
      ...recurrenceConflictPreview.conflicts,
      ...roomConflictGroups.flat(),
    ]
    const conflictOverride = body.conflictOverride === true
    if (allConflicts.length && !conflictOverride) {
      throw Object.assign(
        new Error("These changes overlap other events. Fix the schedule or explicitly ignore the warning."),
        { status: 409, conflicts: allConflicts },
      )
    }
    const conflictOverrideReason =
      allConflicts.length && conflictOverride
        ? cleanText(body.conflictOverrideReason, 500) ||
          "Overlap reviewed by ministry administrator"
        : null
    const changedEventIds: string[] = []
    for (const [index, affectedEvent] of affected.entries()) {
      const occurrenceStart = occurrenceStarts[index]
      const occurrenceEnd = new Date(occurrenceStart.getTime() + duration)
      const nextConfirmationDeadline = confirmationOffset === null
        ? null
        : new Date(occurrenceStart.getTime() + confirmationOffset)
      await client.query(
        `
          UPDATE events
          SET title = $2,
              description = $3,
              location = $4,
              start_time = $5,
              end_time = $6,
              participation_type = $7,
              visibility = $8,
              confirmation_deadline_at = $9,
              recurrence_group_id = $10,
              recurrence_rule = $11::JSONB,
              recurrence_anchor_at = $5,
              recurrence_parent_group_id = $12,
              conflict_override = $13,
              conflict_override_reason = $14,
              conflict_override_by = CASE WHEN $13 THEN $15 ELSE NULL END,
              conflict_override_at = CASE WHEN $13 THEN now() ELSE NULL END,
              signup_open = CASE
                WHEN $7 IN ('volunteers', 'both') THEN signup_open
                ELSE false
              END,
              version = version + 1,
              updated_at = now()
          WHERE id = $1
        `,
        [
          affectedEvent.id,
          title,
          visibility === "private" ? null : cleanText(body.description) || null,
          visibility === "private" ? null : cleanText(body.location, 500) || null,
          occurrenceStart,
          occurrenceEnd,
          participationType,
          visibility,
          nextConfirmationDeadline,
          nextGroupId,
          JSON.stringify(nextRule),
          event.recurrence_group_id,
          allConflicts.length > 0 && conflictOverride,
          conflictOverrideReason,
          context.user.id,
        ],
      )
      if (visibility === "private" || Object.hasOwn(body, "notes")) {
        await saveEventNotes(client, affectedEvent.id, visibility === "private" ? null : body.notes)
      }
      if (typeof body.contributionsEnabled === "boolean") await client.query("UPDATE events SET contributions_enabled = $2 WHERE id = $1", [affectedEvent.id, body.contributionsEnabled])
      await replaceEventRooms(
        client,
        affectedEvent.id,
        roomIds,
        context.actor.id,
      )
      if (
        toChapelDateKey(affectedEvent.start_time) !==
        toChapelDateKey(occurrenceStart)
      ) {
        await client.query(
          `DELETE FROM event_ordo_selections WHERE event_id = $1
            AND selected_mass_option_id IS NULL AND celebration_type = 'event_date' AND sacristy_notes IS NULL`,
          [affectedEvent.id],
        )
      }
      if (["volunteers", "both"].includes(participationType)) {
        await ensureDefaultGeneralVolunteer(client, affectedEvent.id)
        await openDefaultVolunteerSignup(client, affectedEvent.id)
      }
      await writeSchedulingAudit(client, context, {
        action: "event.recurrence_rule_changed",
        entityType: "event",
        entityId: affectedEvent.id,
        ministryId: affectedEvent.ministry_id,
        beforeData: affectedEvent,
        afterData: {
          title,
          startTime: occurrenceStart,
          endTime: occurrenceEnd,
          recurrenceGroupId: nextGroupId,
          recurrenceRule: nextRule,
          conflictOverride:
            allConflicts.length > 0 && conflictOverride,
          conflictOverrideReason,
          roomIds,
        },
        metadata: {
          effectiveFromEventId: eventId,
          previousRecurrenceGroupId: event.recurrence_group_id,
        },
      })
      changedEventIds.push(affectedEvent.id)
    }
    if (nextRule.ongoing) {
      const [nextDate] = getOccurrenceStarts(start, { ...normalizedRule, count: 1 }, 1, affected.length)
      await client.query(
        `UPDATE event_recurring_series
         SET id = $2,
             event_input = event_input || $3::JSONB,
             next_ordinal = $4,
             extend_at = $5
         WHERE id = $1 AND stopped_at IS NULL`,
        [event.recurrence_group_id, nextGroupId, JSON.stringify({
          title,
          description: cleanText(body.description),
          location: cleanText(body.location, 500),
          notes: body.notes,
          startTime: start.toISOString(),
          endTime: end.toISOString(),
          confirmationDeadline: confirmationDeadline?.toISOString() || null,
          participationType,
          visibility,
          roomIds,
          recurrence: nextRule,
        }), affected.length, recurringExtensionDate(nextDate, occurrenceStarts.at(-1)!)],
      )
    }
    return {
      message: `${changedEventIds.length} future events updated with the new rule`,
      eventIds: changedEventIds,
    }
  }
  const participantResult = await client.query(
    `SELECT ministry_id FROM event_ministries WHERE event_id = $1`,
    [eventId],
  )
  let ministryIds = Array.from(
    new Set([
      event.ministry_id,
      ...participantResult.rows.map((row) => row.ministry_id),
    ]),
  ).filter(Boolean) as string[]
  ministryIds = await excludeReservationMinistry(client, ministryIds)
  const [scheduleConflicts, roomConflicts] = await Promise.all([
    findEventConflicts(client, ministryIds, start, end, [eventId]),
    findRoomConflicts(client, roomIds, start, end, [eventId]),
  ])
  const conflicts = [...scheduleConflicts, ...roomConflicts]
  const conflictOverride = body.conflictOverride === true
  if (conflicts.length && !conflictOverride) {
    throw Object.assign(
      new Error("This event overlaps another event. Fix the time or explicitly ignore the warning."),
      { status: 409, conflicts },
    )
  }
  const conflictOverrideReason = conflicts.length && conflictOverride
    ? cleanText(body.conflictOverrideReason, 500) || "Overlap reviewed by ministry administrator"
    : null
  const previousOrdoDate = toChapelDateKey(event.start_time)
  const nextOrdoDate = toChapelDateKey(start)
  if (previousOrdoDate !== nextOrdoDate) {
    const previousSelection = await client.query(
      `DELETE FROM event_ordo_selections WHERE event_id = $1
            AND selected_mass_option_id IS NULL AND celebration_type = 'event_date' AND sacristy_notes IS NULL RETURNING *`,
      [eventId],
    )
    if (previousSelection.rowCount) {
      await writeSchedulingAudit(client, context, {
        action: "event.ordo_reset_for_date_change",
        entityType: "event",
        entityId: eventId,
        ministryId: event.ministry_id,
        beforeData: previousSelection.rows[0],
        afterData: {
          previousOrdoDate,
          nextOrdoDate,
        },
      })
    }
  }
  await client.query(
    `
      UPDATE events
      SET title = $2,
          description = $3,
          location = $4,
          start_time = $5,
          end_time = $6,
          participation_type = $7,
          visibility = $8,
          confirmation_deadline_at = $9,
          conflict_override = $10,
          conflict_override_reason = $11,
          conflict_override_by = CASE WHEN $10 THEN $12 ELSE NULL END,
          conflict_override_at = CASE WHEN $10 THEN now() ELSE NULL END,
          signup_open = CASE
            WHEN $7 IN ('volunteers', 'both') THEN signup_open
            ELSE false
          END,
          version = version + 1,
          updated_at = now()
      WHERE id = $1
    `,
    [
      eventId,
      title,
      visibility === "private" ? null : cleanText(body.description) || null,
      visibility === "private" ? null : cleanText(body.location, 500) || null,
      start,
      end,
      participationType,
      visibility,
      confirmationDeadline,
      conflicts.length > 0 && conflictOverride,
      conflictOverrideReason,
      context.user.id,
    ],
  )
  if (visibility === "private" || Object.hasOwn(body, "notes")) {
    await saveEventNotes(client, eventId, visibility === "private" ? null : body.notes)
  }
  if (typeof body.contributionsEnabled === "boolean") await client.query("UPDATE events SET contributions_enabled = $2 WHERE id = $1", [eventId, body.contributionsEnabled])
  await replaceEventRooms(client, eventId, roomIds, context.actor.id)
  if (["volunteers", "both"].includes(participationType)) {
    await ensureDefaultGeneralVolunteer(client, eventId)
    await openDefaultVolunteerSignup(client, eventId)
  }
  await writeSchedulingAudit(client, context, {
    action: "event.updated",
    entityType: "event",
    entityId: eventId,
    ministryId: event.ministry_id,
    beforeData: event,
    afterData: {
      title,
      description: visibility === "private" ? null : cleanText(body.description),
      location: visibility === "private" ? null : cleanText(body.location, 500),
      startTime: start,
      endTime: end,
      participationType,
      visibility,
      confirmationDeadline,
      conflictOverride: conflicts.length > 0 && conflictOverride,
      conflictOverrideReason,
      roomIds,
    },
  })
  return { message: "Event updated", eventIds: [eventId] }
}

const previewRecurrenceChange = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  if (!["owner", "super_admin"].includes(context.user.global_role)) {
    throw Object.assign(
      new Error("Only a Super Admin can change a repeating-event rule"),
      { status: 403 },
    )
  }
  const eventId = cleanText(body.eventId, 100)
  const result = await client.query(
    `SELECT * FROM events WHERE id = $1 LIMIT 1`,
    [eventId],
  )
  const event = result.rows[0]
  if (!event?.recurrence_group_id) {
    throw Object.assign(new Error("This event is not part of a repeating series"), {
      status: 409,
    })
  }
  await requireMinistryAccess(client, context.user, event.ministry_id, true)
  const start = parseDate(body.startTime, "Start time")
  const affected = await client.query(
    `
      SELECT event.id, event.title, event.start_time,
        (SELECT count(*) FROM responsibility_assignments assignment
          WHERE assignment.event_id = event.id
            AND assignment.status NOT IN ('declined', 'cancelled'))::INT
          AS assignment_count
      FROM events event
      WHERE event.recurrence_group_id = $1
        AND COALESCE(event.recurrence_anchor_at, event.start_time) >= $2
        AND event.status <> 'archived'
      ORDER BY COALESCE(event.recurrence_anchor_at, event.start_time), event.id
    `,
    [event.recurrence_group_id, event.recurrence_anchor_at || event.start_time],
  )
  const rule = normalizeRecurrence({
    ...(event.recurrence_rule || {}),
    ...(body.recurrence || {}),
    count: affected.rowCount || 1,
  }, 1)
  const dates = getOccurrenceStarts(start, rule, 1)
  const end = parseDate(body.endTime, "End time")
  if (end <= start) {
    throw Object.assign(new Error("End time must be after start time"), {
      status: 400,
    })
  }
  const duration = end.getTime() - start.getTime()
  const affectedIds = affected.rows.map((row) => row.id)
  const conflicts: any[] = []
  for (const date of dates) {
    const proposedEnd = new Date(date.getTime() + duration)
    const conflictResult = await client.query(
      `
        SELECT id, title, start_time, end_time
        FROM events
        WHERE ministry_id = $1
          AND id <> ALL($2::UUID[])
          AND status IN ('draft', 'published')
          AND start_time < $4
          AND end_time > $3
        ORDER BY start_time
        LIMIT 5
      `,
      [event.ministry_id, affectedIds, date, proposedEnd],
    )
    for (const conflict of conflictResult.rows) {
      conflicts.push({
        id: conflict.id,
        title: conflict.title,
        startTime: conflict.start_time,
      })
    }
  }
  const recipients = affectedIds.length
    ? await client.query(
        `
          SELECT count(DISTINCT COALESCE(guardian.guardian_user_id, assignment.user_id))::INT
            AS recipient_count
          FROM responsibility_assignments assignment
          LEFT JOIN managed_profiles guardian
            ON guardian.child_user_id = assignment.user_id
           AND guardian.status IN ('active', 'separation_pending')
          WHERE assignment.event_id = ANY($1::UUID[])
            AND assignment.user_id IS NOT NULL
            AND assignment.status NOT IN ('declined', 'cancelled')
        `,
        [affectedIds],
      )
    : { rows: [{ recipient_count: 0 }] }
  return {
    affectedEvents: affected.rowCount || 0,
    affectedAssignments: affected.rows.reduce(
      (total, row) => total + Number(row.assignment_count || 0),
      0,
    ),
    dates: dates.slice(0, 8).map((date) => date.toISOString()),
    remainingDates: Math.max(0, dates.length - 8),
    conflicts,
    peopleToNotify: Number(recipients.rows[0]?.recipient_count || 0),
    rule,
  }
}

const setEventPin = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const eventId = cleanText(body.eventId, 100)
  if (!eventId) {
    throw Object.assign(new Error("Event is required"), { status: 400 })
  }

  const visibleEvent = await client.query(
    `
      SELECT event.id
      FROM events event
      WHERE event.id = $1
        AND event.status IN ('published', 'cancelled', 'completed')
        AND (
          COALESCE(event.visibility, 'public') <> 'private'
          OR EXISTS (
            SELECT 1
            FROM responsibility_assignments assignment
            WHERE assignment.event_id = event.id
              AND assignment.user_id = $2
              AND assignment.status NOT IN ('declined', 'cancelled')
          )
          OR EXISTS (
            SELECT 1
            FROM ministry_members access
            JOIN ministries ministry ON ministry.id = access.ministry_id
            WHERE access.user_id = $2
              AND access.status = 'active'
              AND access.level IN ('owner', 'admin')
              AND ministry.slug = 'priests'
          )
          OR $3::BOOL
        )
      LIMIT 1
    `,
    [
      eventId,
      context.user.id,
      ["owner", "super_admin"].includes(context.user.global_role),
    ],
  )
  if (!visibleEvent.rows[0]) {
    throw Object.assign(new Error("Event not found"), { status: 404 })
  }

  const pinned = body.pinned !== false
  if (pinned) {
    await client.query(
      `
        INSERT INTO ministry_event_pins (user_id, event_id, pinned_at)
        VALUES ($1, $2, now())
        ON CONFLICT (user_id, event_id)
        DO UPDATE SET pinned_at = excluded.pinned_at
      `,
      [context.user.id, eventId],
    )
  } else {
    await client.query(
      `DELETE FROM ministry_event_pins WHERE user_id = $1 AND event_id = $2`,
      [context.user.id, eventId],
    )
  }

  await writeSchedulingAudit(client, context, {
    action: pinned ? "profile.event_pinned" : "profile.event_unpinned",
    entityType: "event",
    entityId: eventId,
    beforeData: { pinned: !pinned },
    afterData: { pinned },
  })
  return { eventId, pinned }
}

const requireRecurringSeriesAdmin = (context: any) => {
  if (!["owner", "super_admin"].includes(context.user.global_role)) {
    throw Object.assign(new Error("Only a Super Admin can manage recurring event series"), { status: 403 })
  }
}

const listRecurringSeries = async (client: PoolClient) => {
  const result = await client.query(`
    WITH upcoming AS (
      SELECT DISTINCT ON (event.recurrence_group_id)
        event.recurrence_group_id AS id, event.id AS event_id, event.title, event.start_time
      FROM events event
      WHERE event.recurrence_group_id IS NOT NULL
        AND event.start_time > now() AND event.status IN ('draft', 'published')
      ORDER BY event.recurrence_group_id, event.start_time, event.id
    )
    SELECT COALESCE(series.id, upcoming.id) AS id, upcoming.event_id, upcoming.start_time,
      COALESCE(upcoming.title, series.event_input->>'title') AS title,
      series.id IS NOT NULL AS ongoing
    FROM upcoming
    FULL JOIN event_recurring_series series ON series.id = upcoming.id
    WHERE series.stopped_at IS NULL
    ORDER BY title, id
  `)
  return result.rows
}

const stopRecurringSeries = async (client: PoolClient, context: any, id: string) => {
  requireRecurringSeriesAdmin(context)
  const stopped = await client.query(
    `UPDATE event_recurring_series SET stopped_at = now()
     WHERE id = $1 AND stopped_at IS NULL RETURNING id`,
    [id],
  )
  const future = await client.query(
    `SELECT id, status FROM events WHERE recurrence_group_id = $1
       AND start_time > now() AND status IN ('draft', 'published')
     ORDER BY id FOR UPDATE`,
    [id],
  )
  if (!stopped.rowCount && !future.rowCount) {
    throw Object.assign(new Error("This recurring series is no longer active"), { status: 404 })
  }
  const cancellations = []
  for (const event of future.rows) {
    const result = await updateEvent(client, context, { eventId: event.id, action: "delete_event" })
    if (event.status === "published" && typeof result !== "string" && "affectedAssignmentIds" in result) {
      cancellations.push({ id: event.id, affectedAssignmentIds: result.affectedAssignmentIds || [] })
    }
  }
  await writeSchedulingAudit(client, context, {
    action: "event_recurring_series.stopped",
    entityType: "event_recurring_series",
    entityId: id,
    afterData: { removedEventCount: future.rowCount },
  })
  return cancellations
}

export const handleEvents = async (request: Request) => {
  const client = await getPool().connect()
  try {
    const context = await getIdentityContext(client, request)
    const url = new URL(request.url)

    if (request.method === "GET") {
      if (url.searchParams.has("recurringSeries")) {
        requireRecurringSeriesAdmin(context)
        return json({ series: await listRecurringSeries(client) })
      }
      const eventId = url.searchParams.get("eventId")
      if (eventId) {
        await syncAllAvailableMemberAssignments(client, context, eventId)
        return json(await loadEventDetails(client, context, eventId))
      }
      const ministryId = url.searchParams.get("ministryId")
      if (!ministryId) return json({ message: "Ministry is required" }, 400)
      await syncFutureAllMemberAssignmentsForMinistry(
        client,
        context,
        ministryId,
      )
      const [events, rooms] = await Promise.all([
        loadEventList(client, context, ministryId),
        loadActiveRooms(client),
      ])
      return json({ events, rooms })
    }

    const body = await request.json().catch(() => ({}))
    await client.query("BEGIN")
    try {
      if (request.method === "POST") {
        if (body.action === "stop_recurring_series") {
          const id = cleanText(body.seriesId, 36)
          if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
            throw Object.assign(new Error("Invalid recurring series"), { status: 400 })
          }
          const cancellations = await stopRecurringSeries(client, context, id)
          await client.query("COMMIT")
          for (const event of cancellations) {
            await sendEventScheduleNotifications(event.id, "cancelled", null, [], event.affectedAssignmentIds)
              .catch((error) => console.error("Recurring event cancellation alert failed", event.id, error))
          }
          return json({ message: "Recurring series removed" })
        }
        if (body.action === "preview_event_conflicts") {
          const preview = body.sourceEventId
            ? await cloneEvent(client, context, body, true)
            : await previewEventConflicts(client, context, body)
          await client.query("COMMIT")
          return json(preview)
        }
        if (body.action === "preview_template_assignments") {
          const preview = await previewTemplateAssignments(client, context, body)
          await client.query("COMMIT")
          return json(preview)
        }
        if (body.action === "preview_ministry_members") {
          const preview = await previewMinistryMembers(client, context, body)
          await client.query("COMMIT")
          return json(preview)
        }
        if (body.action === "preview_matching_conflicts") {
          const preview = await matchingConflictCandidates(
            client,
            context,
            body,
          )
          await client.query("COMMIT")
          return json({
            eligible: preview.eligible,
            skipped: preview.skipped,
          })
        }
        if (body.action === "preview_recurrence_change") {
          const preview = await previewRecurrenceChange(client, context, body)
          await client.query("COMMIT")
          return json(preview)
        }
        if (body.action === "preview_template_change") {
          const preview = await previewTemplateReplacement(
            client,
            context,
            body,
          )
          await client.query("COMMIT")
          return json(preview)
        }
        if (body.action === "clone") {
          const { eventIds } = await cloneEvent(client, context, body)
          await client.query("COMMIT")
          return json({
            message: eventIds.length === 1
              ? "Event copy published"
              : `${eventIds.length} weekly copies published`,
            eventIds,
          }, 201)
        }
        if (body.mcpDraftId !== undefined) {
          const ministryId = cleanText(body.ministryId, 100)
          await requireMinistryAccess(client, context.user, ministryId, true)
          const draft = await client.query(
            `DELETE FROM ministry_mcp_event_drafts
             WHERE id::STRING=$1 AND ministry_id=$2 AND expires_at>now() RETURNING id`,
            [cleanText(body.mcpDraftId, 100), ministryId],
          )
          if (!draft.rowCount) {
            throw Object.assign(new Error("This event draft has expired or has already been published."), { status: 409 })
          }
        }
        const creation = await createEvents(client, context, body)
        await client.query("COMMIT")
        const publishedEventIds = creation.generatedSchedules
          .filter((schedule) => schedule.published)
          .map((schedule) => schedule.eventId)
        for (const eventId of publishedEventIds) {
          await sendEventScheduleNotifications(eventId, "published").catch(
            (error) => {
              console.error(
                "Generated event published but notifications could not be prepared:",
                error,
              )
            },
          )
        }
        const attendanceEventIds = creation.generatedSchedules.length ? publishedEventIds : creation.eventIds
        for (const eventId of attendanceEventIds) {
          await queueAttendanceCall(eventId)
            .catch((error) => console.error("Attendance call could not be queued:", error))
        }
        return json(
          {
            message:
              body.recurrence?.ongoing === true
                ? "Recurring series created"
                : creation.eventIds.length === 1
                ? "Event published"
                : `${creation.eventIds.length} repeating events created and published`,
            eventIds: creation.eventIds,
            publishedEventIds,
            heldSchedules: creation.generatedSchedules.filter(
              (schedule) => !schedule.published,
            ),
          },
          201,
        )
      }
      if (request.method === "PATCH") {
        if (body.action === "set_pin") {
          const result = await setEventPin(client, context, body)
          await client.query("COMMIT")
          return json(result)
        }
        const result: any = await updateEvent(client, context, body)
        await client.query("COMMIT")
        if (body.action === "force_rsvp_reminder") return json(result)
        const assignmentIds = [
          ...(result?.assignmentId && [result.assignmentId] || []),
          ...(Array.isArray(result?.assignmentIds) ? result.assignmentIds : []),
          ...(Array.isArray(result?.applied)
            ? result.applied.map((item: any) => item.assignmentId).filter(Boolean)
            : []),
        ]
        const shouldNotifyNewAssignments = [
          "assign_member",
          "save_assignments",
          "auto_fill_event",
          "apply_matching_conflicts",
        ].includes(body.action)
        const newAssignmentRecipientIds = new Set<string>()
        if (shouldNotifyNewAssignments && assignmentIds.length) {
          const uniqueAssignmentIds = [...new Set<string>(assignmentIds)]
          const notificationBatchKey = uniqueAssignmentIds.sort().join(":")
          const notification = await sendAssignmentNotifications(
            uniqueAssignmentIds,
            request.url,
            notificationBatchKey,
          ).catch((error) => {
            console.error(
              "Assignment saved but its notification could not be prepared:",
              error,
            )
            return null
          })
          for (const recipientUserId of notification?.recipientUserIds || []) {
            newAssignmentRecipientIds.add(recipientUserId)
          }
        }
        for (const eventId of result?.publishedEventIds || []) {
          await sendEventScheduleNotifications(eventId, "published").catch(
            (error) => {
              console.error(
                "Schedule published but notifications could not be prepared:",
                error,
              )
            },
          )
        }
        const changedEventIds = new Set<string>()
        if (
          !body.action ||
          body.action === "replace_template" ||
          body.action === "save_assignments" ||
          RESPONSIBILITY_ACTIONS.has(body.action)
        ) {
          for (const eventId of result?.eventIds || [body.eventId]) {
            if (eventId) changedEventIds.add(eventId)
          }
        }
        for (const eventId of changedEventIds) {
          if ((result?.publishedEventIds || []).includes(eventId)) continue
          await sendEventScheduleNotifications(
            eventId,
            "changed",
            null,
            [...newAssignmentRecipientIds],
          ).catch((error) => {
            console.error(
              "Event changed but its notification could not be prepared:",
              error,
            )
          })
        }
        if (
          body.action === "request_substitute" &&
          result?.substitutionRequestId
        ) {
          await sendSubstitutionRequestNotifications(
            result.substitutionRequestId,
          ).catch((error) => {
            console.error(
              "Substitute requested but notifications could not be prepared:",
              error,
            )
          })
        } else if (
          body.action === "accept_substitute" &&
          result?.substitutionRequestId
        ) {
          await sendSubstitutionAcceptedNotifications(
            result.substitutionRequestId,
          ).catch((error) => {
            console.error(
              "Substitute accepted but notifications could not be prepared:",
              error,
            )
          })
        }
        try {
          if (
            body.action === "delete_event" ||
            (body.action === "set_status" && body.status === "cancelled")
          ) {
            await sendEventScheduleNotifications(
              body.eventId,
              "cancelled",
              null,
              [],
              result?.affectedAssignmentIds || [],
            )
          } else if (
            body.action === "record_service_outcome" &&
            body.outcome === "substitute_served"
          ) {
            await sendEventScheduleNotifications(body.eventId, "substituted")
          }
        } catch (error) {
          console.error(
            "Event saved but its schedule notifications could not be prepared:",
            error,
          )
        }
        return json({
          message:
            (typeof result === "string" ? result : result?.message) ||
            "Event updated",
          eventId: body.eventId,
          ...(body.action === "set_rsvp_deadline" ? { confirmationDeadline: result.confirmationDeadline } : {}),
        })
      }
      await client.query("ROLLBACK")
      return json({ message: "Method not allowed" }, 405)
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }
  } catch (error: any) {
    const status = error?.status || (/session|token|inactive/i.test(error?.message) ? 401 : 500)
    if (status === 500) console.error("Unable to manage events:", error)
    return json(
      {
        message: error?.message || "Unable to manage events",
        conflicts: Array.isArray(error?.conflicts) ? error.conflicts : undefined,
        prioryAllocationRequired: Boolean(error?.prioryAllocationRequired),
        requestedPriestId: error?.requestedPriestId || null,
      },
      status,
    )
  } finally {
    client.release()
  }
}
