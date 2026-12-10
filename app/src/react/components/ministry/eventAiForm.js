export const applyMcpEventDraft = (form, draft) => {
  const { title, description, start, end, positions } = draft.form
  const hasPublic = positions.some(position => position.audience === "public")
  const hasMembers = positions.some(position => position.audience === "members")
  return {
    ...form,
    title,
    description,
    ...(start ? { startTime: start } : {}),
    ...(end ? { endTime: end, endDate: end.slice(0, 10) } : {}),
    participationType: hasPublic ? (hasMembers ? "both" : "volunteers") : "members",
    visibility: hasPublic ? "public" : form.visibility,
    participatingMinistryIds: [draft.ministryId],
    inlineResponsibilities: positions.map((position, index) => ({
      key: `mcp-position-${index}`,
      aiSuggested: true,
      name: position.name,
      assignmentMode: "standard",
      audienceScope: "ministry",
      isPublicAssignment: position.audience === "public",
      preferredAssigneeUserId: "",
      quantityNeeded: position.spots ?? "",
      responsibilityType: "task",
      relativeStartMinutes: 0,
      substitutionAllowed: position.audience === "members",
      isRequired: false,
    })),
  }
}
