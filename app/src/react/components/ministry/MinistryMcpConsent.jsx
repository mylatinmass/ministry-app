import { restoreSession } from "../../utils/deviceSession"
import * as React from "react"
import MinistryLogin from "./MinistryLogin"
import { ministryMcpRequest } from "./MinistryEventAi"

const MinistryMcpConsent = () => {
  const [authenticated, setAuthenticated] = React.useState(null)
  React.useEffect(() => { restoreSession().then(token => setAuthenticated(Boolean(token))).catch(() => setAuthenticated(false)) }, [])
  const [context, setContext] = React.useState(null)
  const [ministryId, setMinistryId] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [query] = React.useState(() => window.location.search)
  React.useEffect(() => {
    if (!authenticated) return undefined
    const controller = new AbortController()
    ministryMcpRequest("consent?query=" + encodeURIComponent(query), { signal: controller.signal })
      .then(result => {
        setContext(result)
        if (result.ministries.length === 1) setMinistryId(result.ministries[0].id)
      })
      .catch(failure => { if (!controller.signal.aborted) setError(failure.message) })
    return () => controller.abort()
  }, [authenticated, query])

  const decide = async (approve) => {
    setBusy(true)
    setError("")
    try {
      const result = await ministryMcpRequest("consent", {
        method: "POST",
        body: JSON.stringify({ query, ministryId: context.allManaged ? null : ministryId, approve }),
      })
      window.location.assign(result.redirect)
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  if (authenticated === null) return <p role="status">Checking sign-in…</p>
  if (!authenticated) return <MinistryLogin passwordOnly onLoginSuccess={() => setAuthenticated(true)} />
  return (
    <main className="mx-auto max-w-xl px-5 py-12">
      <h1 className="century-font text-3xl text-gray-950">Connect an AI assistant to Ministry</h1>
      {error && <p role="alert" className="mt-4 text-sm text-red-700">{error}</p>}
      {!context && !error && <p className="mt-4 text-sm" role="status">Checking this connection…</p>}
      {context && <>
        <p className="mt-4 text-gray-700">
          {context.clientName} ({context.callbackHost}) can read the event drafting guide and submit unpublished drafts {context.allManaged ? "for all ministries you administer" : "for the ministry you select"}. A Ministry admin reviews and publishes them.
        </p>
        {context.allManaged ? <div className="mt-5 text-sm text-gray-800">
          <h2 className="font-semibold">Ministries you currently administer</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {context.ministries.map(ministry => <li key={ministry.id}>{ministry.name}</li>)}
          </ul>
        </div> : <label className="mt-5 block text-sm font-semibold text-gray-800">
          Ministry
          <select value={ministryId} onChange={event => setMinistryId(event.target.value)} className="mt-1 block w-full rounded-lg border border-gray-200 bg-white p-2">
            <option value="">Choose a ministry</option>
            {context.ministries.map(ministry => <option value={ministry.id} key={ministry.id}>{ministry.name}</option>)}
          </select>
        </label>}
        <div className="mt-5 flex gap-3">
          <button type="button" disabled={busy || (!context.allManaged && !ministryId)} onClick={() => decide(true)}
            className="rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white disabled:opacity-50">Authorize event drafting</button>
          <button type="button" disabled={busy} onClick={() => decide(false)}
            className="rounded-lg border border-gray-200 px-4 py-2">Cancel</button>
        </div>
      </>}
      {error && !context && <button type="button" className="mt-4 rounded-lg border px-4 py-2"
        onClick={() => { setError(""); setAuthenticated(false) }}>Sign in with another Ministry account</button>}
    </main>
  )
}

export default MinistryMcpConsent
