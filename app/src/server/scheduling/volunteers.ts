import { acceptsText, checkShifts, signupDetails } from "./volunteer-options"
import { dutyWindow } from "./duty-windows"
import { getMinistryAccess } from "./authorization"
import type { PoolClient } from "pg"
import { getPool } from "../database"
import { json } from "../request"
import { getIdentityContext } from "./authorization"
import { setPublicMemberSignup } from "./member-volunteering"

const CODE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const TASK_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const ACTIVE_ASSIGNMENT_STATUSES = [
  "interested",
  "pending",
  "assigned",
  "confirmed",
  "change_requested",
  "completed",
]

const cleanText = (value: unknown, maximum = 500) =>
  typeof value === "string" ? value.trim().slice(0, maximum) : ""

const normalizeCode = (value: unknown) => cleanText(value, 64).toLowerCase()

const loadPublicEvent = async (
  client: PoolClient,
  code: string,
  context: any = null,
) => {
  if (!CODE_PATTERN.test(code)) return null
  const eventResult = await client.query(
    `
      SELECT
        event.id,
        event.title,
        event.description,
        event.location,
        (SELECT notes FROM event_public_notes WHERE event_id = event.id) AS public_notes,
        (SELECT string_agg(room.name, ', ' ORDER BY room.sort_order, lower(room.name))
         FROM event_room_reservations reservation
         JOIN chapel_rooms room ON room.id = reservation.room_id
         WHERE reservation.event_id = event.id) AS room_names,
        event.start_time,
        event.end_time,
        event.participation_type,
        event.signup_open, event.contributions_enabled, event.ministry_id,
        COALESCE(coordinator.name, 'Volunteer Event') AS ministry_name
      FROM events event
      LEFT JOIN ministries coordinator ON coordinator.id = event.ministry_id
      WHERE event.signup_code = $1
        AND event.signup_open = true
        AND event.status = 'published'
        AND COALESCE(event.visibility, 'public') <> 'private'
        AND event.participation_type IN ('volunteers', 'both')
        AND event.end_time > now()
      LIMIT 1
    `,
    [code],
  )
  const event = eventResult.rows[0]
  if (!event) return null

  const canManage = context && (await getMinistryAccess(client, context.user, event.ministry_id)).canManage
  const responsibilityResult = await client.query(
    `
      SELECT
        responsibility.id,
        responsibility.name, responsibility.volunteer_options,
        responsibility.description,
        responsibility.responsibility_type,
        responsibility.quantity_needed,
        responsibility.unlimited_capacity,
        responsibility.approval_required,
        responsibility.relative_start_minutes,
        jsonb_agg(jsonb_build_object(
          'name', CASE WHEN $3::uuid IS NOT NULL THEN COALESCE(NULLIF(trim(concat_ws(' ', member.first_name, member.last_name)), ''), assignment.volunteer_name) END,
          'quantity', assignment.quantity, 'contribution', assignment.contribution
        ) ORDER BY assignment.created_at) FILTER (WHERE assignment.status = ANY($2)) AS entries,
        bool_or(assignment.user_id = $3 AND assignment.status = ANY($2)) AS selected,
        bool_or(assignment.user_id = $3 AND assignment.status = ANY($2) AND assignment.signup_source = 'member_signup') AS releasable,
        COALESCE(sum(
          CASE
            WHEN assignment.status = ANY($2) THEN assignment.quantity
            ELSE 0
          END
        ), 0)::INT AS assigned_quantity
      FROM event_responsibilities responsibility
      LEFT JOIN responsibility_assignments assignment
        ON assignment.responsibility_id = responsibility.id
      LEFT JOIN ministry_accounts member ON member.id = assignment.user_id
      WHERE responsibility.event_id = $1
        AND responsibility.status <> 'cancelled'
        AND responsibility.is_public_assignment = true
      GROUP BY
        responsibility.id,
        responsibility.name, responsibility.volunteer_options,
        responsibility.description,
        responsibility.responsibility_type,
        responsibility.quantity_needed,
        responsibility.unlimited_capacity,
        responsibility.approval_required,
        responsibility.relative_start_minutes,
        responsibility.sort_order
      ORDER BY responsibility.sort_order, responsibility.relative_start_minutes, lower(responsibility.name)
    `,
    [event.id, ACTIVE_ASSIGNMENT_STATUSES, context?.user.id ?? null],
  )

  return {
    id: event.id,
    signedIn: Boolean(context),
    code,
    title: event.title,
    description: event.description || "",
    notes: event.public_notes || "",
    location: event.location || "",
    roomNames: event.room_names || "",
    startTime: event.start_time,
    endTime: event.end_time,
    ministryName: event.ministry_name,
    responsibilities: responsibilityResult.rows
      .map((responsibility) => ({
        id: responsibility.id,
        ...(context ? {
          canManage,
          selected: Boolean(responsibility.selected),
          disabled: Boolean(responsibility.selected && !responsibility.releasable),
        } : {}),
        acceptsText: acceptsText(event, responsibility),
        unit: responsibility.volunteer_options?.unit,
        dutyStartTime: new Date(dutyWindow(event, responsibility).start),
        dutyEndTime: new Date(dutyWindow(event, responsibility).end),
        entries: (responsibility.entries || []).flatMap((entry: any) => {
          const contribution = acceptsText(event, responsibility) ? entry.contribution : null
          if (!context && !contribution && !responsibility.volunteer_options?.unit) return []
          return [{ ...(context ? { name: entry.name } : {}), contribution, quantity: entry.quantity }]
        }),
        name: responsibility.name,
        description: responsibility.description || "",
        responsibilityType: responsibility.responsibility_type,
        approvalRequired: responsibility.approval_required,
        relativeStartMinutes: Number(responsibility.relative_start_minutes),
        unlimitedCapacity: Boolean(responsibility.unlimited_capacity),
        availableSlots: responsibility.unlimited_capacity
          ? null
          : Math.max(
              0,
              Number(responsibility.quantity_needed) -
                Number(responsibility.assigned_quantity),
            ),
      }))
      .filter(
        (responsibility) =>
          Boolean(context) || responsibility.entries.length || responsibility.unlimitedCapacity ||
          (responsibility.availableSlots ?? 0) > 0,
      ),
  }
}

const createVolunteerSignup = async (
  client: PoolClient,
  body: any,
) => {
  const code = normalizeCode(body.code)
  const submittedIds = body.responsibilityIds ?? [body.responsibilityId]
  const name = cleanText(body.name, 200)
  const email = cleanText(body.email, 320).toLowerCase()
  const phone = cleanText(body.phone, 50)
  const notes = cleanText(body.notes, 1000) || null
  const website = cleanText(body.website, 200)
  const phoneDigits = phone.replace(/\D/g, "")
  const emailConsent = Boolean(email) && body.emailConsent === true
  const smsConsent = Boolean(phone) && body.smsConsent === true
  const termsAccepted = body.termsAccepted === true

  if (website) {
    return { message: "Your volunteer signup was received", status: "pending" }
  }
  if (!CODE_PATTERN.test(code)) {
    throw Object.assign(new Error("Volunteer signup link is invalid"), {
      status: 404,
    })
  }
  if (!Array.isArray(submittedIds) || !submittedIds.length ||
      submittedIds.some((id) => typeof id !== "string" || !TASK_ID_PATTERN.test(id.trim().toLowerCase()))) {
    throw Object.assign(new Error("Select at least one volunteer task"), { status: 400 })
  }
  const responsibilityIds = [...new Set<string>(submittedIds.map((id: string) => id.trim().toLowerCase()))]
  if (!name) throw Object.assign(new Error("Name is required"), { status: 400 })
  if (!email && !phone) {
    throw Object.assign(new Error("Enter an email address or a phone number"), { status: 400 })
  }
  if (email && !EMAIL_PATTERN.test(email)) {
    throw Object.assign(new Error("Enter a valid email address"), { status: 400 })
  }
  if (phone && phoneDigits.length < 7) {
    throw Object.assign(new Error("Enter a valid telephone number"), {
      status: 400,
    })
  }
  if (!termsAccepted) {
    throw Object.assign(
      new Error("You must agree to submit this volunteer signup"),
      { status: 400 },
    )
  }

  const eventResult = await client.query(
    `
      SELECT id, title, participation_type, contributions_enabled, start_time, end_time
      FROM events
      WHERE signup_code = $1
        AND signup_open = true
        AND status = 'published'
        AND COALESCE(visibility, 'public') <> 'private'
        AND participation_type IN ('volunteers', 'both')
        AND end_time > now()
      LIMIT 1
      FOR UPDATE
    `,
    [code],
  )
  const event = eventResult.rows[0]
  if (!event) {
    throw Object.assign(new Error("This volunteer signup is closed or unavailable"), {
      status: 404,
    })
  }

  const responsibilityResult = await client.query(
    `
      SELECT *
      FROM event_responsibilities
      WHERE id = ANY($1::UUID[])
        AND event_id = $2
        AND status <> 'cancelled'
        AND is_public_assignment = true
      ORDER BY id
      FOR UPDATE
    `,
    [responsibilityIds, event.id],
  )
  if (responsibilityResult.rows.length !== responsibilityIds.length) {
    throw Object.assign(new Error("A selected volunteer task is no longer available"), {
      status: 404,
    })
  }

  const coverageResult = await client.query(
    `
      SELECT responsibility_id,
        (COALESCE(sum(quantity) FILTER (WHERE status = ANY($2::TEXT[])), 0))::INT AS assigned_quantity,
        bool_or(
          ($3 <> '' AND lower(btrim(volunteer_email)) = $3)
          OR ($4 <> '' AND regexp_replace(volunteer_phone, '[^0-9]', '', 'g') = $4)
        ) FILTER (WHERE status = ANY($2::TEXT[])) AS already_signed_up
      FROM responsibility_assignments
      WHERE responsibility_id = ANY($1::UUID[])
      GROUP BY responsibility_id
    `,
    [responsibilityIds, ACTIVE_ASSIGNMENT_STATUSES, email, phoneDigits],
  )
  const coverageById = new Map(coverageResult.rows.map((row) => [row.responsibility_id, row]))
  const tasksById = new Map(responsibilityResult.rows.map((row) => [row.id, row]))
  const tasks = responsibilityIds.map((id) => tasksById.get(id)!)
  await checkShifts(client, event, tasks, null, email, phoneDigits)
  const details = tasks.map(task => signupDetails(event, task, body.details?.[task.id]))
  for (const [index, task] of tasks.entries()) {
    const coverage = coverageById.get(task.id)
    if (coverage?.already_signed_up) {
      throw Object.assign(new Error(`You are already signed up for ${task.name}`), { status: 409 })
    }
    if (!task.unlimited_capacity && Number(coverage?.assigned_quantity || 0) + details[index].quantity > Number(task.quantity_needed)) {
      throw Object.assign(new Error(`${task.name} is full. Remove it from your selection and try again.`), { status: 409 })
    }
  }
  try {
    await client.query(
      `
        INSERT INTO responsibility_assignments (
          event_id,
          responsibility_id,
          volunteer_name,
          volunteer_email,
          volunteer_phone,
          quantity,
          contribution, notes,
          status,
          signup_source,
          notify_email,
          notify_sms,
          confirmed_at,
          volunteer_email_consent_at,
          volunteer_sms_consent_at,
          volunteer_signup_terms_at
        )
        SELECT
          task.event_id, task.id, $2, $3, $4, ($8::int[])[array_position($1::uuid[], task.id)], ($9::text[])[array_position($1::uuid[], task.id)], $5,
          CASE WHEN task.approval_required THEN 'pending' ELSE 'confirmed' END,
          'public_link', $6, $7,
          CASE WHEN NOT task.approval_required THEN now() ELSE NULL END,
          CASE WHEN $6 THEN now() ELSE NULL END,
          CASE WHEN $7 THEN now() ELSE NULL END,
          now()
        FROM event_responsibilities task
        WHERE task.id = ANY($1::UUID[])
      `,
      [
        responsibilityIds,
        name,
        email || null,
        phone || null,
        notes,
        emailConsent,
        smsConsent,
        details.map(item => item.quantity),
        details.map(item => item.contribution),
      ],
    )
  } catch (error: any) {
    if (error?.code === "23505") {
      throw Object.assign(
        new Error("This contact is already signed up for that assignment"),
        { status: 409 },
      )
    }
    throw error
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
                AND assignment.status = ANY($2)
            ) >= responsibility.quantity_needed THEN 'filled'
            ELSE 'open'
          END,
          updated_at = now()
      WHERE responsibility.id = ANY($1::UUID[])
    `,
    [responsibilityIds, ACTIVE_ASSIGNMENT_STATUSES],
  )

  const confirmed = tasks.filter((task) => !task.approval_required).map((task) => task.name)
  const pending = tasks.filter((task) => task.approval_required).map((task) => task.name)
  const list = new Intl.ListFormat("en-US")
  const messages = []
  if (confirmed.length) messages.push(`You are signed up for ${list.format(confirmed)}.`)
  if (pending.length) messages.push(`Your ${pending.length === 1 ? "request" : "requests"} for ${list.format(pending)} ${pending.length === 1 ? "was" : "were"} submitted for approval.`)
  return {
    message: messages.join(" "),
    status: pending.length ? "pending" : "confirmed",
    eventTitle: event.title,
    responsibilityName: tasks.length === 1 ? tasks[0].name : undefined,
  }
}

export const handleVolunteerSignup = async (request: Request) => {
  const client = await getPool().connect()
  try {
    let context = null
    if (request.headers.has("authorization")) {
      try {
        context = await getIdentityContext(client, request)
      } catch {
        return json({ message: "Your session expired. Sign in again to volunteer with your profile." }, 401)
      }
    }
    if (request.method === "GET") {
      const url = new URL(request.url)
      const code = normalizeCode(url.searchParams.get("code"))
      const event = await loadPublicEvent(client, code, context)
      return event
        ? json(event)
        : json({ message: "This volunteer signup is closed or unavailable" }, 404)
    }
    if (request.method !== "POST" && request.method !== "PATCH") {
      return json({ message: "Method not allowed" }, 405, {
        Allow: "GET, POST",
      })
    }
    const body = await request.json().catch(() => ({}))
    await client.query("BEGIN")
    try {
      if (context && request.method === "PATCH") {
        const event = await loadPublicEvent(client, normalizeCode(body.code), context)
        if (!event) throw Object.assign(new Error("Volunteer signup is unavailable"), { status: 404 })
        if (typeof body.selected !== "boolean") throw Object.assign(new Error("Choose a signup state"), { status: 400 })
        const result = await setPublicMemberSignup(client, context, event.id, cleanText(body.responsibilityId, 100), body.selected, body)
        await client.query("COMMIT")
        return json(result)
      }
      if (request.method === "PATCH") throw Object.assign(new Error("Sign in to update your registration"), { status: 401 })
      const result = await createVolunteerSignup(client, body)
      await client.query("COMMIT")
      return json(result, 201)
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  } catch (error: any) {
    const status = Number(error?.status || 500)
    if (status === 500) console.error("Unable to manage volunteer signup:", error)
    return json(
      { message: status === 500 ? "Unable to submit volunteer signup" : error.message },
      status,
    )
  } finally {
    client.release()
  }
}
