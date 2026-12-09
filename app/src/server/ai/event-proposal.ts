const labels = {
  setup: "Set up tables",
  food: "Bring food",
  water: "Bring water",
  cleanup: "Clean up",
  greeting: "Welcome guests",
} as const

type Need = keyof typeof labels
type Audience = "members" | "public"
export type EventNeed = { kind: Need; audience: Audience; spots: number | null }

const terms: Record<Need, RegExp> = {
  setup: /\b(?:set\s*up|setup|tables|chairs)\b/i,
  food: /\b(?:food|dishes|desserts|snacks)\b/i,
  water: /\b(?:water|drinks|beverages)\b/i,
  cleanup: /\b(?:clean\s*up|cleanup|tidy)\b/i,
  greeting: /\b(?:greet|welcome|greeters)\b/i,
}

const quantities = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]

// Construct the wire payload from constants and validated counts. Never forward text fragments.
export const extractEventNeeds = (prompt: string) => {
  const eventKind = /\b(?:lunch|dinner|meal|potluck|breakfast)\b/i.test(prompt) ? "meal"
    : /\b(?:practice|rehearsal)\b/i.test(prompt) ? "rehearsal" : "gathering"
  const needs: EventNeed[] = []
  for (const clause of prompt.split(/(?:[.!?;\n]|\band\b(?=\s+(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+)?(?:public|outside|guest|volunteers?|ministry|members?)\b))/i)) {
    const audience: Audience = /\b(?:public|outside|non[- ]?members|volunteers?)\b/i.test(clause) &&
        !/\bministry\s+(?:members|volunteers)\b/i.test(clause) ? "public" : "members"
    const count = clause.match(/\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:public|outside|ministry)\s+)?(?:members?|volunteers?|people|spots?)\b/i)?.[1]
    const parsed = count ? (/^\d+$/.test(count) ? Number(count) : quantities.indexOf(count.toLowerCase())) : 0
    const matches = (Object.keys(terms) as Need[]).filter(kind => terms[kind].test(clause))
    for (const kind of matches) {
      if (!needs.some(need => need.kind === kind && need.audience === audience)) {
        needs.push({ kind, audience, spots: matches.length === 1 && parsed >= 1 && parsed <= 100 ? parsed : null })
      }
    }
  }
  return { eventKind, needs }
}

export const eventProposalInstructions = [
  "Organize these generic needs into an event plan. Keep all entries and return their indices in a sensible order.",
  "Ministry events can contain member-only duties and account-free public volunteer positions together.",
  "Use members when there are no duties or only members participate, volunteers when only guests participate, both when both audiences participate.",
  "Each need remains separate. Return only the requested structured result.",
].join(" ")

export const eventProposalSchema = {
  type: "object",
  properties: {
    participation: { type: "string", enum: ["members", "volunteers", "both"] },
    order: { type: "array", items: { type: "integer" } },
  },
  required: ["participation", "order"],
  additionalProperties: false,
}

export const validateEventProposal = (result: any, needs: EventNeed[]) => {
  const participation = needs.every(need => need.audience === "members") ? "members"
    : needs.every(need => need.audience === "public") ? "volunteers" : "both"
  if (result?.participation !== participation || Object.keys(result).length !== 2 || !Array.isArray(result.order) ||
      result.order.length !== needs.length || new Set(result.order).size !== needs.length ||
      !result.order.every((index: unknown) => Number.isInteger(index) && typeof index === "number" && index >= 0 && index < needs.length)) {
    throw new Error("ChatGPT returned an invalid event proposal. Try again or use the event form.")
  }
  return {
    participation,
    positions: (result.order as number[]).map(index => ({
      ...needs[index],
      name: labels[needs[index].kind],
      type: ["food", "water"].includes(needs[index].kind) ? "food" : "task",
    })),
  }
}
