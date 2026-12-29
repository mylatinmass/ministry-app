import { resolveMass } from "./mass-match.mjs"
import { readTexts } from "./mass-texts.mjs"
import { createHash } from "node:crypto"
import ordo from "./sspx-ordo.mjs"
import type { PoolClient } from "pg"
import { getPool } from "../database"
import { json } from "../request"
import {
  getIdentityContext,
  getMinistryAccess,
  writeSchedulingAudit,
} from "./authorization"

const DIVINUM_FALLBACK_API = "https://www.missalemeum.com/en/api/v5/proper"
const DIVINUM_FALLBACK_PAGE = "https://www.missalemeum.com/en"
const DEFAULT_REFRESH_HOURS = 24
const CHAPEL_TIME_ZONE = "America/New_York"
const DIVINUM_COLORS: Record<string, string> = {
  b: "Black",
  g: "Green",
  p: "Rose",
  r: "Red",
  v: "Violet",
  w: "White",
}
const CLASS_LABELS = ["", "I Class", "II Class", "III Class", "IV Class"]

type MassOption = {
  id: string
  label: string
  instructions: string
  vestmentColor: string | null
  gloria: boolean | null
  credo: boolean | null
  preface: string | null
  commemoration: string | null
}

type ParsedOrdoDay = {
  liturgicalDate: string
  celebration: string
  classLabel: string | null
  vestmentColor: string | null
  commemorations: string[]
  generalInformation: string[]
  fastingObservance?: string
  massOptions: MassOption[]
  breviary: Record<string, string>
  reminders: string[]
  sourceUrl: string
  sourcePublishedAt: string | null
  sourceModifiedAt: string | null
  sourceHash: string
}

const cleanText = (value: unknown, maximum = 5000) =>
  typeof value === "string" ? value.trim().slice(0, maximum) : ""

const firstSectionText = (proper: any, id: string) => {
  const section = Array.isArray(proper?.sections)
    ? proper.sections.find((item: any) => item?.id === id)
    : null
  const firstBody = Array.isArray(section?.body) ? section.body[0] : null
  return Array.isArray(firstBody) ? cleanText(firstBody[0], 10000) : ""
}

const readingReference = (proper: any, id: string, label: string) => {
  const text = firstSectionText(proper, id)
  const citation = text.match(/\*([^*]{2,100})\*/)?.[1]
  return citation ? `${label}: ${citation}` : ""
}

const divinumColor = (value: unknown) =>
  typeof value === "string" ? DIVINUM_COLORS[value.toLowerCase()] || null : null

export const parseDivinumFallback = (
  payload: unknown,
  liturgicalDate: string,
) => {
  const propers = Array.isArray(payload)
    ? payload.filter((proper: any) => proper?.info?.title)
    : []
  if (!propers.length) {
    throw Object.assign(
      new Error("Divinum Officium did not return Mass details for this date"),
      { status: 502 },
    )
  }

  const primary = propers[0]
  const primaryInfo = primary.info || {}
  const primaryColor = divinumColor(primaryInfo.colors?.[0])
  const rank = Number(primaryInfo.rank)
  const normalized = {
    liturgicalDate,
    celebration: cleanText(primaryInfo.title) || "Mass details pending verification",
    classLabel:
      Number.isInteger(rank) && rank >= 1 && rank <= 4
        ? CLASS_LABELS[rank]
        : null,
    vestmentColor: primaryColor,
    commemorations: Array.isArray(primaryInfo.commemorations)
      ? primaryInfo.commemorations
          .map((item: any) => cleanText(item?.title))
          .filter(Boolean)
          .map((title: string) => `Commemoration of ${title}`)
      : [],
    generalInformation: [
      cleanText(primaryInfo.description),
      cleanText(primaryInfo.tempora),
    ].filter(Boolean),
    massOptions: propers.map((proper: any, index: number): MassOption => {
      const info = proper.info || {}
      const instructions = [
        cleanText(info.description),
        readingReference(proper, "Lectio", "Epistle"),
        readingReference(proper, "Evangelium", "Gospel"),
      ].filter(Boolean)
      const prefaceText = firstSectionText(proper, "Prefatio")
      return {
        id: `divinum-mass-${index + 1}`,
        label: cleanText(info.title) || `Mass option ${index + 1}`,
        instructions:
          instructions.join(" · ") || "Mass details require verification.",
        vestmentColor: divinumColor(info.colors?.[0]),
        gloria: null,
        credo: null,
        preface: prefaceText.match(/\*([^*]{2,100})\*/)?.[1] || null,
        commemoration: Array.isArray(info.commemorations)
          ? info.commemorations
              .map((item: any) => cleanText(item?.title))
              .filter(Boolean)
              .join(", ") || null
          : null,
      }
    }),
    breviary: {},
    reminders: [],
    sourceUrl: `${DIVINUM_FALLBACK_PAGE}/${liturgicalDate}`,
    sourcePublishedAt: null,
    sourceModifiedAt: null,
  }

  return {
    ...normalized,
    id: null,
    sourceHash: createHash("sha256")
      .update(JSON.stringify(normalized))
      .digest("hex"),
    fetchedAt: new Date().toISOString(),
    stale: false,
    dataSource: "divinum_officium",
    verificationRequired: true,
    verificationMessage:
      "1962 Ordo was unavailable. These details came from a Divinum Officium-based fallback and must be verified before sacristy preparation.",
  }
}

const loadDivinumFallback = async (liturgicalDate: string) => {
  const response = await fetch(
    `${DIVINUM_FALLBACK_API}/${encodeURIComponent(liturgicalDate)}`,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": "MyLatinMass-Ministry-Ordo-Fallback/1.0",
      },
      signal: AbortSignal.timeout(15_000),
    },
  )
  if (!response.ok) {
    throw Object.assign(
      new Error(`Divinum Officium fallback returned ${response.status}`),
      { status: 502 },
    )
  }
  return parseDivinumFallback(await response.json(), liturgicalDate)
}

const placeholderOrdoDay = (liturgicalDate: string) => ({
  id: null,
  liturgicalDate,
  celebration: "Liturgical details pending verification",
  classLabel: null,
  vestmentColor: null,
  commemorations: [],
  generalInformation: [],
  massOptions: [],
  breviary: {},
  reminders: [],
  sourceUrl: null,
  sourcePublishedAt: null,
  sourceModifiedAt: null,
  sourceHash: "",
  fetchedAt: null,
  stale: false,
  dataSource: "placeholder",
  verificationRequired: true,
  verificationMessage:
    "1962 Ordo and the Divinum Officium fallback are unavailable. The readings, Mass, and vestment color must be entered and verified before sacristy preparation.",
})

type OrdoCatalogDay = { date: string; name: string; permalink: string }
const yearCache = new Map<string, { fetchedAt: number; days: OrdoCatalogDay[] }>()
const loadOrdoCatalog = async (year: string, query: string) => {
  let cached = yearCache.get(year)
  if (!cached || Date.now() - cached.fetchedAt >= DEFAULT_REFRESH_HOURS * 3600000) {
    try {
      cached = { fetchedAt: Date.now(), days: await ordo.getYear(year) }
      yearCache.set(year, cached)
    } catch (error) {
      if (!cached) throw error
      console.warn("SSPX Ordo catalog unavailable; using cached year", year)
    }
  }
  const search = query.toLowerCase()
  return cached.days
    .filter(day => !search || day.name.toLowerCase().includes(search) || day.date.includes(search.replaceAll("-", "")))
    .map(day => ({
      liturgicalDate: `${day.date.slice(0, 4)}-${day.date.slice(4, 6)}-${day.date.slice(6, 8)}`,
      celebration: day.name,
      sourceUrl: day.permalink,
    }))
}

const toDateKey = (value: unknown) => {
  if (typeof value === "string") {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})$/)
    if (match) return match[1]
  }
  const date = new Date(value as string | number | Date)
  if (Number.isNaN(date.getTime())) return ""
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: CHAPEL_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date)
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  )
  return `${values.year}-${values.month}-${values.day}`
}

const rowToOrdoDay = (row: any) => ({
  id: row.id,
  liturgicalDate: row.civil_date || toDateKey(row.liturgical_date),
  celebration: row.celebration,
  classLabel: row.class_label || null,
  vestmentColor: row.vestment_color || null,
  commemorations: row.commemorations || [],
  generalInformation: row.general_information || [],
  massOptions: row.mass_options || [],
  breviary: Object.fromEntries(Object.entries(row.breviary || {}).filter(([key]) => key !== "_fastingObservance")),
  fastingObservance: row.breviary?._fastingObservance || "",
  reminders: row.reminders || [],
  sourceUrl: row.source_url,
  sourcePublishedAt: row.source_published_at || null,
  sourceModifiedAt: row.source_modified_at || null,
  sourceHash: row.source_hash,
  fetchedAt: row.fetched_at,
  dataSource: String(row.source_url || "").startsWith("https://ordo.fsspx.org/") ? "sspx_ordo" : "1962ordo",
  verificationRequired: false,
  verificationMessage: null,
})

const storeOrdoDay = async (
  client: PoolClient,
  parsed: ParsedOrdoDay,
) => {
  const result = await client.query(
    `
      INSERT INTO ordo_days (
        liturgical_date,
        celebration,
        class_label,
        vestment_color,
        commemorations,
        general_information,
        mass_options,
        breviary,
        reminders,
        source_url,
        source_published_at,
        source_modified_at,
        source_hash,
        fetched_at
      )
      VALUES (
        $1::DATE, $2, $3, $4, $5::JSONB, $6::JSONB, $7::JSONB,
        $8::JSONB, $9::JSONB, $10, $11, $12, $13, now()
      )
      ON CONFLICT (liturgical_date) DO UPDATE SET
        celebration = excluded.celebration,
        class_label = excluded.class_label,
        vestment_color = excluded.vestment_color,
        commemorations = excluded.commemorations,
        general_information = excluded.general_information,
        mass_options = excluded.mass_options,
        breviary = excluded.breviary,
        reminders = excluded.reminders,
        source_url = excluded.source_url,
        source_published_at = excluded.source_published_at,
        source_modified_at = excluded.source_modified_at,
        source_hash = excluded.source_hash,
        fetched_at = now(),
        updated_at = now()
      RETURNING *, liturgical_date::text AS civil_date
    `,
    [
      parsed.liturgicalDate,
      parsed.celebration,
      parsed.classLabel,
      parsed.vestmentColor,
      JSON.stringify(parsed.commemorations),
      JSON.stringify(parsed.generalInformation),
      JSON.stringify(parsed.massOptions),
      JSON.stringify({ ...parsed.breviary, _fastingObservance: parsed.fastingObservance || "" }),
      JSON.stringify(parsed.reminders),
      parsed.sourceUrl,
      parsed.sourcePublishedAt,
      parsed.sourceModifiedAt,
      parsed.sourceHash,
    ],
  )
  return rowToOrdoDay(result.rows[0])
}

const loadOrdoDay = async (
  client: PoolClient,
  liturgicalDate: string,
  forceRefresh = false,
) => {
  const currentResult = await client.query(
    `SELECT *, liturgical_date::text AS civil_date FROM ordo_days WHERE liturgical_date = $1::DATE LIMIT 1`,
    [liturgicalDate],
  )
  const current = currentResult.rows[0]
  const refreshHours = Math.max(
    1,
    Number(process.env.ORDO_REFRESH_HOURS) || DEFAULT_REFRESH_HOURS,
  )
  const isFresh =
    current && Array.isArray(current.mass_options?.[0]?.rules) &&
    typeof current.breviary?._fastingObservance === "string" &&
    String(current.source_url || "").startsWith("https://ordo.fsspx.org/") &&
    Date.now() - new Date(current.fetched_at).getTime() <
      refreshHours * 60 * 60 * 1000
  if (current && isFresh && !forceRefresh) {
    return { ...rowToOrdoDay(current), stale: false }
  }

  try {
    const payload = await ordo.getCalendar(liturgicalDate.replaceAll("-", "/"), { rules: true })
    const { fastingObservance, ...normalized } = ordo.toMinistryDay(payload, liturgicalDate)
    const parsed: ParsedOrdoDay = {
      ...normalized,
      fastingObservance,
      sourceHash: createHash("sha256").update(JSON.stringify(normalized)).digest("hex"),
    }
    return { ...(await storeOrdoDay(client, parsed)), stale: false }
  } catch (error) {
    if (current) return { ...rowToOrdoDay(current), stale: true }
    console.warn("SSPX Ordo unavailable; trying Divinum Officium fallback", error)
    try {
      return await loadDivinumFallback(liturgicalDate)
    } catch (fallbackError) {
      console.warn(
        "Divinum Officium fallback unavailable; returning verification placeholder",
        fallbackError,
      )
      return placeholderOrdoDay(liturgicalDate)
    }
  }
}

const canReviewMasses = async (client: PoolClient, user: Record<string, any>) => (["owner","super_admin"].includes(user.global_role) ||
    (await client.query(`SELECT 1 FROM ministry_members mm JOIN ministries m ON m.id=mm.ministry_id
       WHERE mm.user_id=$1 AND mm.status='active' AND mm.level IN ('owner','admin')
         AND m.status='active' AND m.slug IN ('altar-servers','sacristans') LIMIT 1`,[user.id])).rows.length > 0)

// Compare the same calendar entries used by the event reader without fetching each day separately.
async function unmatchedMasses(events: any[]) {
  const months = [...new Set(events.map(event => toDateKey(event.start_time).slice(0,7)))]
  const days = new Map<string,any>()
  await Promise.all(months.map(async month => {
    try {
      const calendar = await ordo.getCalendar(month.replace("-","/"))
      for (const day of calendar.days) days.set(day.date,day)
    } catch {
      // A network outage is not a mismatched celebration.
    }
  }))
  const conflicts = await Promise.all(events.map(async event => {
    const date = toDateKey(event.start_time)
    const day = days.get(date)
    return day && (await resolveMass(event, date, ordo.toMinistryDay({ day }, date).massOptions)) === null
  }))
  return events.filter((_, index) => conflicts[index])
    .map(({id,title,start_time}) => ({id,title,start_time}))
}

const loadEventAccess = async (
  client: PoolClient,
  user: Record<string, any>,
  eventId: string,
) => {
  const eventResult = await client.query(
    `
      SELECT event.id, event.ministry_id, event.status, event.start_time,
        event.schedule_event_type, event.schedule_source_key, event.schedule_source_payload, event.title, template.name AS template_name,
        template.system_key AS template_system_key
      FROM events event
      LEFT JOIN templates template ON template.id = event.template_id
      WHERE event.id = $1
      LIMIT 1
    `,
    [eventId],
  )
  const event = eventResult.rows[0]
  if (!event) throw Object.assign(new Error("Event not found"), { status: 404 })
  const isMassEvent =
    ["low_mass", "high_mass"].includes(event.schedule_event_type) ||
    String(event.template_system_key || "").startsWith("mass-schedule.") ||
    /\bmass\b/i.test(String(event.template_name || "")) ||
    /\bmass\b/i.test(String(event.title || ""))

  const reviewer = isMassEvent && await canReviewMasses(client, user)
  const participantResult = await client.query(
    `SELECT ministry_id FROM event_ministries WHERE event_id = $1`,
    [eventId],
  )
  const coordinatorAccess = await getMinistryAccess(
    client,
    user,
    event.ministry_id,
  )
  const participantAccess = await Promise.all(
    participantResult.rows.map((participant) =>
      getMinistryAccess(client, user, participant.ministry_id),
    ),
  )
  const canViewRelated =
    coordinatorAccess.canView ||
    participantAccess.some((access) => access.canView)
  const publiclyVisible = ["published", "cancelled", "completed"].includes(
    event.status,
  )
  if (!canViewRelated && !publiclyVisible) {
    throw Object.assign(new Error("You do not have access to this event"), {
      status: 403,
    })
  }

  return {
    event,
    isMassEvent,
    canViewRelated,
    canSelectMass: reviewer,
    canOverrideLiturgicalDate: reviewer,
    canEditSacristyNotes:
      coordinatorAccess.canManage ||
      participantAccess.some((access) => access.canManage),
  }
}

const loadSelection = async (
  client: PoolClient,
  eventId: string,
  day: any,
  access: any,
) => {
  if (!day.id) {
    return {
      selectedMassOptionId: null,
      selectedMassOption: null,
      sacristyNotes: "",
      sourceChanged: false,
      canSelectMass: false,
      canEditSacristyNotes: false,
      canOverrideLiturgicalDate: false,
      isMassEvent: access.isMassEvent,
      eventDate: toDateKey(access.event.start_time),
      liturgicalDate: day.liturgicalDate || toDateKey(access.event.start_time),
      celebrationType: "event_date",
      overrideNote: "",
    }
  }
  const result = await client.query(
    `
      SELECT *
      FROM event_ordo_selections
      WHERE event_id = $1
      LIMIT 1
    `,
    [eventId],
  )
  const selection = result.rows[0]
  const belongsToDay = selection?.ordo_day_id === day.id
  return {
    selectedMassOptionId: belongsToDay
      ? selection.selected_mass_option_id
      : null,
    selectedMassOption: belongsToDay
      ? selection.selected_mass_option_snapshot
      : null,
    sacristyNotes:
      belongsToDay && access.canViewRelated
        ? selection.sacristy_notes || ""
        : "",
    sourceChanged:
      Boolean(belongsToDay && selection.source_hash_at_selection) &&
      selection.source_hash_at_selection !== day.sourceHash,
    canSelectMass: access.canSelectMass,
    canEditSacristyNotes: access.canEditSacristyNotes,
    canOverrideLiturgicalDate: access.canOverrideLiturgicalDate,
    isMassEvent: access.isMassEvent,
    eventDate: toDateKey(access.event.start_time),
    liturgicalDate: day.liturgicalDate,
    celebrationType: belongsToDay
      ? selection.celebration_type || "event_date"
      : "event_date",
    overrideNote: belongsToDay ? selection.override_note || "" : "",
  }
}

const updateSelection = async (
  client: PoolClient,
  context: any,
  body: any,
) => {
  const eventId = cleanText(body.eventId, 100)
  if (!eventId) {
    throw Object.assign(new Error("Event is required"), { status: 400 })
  }
  const access = await loadEventAccess(client, context.user, eventId)
  const hasMassSelection = Object.hasOwn(body, "selectedMassOptionId")
  const hasSacristyNotes = Object.hasOwn(body, "sacristyNotes")
  const hasLiturgicalDate = Object.hasOwn(body, "liturgicalDate")
  const hasCelebrationType = Object.hasOwn(body, "celebrationType")
  const hasOverrideNote = Object.hasOwn(body, "overrideNote")
  if (
    !hasMassSelection &&
    !hasSacristyNotes &&
    !hasLiturgicalDate &&
    !hasCelebrationType &&
    !hasOverrideNote
  ) {
    throw Object.assign(new Error("No Ordo changes were provided"), {
      status: 400,
    })
  }
  if ((hasMassSelection || hasLiturgicalDate || hasCelebrationType || hasOverrideNote) && (!access.canSelectMass || context.isEmailLinkSession)) {
    throw Object.assign(
      new Error("You do not have permission to select the Mass"),
      { status: 403 },
    )
  }
  if (hasSacristyNotes && !access.canEditSacristyNotes) {
    throw Object.assign(
      new Error("You do not have permission to update sacristy notes"),
      { status: 403 },
    )
  }

  const eventDate = toDateKey(access.event.start_time)
  const currentResult = await client.query(
    `
      SELECT selection.*, day.liturgical_date::text AS selected_liturgical_date
      FROM event_ordo_selections selection
      JOIN ordo_days day ON day.id = selection.ordo_day_id
      WHERE selection.event_id = $1
      FOR UPDATE
    `,
    [eventId],
  )
  const stored = currentResult.rows[0]
  const requestedLiturgicalDate = hasLiturgicalDate
    ? cleanText(body.liturgicalDate, 10)
    : ""
  const liturgicalDate =
    requestedLiturgicalDate ||
    toDateKey(stored?.selected_liturgical_date) ||
    eventDate
  if (!/^\d{4}-\d{2}-\d{2}$/.test(liturgicalDate)) {
    throw Object.assign(new Error("A valid Ordo date is required"), {
      status: 400,
    })
  }
  const isDateOverride = liturgicalDate !== eventDate
  if (isDateOverride && hasLiturgicalDate && !access.canOverrideLiturgicalDate) {
    throw Object.assign(
      new Error("Only an authorized administrator may select another Mass date"),
      { status: 403 },
    )
  }
  const allowedCelebrationTypes = new Set([
    "event_date",
    "external_solemnity",
    "transferred_celebration",
    "votive_mass",
    "other",
  ])
  const requestedCelebrationType = cleanText(body.celebrationType, 50)
  const celebrationType = isDateOverride
    ? allowedCelebrationTypes.has(requestedCelebrationType) &&
      requestedCelebrationType !== "event_date"
      ? requestedCelebrationType
      : stored?.celebration_type && stored.celebration_type !== "event_date"
        ? stored.celebration_type
        : "external_solemnity"
    : "event_date"
  const overrideNote = isDateOverride
    ? hasOverrideNote
      ? cleanText(body.overrideNote, 1000)
      : stored?.override_note || ""
    : ""
  const day = await loadOrdoDay(client, liturgicalDate)
  if (!day.id || day.verificationRequired) {
    throw Object.assign(
      new Error(
        "Verify the fallback liturgical details before saving an Ordo selection",
      ),
      { status: 409 },
    )
  }
  const current = stored?.ordo_day_id === day.id ? stored : null

  const selectedMassOptionId = hasMassSelection
    ? cleanText(body.selectedMassOptionId, 100) || null
    : current?.selected_mass_option_id || null
  const requestedOption = hasMassSelection && selectedMassOptionId
    ? day.massOptions.find((option: MassOption) => option.id === selectedMassOptionId)
    : null
  const keepLegacySelection = Boolean(
    current && selectedMassOptionId && !requestedOption &&
    selectedMassOptionId === current.selected_mass_option_id,
  )
  const changesSelection = hasMassSelection && !keepLegacySelection
  const selectedMassOption = changesSelection
    ? requestedOption
    : current?.selected_mass_option_snapshot || null
  if (changesSelection && selectedMassOptionId && !selectedMassOption) {
    throw Object.assign(
      new Error("Select a Mass option listed by the SSPX Ordo"),
      { status: 400 },
    )
  }
  const sacristyNotes = hasSacristyNotes
    ? cleanText(body.sacristyNotes)
    : stored?.sacristy_notes || ""
  const sourceHashAtSelection = changesSelection
    ? selectedMassOption
      ? day.sourceHash
      : null
    : current?.source_hash_at_selection || null
  const selectedBy = changesSelection
    ? selectedMassOption
      ? context.user.id
      : null
    : current?.selected_by || null
  const selectedAt = changesSelection
    ? selectedMassOption
      ? new Date()
      : null
    : current?.selected_at || null

  const updatedResult = await client.query(
    `
      INSERT INTO event_ordo_selections (
        event_id,
        ordo_day_id,
        selected_mass_option_id,
        selected_mass_option_snapshot,
        source_hash_at_selection,
        sacristy_notes,
        celebration_type,
        override_note,
        selected_by,
        selected_at,
        updated_by
      )
      VALUES (
        $1, $2, $3, $4::JSONB, $5, $6, $7, $8, $9, $10, $11
      )
      ON CONFLICT (event_id) DO UPDATE SET
        ordo_day_id = excluded.ordo_day_id,
        selected_mass_option_id = excluded.selected_mass_option_id,
        selected_mass_option_snapshot = excluded.selected_mass_option_snapshot,
        source_hash_at_selection = excluded.source_hash_at_selection,
        sacristy_notes = excluded.sacristy_notes,
        celebration_type = excluded.celebration_type,
        override_note = excluded.override_note,
        selected_by = excluded.selected_by,
        selected_at = excluded.selected_at,
        updated_by = excluded.updated_by,
        updated_at = now()
      RETURNING *
    `,
    [
      eventId,
      day.id,
      selectedMassOptionId,
      selectedMassOption ? JSON.stringify(selectedMassOption) : null,
      sourceHashAtSelection,
      sacristyNotes || null,
      celebrationType,
      overrideNote || null,
      selectedBy,
      selectedAt,
      context.user.id,
    ],
  )
  const updated = updatedResult.rows[0]

  await writeSchedulingAudit(client, context, {
    action: "event.ordo_updated",
    entityType: "event",
    entityId: eventId,
    ministryId: access.event.ministry_id,
    beforeData: stored || null,
    afterData: {
      liturgicalDate,
      eventDate,
      celebrationType,
      overrideNote: overrideNote || null,
      celebration: day.celebration,
      classLabel: day.classLabel,
      vestmentColor: day.vestmentColor,
      selectedMassOption,
      sacristyNotes: sacristyNotes || null,
      sourceUrl: day.sourceUrl,
    },
  })

  return {
    day,
    event: {
      selectedMassOptionId: updated.selected_mass_option_id,
      selectedMassOption: updated.selected_mass_option_snapshot,
      sacristyNotes: updated.sacristy_notes || "",
      sourceChanged: false,
      canSelectMass: access.canSelectMass,
      canEditSacristyNotes: access.canEditSacristyNotes,
      canOverrideLiturgicalDate: access.canOverrideLiturgicalDate,
      isMassEvent: access.isMassEvent,
      eventDate,
      liturgicalDate,
      celebrationType: updated.celebration_type || "event_date",
      overrideNote: updated.override_note || "",
    },
  }
}

const massPredicate = `(e.schedule_event_type IN ('low_mass','high_mass') OR t.system_key LIKE 'mass-schedule.%'
                 OR lower(t.name) ~ '(^|[^a-z])mass([^a-z]|$)' OR lower(e.title) ~ '(^|[^a-z])mass([^a-z]|$)')`

export const handleOrdo = async (request: Request) => {
  const client = await getPool().connect()
  let released = false
  try {
    const context = await getIdentityContext(client, request)
    if (request.method === "GET") {
      const url = new URL(request.url)
      if (url.searchParams.has("review")) {
        if (context.isEmailLinkSession || !(await canReviewMasses(client,context.user))) return json({events:[]})
        const result = await client.query(`
          SELECT e.id,e.title,e.start_time,e.schedule_source_key,e.schedule_source_payload,
            e.schedule_event_type,t.name AS template_name,t.system_key AS template_system_key
          FROM events e LEFT JOIN templates t ON t.id=e.template_id
          LEFT JOIN event_ordo_selections s ON s.event_id=e.id
          WHERE e.status='published' AND e.end_time>now() AND e.start_time<now()+INTERVAL '7 days'
            AND s.selected_mass_option_id IS NULL AND COALESCE(s.celebration_type,'event_date')='event_date'
            AND ${massPredicate}
          ORDER BY e.start_time`)
        client.release()
        released = true
        return json({events:await unmatchedMasses(result.rows)})
      }
      if (url.searchParams.has("reader")) {
        client.release()
        released = true
        try {
          return json(await readTexts(url.searchParams.get("date"), url.searchParams.get("lang"), url.searchParams.get("option")))
        } catch {
          return json({message:"Open the readings in the Ordo."},502)
        }
      }
      let eventId = cleanText(url.searchParams.get("eventId"), 100)
      if (!eventId && url.searchParams.has("current")) {
        const current = await client.query(`
          SELECT e.id FROM events e LEFT JOIN templates t ON t.id=e.template_id
          WHERE e.status='published' AND e.start_time <= now() AND e.end_time > now()
            AND ${massPredicate}
          ORDER BY (e.schedule_source_key IS NOT NULL) DESC, e.start_time DESC LIMIT 1`)
        eventId = current.rows[0]?.id || ""
      }
      const requestedDate = url.searchParams.has("current")
        ? (eventId ? "" : toDateKey(new Date()))
        : cleanText(url.searchParams.get("date"), 10)
      let liturgicalDate = requestedDate
      let access = null

      if (eventId) {
        access = await loadEventAccess(client, context.user, eventId)
        if (context.isEmailLinkSession) {
          access.canSelectMass = false
          access.canOverrideLiturgicalDate = false
        }
        if (url.searchParams.get("catalog") === "true") {
          if (!access.canOverrideLiturgicalDate) {
            return json(
              { message: "Only an authorized Mass-event administrator may browse Masses" },
              403,
            )
          }
          const eventYear = toDateKey(access.event.start_time).slice(0, 4)
          const requestedYear = cleanText(url.searchParams.get("year"), 4)
          const year = /^\d{4}$/.test(requestedYear)
            ? requestedYear
            : eventYear
          const query = cleanText(url.searchParams.get("query"), 100)
          return json({
            year,
            masses: await loadOrdoCatalog(year, query),
          })
        }
        const eventDate = toDateKey(access.event.start_time)
        if (
          liturgicalDate &&
          liturgicalDate !== eventDate &&
          !access.canOverrideLiturgicalDate
        ) {
          return json(
            { message: "Only an authorized administrator may select another Mass date" },
            403,
          )
        }
        if (!liturgicalDate) {
          const selectedResult = await client.query(
            `
              SELECT day.liturgical_date::text AS liturgical_date
              FROM event_ordo_selections selection
              JOIN ordo_days day ON day.id = selection.ordo_day_id
              WHERE selection.event_id = $1
                AND (selection.selected_mass_option_id IS NOT NULL OR selection.celebration_type <> 'event_date')
              LIMIT 1
            `,
            [eventId],
          )
          liturgicalDate = selectedResult.rows[0]?.liturgical_date
            ? toDateKey(selectedResult.rows[0].liturgical_date)
            : eventDate
        }
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(liturgicalDate)) {
        return json({ message: "A valid Ordo date is required" }, 400)
      }

      const forceRefresh =
        url.searchParams.get("refresh") === "true" &&
        Boolean(access?.canEditSacristyNotes)
      const day = await loadOrdoDay(client, liturgicalDate, forceRefresh)
      const event = eventId && access ? await loadSelection(client, eventId, day, access) : null
      const schola = await client.query(`SELECT 1 FROM ministry_members mm JOIN ministries m ON m.id=mm.ministry_id
        WHERE mm.user_id=$1 AND mm.status='active' AND m.status='active' AND m.slug='schola' LIMIT 1`,[context.user.id])
      const manual = event?.selectedMassOptionId || (event?.celebrationType && event.celebrationType !== "event_date")
      const automatic = access?.isMassEvent && !requestedDate && !manual
        ? await resolveMass(access.event, liturgicalDate, day.massOptions) : null
      const chosen = event?.selectedMassOptionId || automatic?.id
      const active = day.massOptions.find((item: any) => item.id === chosen) || event?.selectedMassOption || day.massOptions[0]
      // A Sunday external solemnity can have its own feast date and rubrics.
      if (active && active.id !== day.massOptions[0]?.id && !active.group && access?.isMassEvent) {
        const catalog = await loadOrdoCatalog(liturgicalDate.slice(0,4), "").catch(() => [])
        const dates = catalog.filter(item => item.celebration === active.label)
        if (dates.length === 1 && dates[0].liturgicalDate !== liturgicalDate) {
          const proper = await loadOrdoDay(client,dates[0].liturgicalDate)
          active.rules = proper.massOptions[0]?.rules || []
        }
      }
      return json({
        day, event: url.searchParams.has("current") ? null : event, currentMass: Boolean(eventId && url.searchParams.has("current")), canSeeChants: Boolean(schola.rowCount), profileId: context.user.id,
        activeOption: active,
        needsReview: Boolean(!url.searchParams.has("current") && access?.canSelectMass && !requestedDate && !manual && automatic === null && day.dataSource === "sspx_ordo"),
      })
    }

    if (request.method === "PATCH") {
      const body = await request.json().catch(() => ({}))
      await client.query("BEGIN")
      try {
        const result = await updateSelection(client, context, body)
        await client.query("COMMIT")
        return json({
          ...result,
          message: "Ordo details updated",
        })
      } catch (error) {
        await client.query("ROLLBACK")
        throw error
      }
    }
    return json({ message: "Method not allowed" }, 405)
  } catch (error: any) {
    const status =
      error?.status ||
      (/session|token|inactive/i.test(error?.message) ? 401 : 500)
    if (status === 500) console.error("Unable to load 1962 Ordo:", error)
    return json(
      { message: error?.message || "Unable to load the 1962 Ordo" },
      status,
    )
  } finally {
    if (!released) client.release()
  }
}
