export const DEFAULT_SOURCE_URL =
  "https://script.google.com/macros/s/AKfycbzTgfDwfVyJNQBkCnE6gVSMwxjDybeoFZiMGSSH-MOmd62HAYgiZ-6emkzwiqUmr7Mkhg/exec"

export const normalizeClock = (value) => {
  const match = String(value || "")
    .trim()
    .slice(0, 30)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .match(/^(\d{1,2}):(\d{2})\s*([ap]m)$/)
  if (!match) throw new Error(`Unsupported Mass Schedule time: ${value}`)
  let hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    throw new Error(`Invalid Mass Schedule time: ${value}`)
  }
  if (hour === 12) hour = 0
  if (match[3] === "pm") hour += 12
  return {
    hour,
    minute,
    key: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  }
}

let cached, pending
let expires = 0

// Read the same feed as the importer, without creating or modifying events.
export async function davieDays() {
  if (Date.now() < expires) return cached
  if (!pending) {
    pending = (async () => {
      try {
        const response = await fetch(
          process.env.MASS_SCHEDULE_URL || DEFAULT_SOURCE_URL,
          {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          },
        )
        if (!response.ok) throw new Error("Schedule unavailable")
        const { massDays } = await response.json()
        if (!Array.isArray(massDays) || !massDays.length)
          throw new Error("Empty schedule")
        cached = massDays
        expires = Date.now() + 300000
      } catch {
        cached = undefined
        expires = Date.now() + 30000
      }
      return cached
    })().finally(() => {
      pending = undefined
    })
  }
  return pending
}

const localClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/New_York",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
})

function massType(label) {
  if (/\b(?:high|sung|solemn)\s+mass\b/i.test(label)) return "high_mass"
  if (/\blow\s+mass\b/i.test(label)) return "low_mass"
  return null
}

export function findDavieEntry(event, date, days) {
  const time = localClock.format(new Date(event.start_time))
  const type =
    massType(event.title) ||
    massType(event.template_name) ||
    massType(event.template_system_key?.replaceAll("-", " ")) ||
    event.schedule_event_type
  const matches = []
  for (const day of days) {
    if (day?.dayYMD !== date || !Array.isArray(day.masses)) continue
    for (const row of day.masses) {
      if (row?.skip || !/\bmass\b/i.test(row?.description)) continue
      try {
        if (normalizeClock(row.time).key !== time) continue
      } catch {
        continue
      }
      if (type && type !== (massType(row.description) || "low_mass")) continue
      matches.push({ description: row.description, eventName: day.eventName })
    }
  }
  return matches.length === 1 ? matches[0] : null
}
