export function needsChannelSetup(profile) {
  if (!profile || profile.isManagedProfile) return false
  return ["email", "sms", "telegram", "push"].filter(key =>
    profile.notificationChannels?.[key] && profile.notificationConnections?.[key]
  ).length < 2
}
