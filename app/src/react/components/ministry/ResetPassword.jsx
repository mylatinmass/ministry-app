import * as React from "react"
import { security } from "../../utils/deviceSession"

export default function ResetPassword() {
  const dialog = React.useRef(null)
  const [preview, setPreview] = React.useState(null)
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [sent, setSent] = React.useState(false)

  async function open() {
    setBusy(true)
    setError("")
    setPreview(null)
    dialog.current.showModal()
    try { setPreview(await security("reset-preview")) }
    catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  async function reset() {
    setBusy(true)
    setError("")
    try {
      await security("reset-send", { email: preview.email })
      sessionStorage.removeItem("ministry_jwt")
      sessionStorage.removeItem("ministry_visible_profile_ids")
      setSent(true)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  return <div>
    <button type="button" disabled={busy} onClick={open}
      className="rounded-lg border border-[#896542] px-4 py-2 font-semibold text-[#6f4f34]">Reset password</button>
    <dialog ref={dialog} aria-labelledby="reset-title" onCancel={e => { if (busy) e.preventDefault() }}
      onClose={() => { if (sent) window.location.replace("/") }}
      className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl bg-white p-6 text-gray-900 shadow-xl backdrop:bg-black/50">
      <h2 id="reset-title" className="text-lg font-bold">{sent ? "Password reset link sent" : "Reset password?"}</h2>
      <div aria-live="polite" className="my-4 space-y-3 text-sm">
        {sent ? <>
          <p className="font-semibold">PASSWORD RESET LINK HAS BEEN EMAILED TO<br/><span className="break-all text-[#896542]">{preview.email}</span></p>
          <p>You’re signed out on all devices. Open the link within 15 minutes to set your new password.</p>
        </> : preview ? <>
          <p>Send a one-time password reset link to <strong className="break-all">{preview.email}</strong>?</p>
          {preview.otherDevices && <p className="font-bold text-orange-700">You’re also signed in on other devices.</p>}
          <p>Reset will sign you out on all devices, including this one.</p>
        </> : busy && "Checking signed-in devices…"}
        {error && <p role="alert" className="text-red-600">{error}</p>}
      </div>
      <div className="flex justify-end gap-3 font-semibold">
        <button type="button" disabled={busy} className="rounded-lg border px-4 py-2" onClick={() => dialog.current.close()}>{sent ? "OK" : "CANCEL"}</button>
        {!sent && preview && <button type="button" disabled={busy} className="rounded-lg bg-[#896542] px-4 py-2 text-white disabled:opacity-60" onClick={reset}>{busy ? "Sending…" : "RESET"}</button>}
      </div>
    </dialog>
  </div>
}
