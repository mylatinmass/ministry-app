import { ArrowDownIcon, ArrowUpIcon } from "@heroicons/react/24/outline"
import * as React from "react"

const names = new Intl.Collator("en", { sensitivity: "base" })

export function sortMembers(members, order) {
  const first = order.startsWith("first")
  const direction = order.endsWith("Desc") ? -1 : 1
  const rows = members.map(member => ({ member, date: Date.parse(member.joinedAt) }))
  rows.sort(({ member: a, date: left }, { member: b, date: right }) => {
    if (order.startsWith("date")) {
      if (Number.isNaN(left) !== Number.isNaN(right)) return Number.isNaN(left) ? 1 : -1
      if (left < right || left > right) return direction * (left - right)
    }
    const lastName = names.compare(a.lastName || "", b.lastName || "")
    const firstName = names.compare(a.firstName || "", b.firstName || "")
    const byName = first ? firstName || lastName : lastName || firstName
    return order.startsWith("date") ? byName : direction * byName
  })
  return rows.map(row => row.member)
}

function orderFor(field, down) {
  const descending = field === "date" ? down : !down
  return field + (descending ? "Desc" : "Asc")
}

export default function MemberSort({ value, onChange }) {
  const field = value.replace(/(Asc|Desc)$/, "")
  const down = value === orderFor(field, true)
  const Arrow = down ? ArrowDownIcon : ArrowUpIcon
  const direction = field === "date"
    ? (down ? "Newest first" : "Oldest first")
    : (down ? "A to Z" : "Z to A")

  return (
    <div className="flex shrink-0 items-center gap-1 text-sm text-gray-700 sm:gap-2">
      <label className="flex items-center gap-2">
        <span className="sr-only font-semibold sm:not-sr-only">Sort by</span>
        <select value={field} onChange={event => onChange(orderFor(event.target.value, down))}
          className="h-12 rounded-xl border border-gray-200 bg-white px-2 text-sm sm:px-3">
          <option value="date">Join date</option>
          <option value="first">First name</option>
          <option value="last">Last name</option>
        </select>
      </label>
      <button type="button" aria-label={direction + ". Reverse sort order"}
        onClick={() => onChange(orderFor(field, !down))}
        className="grid h-12 w-11 place-items-center rounded-xl border border-gray-200 bg-white hover:bg-gray-50">
        <Arrow aria-hidden="true" className="size-5" />
      </button>
    </div>
  )
}
