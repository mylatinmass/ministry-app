type Row = {
  id: string
  ministry_id: string
  template_responsibility_id?: string
  name: string
  responsibility_type: string
  assignment_mode?: string
  required_group_id?: string
  required_ministry_level_id?: string
  volunteer_options?: { index?: number }
}

const identity = (id: string, row: Row) =>
  [id, row.volunteer_options?.index ?? 0].join("|")

// Reserve exact links before fallback matching, even when a new group was
// inserted ahead of an existing group with the same internal attendance name.
export function matchTemplateRows(
  current: Row[],
  next: Row[],
  ministryId: string,
) {
  const linked = new Map(
    current.map((row) => [
      identity(row.template_responsibility_id || "", row),
      row,
    ]),
  )
  const matches = next.map((row) => linked.get(identity(row.id, row)))
  const used = new Set(matches.filter(Boolean))
  return next.map((row, index) => {
    if (matches[index]) return matches[index]
    const match = current.find(
      (candidate) =>
        !used.has(candidate) &&
        (candidate.ministry_id || ministryId) === row.ministry_id &&
        candidate.name.toLowerCase() === row.name.toLowerCase() &&
        candidate.responsibility_type === row.responsibility_type &&
        (candidate.volunteer_options?.index ?? 0) ===
          (row.volunteer_options?.index ?? 0) &&
        (row.assignment_mode !== "all_available_members" ||
          (candidate.assignment_mode === row.assignment_mode &&
            (candidate.required_group_id || null) ===
              (row.required_group_id || null) &&
            (candidate.required_ministry_level_id || null) ===
              (row.required_ministry_level_id || null))),
    )
    if (match) used.add(match)
    return match
  })
}
