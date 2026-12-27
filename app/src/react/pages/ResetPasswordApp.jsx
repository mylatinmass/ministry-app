import * as React from "react"
import { security } from "../utils/deviceSession"

export default function ResetPasswordApp() {
  const [token] = React.useState(() => new URLSearchParams(location.hash.slice(1)).get("token"))
  const [done, setDone] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => { history.replaceState(null, "", location.pathname) }, [])
  async function submit(event) {
    event.preventDefault()
    setBusy(true)
    try {
      await security("login-reset-finish", { token, password: event.currentTarget.elements.password.value })
      setDone(true)
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }
  return <main className="grid min-h-screen place-items-center p-5">
    <section className="w-full max-w-sm space-y-5 rounded-xl border border-gray-200 bg-white p-7 shadow-sm">
      <h1 className="century-font text-2xl text-[#6f4f34]">{done ? "Password updated" : "Set your new password"}</h1>
      {done ? <p>Sign in with your new password.</p> : !token ? <p>Open the full link in your reset email.</p> :
        <form className="space-y-4" onSubmit={submit}>
          <label className="block">New password
            <input className="mt-2 w-full rounded border p-3" type="password" name="password" autoComplete="new-password" required minLength={8} maxLength={256} />
          </label>
          <p className="text-sm text-gray-600">Use at least 8 characters.</p>
          {error && <p role="alert" className="text-red-600">{error}</p>}
          <button disabled={busy} className="w-full rounded-lg bg-[#896542] p-3 font-semibold text-white">{busy ? "Saving…" : "Save password"}</button>
        </form>}
      <a className="block text-center font-semibold text-[#896542]" href="/">Back to sign in</a>
    </section>
  </main>
}
