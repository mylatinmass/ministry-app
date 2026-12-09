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

const { applyEventFormProposal, readEventFormDetails } = await import("../src/react/components/ministry/eventAiForm.js")
const clock = new Date(2026, 11, 9, 12)
const local = readEventFormDetails('A meal called "Parish potluck" on December 20 at 7 PM', clock)
assert.deepEqual(local, { title: "Parish potluck", date: "2026-12-20", clock: "19:00" })
assert.equal(readEventFormDetails("February 5 at 8 AM", clock).date, "2027-02-05")
assert.equal(readEventFormDetails("February 31 at 8 AM", clock).date, undefined)
const proposal = { ...validateEventProposal({ participation: "both", order: [0, 1, 2] }, request.needs), eventKind: "meal" }
const form = {
  title: "", startTime: "2026-12-09T09:00", endTime: "", endDate: "", allDay: false,
  participationType: "members", visibility: "public", participatingMinistryIds: [],
  inlineResponsibilities: [{ key: "manual", name: "Greeter" }],
  description: "A local note",
}
const filled = applyEventFormProposal(form, proposal, local, "schola", ["setup", "food", "water"])
assert.equal(filled.title, "Parish potluck")
assert.equal(filled.startTime, "2026-12-20T19:00")
assert.equal(filled.description, "A local note")
assert.equal(filled.participationType, "both")
assert.deepEqual(filled.participatingMinistryIds, ["schola"])
assert.deepEqual(filled.inlineResponsibilities.map(position => position.key), ["manual", "setup", "food", "water"])
assert.equal(filled.inlineResponsibilities[1].quantityNeeded, 4)
assert.equal(filled.inlineResponsibilities[2].quantityNeeded, "")
assert.equal(filled.inlineResponsibilities[2].isPublicAssignment, true)
assert.equal(applyEventFormProposal(filled, proposal, {}, "schola", ["new1", "new2", "new3"]).inlineResponsibilities.length, 4)
console.log("Verified that AI suggestions populate the regular event form.")
