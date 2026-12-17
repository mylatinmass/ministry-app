import type { PoolClient } from "pg"
import { dutyWindow, dutyWindowsOverlap } from "./duty-windows"

export function volunteerOptions(input: any) {
  const type = input.responsibilityType
  if (type === "open") return { open: true }
  if (type === "food") {
    const unit = input.unit || "piece"
    if (!["piece", "bag", "case", "box", "bottle", "tray"].includes(unit))
      throw Object.assign(new Error("Choose a supply unit"), { status: 400 })
    return { unit }
  }
  if (type !== "time_slot") return {}
  const peoplePerSlot = Number(input.peoplePerSlot ?? 1)
  if (!Number.isInteger(peoplePerSlot) || peoplePerSlot < 1 || peoplePerSlot > 100)
    throw Object.assign(new Error("Choose 1–100 people per slot"), { status: 400 })
  const qty = Number(input.durationQty ?? 1)
  const unit = input.durationUnit ?? "hour"
  const minutes = unit === "hour" ? qty * 60 : qty
  if (!["minute", "hour"].includes(unit) || !Number.isInteger(qty) || qty < 1 ||
      minutes > 10080 || !Number.isInteger(Number(input.quantityNeeded)) ||
      Number(input.quantityNeeded) < 1 || Number(input.quantityNeeded) > 100)
    throw Object.assign(new Error("Choose 1–100 shifts and a valid duration"), { status: 400 })
  return { minutes, peoplePerSlot, durationQty: qty, durationUnit: unit }
}

export function expandShifts(rows: any[]) {
  return rows.flatMap(row => {
    const options = row.volunteer_options
    if (row.responsibility_type !== "time_slot" || !options?.minutes || options.index != null) return [row]
    return Array.from({ length: row.quantity_needed }, (_, index) => ({
      ...row, quantity_needed: options.peoplePerSlot ?? 1, volunteer_options: { ...options, index },
      relative_start_minutes: Number(row.relative_start_minutes || 0) + index * options.minutes,
    }))
  })
}

export function shiftEnd(start: Date, end: Date, rows: any[]) {
  return new Date(rows.reduce((latest, row) => {
    const minutes = row.volunteer_options?.minutes
    if (!minutes || row.responsibility_type !== "time_slot") return latest
    return Math.max(latest, start.getTime() + (Number(row.relative_start_minutes || 0) +
      minutes * (row.volunteer_options.index == null ? Number(row.quantity_needed) : 1)) * 60000)
  }, end.getTime()))
}

export function acceptsText(event: any, task: any) {
  return Boolean(task.volunteer_options?.open || event.contributions_enabled)
}

export function signupDetails(event: any, task: any, input: any = {}) {
  const quantity = input?.quantity ?? 1
  const text = input?.contribution ?? ""
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100 ||
      (quantity !== 1 && task.responsibility_type !== "food"))
    throw Object.assign(new Error("Choose an available quantity"), { status: 400 })
  if (typeof text !== "string" || text.length > 150 || /[\r\n]/.test(text) || (text && !acceptsText(event, task)))
    throw Object.assign(new Error("Check the contribution field (one line, 150 characters maximum)"), { status: 400 })
  return { quantity, contribution: text.trim() || null }
}

export async function checkShifts(client: PoolClient, event: any, tasks: any[], userId: string | null, email = "", phone = "") {
  const shifts = tasks.filter(task => task.responsibility_type === "time_slot")
  if (!shifts.length) return
  const existing = await client.query(`
    SELECT r.*, e.start_time, e.end_time FROM responsibility_assignments a
    JOIN event_responsibilities r ON r.id = a.responsibility_id
    JOIN events e ON e.id = a.event_id
    LEFT JOIN ministry_accounts m ON m.id = a.user_id
    WHERE a.status IN ('pending','confirmed','assigned','interested','change_requested','completed')
      AND e.status NOT IN ('cancelled','archived') AND r.status <> 'cancelled'
      AND r.responsibility_type IN ('time_slot','position')
      AND (a.user_id = $1 OR ($2 <> '' AND lower(trim(coalesce(a.volunteer_email,m.email))) = $2)
        OR ($3 <> '' AND regexp_replace(coalesce(a.volunteer_phone,nullif(m.phone,''),m.telephone),'[^0-9]','','g') = $3))
  `, [userId, email, phone])
  const windows = existing.rows.map(row => dutyWindow(row, row))
  for (const task of shifts) {
    const window = dutyWindow(event, task)
    if (windows.some(other => dutyWindowsOverlap(window, other)))
      throw Object.assign(new Error("These times overlap. Choose a different shift or ask an admin."), { status: 409 })
    windows.push(window)
  }
}
