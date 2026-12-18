const key = "ministry_jwt"
const endpoint = "/api/device-security"
const stored = () => sessionStorage.getItem(key)
const claims = token => {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    return JSON.parse(atob(part))
  } catch { return {} }
}
const send = async (body, token) => {
  const response = await window.fetch(endpoint, {
    method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  })
  const data = await response.json()
  return { response, data }
}
let renewing
export function restoreSession() {
  const token = stored()
  const info = claims(token)
  if (token && !info.remembered && info.exp * 1000 <= Date.now()) {
    sessionStorage.removeItem(key)
    return Promise.resolve(null)
  }
  if (token && (!info.remembered || info.exp * 1000 > Date.now() + 90000)) return Promise.resolve(token)
  if (renewing) return renewing
  const renew = async () => {
    if (stored() !== token) return stored()
    const input = { action: "refresh", sessionId: info.sid, profileId: info.activeProfileUserId }
    let result = await send(input)
    if (result.response.status === 409) {
      await new Promise(resolve => setTimeout(resolve, 400))
      result = await send(input)
    }
    if (stored() !== token) return stored()
    if (result.response.status === 401) {
      sessionStorage.removeItem(key)
      sessionStorage.removeItem("ministry_visible_profile_ids")
      return null
    }
    if (!result.response.ok) throw new Error("Unable to check your session. Please retry.")
    if (!token) sessionStorage.removeItem("channelSetupChecked")
    sessionStorage.setItem(key, result.data.token)
    return result.data.token
  }
  renewing = (navigator.locks ? navigator.locks.request("ministry-refresh", renew) : renew())
    .finally(() => { renewing = null })
  return renewing
}

let confirming
function confirmIdentity(token) {
  if (confirming) return confirming
  confirming = new Promise((resolve) => {
    const dialog = document.createElement("dialog")
    dialog.className = "m-auto w-11/12 max-w-sm rounded-2xl bg-white p-6 text-gray-900 shadow-xl backdrop:bg-black/40"
    dialog.innerHTML = `<form class="space-y-4"><h2 class="text-xl font-semibold">Confirm your identity</h2>
      <label class="block text-sm">Account password<input type="password" autocomplete="current-password" required class="mt-2 block w-full rounded-lg border p-3"></label>
      <p role="alert" class="text-sm text-red-700"></p><div class="flex justify-end gap-4">
      <button type="button">Cancel</button><button type="submit" class="rounded-lg bg-[#896542] px-4 py-2 text-white">Confirm</button></div></form>`
    dialog.onkeydown = event => event.stopPropagation()
    dialog.querySelector("button").onclick = () => dialog.close()
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === "verified") }
    dialog.querySelector("form").onsubmit = async event => {
      event.preventDefault()
      const submit = dialog.querySelector("button[type=submit]")
      submit.disabled = true
      try {
        const { response, data } = await send({ action: "verify", password: dialog.querySelector("input").value }, token)
        if (!response.ok) throw new Error(data.message)
        dialog.close("verified")
      } catch (error) {
        dialog.querySelector("p").textContent = error.message
      } finally { submit.disabled = false }
    }
    document.body.append(dialog)
    dialog.showModal()
  }).finally(() => { confirming = null })
  return confirming
}

export async function ministryFetch(input, options = {}) {
  const url = new URL(input, location.href)
  const headers = new Headers(options.headers)
  const auth = headers.get("Authorization")
  if (url.origin !== location.origin || !url.pathname.startsWith("/api/") || !auth?.startsWith("Bearer "))
    return window.fetch(input, options)
  const before = claims(auth.slice(7))
  const token = await restoreSession()
  const now = claims(token)
  if (!token && !before.sid) return window.fetch(input, options)
  if (!token || now.sid !== before.sid || now.activeProfileUserId !== before.activeProfileUserId) {
    if (!token) window.dispatchEvent(new Event("ministry-session-expired"))
    throw new Error("Session changed. Reopen this page.")
  }
  headers.set("Authorization", "Bearer " + token)
  const run = () => window.fetch(input, { ...options, headers })
  const response = await run()
  if (response.status === 401 && stored() === token && url.pathname !== "/api/device-security") {
    const check = url.pathname === "/api/ministry-session" ? response :
      await window.fetch("/api/ministry-session", { headers: { Authorization: "Bearer " + token } })
    if (check.status === 401 && stored() === token) window.dispatchEvent(new Event("ministry-session-expired"))
  }
  if (response.status === 428 && await confirmIdentity(token) && stored() === token) return run()
  return response
}

export async function security(action, body = {}) {
  const anonymous = action.startsWith("login-")
  const token = anonymous ? null : stored()
  const response = await ministryFetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify({ ...body, action }),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.message)
  return data
}

export async function signOutDevice() {
  const { response } = await send({ action: "logout" }, stored())
  if (!response.ok) throw new Error("Sign out failed. Please retry.")
  sessionStorage.removeItem(key)
  sessionStorage.removeItem("ministry_visible_profile_ids")
  window.dispatchEvent(new Event("ministry-session-expired"))
}
