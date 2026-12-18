import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const subscriptionStorageKey = "ministry_push_subscription_id"

const decodeApplicationServerKey = (value) => {
  const padding = "=".repeat((4 - (value.length % 4)) % 4)
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/")
  const raw = window.atob(base64)
  return Uint8Array.from([...raw].map((character) => character.charCodeAt(0)))
}

const isIos = () =>
  /iPad|iPhone|iPod/.test(window.navigator.userAgent) ||
  (window.navigator.platform === "MacIntel" &&
    window.navigator.maxTouchPoints > 1)

const isStandalone = () =>
  window.matchMedia("(display-mode: standalone)").matches ||
  window.navigator.standalone === true

const PushNotifications = React.forwardRef(function PushNotifications(
  { dashboard = false, controllerOnly = false, onConnectionChange, onMessageChange },
  ref,
) {
  const [status, setStatus] = React.useState("checking")
  const [message, setMessage] = React.useState("")

  const [guide, setGuide] = React.useState(false)
  const guideRef = React.useRef(null)
  React.useEffect(() => {
    if (guide) guideRef.current?.scrollIntoView({ block: "center", behavior: "smooth" })
  }, [guide])
  React.useEffect(() => {
    let active = true
    const inspect = async () => {
      if (isIos() && !isStandalone()) return "install"
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !window.Notification) return "unsupported"
      const registration = await navigator.serviceWorker.getRegistration("/")
      const subscription = await registration?.pushManager.getSubscription()
      const id = localStorage.getItem(subscriptionStorageKey)
      if (!subscription || !id || Notification.permission !== "granted") return "disabled"
      const response = await fetch(getFunctionEndpoint("push/subscriptions"), {
        headers: { Authorization: "Bearer " + sessionStorage.getItem(MINISTRY_SESSION_KEY) },
      })
      if (!response.ok) throw new Error()
      const data = await response.json()
      const connected = data.subscriptions.some(item => item.id === id && item.status === "active")
      return connected && data.enabled ? "enabled" : "disabled"
    }
    inspect().then(next => {
      if (!active) return
      setStatus(next)
      onConnectionChange?.(next === "enabled")
    }).catch(() => { if (active) setStatus("disabled") })
    return () => { active = false }
  }, [onConnectionChange])

  const saveSubscription = async (subscription) => {
    const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)
    const response = await fetch(getFunctionEndpoint("push/subscriptions"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...subscription.toJSON(), enablePush: true }),
    })
    const result = await response.json()
    if (!response.ok) {
      throw new Error(result.message || "Unable to enable notifications")
    }
    window.localStorage.setItem(subscriptionStorageKey, result.subscription.id)
  }

  const enable = async () => {
    setMessage("")
    if (isIos() && !isStandalone()) {
      setGuide(true)
      return
    }
    if (!window.Notification || !navigator.serviceWorker || !window.PushManager) {
      setMessage("Open this page in a browser that supports notifications, such as Chrome on Android.")
      return
    }
    if (Notification.permission === "denied") {
      setMessage(isIos()
        ? "Open Settings → Notifications → Ministries, turn on Allow Notifications, then try again."
        : "Notifications are blocked. Allow notifications for this site in your browser settings, then try again.")
      return
    }

    setStatus("working")
    try {
      const permission = Notification.permission === "granted" ? "granted" : await window.Notification.requestPermission()
      if (permission !== "granted") {
        throw new Error("Notification permission was not granted.")
      }

      const registration = await navigator.serviceWorker.register(
        "/service-worker.js",
        { scope: "/" },
      )
      await navigator.serviceWorker.ready

      let subscription = await registration.pushManager.getSubscription()
      if (!subscription) {
        const keyResponse = await fetch(
          getFunctionEndpoint("push/vapid-public-key"),
          { cache: "no-store" },
        )
        const keyResult = await keyResponse.json()
        if (!keyResponse.ok) {
          throw new Error(keyResult.message || "Notifications are not configured")
        }
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeApplicationServerKey(keyResult.publicKey),
        })
      }

      await saveSubscription(subscription)
      setStatus("enabled")
      onConnectionChange?.(true, true)
      setMessage("Notifications are enabled on this device.")
    } catch (error) {
      setStatus("disabled")
      setMessage(error.message)
    }
  }

  const disable = async () => {
    setStatus("working")
    setMessage("")
    try {
      const registration =
        await navigator.serviceWorker.getRegistration("/")
      const subscription = await registration?.pushManager.getSubscription()
      const subscriptionId = window.localStorage.getItem(subscriptionStorageKey)
      const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)

      if (subscriptionId) {
        const response = await fetch(
          `${getFunctionEndpoint("push/subscriptions")}?id=${encodeURIComponent(
            subscriptionId,
          )}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          },
        )
        if (!response.ok && response.status !== 404) {
          const result = await response.json()
          throw new Error(result.message || "Unable to disable notifications")
        }
      }

      await subscription?.unsubscribe()
      window.localStorage.removeItem(subscriptionStorageKey)
      setStatus("disabled")
      onConnectionChange?.(false, false)
      setMessage("Notifications are disabled on this device.")
    } catch (error) {
      setStatus("enabled")
      setMessage(error.message)
    }
  }

  const sendTest = async () => {
    setStatus("testing")
    setMessage("")
    try {
      const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)
      const response = await fetch(getFunctionEndpoint("push/test"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to send test notification")
      }
      setMessage("Test notification sent. Check this device.")
    } catch (error) {
      setMessage(error.message)
    } finally {
      setStatus("enabled")
    }
  }

  React.useImperativeHandle(ref, () => ({
    connect: enable,
    sendTest,
  }))

  React.useEffect(() => {
    if (message) onMessageChange?.(message)
  }, [message, onMessageChange])

  if (guide) return (
    <section ref={guideRef} className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-4 text-sm text-gray-800">
      <h3 className="font-semibold">Set up notifications on iPhone or iPad</h3>
      <ol className="my-3 list-decimal space-y-2 pl-5">
        <li>Open this site in Safari and tap Share (the square with an up arrow).</li>
        <li>Choose <strong>Add to Home Screen</strong>. If you see <strong>Open as Web App</strong>, leave it on. Tap <strong>Add</strong>.</li>
        <li>Open <strong>Ministries</strong> from your Home Screen and sign in if asked.</li>
        <li>Tap <strong>Set up notifications</strong> on the dashboard, then <strong>Allow</strong>.</li>
      </ol>
      <button type="button" onClick={() => setGuide(false)} className="font-semibold text-[#6f4f34]">Close instructions</button>
    </section>
  )
  if (controllerOnly) return null
  if (dashboard && (status === "checking" || status === "unsupported" || (status === "enabled" && !message))) return null

  if (status === "checking") {
    return <p className="mt-4 text-sm text-gray-500">Checking this device...</p>
  }

  if (status === "unsupported") {
    return (
      <p className="mt-4 text-sm text-gray-500">
        Push notifications are not supported by this browser.
      </p>
    )
  }

  return (
    <div className="mt-4 border-t border-gray-100 pt-4">
      <p className="text-sm font-semibold text-gray-700">
        Notifications on this device
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={status === "enabled" ? disable : enable}
          disabled={["working", "testing"].includes(status)}
          className={`inline-flex items-center justify-center rounded-lg px-3 py-2 text-sm font-semibold transition disabled:cursor-wait disabled:opacity-60 ${
            status === "enabled" || status === "testing"
              ? "border border-[#d8c7b8] bg-white text-[#6f4f34] hover:bg-[#f7f3ef]"
              : "bg-[#896542] text-white hover:bg-[#6f4f34]"
          }`}
        >
          {status === "working"
            ? "UPDATING..."
            : status === "enabled" || status === "testing"
              ? "Disable notifications"
              : "Set up notifications"}
        </button>
        {(status === "enabled" || status === "testing") && (
          <button
            type="button"
            onClick={sendTest}
            disabled={status === "testing"}
            className="inline-flex items-center justify-center rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white transition hover:bg-[#6f4f34] disabled:cursor-wait disabled:opacity-60"
          >
            {status === "testing" ? "SENDING..." : "Send test notification"}
          </button>
        )}
      </div>
      {message && (
        <p role="status" aria-live="polite" className="mt-2 max-w-xl text-sm leading-relaxed text-gray-500">
          {message}
        </p>
      )}
    </div>
  )
})

export default PushNotifications
