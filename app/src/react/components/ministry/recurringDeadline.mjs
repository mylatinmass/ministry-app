// The scheduler repeats an elapsed offset from each start, including across DST.
export function deadlineLead(start, deadline) {
  if (!start || !deadline) return { days: "", hours: "", minutes: "" }
  const total = Math.round((Date.parse(start) - Date.parse(deadline)) / 60000)
  return {
    days: String(Math.floor(total / 1440)),
    hours: String(Math.floor(total / 60) % 24),
    minutes: total % 60 ? String(total % 60) : "",
  }
}

export function recurringDeadline(start, { days, hours, minutes }) {
  if ([days, hours, minutes].every(value => value === "")) return null
  const parts = [days, hours, minutes].map(Number)
  const total = parts[0] * 1440 + parts[1] * 60 + parts[2]
  const deadline = new Date(Date.parse(start) - total * 60000)
  if (parts.some(value => !Number.isInteger(value) || value < 0) ||
      !total || parts[2] >= 60 || !Number.isFinite(deadline.getTime()) || deadline.getUTCFullYear() < 1) {
    throw new Error("Enter a positive RSVP lead time in whole units, or clear the deadline.")
  }
  return deadline.toISOString()
}
