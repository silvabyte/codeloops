// The hand off / pick up demo: two agent windows that type out the chat once
// they scroll into view. Without JavaScript, or with reduced motion, both show
// in full.
import { within } from "./motion.ts"
import { typer } from "./typer.ts"

/** Where each part of the demo plays, as fractions of FLOW_MS. */
export const FLOW = {
  handoffStart: 0,
  handoffEnd: 0.44,
  sendStart: 0.44,
  sendEnd: 0.56,
  pickupStart: 0.56,
  pickupEnd: 1,
} as const

export const FLOW_MS = 9000

/** Which step is live at demo progress t: the one typing, or the session in flight. */
export const flowStage = (t: number): "handoff" | "send" | "pickup" | "done" =>
  t >= 1 ? "done" : t >= FLOW.pickupStart ? "pickup" : t >= FLOW.sendStart ? "send" : "handoff"

function play(root: HTMLElement): void {
  const bodies = [...root.querySelectorAll<HTMLElement>("[data-flow-body]")]
  const [first, second] = bodies
  if (first === undefined || second === undefined) return
  // A transparent full copy holds each window's height and is what screen readers read.
  for (const body of bodies) {
    const ghost = body.cloneNode(true) as HTMLElement
    ghost.removeAttribute("data-flow-body")
    ghost.classList.add("flow__ghost")
    body.before(ghost)
    body.setAttribute("aria-hidden", "true")
  }
  const typeHandoff = typer(first)
  const typePickup = typer(second)
  const steps = [...root.querySelectorAll<HTMLElement>(".flow__step")]

  const render = (t: number): void => {
    typeHandoff(within(t, FLOW.handoffStart, FLOW.handoffEnd))
    typePickup(within(t, FLOW.pickupStart, FLOW.pickupEnd))
    const stage = flowStage(t)
    root.dataset.stage = stage
    steps[0]?.classList.toggle("is-live", stage === "handoff")
    steps[1]?.classList.toggle("is-live", stage === "pickup")
  }

  let frame = 0
  const run = (): void => {
    cancelAnimationFrame(frame)
    const begin = performance.now()
    const tick = (now: number): void => {
      const t = Math.min(1, (now - begin) / FLOW_MS)
      render(t)
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  render(0)
  root.classList.add("is-animated")
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      run()
    },
    { threshold: 0.45 },
  )
  observer.observe(root)
  root.querySelector<HTMLButtonElement>("[data-flow-replay]")?.addEventListener("click", () => {
    observer.disconnect()
    run()
  })
}

export function mountFlow(): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return
  for (const root of document.querySelectorAll<HTMLElement>("[data-flow]")) play(root)
}
