import assert from "node:assert/strict"
import test from "node:test"

import {
  isApplePlatform,
  isNavShortcut,
  isTypingTarget,
  navExpanded,
  navModeFor,
  nextStop,
  readCollapsed,
  rememberCollapsed,
  SIDEBAR_KEY,
} from "./shell/sidebar.ts"

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
}

function throwingStorage() {
  return {
    getItem: () => { throw new Error("blocked") },
    setItem: () => { throw new Error("quota") },
    removeItem: () => { throw new Error("blocked") },
  }
}

function fakeTarget(
  tagName: string,
  { type, isContentEditable = false }: { type?: string | null; isContentEditable?: boolean } = {},
) {
  return {
    tagName,
    isContentEditable,
    getAttribute: (name: string) => (name === "type" ? (type ?? null) : null),
  } as unknown as EventTarget
}

test("navModeFor switches between strip, drawer, and docked at 768 and 1024", () => {
  assert.equal(navModeFor(0), "strip")
  assert.equal(navModeFor(767), "strip")
  assert.equal(navModeFor(768), "drawer")
  assert.equal(navModeFor(1023), "drawer")
  assert.equal(navModeFor(1024), "docked")
  assert.equal(navModeFor(1440), "docked")
})

test("readCollapsed and rememberCollapsed persist state and survive storage errors", () => {
  const storage = fakeStorage()
  assert.equal(readCollapsed(undefined), false)
  assert.equal(readCollapsed(storage), false)

  rememberCollapsed(storage, true)
  assert.equal(storage.data.get(SIDEBAR_KEY), "collapsed")
  assert.equal(readCollapsed(storage), true)

  rememberCollapsed(storage, false)
  assert.equal(storage.data.has(SIDEBAR_KEY), false)
  assert.equal(readCollapsed(storage), false)

  const failing = throwingStorage()
  assert.equal(readCollapsed(failing), false)
  assert.doesNotThrow(() => rememberCollapsed(failing, true))
  assert.doesNotThrow(() => rememberCollapsed(failing, false))
  assert.doesNotThrow(() => rememberCollapsed(undefined, true))
})

test("isNavShortcut requires Cmd+\\ on Apple and Ctrl+\\ elsewhere without Alt or Shift", () => {
  const base = { key: "\\", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }

  assert.equal(isNavShortcut({ ...base, metaKey: true }, true), true)
  assert.equal(isNavShortcut({ ...base, ctrlKey: true }, true), false)
  assert.equal(isNavShortcut({ ...base, metaKey: true, ctrlKey: true }, true), false)
  assert.equal(isNavShortcut({ ...base, metaKey: true, altKey: true }, true), false)
  assert.equal(isNavShortcut({ ...base, metaKey: true, shiftKey: true }, true), false)
  assert.equal(isNavShortcut({ ...base, metaKey: true, key: "k" }, true), false)

  assert.equal(isNavShortcut({ ...base, ctrlKey: true }, false), true)
  assert.equal(isNavShortcut({ ...base, metaKey: true }, false), false)
  assert.equal(isNavShortcut({ ...base, ctrlKey: true, metaKey: true }, false), false)
  assert.equal(isNavShortcut({ ...base, ctrlKey: true, altKey: true }, false), false)
  assert.equal(isNavShortcut({ ...base, ctrlKey: true, shiftKey: true }, false), false)
  assert.equal(isNavShortcut({ ...base, ctrlKey: true, key: "/" }, false), false)
})

test("isTypingTarget treats text-entry controls as typing and buttons/checkboxes as not typing", () => {
  assert.equal(isTypingTarget(null), false)
  assert.equal(isTypingTarget({} as EventTarget), false)
  assert.equal(isTypingTarget(fakeTarget("DIV")), false)
  assert.equal(isTypingTarget(fakeTarget("DIV", { isContentEditable: true })), true)
  assert.equal(isTypingTarget(fakeTarget("TEXTAREA")), true)
  assert.equal(isTypingTarget(fakeTarget("SELECT")), true)
  assert.equal(isTypingTarget(fakeTarget("INPUT")), true)
  assert.equal(isTypingTarget(fakeTarget("INPUT", { type: "text" })), true)
  assert.equal(isTypingTarget(fakeTarget("INPUT", { type: "search" })), true)
  assert.equal(isTypingTarget(fakeTarget("INPUT", { type: "checkbox" })), false)
  assert.equal(isTypingTarget(fakeTarget("INPUT", { type: "button" })), false)
})

test("isApplePlatform matches Mac platforms and iPad user agents", () => {
  assert.equal(isApplePlatform("MacIntel", "Mozilla/5.0"), true)
  assert.equal(isApplePlatform("iPhone", "Mozilla/5.0"), true)
  assert.equal(isApplePlatform("Linux armv8l", "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"), true)
  assert.equal(isApplePlatform("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), false)
  assert.equal(isApplePlatform("Linux x86_64", "Mozilla/5.0 (X11; Linux x86_64)"), false)
})

test("navExpanded reports undefined for strip, open state for drawer, and shown state for docked", () => {
  assert.equal(navExpanded("strip", true, true), undefined)
  assert.equal(navExpanded("strip", false, false), undefined)
  assert.equal(navExpanded("drawer", true, true), true)
  assert.equal(navExpanded("drawer", false, false), false)
  assert.equal(navExpanded("docked", false, false), true)
  assert.equal(navExpanded("docked", true, true), false)
})

test("nextStop wraps Tab and Shift+Tab focus order and handles outside and empty sets", () => {
  const stops = ["toggle", "nav-1", "nav-2"]

  assert.equal(nextStop([], "toggle", false), undefined)
  assert.equal(nextStop([], null, true), undefined)

  assert.equal(nextStop(stops, null, false), "toggle")
  assert.equal(nextStop(stops, null, true), "nav-2")
  assert.equal(nextStop(stops, "outside", false), "toggle")
  assert.equal(nextStop(stops, "outside", true), "nav-2")

  assert.equal(nextStop(stops, "toggle", false), "nav-1")
  assert.equal(nextStop(stops, "nav-2", false), "toggle")
  assert.equal(nextStop(stops, "toggle", true), "nav-2")
  assert.equal(nextStop(stops, "nav-1", true), "toggle")
})
