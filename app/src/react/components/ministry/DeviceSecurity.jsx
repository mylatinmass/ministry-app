import ResetPassword from "./ResetPassword"
import * as React from "react"
import { security, signOutDevice } from "../../utils/deviceSession"

export default function DeviceSecurity({ emailLink }) {
  const [data, setData] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const reload = async () => setData(await security("list"))
  React.useEffect(() => { if (!emailLink) reload().catch(error => setError(error.message)) }, [emailLink])
  async function change(action, id) {
    setBusy(true)
    setError("")
    try {
      if (action === "register") {
        const { startRegistration } = await import("@simplewebauthn/browser")
        const { options, challengeId } = await security("register-options")
        const credential = await startRegistration({ optionsJSON: options })
        await security("register-finish", { challengeId, credential })
      } else if (action === "revoke" && id === data.current) {
        await signOutDevice()
        return
      } else {
        await security(action, { id })
      }
      await reload()
    } catch (error) {
      setError(error.name === "NotAllowedError" ? "Passkey setup cancelled." : error.message)
    } finally { setBusy(false) }
  }
  return (
    <section className="space-y-3 border-t border-gray-100 py-5 text-sm text-gray-700">
      <h2 className="text-lg font-semibold text-gray-900">Passkeys and devices</h2>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {data && <>
        <p>Use Face ID, a fingerprint, or your device PIN to sign in. Only add a passkey on a device you trust.</p>
        {window.PublicKeyCredential ? (
          <button type="button" disabled={busy} onClick={() => change("register")} className="rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white">Add a passkey</button>
        ) : <p>Passkeys are unavailable in this browser.</p>}
      </>}
      <ResetPassword />
      {data && <>
        {data.keys.map(item => (
          <div key={item.id} className="flex items-center justify-between gap-3">
            <span>{item.device_name} · Added {new Date(item.created_at).toLocaleDateString()}</span>
            <button type="button" disabled={busy} className="font-semibold text-red-700" onClick={() => change("remove-key", item.id)}>Remove passkey</button>
          </div>
        ))}
        <h3 className="pt-3 font-semibold">Signed-in devices</h3>
        {data.sessions.map(item => (
          <div key={item.id} className="flex items-center justify-between gap-3 border-t border-gray-100 py-2">
            <div>{item.device_name} {item.id === data.current && <strong>· This session</strong>}
              <p className="text-xs text-gray-500">{item.remembered ? "Remembered until" : "Expires"} {new Date(item.expires_at).toLocaleString()}</p>
            </div>
            <button type="button" disabled={busy} className="shrink-0 font-semibold text-red-700" onClick={() => change("revoke", item.id)}>Sign out</button>
          </div>
        ))}
      </>}
    </section>
  )
}
