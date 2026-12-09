import assert from "node:assert/strict"
import { extractEventNeeds, validateEventProposal } from "../src/server/ai/event-proposal.ts"

const request = extractEventNeeds(
  "A meal with four ministry members to set up tables and public volunteers to bring food and water. " +
  "Schola, December 12 at 7:00 p.m., 123 Main Street, alex@example.com. Please send the roster.",
)
assert.deepEqual(request, {
  eventKind: "meal",
  needs: [
    { kind: "setup", audience: "members", spots: 4 },
    { kind: "food", audience: "public", spots: null },
    { kind: "water", audience: "public", spots: null },
  ],
})
assert.deepEqual(validateEventProposal({ participation: "both", order: [0, 1, 2] }, request.needs)
  .positions.map(position => position.name), ["Set up tables", "Bring food", "Bring water"])
assert.throws(() => validateEventProposal({ participation: "volunteers", order: [0, 1, 2] }, request.needs))
assert.throws(() => validateEventProposal({ participation: "both", order: [0, 0, 2] }, request.needs))
assert.throws(() => validateEventProposal({ participation: "both", order: [0, 1, 2], publish: true }, request.needs))
assert.deepEqual(extractEventNeeds("Three members to welcome guests.").needs, [
  { kind: "greeting", audience: "members", spots: 3 },
])

console.log("Verified the event AI data boundary and proposal validation.")
