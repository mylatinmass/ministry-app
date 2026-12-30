import { rosterHeading } from "../../utils/attendanceMode"
import * as React from "react"
import { CheckCircleIcon } from "@heroicons/react/24/outline"

export function rosterPeople(responsibilities, event) {
  const people = new Map()
  for (const role of responsibilities) {
    if (!role.canManage) continue
    for (const item of role.assignments || []) {
      if (["declined", "cancelled", "replaced", "change_requested"].includes(item.status) ||
          item.substitutionRequest?.status === "pending" ||
          ["excused", "substitute_served"].includes(item.serviceOutcome)) continue
      const key = (role.ministryId || event.ministry_id) + ":" + (item.userId || item.id)
      if (!people.has(key)) people.set(key, {
        key, name: [item.firstName, item.lastName].filter(Boolean).join(" "),
        ministry: role.ministryName, roles: [], entries: [], confirmed: false, present: false,
      })
      const person = people.get(key)
      person.expected ||= !event.confirmation_deadline_at &&
        ["all_available_members", "all_active_members", "source_event_assignees"].includes(role.assignmentMode)
      person.roles.push(rosterHeading(role))
      person.entries.push(item)
      person.confirmed ||= ["confirmed", "completed"].includes(item.status)
      person.present ||= item.serviceOutcome === "served"
    }
  }
  return [...people.values()].sort((a, b) =>
    (a.ministry || "").localeCompare(b.ministry || "") || Number(b.confirmed) - Number(a.confirmed))
}

export default function EventRoster({ people, title, start, onSave, onCancel }) {
  const [present, setPresent] = React.useState(() => new Set(people.filter(p => p.present).map(p => p.key)))
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")
  const [started, setStarted] = React.useState(Date.now() >= start)
  React.useEffect(() => {
    if (started) return
    const timer = setInterval(() => setStarted(Date.now() >= start), 1000)
    return () => clearInterval(timer)
  }, [start, started])
  async function save() {
    setSaving(true)
    try {
      await onSave(people.flatMap(person => person.entries.map(item => ({
        assignmentId: item.id, status: item.status, serviceOutcome: item.serviceOutcome,
        present: present.has(person.key),
      }))))
    } catch (err) {
      setError(err.message)
      setSaving(false)
    }
  }
  const all = present.size === people.length
  return (
    <section>
      <h1 id="ministry-event-details-title" className="century-font text-3xl text-gray-950"
        tabIndex={-1} ref={React.useCallback(node => { node?.focus(); node?.scrollIntoView() }, [])}>
        {title} · Roster
      </h1>
      <p className="mt-3 text-sm text-gray-600">Green means confirmed. Check everyone who attended. Unchecked names will be recorded as absent.</p>
      <div className="my-3 flex items-center justify-between">
        <strong aria-live="polite">{present.size} of {people.length} present</strong>
        <button type="button" disabled={saving} className="rounded-lg border px-4 py-2 font-semibold"
          onClick={() => setPresent(new Set(all ? [] : people.map(p => p.key)))}>
          {all ? "Clear all" : "All present"}
        </button>
      </div>
      {people.map(person => (
        <label key={person.key} className="flex min-h-12 cursor-pointer items-center gap-3 border-t border-gray-100 py-2">
          <input type="checkbox" className="size-5 shrink-0 accent-orange-500" disabled={saving}
            checked={present.has(person.key)} onChange={() => {
              const next = new Set(present)
              if (next.has(person.key)) next.delete(person.key)
              else next.add(person.key)
              setPresent(next)
            }} />
          {person.expected && !person.confirmed ? <span className="text-xs font-semibold">Expected</span> :
          <CheckCircleIcon className={person.confirmed ? "size-5 text-green-600" : "size-5 text-gray-300"}
            aria-hidden="false" aria-label={person.confirmed ? "Confirmed" : "No response"} />}
          <span className="font-semibold">{person.name}
            <small className="block font-normal text-gray-500">{[person.ministry, ...person.roles].filter(Boolean).join(" · ")}</small>
          </span>
        </label>
      ))}
      <footer className="sticky bottom-0 border-t bg-white py-3">
        {!started && <p className="mb-2 text-sm">You can save attendance once the event starts.</p>}
        {error && <p role="alert" className="mb-2 text-red-700">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={saving} onClick={onCancel} className="rounded-xl border px-5 py-3">Cancel</button>
          <button type="button" disabled={saving || !started} onClick={save}
            className="rounded-xl bg-[#896542] px-5 py-3 font-semibold text-white disabled:opacity-50">
            {saving ? "Saving…" : "Save roster"}
          </button>
        </div>
      </footer>
    </section>
  )
}
