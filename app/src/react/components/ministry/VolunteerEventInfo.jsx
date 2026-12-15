import * as React from "react"
import { CalendarDaysIcon, ClockIcon, MapPinIcon } from "@heroicons/react/24/outline"

export default function VolunteerEventInfo({ start, end, location, roomNames, notes }) {
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-gray-100 py-3 text-sm text-gray-700">
      <span className="inline-flex items-center gap-2">
        <CalendarDaysIcon className="size-4 shrink-0 text-[#896542]" />
        {new Intl.DateTimeFormat("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
        }).format(start)}
      </span>
      <span className="inline-flex items-center gap-2">
        <ClockIcon className="size-4 shrink-0 text-[#896542]" />
        {new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          minute: "2-digit",
        }).format(start)}–{new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          minute: "2-digit",
        }).format(end)}
      </span>
      {(location || roomNames) && (
        <span className="inline-flex items-center gap-2">
          <MapPinIcon className="size-4 shrink-0 text-[#896542]" />
          {[
            location,
            roomNames,
          ].filter(Boolean).join(" · ")}
        </span>
      )}
      {notes && (
        <p className="w-full whitespace-pre-line break-words">
          <strong>Notes</strong> {notes}
        </p>
      )}
    </div>
  )
}
