const eventTitles = { meal: "Ministry meal", rehearsal: "Ministry rehearsal", gathering: "Ministry gathering" }
const months = "January February March April May June July August September October November December".split(" ")
const namedDate = new RegExp(`\\b(${months.join("|")})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "i")
const pad = value => String(value).padStart(2, "0")

export const readEventFormDetails = (description, now = new Date()) => {
  const title = description.match(/\b(?:called|named)\s+"([^"\n]{1,250})"/i)?.[1]?.trim()
  const iso = description.match(/\b(\d{4})-(\d{2})-(\d{2})\b/)
  const named = description.match(namedDate)
  const time = description.match(/\b(?:at|from)\s+(\d{1,2})(?::([0-5]\d))?\s*([ap])\.?m\.?\b/i)
  const hour = Number(time?.[1])
  const clock = time && hour >= 1 && hour <= 12
    ? `${pad(hour % 12 + (time[3].toLowerCase() === "p" ? 12 : 0))}:${time[2] || "00"}`
    : undefined
  if (!iso && !named) return { title, clock }

  const month = iso ? Number(iso[2]) : months.findIndex(item => item.toLowerCase() === named[1].toLowerCase()) + 1
  const day = Number(iso ? iso[3] : named[2])
  let year = Number(iso ? iso[1] : named[3]) || now.getFullYear()
  if (!iso && !named[3] && (month < now.getMonth() + 1 ||
      (month === now.getMonth() + 1 && day < now.getDate()))) year += 1
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day) {
    return { title, clock }
  }
  return { title, clock, date: `${year}-${pad(month)}-${pad(day)}` }
}

export const applyEventFormProposal = (form, proposal, local, ministryId, keys) => {
  const manual = form.inlineResponsibilities.filter(position => !position.aiSuggested)
  const suggested = proposal.positions.map((position, index) => ({
    key: keys[index],
    aiSuggested: true,
    name: position.name,
    assignmentMode: "standard",
    audienceScope: "ministry",
    isPublicAssignment: position.audience === "public",
    preferredAssigneeUserId: "",
    quantityNeeded: position.spots ?? "",
    responsibilityType: position.type,
    relativeStartMinutes: 0,
    substitutionAllowed: position.audience === "members",
    isRequired: false,
  }))
  const positions = [...manual, ...suggested]
  const hasPublic = positions.some(position => position.isPublicAssignment)
  const hasMembers = positions.some(position => !position.isPublicAssignment) || form.useTemplatePositions
  const participationType = hasPublic ? (hasMembers ? "both" : "volunteers") :
    (hasMembers ? "members" : proposal.participation)
  const useDate = local.date && local.date !== form.startTime.slice(0, 10)
  const useClock = local.clock && local.clock !== form.startTime.slice(11, 16)
  return {
    ...form,
    title: local.title || form.title || eventTitles[proposal.eventKind] || "Ministry event",
    ...(useDate || useClock ? {
      startTime: `${local.date || form.startTime.slice(0, 10)}T${local.clock || form.startTime.slice(11, 16)}`,
      endDate: "",
      endTime: "",
      allDay: local.clock ? false : form.allDay,
    } : {}),
    participationType,
    visibility: hasPublic ? "public" : form.visibility,
    participatingMinistryIds: [...new Set([ministryId, ...form.participatingMinistryIds])],
    inlineResponsibilities: positions,
  }
}
