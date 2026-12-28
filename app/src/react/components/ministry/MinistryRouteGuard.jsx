import MinistryProfile from "./MinistryProfile"
import { applyMinistryTheme } from "../../utils/ministryTheme"
import { signOutDevice, restoreSession, ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import MinistryLogin, { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const isMinistryPath = () => true

const MinistryRouteGuard = ({ children, location }) => {
  const [session, setSession] = React.useState(null)
  const [revision, recheck] = React.useReducer(n => n + 1, 0)
  const protectedRoute = isMinistryPath(location?.pathname)
  const [status, setStatus] = React.useState(
    protectedRoute ? "checking" : "authenticated"
  )

  React.useEffect(() => {
    const handleSessionExpired = () => {
      window.sessionStorage.removeItem(MINISTRY_SESSION_KEY)
      window.sessionStorage.removeItem("ministry_visible_profile_ids")
      setStatus("unauthenticated")
    }

    window.addEventListener("ministry-session-expired", handleSessionExpired)
    return () =>
      window.removeEventListener(
        "ministry-session-expired",
        handleSessionExpired
      )
  }, [])

  React.useEffect(() => {
    if (!protectedRoute) {
      setStatus("authenticated")
      return
    }

    let active = true
    const check = async () => {
      try {
        const token = await restoreSession()
        if (!active) return
        if (!token) return setStatus("unauthenticated")
        const response = await fetch(getFunctionEndpoint("ministry-session"), {
          headers: { Authorization: "Bearer " + token },
        })
        if (!active) return
        if (response.status === 401) {
          window.dispatchEvent(new Event("ministry-session-expired"))
          return
        }
        const result = await response.json()
        if (!response.ok || !result.valid) throw new Error()
        if (!active) return
        setSession(result)
        if (result.setupChannels) applyMinistryTheme(result.actor.appearanceTheme)
        setStatus(result.setupChannels ? "setup" : "authenticated")
      } catch {
        if (active) setStatus("retry")
      }
    }
    check()
    return () => { active = false }
  }, [protectedRoute, location?.pathname, revision])

  React.useEffect(() => {
    const resume = () => {
      if (!document.hidden && sessionStorage.getItem(MINISTRY_SESSION_KEY)) recheck()
    }
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("ministry-channels-updated", resume)
    return () => {
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("ministry-channels-updated", resume)
    }
  }, [])

  React.useEffect(() => {
    if (status !== "authenticated" && status !== "setup") return
    const renew = async () => {
      if (document.hidden || !sessionStorage.getItem(MINISTRY_SESSION_KEY)) return
      try {
        if (!await restoreSession()) window.dispatchEvent(new Event("ministry-session-expired"))
      } catch { /* Keep the session through temporary network failures. */ }
    }
    const timer = window.setInterval(renew, 60000)
    document.addEventListener("visibilitychange", renew)
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", renew) }
  }, [status])

  if (status === "setup") {
    const returnToParent = async () => {
      try {
        const response = await fetch(getFunctionEndpoint("ministry-profiles"), {
          method: "PATCH",
          headers: { Authorization: "Bearer " + sessionStorage.getItem(MINISTRY_SESSION_KEY), "Content-Type": "application/json" },
          body: JSON.stringify({ action: "switch_profile", profileId: session.actor.id }),
        })
        if (!response.ok) throw new Error()
        sessionStorage.setItem(MINISTRY_SESSION_KEY, (await response.json()).token)
        recheck()
      } catch { setStatus("retry") }
    }
    return (
      <main className="fixed inset-0 overflow-y-auto bg-white p-5 text-gray-900">
        <div className="mx-auto max-w-3xl py-6">
          <div className="flex items-center justify-between gap-3">
            <h1 className="century-font text-2xl">Set up your notifications</h1>
            <button className="shrink-0 text-sm font-semibold text-[#896542]" onClick={() => signOutDevice().catch(() => setStatus("retry"))}>Sign out</button>
          </div>
          {session.isManagedProfile ? <div role="alert" className="mt-6 space-y-4">
            <p>Child profiles use their guardian’s notification methods. Connect two methods on your own account to continue.</p>
            <button className="rounded-lg bg-[#896542] px-4 py-2 text-white" onClick={returnToParent}>Return to {session.actor.firstName}</button>
          </div> : <MinistryProfile initialUser={session.actor} setupChannels />}
          <button className="mt-3 font-semibold text-[#896542]" onClick={recheck}>Check connections again</button>
        </div>
      </main>
    )
  }

  if (status === "retry") return (
    <div role="alert" className="p-8 text-center">
      Couldn’t check your session. <button className="underline" onClick={() => window.location.reload()}>Try again</button>
    </div>
  )

  if (!protectedRoute || status === "authenticated") {
    return children
  }

  if (status === "unauthenticated") {
    return <MinistryLogin onLoginSuccess={() => { setStatus("checking"); recheck() }} />
  }

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-white">
      <p className="text-gray-500">Checking ministry session...</p>
    </div>
  )
}

export { isMinistryPath }
export default MinistryRouteGuard
