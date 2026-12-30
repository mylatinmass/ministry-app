// Process explicit groups before automatic groups. Only qualified, available
// members take precedence, and only within the same ministry and event.
export function groupAttendanceSelector() {
  const explicit = new Map<string, Set<string>>()
  return (
    role: {
      ministry_id: string
      assignment_mode: string
      required_group_id?: string
      automatic_group?: boolean
    },
    eligible: string[],
  ) => {
    if (
      role.assignment_mode !== "all_available_members" ||
      !role.required_group_id
    )
      return eligible
    const members = explicit.get(role.ministry_id) ?? new Set<string>()
    if (role.automatic_group) return eligible.filter((id) => !members.has(id))
    for (const id of eligible) members.add(id)
    explicit.set(role.ministry_id, members)
    return eligible
  }
}
