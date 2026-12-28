import * as React from "react"

export default function TransferRequest({ ministries = [], currentId, disabled, onTransfer }) {
  const dialog = React.useRef(null)
  const [destination, setDestination] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const options = ministries.filter(item => item.id !== currentId)
  if (!options.length) return null

  async function transfer() {
    if (!destination || saving || disabled) return
    setSaving(true)
    try {
      await onTransfer(destination)
      dialog.current?.close()
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <button type="button" disabled={disabled || saving} onClick={() => {
        setDestination("")
        dialog.current.showModal()
      }} className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-semibold text-[#6f4f34]">Transfer</button>
      <dialog ref={dialog} aria-label="Transfer request" data-swipe-close="" onCancel={e => { if (saving) e.preventDefault() }}
        className="m-auto w-11/12 max-w-md space-y-4 rounded-2xl bg-white p-5 shadow-xl backdrop:bg-black/40">
        <h2 className="century-font text-2xl">Transfer request</h2>
        <p className="text-sm">The request will stay pending until the receiving ministry reviews it.</p>
        <select aria-label="Receiving ministry" disabled={saving} value={destination} onChange={e => setDestination(e.target.value)}
          className="w-full rounded-lg border border-gray-300 bg-white p-3 text-base">
          <option value="" disabled>Choose a ministry</option>
          {options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <div className="flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={() => dialog.current.close()} className="px-3 py-2">Cancel</button>
          <button type="button" disabled={!destination || saving || disabled} onClick={transfer}
            className="rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white disabled:opacity-50">Send for review</button>
        </div>
      </dialog>
    </>
  )
}
