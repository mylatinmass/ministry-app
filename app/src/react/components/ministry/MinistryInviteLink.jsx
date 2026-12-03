import * as React from "react"

export default function MinistryInviteLink({ code, onSave }) {
  const [draft, setDraft] = React.useState(code)
  const [saving, setSaving] = React.useState(false)
  const [copyMessage, setCopyMessage] = React.useState("")
  const prefix = `${window.location.origin}/access-request/#`
  const url = prefix + code
  const editedCode = draft.trim().toLowerCase()

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopyMessage("Invite link copied.")
    } catch {
      setCopyMessage("Select the link above to copy it.")
    }
  }

  const save = async (event) => {
    event.preventDefault()
    setSaving(true)
    setCopyMessage("")
    try {
      await onSave({ action: "update_access_link", code: editedCode, previousCode: code })
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
      <h3 className="century-font text-2xl text-gray-900">Ministry invite link</h3>
      <p className="mt-2 text-sm text-gray-600">
        Share this link so people can request to join this ministry. Approved applicants join when they accept the email invitation.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <a className="break-all text-sm font-semibold text-[#896542] underline" href={url} target="_blank" rel="noreferrer">{url}</a>
        <button type="button" onClick={copy} className="rounded-lg border border-gray-200 px-3 py-2 text-sm font-semibold">Copy invite link</button>
        {copyMessage && <span role="status" className="text-sm text-gray-600">{copyMessage}</span>}
      </div>
      <form onSubmit={save} className="mt-4 flex flex-wrap items-end gap-2">
        <label className="flex min-w-48 flex-col gap-1 text-sm font-semibold">
          Link ending
          <input value={draft} onChange={(event) => setDraft(event.target.value)}
            required maxLength={90} autoCapitalize="none" spellCheck={false}
            className="rounded-lg border border-gray-200 px-3 py-2 font-normal" />
        </label>
        <button type="submit" disabled={saving || !editedCode || editedCode === code}
          className="rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">
          {saving ? "Saving…" : "Save new link"}
        </button>
      </form>
      <p className="mt-2 text-sm text-gray-600">Saving a new ending expires the old link. Requests already received stay in the queue.</p>
    </section>
  )
}
