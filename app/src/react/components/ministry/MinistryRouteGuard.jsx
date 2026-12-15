import { restoreSession, ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import MinistryLogin, { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const isMinistryPath = () => true

const MinistryRouteGuard = ({ children, location }) => {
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
        if (!response.ok || !(await response.json()).valid) throw new Error()
        if (active) setStatus("authenticated")
      } catch {
        if (active) setStatus("retry")
      }
    }
    check()
    return () => { active = false }
  }, [protectedRoute, location?.pathname])

  React.useEffect(() => {
    if (status !== "authenticated") return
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

  if (status === "retry") return (
    <div role="alert" className="p-8 text-center">
      Couldn’t check your session. <button className="underline" onClick={() => window.location.reload()}>Try again</button>
    </div>
  )

  if (!protectedRoute || status === "authenticated") {
    return children
  }

  if (status === "unauthenticated") {
    return <MinistryLogin onLoginSuccess={() => setStatus("authenticated")} />
  }

  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-white">
      <p className="text-gray-500">Checking ministry session...</p>
    </div>
  )
}

export { isMinistryPath }
export default MinistryRouteGuard
