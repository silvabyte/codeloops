// Scroll-driven story: one sticky stage, every element scrubbed by scroll progress.
import { agentIcon, isAgentId } from "./icons.ts"
import {
  clamp,
  easeInOut,
  lerp,
  loopSegments,
  pingPong,
  pointOnLoop,
  sample,
  segmentsToPath,
  typed,
  visibility,
  within,
} from "./motion.ts"
import { mountOnboarding } from "./onboard.ts"
import {
  AGENTS,
  agentFrames,
  LOG_LINES,
  PASTE_COUNT,
  packetFrames,
  RING_CENTER,
  ringLayerFrames,
  ringPoint,
  SCENES,
  SCRAPS,
  sceneAt,
  T,
} from "./story.ts"

const must = <E extends Element>(root: ParentNode, selector: string): E => {
  const found = root.querySelector<E>(selector)
  if (found === null) throw new Error(`landing page is missing ${selector}`)
  return found
}

const el = (tag: string, className: string, text?: string): HTMLElement => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const place = (node: HTMLElement, x: number, y: number, transform: string): void => {
  node.style.left = `${x}%`
  node.style.top = `${y}%`
  node.style.transform = `translate(-50%, -50%) ${transform}`
}

/** Types a block of lines one after another as t runs 0..1. */
function typer(body: HTMLElement): (t: number) => void {
  const lines = [...body.querySelectorAll<HTMLElement>(".t")].map((node) => {
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim()
    node.textContent = ""
    return { node, text }
  })
  const total = lines.reduce((sum, line) => sum + line.text.length, 0)
  let last = -1
  return (t) => {
    const chars = Math.round(clamp(t) * total)
    if (chars === last) return
    last = chars
    let left = chars
    for (const { node, text } of lines) {
      const shown = typed(text, text.length === 0 ? 0 : left / text.length)
      if (node.textContent !== shown) node.textContent = shown
      node.hidden = shown.length === 0
      node.classList.toggle("is-typing", shown.length > 0 && shown.length < text.length)
      left = Math.max(0, left - text.length)
    }
  }
}

function mount(): void {
  const stage = must<HTMLElement>(document, ".story")
  const ringLayer = must<HTMLElement>(stage, "[data-ring]")
  const loopPath = must<SVGPathElement>(stage, "[data-loop]")
  const hub = must<HTMLElement>(stage, "[data-hub]")
  const packet = must<HTMLElement>(stage, "[data-packet]")
  const stamp = must<HTMLElement>(stage, "[data-stamp]")
  const count = must<HTMLElement>(stage, "[data-count]")
  const panel = must<HTMLElement>(stage, "[data-panel]")
  const termScreen = must<HTMLElement>(stage, '[data-screen="term"]')
  const chatScreen = must<HTMLElement>(stage, '[data-screen="chat"]')
  const typeTerm = typer(must<HTMLElement>(stage, '[data-type="term"]'))
  const typeChat = typer(must<HTMLElement>(stage, '[data-type="chat"]'))
  const beats = [...stage.querySelectorAll<HTMLElement>(".beat")].map((node) => ({
    node,
    start: Number(node.dataset.in),
    end: Number(node.dataset.out),
  }))

  const compact = matchMedia("(max-width: 820px)")
  const miniFrames = ringLayerFrames(false)
  const miniFramesCompact = ringLayerFrames(true)

  const segments = loopSegments(AGENTS.map((_, i) => ringPoint(i)))
  loopPath.setAttribute("d", segmentsToPath(segments, 10))

  for (const slot of stage.querySelectorAll<HTMLElement>("[data-icon]")) {
    const id = slot.dataset.icon ?? ""
    if (!isAgentId(id)) throw new Error(`unknown agent icon ${id}`)
    slot.replaceWith(agentIcon(id))
  }

  const agentsRoot = must<HTMLElement>(stage, "[data-agents]")
  const agents = AGENTS.map((agent, index) => {
    const node = el("div", `win win--${agent.kind}`)
    node.dataset.agent = agent.id
    const bar = el("p", "win__bar")
    bar.append(el("span", "dots"), agentIcon(agent.id), agent.name)
    const body = el("div", "win__body")
    body.append(el("p", "win__before", agent.before), el("p", "win__after", "Connected to codeloops"))
    node.append(bar, body)
    agentsRoot.append(node)
    return { node, frames: agentFrames(agent, index) }
  })

  const scrapsRoot = must<HTMLElement>(stage, "[data-scraps]")
  const scraps = SCRAPS.map((scrap, index) => {
    const node = el("pre", "scrap", scrap.label)
    node.style.setProperty("--tilt", `${index % 2 === 0 ? -1 : 1}`)
    scrapsRoot.append(node)
    return { node, scrap }
  })

  const log = must<HTMLOListElement>(stage, "[data-log]")
  const logItems = LOG_LINES.map((line) => {
    const item = el("li", "", line)
    log.append(item)
    return item
  })

  const scenesList = must<HTMLOListElement>(stage, "[data-scenes]")
  const sceneLinks = SCENES.map((scene) => {
    const item = el("li", "")
    const link = el("a", "scenes__link", scene.name) as HTMLAnchorElement
    link.href = `#story`
    link.addEventListener("click", (event) => {
      event.preventDefault()
      const top = stage.offsetTop + scene.start * (stage.offsetHeight - window.innerHeight) + 2
      window.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })
    })
    item.append(link)
    scenesList.append(item)
    return { scene, link }
  })

  const render = (p: number): void => {
    const scene = sceneAt(p)
    stage.dataset.scene = scene
    stage.dataset.phase = p >= T.ringStart + 0.06 ? "connected" : "problem"
    stage.style.setProperty("--p", p.toFixed(4))

    for (const { node, start, end } of beats) {
      const v = visibility(p, start, end, 0.025)
      node.style.opacity = v.toFixed(3)
      node.style.transform = `translateY(${((1 - v) * (p < start ? 24 : -24)).toFixed(1)}px)`
      node.style.visibility = v <= 0.01 ? "hidden" : "visible"
    }

    const u = sample(packetFrames, p).u
    const activeIndex = Math.round(u) % AGENTS.length
    const outro = p >= T.outroEnd - 0.02
    agents.forEach(({ node, frames }, i) => {
      const pose = sample(frames, p)
      place(node, pose.x, pose.y, `rotate(${pose.r.toFixed(2)}deg) scale(${pose.s.toFixed(3)})`)
      const handoff = scene === "handoff" && p >= T.terminalStart
      node.classList.toggle("is-active", outro || (handoff && i === activeIndex && Math.abs(u - Math.round(u)) < 0.2))
    })

    const converge = easeInOut(within(p, T.ringStart, T.ringStart + 0.08))
    const wander = within(p, T.scrapsStart, T.scrapsEnd)
    for (const { node, scrap } of scraps) {
      const from = sample(agents[scrap.from]?.frames ?? [], p)
      const to = sample(agents[scrap.to]?.frames ?? [], p)
      const k = pingPong(wander * scrap.speed + scrap.offset)
      const x = lerp(lerp(from.x, to.x, k), RING_CENTER.x, converge)
      const y = lerp(lerp(from.y, to.y, k), RING_CENTER.y, converge)
      const spin = Math.sin((wander * scrap.speed + scrap.offset) * Math.PI) * 14
      place(node, x, y, `rotate(${spin.toFixed(1)}deg) scale(${(1 - 0.75 * converge).toFixed(3)})`)
      node.style.opacity = Math.min(within(p, T.scrapsStart, T.scrapsStart + 0.03), 1 - converge).toFixed(3)
    }

    count.textContent = String(Math.round(PASTE_COUNT * within(p, 0.03, T.scrapsEnd)))
    stamp.style.opacity = visibility(p, 0.05, T.ringStart + 0.02, 0.02).toFixed(3)

    const hubIn = easeInOut(within(p, T.ringStart + 0.03, T.ringEnd))
    hub.style.opacity = hubIn.toFixed(3)
    hub.style.transform = `translate(-50%, -50%) scale(${(0.6 + 0.4 * hubIn).toFixed(3)})`
    const shown = Math.floor(within(p, T.logStart, T.logEnd) * (logItems.length + 0.999))
    logItems.forEach((item, i) => {
      item.classList.toggle("is-on", i < shown)
    })

    loopPath.style.strokeDashoffset = (1 - easeInOut(within(p, T.loopDrawStart, T.loopDrawEnd))).toFixed(4)

    const layer = sample(compact.matches ? miniFramesCompact : miniFrames, p)
    ringLayer.style.transform = `translate(${layer.x.toFixed(2)}%, ${layer.y.toFixed(2)}%) scale(${layer.s.toFixed(3)})`

    const point = pointOnLoop(segments, u)
    place(packet, point.x, point.y, "")
    packet.style.opacity = visibility(p, T.terminalStart, 1.2, 0.01).toFixed(3)

    const panelIn = visibility(p, T.miniEnd, T.outroStart + 0.02, 0.03)
    panel.style.opacity = panelIn.toFixed(3)
    panel.style.transform = `translateY(${((1 - panelIn) * 32).toFixed(1)}px)`
    panel.style.visibility = panelIn <= 0.01 ? "hidden" : "visible"
    const swap = within(p, T.chatSwap - 0.012, T.chatSwap + 0.012)
    termScreen.style.opacity = (1 - swap).toFixed(3)
    chatScreen.style.opacity = swap.toFixed(3)
    typeTerm(within(p, T.terminalStart, T.terminalEnd))
    typeChat(within(p, T.chatStart, T.chatEnd))

    for (const { scene: s, link } of sceneLinks) {
      if (s.id === scene) link.setAttribute("aria-current", "step")
      else link.removeAttribute("aria-current")
    }
  }

  let queued = false
  let last = -1
  const update = (): void => {
    queued = false
    const scrollable = stage.offsetHeight - window.innerHeight
    const p = scrollable <= 0 ? 0 : clamp((window.scrollY - stage.offsetTop) / scrollable)
    if (p === last) return
    last = p
    render(p)
  }
  const schedule = (): void => {
    if (queued) return
    queued = true
    requestAnimationFrame(update)
  }
  window.addEventListener("scroll", schedule, { passive: true })
  window.addEventListener("resize", () => {
    last = -1
    schedule()
  })
  update()
}

mountOnboarding()
mount()
