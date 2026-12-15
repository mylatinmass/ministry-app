import * as React from "react"

export default function EventNotesField({ value, onChange }) {
  return (
    <label className="mt-3 block text-sm font-semibold text-gray-700 sm:col-span-2">
      Notes <span className="font-normal text-gray-500">(visible to everyone who can view this event)</span>
      <textarea
        rows={3}
        maxLength={2000}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Please park in the back and use the side entrance."
        className="mt-2 block w-full rounded-xl border border-gray-200 p-3 font-normal"
      />
    </label>
  )
}
