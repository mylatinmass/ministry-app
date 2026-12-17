import * as React from "react"
import MinistryLogin from "../components/ministry/MinistryLogin"
import { ministryFetch, restoreSession } from "../utils/deviceSession"
import getFunctionEndpoint from "../utils/getFunctionEndpoint"
import Layout from "../components/Layout"

export default function SharedMinistryInvite({ code }) {
  const [info, setInfo] = React.useState(null)
  const [email, setEmail] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [result, setResult] = React.useState(null)
  const [login, setLogin] = React.useState(false)

  const respond = React.useCallback(async (action, address) => {
    setBusy(true)
    setError("")
    try {
      const session = await restoreSession()
      const response = await ministryFetch(getFunctionEndpoint("ministry-invitation-response"), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(session ? { Authorization: "Bearer " + session } : {}) },
        body: JSON.stringify({ action, code, email: address }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.message || "Please reopen your invitation.")
      if (action === "link_inspect") setInfo(data)
      else setResult(data)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(false)
    }
  }, [code])

  React.useEffect(() => { respond("link_inspect") }, [respond])
  const button = "w-full rounded-xl bg-[#896542] px-5 py-3 font-semibold text-white disabled:opacity-50"
  return (
    <Layout robots="noindex,nofollow">
      <section className="mx-auto my-10 w-11/12 max-w-lg space-y-5 rounded-2xl border border-gray-100 bg-white p-6 text-center shadow-sm">
        <p className="text-sm font-semibold text-[#896542]">Ministry invitation</p>
        <h1 className="century-font text-3xl">{info?.ministryName}</h1>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        {result ? <>
          <p role="status">{result.message}</p>
          {result.status === "accepted" && <a className="block font-semibold underline" href="/">Open Ministries</a>}
        </> : !info ? (busy && <p>Opening invitation…</p>) : info.signedIn ? <>
          <p>Join {info.ministryName} as {info.profile}?</p>
          <button disabled={busy} className={button} onClick={() => respond("link_accept")}>Accept invitation</button>
          <button disabled={busy} className="py-2 font-semibold text-gray-600" onClick={() => respond("link_decline")}>Decline</button>
        </> : login ? <>
          <MinistryLogin passwordOnly onLoginSuccess={() => respond("link_inspect")} />
          <button onClick={() => setLogin(false)}>Go back</button>
        </> : <>
          <p>You’re invited to join. No admin approval is needed.</p>
          <button className={button} onClick={() => setLogin(true)}>Sign in to respond</button>
          <form className="space-y-3" onSubmit={event => { event.preventDefault(); respond("link_email", email) }}>
            <label className="block text-left text-sm font-semibold">New here? Enter your email to create your account.
              <input required type="email" autoComplete="email" maxLength={254} value={email}
                onChange={event => setEmail(event.target.value)} className="mt-2 w-full rounded-lg border p-3 text-base font-normal" />
            </label>
            <button disabled={busy} className={button}>{busy ? "Sending…" : "Email me a link to join"}</button>
          </form>
          <button className="py-2 font-semibold text-gray-600" onClick={() => setResult({message: "You declined the invitation."})}>Decline</button>
        </>}
      </section>
    </Layout>
  )
}
