import * as React from "react"

export default function PrivateInviteLink({ privateInvite, onDismiss }) {
  const [copyStatus, setCopyStatus] = React.useState("")
  return (
    <section className="rounded-xl border border-[#d8c7b8] bg-[#fbf8f4] p-5">
      <h3 className="font-semibold">Private invitation for {privateInvite.email}</h3>
      <p className="mt-1 text-sm">Send this only to the intended recipient. It works once and expires {new Date(privateInvite.expiresAt).toLocaleDateString()}. Copy it before leaving this page.</p>
      <input aria-label="Private invitation link" readOnly value={privateInvite.url} onFocus={event => event.target.select()} className="my-3 w-full rounded-lg border bg-white p-3 text-sm" />
      <button type="button" className="rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white" onClick={async () => {
        try {
          await navigator.clipboard.writeText(privateInvite.url)
          setCopyStatus("Invite link copied.")
        } catch { setCopyStatus("Select the link above and copy it manually.") }
      }}>Copy invite link</button>
      <span role="status" className="ml-3 text-sm">{copyStatus}</span>
      <button type="button" onClick={onDismiss} className="ml-3 text-sm underline">Done</button>
    </section>
  )
}
