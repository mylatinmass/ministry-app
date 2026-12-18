import * as React from "react"
import { ChevronDownIcon, EyeIcon, XMarkIcon } from "@heroicons/react/24/outline"

const shiftClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit",
})

function TaskName({ task }) {
  return <span className="min-w-0 break-words">{task.name}
    {task.responsibilityType === "time_slot" && task.dutyStartTime && task.dutyEndTime &&
      <span className="block text-sm">{shiftClock.formatRange(new Date(task.dutyStartTime), new Date(task.dutyEndTime))}</span>}
  </span>
}

function units(task, count) {
  const unit = task.unit || (task.responsibilityType === "food" ? "piece" : "spot")
  return count + " " + unit + (count === 1 ? "" : unit === "box" ? "es" : "s")
}

function Names({ task }) {
  return task.entries?.length ? (
    <ul className="space-y-1 break-words text-sm font-medium text-[#896542]">
      {task.entries.map((entry, index) => <li key={index}>
        {[entry.name, task.responsibilityType === "food" && units(task, entry.quantity), entry.contribution].filter(Boolean).join(" — ")}
      </li>)}
    </ul>
  ) : <p className="text-sm text-gray-500">No volunteers yet</p>
}

export default function VolunteerTaskList({ tasks, onToggle, disabled = false, roster, compact, details, onDetails }) {
  const [drafts, setDrafts] = React.useState({})
  const values = details || drafts
  const update = (id, patch) => (onDetails || setDrafts)({ ...values, [id]: { ...values[id], ...patch } })
  function toggle(task) {
    if (roster && !task.selected && (task.acceptsText || task.responsibilityType === "food" ||
        (task.canManage && task.responsibilityType === "time_slot"))) {
      setDrafts(current => ({ ...current, [task.id]: current[task.id]?.editing ? undefined : { editing: true } }))
    } else onToggle(task)
  }
  const dialog = React.useRef(null)
  const [expanded, setExpanded] = React.useState({})
  const titleId = React.useId()
  return (
    <>
      {roster && !compact && (
        <div className="mt-6 flex items-center justify-between">
          <h2 className="text-xl font-semibold text-gray-900">Choose your tasks</h2>
          <button type="button" aria-label="View all volunteers" title="View all volunteers" aria-haspopup="dialog"
            onClick={() => dialog.current.showModal()} className="rounded-lg p-3 text-[#896542] hover:bg-orange-50">
            <EyeIcon className="size-6" />
          </button>
          <dialog data-swipe-close="" ref={dialog} onKeyDown={(event) => event.stopPropagation()} aria-labelledby={titleId} className="m-auto max-h-[80dvh] w-11/12 max-w-lg overflow-y-auto rounded-2xl bg-white px-6 pb-4 shadow-xl backdrop:bg-black/40">
            <div className="sticky top-0 flex items-center justify-between border-b border-gray-100 bg-white py-3">
              <h2 id={titleId} className="text-xl font-semibold text-gray-900">Volunteers by task</h2>
              <button type="button" aria-label="Close volunteer list" className="p-3 text-gray-600" onClick={() => dialog.current.close()}><XMarkIcon className="size-5" /></button>
            </div>
            {roster.map((task) => (
              <section key={task.id} className="space-y-1 border-b border-gray-100 py-3 last:border-0">
                <h3 className={task.entries?.length ? "font-semibold text-[#6f4f34]" : "font-semibold text-gray-500"}><TaskName task={task} /></h3>
                <Names task={task} />
              </section>
            ))}
          </dialog>
        </div>
      )}
      <div className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
        {tasks.map((task) => (
          <div key={task.id} className="px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                {roster && !compact ? (
                  <button type="button" aria-expanded={!!expanded[task.id]}
                    onClick={() => setExpanded((prev) => ({ ...prev, [task.id]: !prev[task.id] }))}
                    className={`flex w-full items-center gap-2 py-1 text-left font-semibold ${task.entries?.length ? "text-[#6f4f34]" : "text-gray-500"}`}>
                    <TaskName task={task} />
                    <ChevronDownIcon className={`size-4 shrink-0 transition-transform ${expanded[task.id] ? "rotate-180" : ""}`} />
                  </button>
                ) : <span className="block font-semibold text-gray-900"><TaskName task={task} /></span>}
                {task.description && <span className="mt-1 block text-sm text-gray-600">{task.description}</span>}
                {!task.unlimitedCapacity && <span className="mt-1 block text-sm text-gray-600">{units(task, task.availableSlots)} left</span>}
              </div>
              <label className="relative flex min-h-11 shrink-0 cursor-pointer items-center">
                <input type="checkbox" role="switch" aria-label={task.name} checked={Boolean(task.selected || drafts[task.id]?.editing)} disabled={disabled || task.disabled} onChange={() => toggle(task)} className="peer sr-only" />
                <span aria-hidden="true" className="h-6 w-11 rounded-full bg-gray-300 transition-colors peer-checked:bg-orange-500 peer-disabled:opacity-50 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-orange-600" />
                <span aria-hidden="true" className="pointer-events-none absolute left-0.5 size-5 rounded-full bg-white shadow transition-transform peer-checked:translate-x-5" />
              </label>
            </div>
            {!roster && task.entries?.length > 0 && <Names task={task} />}
            {(roster ? drafts[task.id]?.editing : task.selected) && (
              <div className="mt-2 space-y-2 text-sm">
                {task.responsibilityType === "food" && (
                  <label className="block">Quantity
                    <select className="mt-1 h-11 w-full rounded-lg border border-gray-200 bg-white px-3 text-base"
                      value={values[task.id]?.quantity ?? 1} onChange={e => update(task.id, { quantity: Number(e.target.value) })}>
                      {Array.from({ length: task.availableSlots ?? 100 }, (_, i) =>
                        <option key={i} value={i + 1}>{units(task, i + 1)}</option>)}
                    </select>
                  </label>
                )}
                {task.acceptsText && (
                  <label className="block">What are you bringing or doing?
                    <input type="text" maxLength={150} placeholder="Optional · Visible to everyone"
                      className="mt-1 h-11 w-full min-w-0 rounded-lg border border-gray-200 px-2 text-base"
                      value={values[task.id]?.contribution || ""}
                      onChange={e => update(task.id, { contribution: e.target.value })} />
                  </label>
                )}
                {roster && task.canManage && task.responsibilityType === "time_slot" && (
                  <label className="flex items-center gap-2"><input type="checkbox" checked={!!values[task.id]?.forceConflict}
                    onChange={e => update(task.id, { forceConflict: e.target.checked })} />Override time conflict</label>
                )}
                {roster && <button type="button" className="min-h-11 w-full rounded-lg bg-[#896542] font-semibold text-white"
                  disabled={disabled || task.disabled} onClick={() => {
                    onToggle({ ...task, signupDetails: values[task.id] })
                    setDrafts(current => ({ ...current, [task.id]: undefined }))
                  }}>Volunteer</button>}
              </div>
            )}
            {roster && expanded[task.id] && <div className="mt-2 border-l-2 border-gray-200 pl-3"><Names task={task} /></div>}
          </div>
        ))}
      </div>
    </>
  )
}
