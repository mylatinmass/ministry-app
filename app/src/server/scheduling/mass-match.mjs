const normalize = (value) =>
  String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(
      /\b(?:saint|st|the|of|our|lord|mass|feast|solemnity|external|high|low|sung|pope|confessor|martyr|votive|and|solemn)\b/g,
      " ",
    )
    .replace(/[^a-z0-9]+/g, " ")
    .trim()

export function chooseMass(event, options) {
  const source = event.schedule_source_payload
  if (!options.length || !source || !event.schedule_source_key) return null
  // Prefer an individual service description over a shared day heading.
  for (const raw of [source.description, source.eventName]) {
    if (!raw) continue
    if (options.some((item) => item.group === "3missa")) {
      const group = /midnight|at night|first mass/i.test(raw)
        ? "missa"
        : /dawn|second mass/i.test(raw)
          ? "2missa"
          : /during the day|\bday mass|mass of the day|third mass/i.test(raw)
            ? "3missa"
            : null
      if (group) return options.find((item) => item.group === group)
    }
    const text = normalize(raw)
    const matches = options.filter((item) => {
      const name = normalize(item.label)
      if (!name || !text) return false
      return (
        name === text ||
        (name.length >= 4 && (" " + text + " ").includes(" " + name + " ")) ||
        (text.length >= 4 && (" " + name + " ").includes(" " + text + " "))
      )
    })
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return null
    if (/votive|external solemnity|requiem|nuptial|funeral/i.test(raw))
      return null
  }
  if (options.some((item) => item.group === "3missa")) return null
  // A generic scheduled service follows the calendar day. Never guess a named exception.
  if (normalize(source.eventName) || normalize(source.description)) return null
  return options[0]
}

export function rulesForMass(payload) {
  return (payload.regulae?.directives || [])
    .filter((item) => ["missa", "missae"].includes(item.section))
    .map(({ section, label, article, level, names }) => ({
      section,
      label,
      article,
      level,
      detail: Array.isArray(names)
        ? names.filter((name) => !label?.includes(name)).join(", ")
        : "",
    }))
}
