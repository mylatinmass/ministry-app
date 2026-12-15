import test from "node:test"
import assert from "node:assert/strict"
import { createToggleQueue } from "../src/react/components/ministry/useVolunteerToggles.js"

const task = (id) => ({ id, name: id, selected: false })

test("rapid taps update immediately, keep the last intent and refresh once", async () => {
  const gate = Promise.withResolvers()
  const writes = []
  let pending, refreshes = 0
  const toggle = createToggleQueue((state) => { pending = state }, async () => { refreshes++ }, (error) => assert.equal(error, ""))
  const save = async ({ id }, selected) => {
    writes.push([id, selected])
    await gate.promise
  }
  const done = toggle(task("Ice"), save)
  toggle(task("Water"), save)
  toggle(task("Ice"), save)
  toggle(task("Tables"), save)
  assert.deepEqual([...pending], [["Ice", false], ["Water", true], ["Tables", true]])
  assert.equal(refreshes, 0)
  gate.resolve()
  await done
  assert.deepEqual(writes, [["Ice", true], ["Water", true], ["Ice", false], ["Tables", true]])
  assert.equal(refreshes, 1)
  assert.equal(pending.size, 0)
})

test("a failed task rolls back independently and reports its name", async () => {
  const saved = []
  let error, pending
  const toggle = createToggleQueue((state) => { pending = state }, async () => {
    assert.deepEqual([...pending], [["Water", true]])
  }, (message) => { error = message })
  const done = toggle(task("Ice"), async () => { throw new Error("Full") })
  toggle(task("Water"), async ({ id }) => { saved.push(id) })
  await done
  assert.deepEqual(saved, ["Water"])
  assert.equal(error, "Ice: Full")
})

test("a tap during the count refresh is saved and reconciled", async () => {
  const gate = Promise.withResolvers()
  const writes = []
  let refreshes = 0
  const toggle = createToggleQueue(() => {}, async () => { refreshes++; await gate.promise }, () => {})
  const save = async (_, selected) => { writes.push(selected) }
  const done = toggle(task("Ice"), save)
  await Promise.resolve()
  toggle(task("Ice"), save)
  gate.resolve()
  await done
  assert.deepEqual(writes, [true, false])
  assert.equal(refreshes, 2)
})
