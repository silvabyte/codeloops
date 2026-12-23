// Setup tabs, the name field, copy buttons, the with/without proof, and agent
// icons outside the story. Without JavaScript every pane shows, stacked.
import { agentIcon, isAgentId } from "./icons.ts"

export const PLACEHOLDER_NAME = "your-name"

/** A tenant and user slug from what someone types: lowercase, digits, dot, dash, underscore. */
export const nameSlug = (input: string): string =>
  input
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 40) || PLACEHOLDER_NAME

function tabs(root: HTMLElement): void {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-tab]")]
  const panes = [...root.querySelectorAll<HTMLElement>("[data-pane]")]
  const select = (id: string, focus = false): void => {
    for (const button of buttons) {
      const on = button.dataset.tab === id
      button.setAttribute("aria-selected", String(on))
      button.tabIndex = on ? 0 : -1
      if (on && focus) button.focus()
    }
    for (const pane of panes) pane.hidden = pane.dataset.pane !== id
  }
  buttons.forEach((button, index) => {
    button.addEventListener("click", () => select(button.dataset.tab ?? ""))
    button.addEventListener("keydown", (event) => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0
      if (step === 0) return
      event.preventDefault()
      const next = buttons[(index + step + buttons.length) % buttons.length]
      select(next?.dataset.tab ?? "", true)
    })
  })
  select(buttons[0]?.dataset.tab ?? "")
}

function nameField(input: HTMLInputElement): void {
  const slots = [...document.querySelectorAll<HTMLElement>("[data-name]")]
  const update = (): void => {
    const slug = nameSlug(input.value)
    for (const slot of slots) slot.textContent = slug
  }
  input.addEventListener("input", update)
  update()
}

function copyButton(button: HTMLButtonElement): void {
  const source = button.parentElement?.querySelector<HTMLElement>("[data-copy-text]")
  if (source === null || source === undefined) return
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(source.textContent ?? "")
      button.textContent = "Copied"
    } catch {
      button.textContent = "Select and copy"
    }
    setTimeout(() => {
      button.textContent = "Copy"
    }, 1600)
  })
}

function proof(root: HTMLElement): void {
  const buttons = [...root.querySelectorAll<HTMLButtonElement>("[data-proof-show]")]
  const states = [...root.querySelectorAll<HTMLElement>("[data-proof-state]")]
  const show = (id: string): void => {
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.proofShow === id))
    for (const state of states) state.hidden = state.dataset.proofState !== id
  }
  for (const button of buttons) button.addEventListener("click", () => show(button.dataset.proofShow ?? ""))
  root.classList.add("is-interactive")
  show("without")
}

export function mountOnboarding(): void {
  for (const slot of document.querySelectorAll<HTMLElement>("main > :not(.story) [data-icon]")) {
    const id = slot.dataset.icon ?? ""
    if (isAgentId(id)) slot.replaceWith(agentIcon(id))
  }
  for (const root of document.querySelectorAll<HTMLElement>("[data-tabs]")) tabs(root)
  const input = document.querySelector<HTMLInputElement>("[data-name-input]")
  if (input !== null) nameField(input)
  if (navigator.clipboard !== undefined) {
    for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) copyButton(button)
  }
  for (const root of document.querySelectorAll<HTMLElement>("[data-proof]")) proof(root)
}
