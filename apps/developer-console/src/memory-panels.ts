/**
 * The two side panels of the Memory page: the list of memories and sources in processing order (left of the graph)
 * 「默认图要占满全屏呀 侧栏和细节收起」); what the user opens or closes is remembered on this device.
 *
 * Whether the Profile exists at all (the deployment has the feature and this session may read it) is known only
 * once it has been read; the graph's toolbar shows its toggle from then on. That part is not stored.
 */
import { useSyncExternalStore } from "react"

import { browserStorage } from "./mcp-toolsets.ts"

export type PanelName = "list" | "profile"
export type PanelState = { readonly list: boolean; readonly profile: boolean }

export const PANELS_KEY = "mirabase-console-memory-panels"
export const DEFAULT_PANELS: PanelState = { list: false, profile: false }

/** What was stored, read strictly: anything that is not `{"list": boolean, "profile": boolean}` is the default, field by field. */
export function parsePanels(raw: string | null | undefined): PanelState {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_PANELS
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return DEFAULT_PANELS
    const { list, profile } = value as { readonly list?: unknown; readonly profile?: unknown }
    return { list: list === true, profile: profile === true }
  } catch {
    return DEFAULT_PANELS
  }
}

type Store = Pick<Storage, "getItem" | "setItem">

/** The stored choice; the default where there is none or storage cannot be read (blocked site data, private mode). */
export function readPanels(storage: Store | undefined): PanelState {
  try {
    return parsePanels(storage?.getItem(PANELS_KEY))
  } catch {
    return DEFAULT_PANELS
  }
}

/** Keeps the choice. Where storage cannot be written it holds for this page only. */
export function writePanels(storage: Store | undefined, state: PanelState): void {
  try {
    storage?.setItem(PANELS_KEY, JSON.stringify({ list: state.list, profile: state.profile }))
  } catch {
    // Private mode or storage full: the choice holds for this page only.
  }
}

export function togglePanel(state: PanelState, name: PanelName): PanelState {
  return { ...state, [name]: !state[name] }
}

type Snapshot = { readonly panels: PanelState; readonly profileAvailable: boolean }

let current: Snapshot | undefined
const listeners = new Set<() => void>()
const SERVER: Snapshot = { panels: DEFAULT_PANELS, profileAvailable: false }

function snapshot(): Snapshot {
  current ??= { panels: readPanels(browserStorage()), profileAvailable: false }
  return current
}

function publish(next: Snapshot): void {
  current = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Opens or closes one panel, or flips it, and remembers the result. */
export function setPanel(name: PanelName, open?: boolean): void {
  const now = snapshot()
  const value = open ?? !now.panels[name]
  if (now.panels[name] === value) return
  const panels = { ...now.panels, [name]: value }
  writePanels(browserStorage(), panels)
  publish({ ...now, panels })
}

/** Called by the Profile once it has been read (or is gone): the toggle for it shows only while there is one. */
export function setProfileAvailable(available: boolean): void {
  const now = snapshot()
  if (now.profileAvailable !== available) publish({ ...now, profileAvailable: available })
}

export function useMemoryPanels(): Snapshot {
  return useSyncExternalStore(subscribe, snapshot, () => SERVER)
}
