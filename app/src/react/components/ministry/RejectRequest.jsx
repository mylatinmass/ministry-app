import * as React from "react"

const examples = [
  ["Parent or guardian required", "A parent or guardian needs to register first and add the child from their profile."],
  ["Introduction requested", "Please introduce yourself to a ministry leader at the chapel before applying again."],
]

export default function RejectRequest({ name, guardian, pendingProfile, disabled, onReject }) {
  const dialog = React.useRef(null)
  const title = React.useId()
  const [reason, setReason] = React.useState("")
  const [sending, setSending] = React.useState(false)
  async function submit(event) {
    event.preventDefault()
    if (sending || disabled || !reason.trim()) return
    setSending(true)
    try {
      await onReject(reason.trim())
      dialog.current?.close()
    } finally {
      setSending(false)
    }
  }
  return (
    <>
      <button type="button" disabled={disabled || sending} onClick={() => dialog.current.showModal()}
        className="rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-semibold text-red-800 disabled:opacity-50">Reject</button>
      <dialog ref={dialog} aria-labelledby={title} data-swipe-close="" onCancel={e => { if (sending) e.preventDefault() }}
        className="m-auto max-h-[90dvh] w-11/12 max-w-md overflow-y-auto rounded-2xl bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40">
        <form onSubmit={submit} className="space-y-4">
          <h2 id={title} className="century-font text-2xl">Reason for rejection</h2>
          <p className="text-sm">This message will be emailed to {guardian ? "the parent or guardian of " : ""}<strong>{name}</strong>. They can apply again.</p>
          {pendingProfile && <p className="text-sm font-semibold text-red-800">Rejecting permanently removes an unused pending profile. Profiles with participation history are deactivated.</p>}
          <div className="flex flex-wrap gap-2">
            {examples.slice(guardian ? 1 : 0).map(([label, text]) => (
              <button key={label} type="button" disabled={sending} onClick={() => setReason(text)}
                className="rounded-lg border border-[#d8c7b8] px-3 py-2 text-sm text-[#6f4f34]">{label}</button>
            ))}
          </div>
          <textarea required maxLength={500} rows={4} aria-label="Reason for rejection" placeholder="Write a reason or choose an example above."
            className="w-full rounded-lg border border-gray-300 p-3 text-base" disabled={sending} value={reason} onChange={e => setReason(e.target.value)} />
          <div className="flex justify-end gap-2">
            <button type="button" disabled={sending} onClick={() => dialog.current.close()} className="px-3 py-2">Cancel</button>
            <button type="submit" disabled={sending || disabled || !reason.trim()} className="rounded-lg bg-red-700 px-4 py-2 font-semibold text-white disabled:opacity-50">
              {sending ? "Rejecting…" : "Reject and email"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  )
}
