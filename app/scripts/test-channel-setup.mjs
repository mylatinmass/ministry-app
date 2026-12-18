import assert from "node:assert/strict"
import { needsChannelSetup } from "../src/react/utils/channelSetup.js"

const channels = ["email", "push", "sms", "telegram"]
const flags = mask => Object.fromEntries(channels.map((key, i) => [key, Boolean(mask & (1 << i))]))
for (let enabled = 0; enabled < 16; enabled++) {
  for (let connected = 0; connected < 16; connected++) {
    const profile = { notificationChannels: flags(enabled), notificationConnections: flags(connected) }
    const active = enabled & connected
    const needsSetup = (active & (active - 1)) === 0
    assert.equal(needsChannelSetup(profile), needsSetup)
    assert.equal(needsChannelSetup({ ...profile, isEmailLinkSession: true }), needsSetup)
    assert.equal(needsChannelSetup({ ...profile, isManagedProfile: true }), false)
  }
}
console.log("Channel setup checks passed")

const { connected, emailConnected, connectionColumns } = await import("../src/server/legacy/helper/member-channels.js")
assert.equal(connected({ sms_connected: true, sms_consented: false }, "sms"), false)
assert.equal(connected({ sms_connected: false, sms_consented: true }, "sms"), false)
assert.equal(connected({ sms_connected: true, sms_consented: true }, "sms"), true)
assert.equal(connected({ active_push_devices: 0 }, "push"), false)
assert.equal(connected({ active_push_devices: 2 }, "push"), true)
assert.equal(connected({ telegram_connected: true }, "telegram"), true)
assert.equal(connected({ email_connected: false }, "email"), false)
assert.ok(connectionColumns.includes(emailConnected("account")))
assert.doesNotMatch(connectionColumns, /notification_email_connected_value/)
assert.equal(needsChannelSetup({
  notificationChannels: { email: true, push: true },
  notificationConnections: { email: true, push: true },
}), false)
assert.equal(connected({ email_connected: true }, "email"), true)
assert.equal(connected({}, "unknown"), false)
console.log("Admin channel eligibility checks passed")
