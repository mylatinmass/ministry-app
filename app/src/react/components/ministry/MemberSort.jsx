import * as React from "react"

const names = new Intl.Collator("en", { sensitivity: "base" })

export function latestMembership(member) {
  if (!member.memberships) return member
  return member.memberships.reduce((latest, item) =>
    Date.parse(item.joinedAt) > (Date.parse(latest?.joinedAt) || -Infinity) ? item : latest, null)
}

export function sortMembers(members, order) {
  const first = order.startsWith("first")
  const direction = order.endsWith("Desc") ? -1 : 1
  const rows = members.map(member => ({ member, date: Date.parse(latestMembership(member)?.joinedAt) }))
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

export default function MemberSort({ value, onChange }) {
  return (
    <label className="flex flex-wrap items-center gap-2 text-sm font-semibold text-gray-700">
      Sort by
      <select value={value} onChange={event => onChange(event.target.value)}
        className="min-h-11 min-w-0 rounded-xl border border-gray-200 bg-white px-3 text-sm font-normal">
        <option value="dateDesc">Join date · Newest first</option>
        <option value="dateAsc">Join date · Oldest first</option>
        <option value="firstAsc">First name · A–Z</option>
        <option value="firstDesc">First name · Z–A</option>
        <option value="lastAsc">Last name · A–Z</option>
        <option value="lastDesc">Last name · Z–A</option>
      </select>
    </label>
  )
}
