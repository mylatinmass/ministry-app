import * as React from "react"

export default function VolunteerTaskList({ tasks, onToggle, disabled = false }) {
  return (
    <div className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
      {tasks.map((task) => (
        <label key={task.id} className="flex items-center justify-between gap-4 px-4 py-3">
          <span className="min-w-0">
            <span className="block font-semibold text-gray-900">{task.name}</span>
            {task.description && <span className="mt-1 block text-sm text-gray-600">{task.description}</span>}
            {!task.unlimitedCapacity && <span className="mt-1 block text-sm text-gray-600">{task.availableSlots} {task.availableSlots === 1 ? "spot" : "spots"} left</span>}
          </span>
          <span className="relative flex min-h-11 shrink-0 items-center">
            <input type="checkbox" role="switch" aria-label={task.name} checked={Boolean(task.selected)} disabled={disabled || task.disabled} onChange={() => onToggle(task)} className="peer sr-only" />
            <span aria-hidden="true" className="h-6 w-11 rounded-full bg-gray-300 transition-colors peer-checked:bg-[#9b6034] peer-disabled:opacity-50 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[#896542]" />
            <span aria-hidden="true" className="pointer-events-none absolute left-0.5 size-5 rounded-full bg-white shadow transition-transform peer-checked:translate-x-5" />
          </span>
        </label>
      ))}
    </div>
  )
}
