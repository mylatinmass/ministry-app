import { useEffect, useRef } from "react"

// Only the deepest active view handles a gesture. Equal layers use opening order.
const layers = ["workspace", "section", "detail", "editor", "menu", "dialog"]
const views = new Map()
const options = { passive: true, capture: true }
let start

function currentView() {
  let best
  for (const [view, layer] of views) {
    if (!best || layer >= views.get(best)) best = view
  }
  return best
}

function begin(event) {
  start = null
  if (event.touches.length !== 1 || !matchMedia("(width < 64rem)").matches) return
  const target = event.target
  if (target.closest("input, textarea, select, [contenteditable], [role=slider], [draggable=true]")) return
  for (let el = target; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return
  }
  const dialog = target.closest("dialog[open]")
  if (dialog && !dialog.hasAttribute("data-swipe-close")) return
  const { clientX: x, clientY: y } = event.touches[0]
  start = { x, y, time: event.timeStamp, view: currentView(), dialog }
}

function cancel() { start = null }

function move(event) {
  if (!start) return
  const touch = event.touches[0]
  if (event.touches.length !== 1 || touch.clientX > start.x + 16 ||
      Math.abs(touch.clientY - start.y) > 40) cancel()
}

function end(event) {
  const from = start
  cancel()
  if (!from || event.touches.length || event.timeStamp - from.time > 700) return
  const touch = event.changedTouches[0]
  const distance = from.x - touch.clientX
  if (distance < 72 || distance < 2 * Math.abs(touch.clientY - from.y)) return
  if (from.dialog) return from.dialog.close()
  if (from.view && from.view === currentView()) from.view.current()
}

const listeners = { touchstart: begin, touchmove: move, touchcancel: cancel, touchend: end }

export default function useSwipeBack(active, layer, back) {
  const callback = useRef(back)
  callback.current = back
  const enabled = Boolean(active)
  useEffect(() => {
    if (!enabled) return
    if (!views.size) {
      for (const [name, fn] of Object.entries(listeners)) document.addEventListener(name, fn, options)
    }
    views.set(callback, layers.indexOf(layer))
    return () => {
      views.delete(callback)
      if (!views.size) {
        cancel()
        for (const [name, fn] of Object.entries(listeners)) document.removeEventListener(name, fn, options)
      }
    }
  }, [enabled, layer])
}
