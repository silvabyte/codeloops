// Pure helpers for scroll-scrubbed motion. No DOM access, so they are unit tested.

export type Values = Readonly<Record<string, number>>
export type Frame<T extends Values> = readonly [at: number, value: T]
export type Point = { readonly x: number; readonly y: number }

export const clamp = (value: number, min = 0, max = 1): number => Math.min(max, Math.max(min, value))

export const lerp = (from: number, to: number, t: number): number => from + (to - from) * t

export const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)

/** Local progress (0..1) of `p` inside the window [start, end]. */
export const within = (p: number, start: number, end: number): number =>
  end === start ? (p >= end ? 1 : 0) : clamp((p - start) / (end - start))

/** Opacity for a beat shown in [start, end] that fades over `fade` at both edges. */
export const visibility = (p: number, start: number, end: number, fade = 0.02): number =>
  Math.min(within(p, start - fade, start), 1 - within(p, end - fade, end))

/** Sample eased keyframes. Frames must be sorted by `at`. Holds the ends. */
export function sample<T extends Values>(frames: readonly Frame<T>[], p: number): T {
  const first = frames[0]
  if (first === undefined) throw new Error("sample needs at least one frame")
  if (p <= first[0]) return first[1]
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1]
    const next = frames[i]
    if (prev === undefined || next === undefined || p > next[0]) continue
    const t = easeInOut(within(p, prev[0], next[0]))
    const out: Record<string, number> = {}
    for (const key of Object.keys(next[1])) out[key] = lerp(prev[1][key] ?? 0, next[1][key] ?? 0, t)
    return out as T
  }
  const last = frames[frames.length - 1]
  return (last ?? first)[1]
}

/** Triangle wave in 0..1: lets a scrap bounce back and forth as you scroll. */
export const pingPong = (t: number): number => {
  const m = ((t % 2) + 2) % 2
  return m <= 1 ? m : 2 - m
}

export type Segment = readonly [Point, Point, Point, Point]

/** Closed Catmull-Rom loop through `points`, as cubic Bezier segments. */
export function loopSegments(points: readonly Point[]): Segment[] {
  const n = points.length
  const at = (i: number): Point => points[((i % n) + n) % n] as Point
  const segments: Segment[] = []
  for (let i = 0; i < n; i++) {
    const p0 = at(i - 1)
    const p1 = at(i)
    const p2 = at(i + 1)
    const p3 = at(i + 2)
    segments.push([
      p1,
      { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 },
      { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 },
      p2,
    ])
  }
  return segments
}

export const segmentsToPath = (segments: readonly Segment[], scale = 1): string => {
  const f = (v: number) => (v * scale).toFixed(1)
  const head = segments[0]
  if (head === undefined) return ""
  const parts = [`M${f(head[0].x)} ${f(head[0].y)}`]
  for (const [, c1, c2, end] of segments)
    parts.push(`C${f(c1.x)} ${f(c1.y)} ${f(c2.x)} ${f(c2.y)} ${f(end.x)} ${f(end.y)}`)
  return `${parts.join(" ")}Z`
}

/** Point on the loop. `u` runs 0..segments.length; whole numbers land on the points. */
export function pointOnLoop(segments: readonly Segment[], u: number): Point {
  const n = segments.length
  const wrapped = ((u % n) + n) % n
  const index = Math.min(n - 1, Math.floor(wrapped))
  const segment = segments[index]
  if (segment === undefined) return { x: 0, y: 0 }
  const t = wrapped - index
  const [a, b, c, d] = segment
  const k = 1 - t
  return {
    x: k * k * k * a.x + 3 * k * k * t * b.x + 3 * k * t * t * c.x + t * t * t * d.x,
    y: k * k * k * a.y + 3 * k * k * t * b.y + 3 * k * t * t * c.y + t * t * t * d.y,
  }
}

/** Reveal the first part of `text` for progress t (0..1). */
export const typed = (text: string, t: number): string => text.slice(0, Math.round(clamp(t) * text.length))
