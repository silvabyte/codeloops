// Types the .t lines of a block one after another as t runs 0..1.
import { clamp, typed } from "./motion.ts"

export function typer(body: HTMLElement): (t: number) => void {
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
