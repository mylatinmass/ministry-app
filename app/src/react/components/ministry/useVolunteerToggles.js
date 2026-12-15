import * as React from "react"

// Keep the latest intent per task. Send writes in order, then refresh counts once.
export function createToggleQueue(publish, refresh, report) {
  const queued = new Map()
  const pending = new Map()
  let running = false
  async function drain() {
    running = true
    const errors = new Map()
    do {
      while (queued.size) {
        const [id, change] = queued.entries().next().value
        queued.delete(id)
        try {
          await change.save(change.task, change.selected)
          errors.delete(id)
        } catch (error) {
          errors.set(id, change.task.name + ": " + error.message)
          if (!queued.has(id)) {
            pending.delete(id)
            publish(new Map(pending))
          }
        }
      }
      try {
        await refresh()
      } catch (error) {
        errors.set("refresh", error.message)
      }
    } while (queued.size)
    pending.clear()
    publish(new Map())
    report([...errors.values()].join(" "))
    running = false
  }
  return (task, save) => {
    const selected = !(pending.get(task.id) ?? task.selected)
    pending.set(task.id, selected)
    queued.set(task.id, { task, selected, save })
    publish(new Map(pending))
    if (!running) return drain()
  }
}

export default function useVolunteerToggles(scope, save, refresh, report) {
  const [pending, setPending] = React.useState(new Map())
  const queue = React.useMemo(() => createToggleQueue(setPending, refresh, report), [scope])
  React.useEffect(() => setPending(new Map()), [queue])
  return {
    toggle: (task) => queue(task, save),
    optimistic: (task) => pending.has(task.id)
      ? { ...task, selected: pending.get(task.id), disabled: false }
      : task,
  }
}
