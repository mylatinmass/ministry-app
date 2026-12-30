// Group attendance uses the existing qualified attendance query. Keep the
// selection in the editor while the required group dropdown is still empty.
export function attendanceMode(item) {
  if (item.assignmentMode !== "all_available_members")
    return item.assignmentMode || "standard"
  return item.groupAttendance || item.requiredGroupId
    ? "all_group_members"
    : "all_available_members"
}

export function changeAttendanceMode(item, mode) {
  if (mode === "standard") {
    if (attendanceMode(item) === "standard") return item
    return {
      ...item,
      assignmentMode: mode,
      groupAttendance: false,
      name: "",
      isRequired: true,
      substitutionAllowed: true,
    }
  }
  const groupAttendance = mode === "all_group_members"
  const assignmentMode = groupAttendance ? "all_available_members" : mode
  return {
    ...item,
    assignmentMode,
    groupAttendance,
    requiredGroupId: groupAttendance ? item.requiredGroupId || "" : "",
    preferredAssigneeUserId: "",
    name:
      mode === "source_event_assignees"
        ? "Expected source event roster"
        : mode === "all_active_members"
          ? "Expected all-member attendance"
          : "Expected ministry attendance",
    quantityNeeded: 1,
    responsibilityType: "position",
    substitutionAllowed: false,
    isRequired: false,
  }
}

export function rosterHeading(role) {
  if (role.assignmentMode !== "all_available_members") return role.name
  return (
    [
      role.requiredGroupName,
      role.requiredLevelRank && `Level ${role.requiredLevelRank}+`,
    ]
      .filter(Boolean)
      .join(" · ") || "All ministry members"
  )
}
