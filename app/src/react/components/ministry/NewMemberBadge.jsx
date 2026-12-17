import * as React from "react"

export function recentlyJoined({ joinedAt }, now = Date.now()) {
  const age = now - Date.parse(joinedAt)
  return age >= 0 && age < 7 * 24 * 60 * 60 * 1000
}

export default function NewMemberBadge({ membership, showDate = false }) {
  if (!membership || !recentlyJoined(membership)) return null
  const date = new Date(membership.joinedAt).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York",
  })
  const label = `Joined ${membership.ministryName || (membership.memberships ? "the app" : "this ministry")} on ${date}`
  return (
    <span className="inline-flex shrink-0 items-center gap-2 align-middle" title={label}>
      <span className="rounded-full bg-orange-100 px-2 py-0.5 text-xs font-bold text-orange-900" aria-label={label}>NEW</span>
      {showDate && <span className="text-xs font-normal text-gray-600">Joined {date}</span>}
    </span>
  )
}
