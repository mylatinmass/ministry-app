import * as React from "react"

const reasons = {
  minor: "Minors cannot register on their own. Please ask a parent or guardian to register first and add you as a child in their profile.",
  unknown: "We didn’t recognize your name. Please introduce yourself to the head of the ministry before applying again.",
}

export default function RejectRequest({ name, guardian, pendingProfile, disabled, onReject }) {
  const dialog = React.useRef(null)
  const title = React.useId()
  const [choice, setChoice] = React.useState("")
  const [custom, setCustom] = React.useState("")
  const reason = choice === "other" ? custom : reasons[choice] || ""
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
      <button type="button" disabled={disabled || sending} onClick={() => { setChoice(""); setCustom(""); dialog.current.showModal() }}
        className="rounded-lg border border-red-200 bg-white px-3 py-2 text-sm font-semibold text-red-800 disabled:opacity-50">Reject</button>
      <dialog ref={dialog} aria-labelledby={title} data-swipe-close="" onCancel={e => { if (sending) e.preventDefault() }}
        className="m-auto max-h-[90dvh] w-11/12 max-w-md overflow-y-auto rounded-2xl bg-white p-5 text-gray-900 shadow-xl backdrop:bg-black/40">
        <form onSubmit={submit} className="space-y-4">
          <h2 id={title} className="century-font text-2xl">Reason for rejection</h2>
          <p className="text-sm">This message will be emailed to {guardian ? "the parent or guardian of " : ""}<strong>{name}</strong>. They can apply again.</p>
          {pendingProfile && <p className="text-sm font-semibold text-red-800">Rejecting permanently removes an unused pending profile. Profiles with participation history are deactivated.</p>}
          <select required aria-label="Reason for rejection" value={choice} disabled={sending}
            onChange={e => setChoice(e.target.value)}
            className="w-full rounded-lg border border-gray-300 bg-white p-3 text-base">
            <option value="" disabled>Select a reason</option>
            {!guardian && <option value="minor">Minor signup</option>}
            <option value="unknown">Name not recognized</option>
            <option value="other">Other</option>
          </select>
          {choice === "other" ? (
            <textarea required maxLength={500} rows={4} aria-label="Custom rejection reason" placeholder="Enter the reason to include in the email"
              className="w-full rounded-lg border border-gray-300 p-3 text-base" disabled={sending} value={custom} onChange={e => setCustom(e.target.value)} />
          ) : reason && <p className="rounded-lg bg-gray-50 p-3 text-sm">{reason}</p>}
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
