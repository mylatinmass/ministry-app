import * as React from "react"

export default function VolunteerFields({ item, change }) {
  const input = "mt-1 block h-11 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
  if (item.responsibilityType === "open") return <p className="mt-2 text-sm text-gray-600">Volunteers can post what they’re bringing or doing.</p>
  if (item.responsibilityType === "food") return (
    <label className="mt-3 block text-sm font-semibold">Unit
      <select className={input} value={item.unit || "piece"} onChange={e => change("unit", e.target.value)}>
        {["Piece", "Bag", "Case", "Box", "Bottle", "Tray"].map(name => <option key={name} value={name.toLowerCase()}>{name}</option>)}
      </select>
    </label>
  )
  if (item.responsibilityType !== "time_slot") return null
  return (
    <div className="mt-3 grid grid-cols-2 gap-3 text-sm font-semibold">
      <label>Qty per slot<input className={input} type="number" min="1" required value={item.durationQty ?? 1}
        onChange={e => change("durationQty", e.target.value)} /></label>
      <label>Unit<select className={input} value={item.durationUnit || "hour"} onChange={e => change("durationUnit", e.target.value)}>
        <option value="hour">Hour</option><option value="minute">Minute</option>
      </select></label>
      <p className="col-span-2 font-normal text-gray-600">{item.quantityNeeded} consecutive slots starting at the event time.</p>
    </div>
  )
}
