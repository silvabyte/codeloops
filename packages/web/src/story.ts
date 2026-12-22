// The landing page story: every timing is a fraction of the scroll through the stage.
import type { AgentId } from "./icons.ts"
import type { Frame, Point } from "./motion.ts"

export type Pose = { x: number; y: number; r: number; s: number }

export const SCENES = [
  { id: "problem", name: "The problem", start: 0 },
  { id: "codeloops", name: "CodeLoops", start: 0.33 },
  { id: "handoff", name: "Handoff", start: 0.6 },
] as const

export type SceneId = (typeof SCENES)[number]["id"]

export const sceneAt = (p: number): SceneId => {
  let current: SceneId = SCENES[0].id
  for (const scene of SCENES) if (p >= scene.start) current = scene.id
  return current
}

/** Key moments on the 0..1 scroll timeline. */
export const T = {
  scrapsStart: 0.02,
  scrapsEnd: 0.3,
  ringStart: 0.3,
  ringEnd: 0.42,
  loopDrawStart: 0.36,
  loopDrawEnd: 0.47,
  logStart: 0.4,
  logEnd: 0.58,
  miniStart: 0.58,
  miniEnd: 0.64,
  terminalStart: 0.65,
  terminalEnd: 0.77,
  chatSwap: 0.79,
  chatStart: 0.8,
  chatEnd: 0.91,
  outroStart: 0.91,
  outroEnd: 0.97,
} as const

export type Agent = {
  id: AgentId
  name: string
  kind: "term" | "chat"
  /** What the agent says while you are the clipboard. */
  before: string
  chaos: Pose
  drift: Pose
}

// Order matters: the loop runs codex -> claude -> chatgpt -> grok -> opencode -> cursor.
export const AGENTS: readonly Agent[] = [
  {
    id: "codex",
    name: "Codex",
    kind: "term",
    before: "Plan for XYZ auth written. Steps 1-2 done.",
    chaos: { x: 25, y: 22, r: -6, s: 1 },
    drift: { x: 22, y: 26, r: -11, s: 1 },
  },
  {
    id: "claude",
    name: "Claude Code",
    kind: "term",
    before: "I don't have any context on XYZ. Can you paste the plan?",
    chaos: { x: 70, y: 18, r: 5, s: 1 },
    drift: { x: 74, y: 22, r: 9, s: 1 },
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    kind: "chat",
    before: "Could you share the design doc again?",
    chaos: { x: 76, y: 60, r: -4, s: 1 },
    drift: { x: 72, y: 64, r: -9, s: 1 },
  },
  {
    id: "grok",
    name: "Grok",
    kind: "chat",
    before: "Which project? Start from the beginning.",
    chaos: { x: 42, y: 80, r: 7, s: 0.95 },
    drift: { x: 46, y: 76, r: 12, s: 0.95 },
  },
  {
    id: "opencode",
    name: "OpenCode",
    kind: "term",
    before: "No previous session found.",
    chaos: { x: 18, y: 64, r: -3, s: 0.95 },
    drift: { x: 24, y: 58, r: -8, s: 0.95 },
  },
  {
    id: "cursor",
    name: "Cursor",
    kind: "chat",
    before: "Add context: paste files or docs here.",
    chaos: { x: 50, y: 42, r: 3, s: 1.05 },
    drift: { x: 46, y: 46, r: -5, s: 1.05 },
  },
]

export const RING_CENTER: Point = { x: 50, y: 50 }
const RING_RADIUS = { x: 35, y: 34 }

export const ringPoint = (index: number, count = AGENTS.length): Point => {
  const angle = -Math.PI / 2 + (index / count) * Math.PI * 2
  return { x: RING_CENTER.x + RING_RADIUS.x * Math.cos(angle), y: RING_CENTER.y + RING_RADIUS.y * Math.sin(angle) }
}

export const agentFrames = (agent: Agent, index: number): Frame<Pose>[] => {
  const ring = ringPoint(index)
  return [
    [0, agent.chaos],
    [T.scrapsEnd, agent.drift],
    [T.ringEnd, { x: ring.x, y: ring.y, r: 0, s: 0.7 }],
  ]
}

/** The ring shrinks into a corner minimap during the handoff, then comes back. */
export const ringLayerFrames = (compact: boolean): Frame<{ s: number; x: number; y: number }>[] => {
  const full = { s: 1, x: 0, y: 0 }
  const mini = compact ? { s: 0.3, x: 35, y: -37 } : { s: 0.4, x: 31, y: -33 }
  return [
    [T.miniStart, full],
    [T.miniEnd, mini],
    [T.outroStart, mini],
    [T.outroEnd, full],
  ]
}

/** Where the session packet sits on the loop (in loop units: 0 = codex, 1 = claude, 2 = chatgpt). */
export const packetFrames: Frame<{ u: number }>[] = [
  [T.terminalStart, { u: 0 }],
  [T.terminalStart + 0.04, { u: 1 }],
  [T.chatStart - 0.01, { u: 1 }],
  [T.chatStart + 0.03, { u: 2 }],
  [T.outroStart, { u: 2 }],
  [1, { u: 2 + AGENTS.length }],
]

export type Scrap = { label: string; from: number; to: number; speed: number; offset: number }

export const SCRAPS: readonly Scrap[] = [
  { label: "design-doc-v3-FINAL.md", from: 0, to: 1, speed: 3, offset: 0 },
  { label: "## Decisions\n- drop cookies\n- keep JWT", from: 1, to: 2, speed: 2.5, offset: 0.4 },
  { label: "context (copy 4).md", from: 2, to: 3, speed: 3.5, offset: 0.8 },
  { label: "paste this first!!", from: 3, to: 4, speed: 2, offset: 0.2 },
  { label: "plan.md", from: 4, to: 0, speed: 3, offset: 1.2 },
  { label: "where we left off:", from: 5, to: 1, speed: 2.8, offset: 0.6 },
]

export const PASTE_COUNT = 47

export const LOG_LINES: readonly string[] = [
  '{"agent":"codex","role":"user","content":"Plan the XYZ auth rewrite"}',
  '{"agent":"codex","role":"assistant","content":"Steps 1-2 done and tested"}',
  '{"type":"handoff","agent":"codex","to":"claude","note":"Next: remove cookies"}',
  '{"agent":"claude","role":"assistant","content":"Cookie store removed"}',
  '{"type":"handoff","agent":"claude","to":"chatgpt","note":"Plan v0.3?"}',
  '{"agent":"chatgpt","role":"assistant","content":"Draft release notes saved"}',
]
