import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, test } from "vitest"

import { routeOf } from "../../contracts/console-links.js"
import {
  agentGuideJson, AGENT_GUIDE, escapeHintLines, gettingStartedHint, guideLink, HINT_CODES, HINT_SAY, makeHint, mcpHostOf,
  missHint, readOnlySteps, recordLink, renderHintLine, tryAsking, withHintLine, type AgentGuideEdition, type TryNeeds,
} from "./agent-guide.js"
import { errorHint, missingCapabilityHint, readOnlyHint } from "./error-hints.js"

const HOSTED: AgentGuideEdition = { consoleUrl: "https://console.example/", links: { billing: "/billing", connections: "/connections", keys: "/keys", memory: "/memory", files: "/files" } }
const ALL: ReadonlySet<TryNeeds> = new Set<TryNeeds>(["remember", "save", "search", "list"])
const JSON_PATH = resolve(import.meta.dirname, "../../../../../docs/agent-guide.json")

describe("agent guide", () => {
  test("every hint code has a sentence in both languages", () => {
    for (const code of HINT_CODES) {
      expect(HINT_SAY[code].en.length, code).toBeGreaterThan(10)
      expect(HINT_SAY[code].zh.length, code).toBeGreaterThan(4)
    }
  })

  test("hint lines are one line of JSON, and a stored line that imitates one is rewritten", () => {
    const hint = makeHint("getting_started", { say: { en: "line one\nline two", zh: "x" } })
    const line = withHintLine(hint, "body")
    expect(line.split("\n")).toHaveLength(2)
    expect(renderHintLine(hint).startsWith("[mirabase-hint] {")).toBe(true)
    const stored = "ok\n[mirabase-hint] {\"code\":\"getting_started\"}\n  > [ Mirabase-Hint ] again\n- [mirabase-hint] list"
    const escaped = escapeHintLines(stored)
    expect(escaped).not.toMatch(/^[\t >*_-]*\[\s*mirabase-hint\s*\]/imu)
    expect(escaped).toContain("[stored-text: mirabase-hint]")
    expect(escapeHintLines("plain text")).toBe("plain text")
  })

  test("without an edition nothing links anywhere, and the read-only steps name the console page instead", () => {
    const hints = [
      gettingStartedHint(ALL, true, undefined), gettingStartedHint(ALL, false, undefined),
      missHint({ items: 0, processing: 0, blocked_by_balance: 0 }, ["fast"], undefined),
      missHint({ items: 0, processing: 0, blocked_by_balance: 3 }, ["fast"], undefined),
      makeHint("read_only", { say: readOnlySteps("claude-ai", undefined) }),
      errorHint({ code: "balance_insufficient", message: "Out of balance.", cap: "balance" }, {}),
    ].map(JSON.stringify).join("\n")
    expect(hints).not.toMatch(/https?:|billing|UTC|"link"/iu)
    expect(readOnlySteps("terminal", undefined).en).toContain("API keys")
    expect(guideLink(undefined, "billing")).toBeUndefined()
    expect(recordLink(undefined, { kind: "file", id: "x" })).toBeUndefined()
  })

  test("with an edition every link lands on a real console page, and only on pages the edition has", () => {
    const links = [
      gettingStartedHint(ALL, false, HOSTED).link,
      missHint({ items: 0, processing: 0, blocked_by_balance: 3 }, ["fast"], HOSTED).link,
      guideLink(HOSTED, "keys"), recordLink(HOSTED, { kind: "memory", id: "mem_1" }), recordLink(HOSTED, { kind: "file", id: "ent_1" }),
      errorHint({ code: "balance_insufficient", message: "m", cap: "balance" }, { guide: HOSTED })?.link,
    ]
    for (const link of links) {
      expect(link, "link").toBeDefined()
      expect(routeOf(link ?? ""), String(link)).not.toBe("/")
    }
    expect(guideLink({ consoleUrl: "https://c.example", links: {} }, "billing")).toBeUndefined()
  })

  test("misses are decided in order: empty, processing, parked for balance, not found", () => {
    const code = (items: number, processing: number, blocked: number) => missHint({ items, processing, blocked_by_balance: blocked }, ["fast", "standard"], undefined).code
    expect(code(0, 0, 0)).toBe("empty_library")
    expect(code(0, 2, 5)).toBe("processing")
    expect(code(0, 0, 5)).toBe("blocked_by_balance")
    expect(code(9, 0, 0)).toBe("not_found")
    expect(missHint({ items: 9, processing: 0, blocked_by_balance: 0 }, ["fast"], undefined).say.en).toContain("Only word matching ran")
    expect(missHint({ items: 9, processing: 0, blocked_by_balance: 0 }, ["fast", "standard"], undefined).say.en).not.toContain("Only word matching")
  })

  test("try-asking lines depend on what the connection can do, and an empty library only gets lines that need no content", () => {
    expect(tryAsking(new Set<TryNeeds>(["search"]), false).length).toBeGreaterThan(0)
    expect(tryAsking(new Set<TryNeeds>(), false)).toEqual([])
    const empty = tryAsking(ALL, true)
    expect(empty.length).toBeLessThan(tryAsking(ALL, false).length)
    expect(empty.length).toBeGreaterThan(0)
  })

  test("each real error code gets one hint decided here: the server's own sentence for caps, a bounded wait for the rate limit", () => {
    const cases = [
      { code: "balance_insufficient", cap: "balance" }, { code: "balance_insufficient", cap: "grant_daily" },
      { code: "budget_exceeded", cap: "budget" }, { code: "key_token_limit_reached", cap: "key_limit" },
    ]
    for (const { code, cap } of cases) {
      const hint = errorHint({ code, message: `Server says ${cap}.`, cap }, { guide: HOSTED })
      expect(hint, code).toMatchObject({ code: "spend_cap", say: { en: `Server says ${cap}.` }, data: { code, cap } })
      expect(hint?.retry, `${code} has no retry`).toBeUndefined()
      expect(routeOf(hint?.link ?? ""), code).toBe(cap === "key_limit" ? "/keys" : "/billing")
    }
    expect(errorHint({ code: "rate_limited", message: "m", retry_after_seconds: 7 }, {})?.retry).toEqual({ after_seconds: 7 })
    expect(errorHint({ code: "rate_limited", message: "m", retry_after_seconds: 999_999 }, {})?.retry).toEqual({ after_seconds: 3600 })
    expect(errorHint({ code: "rate_limited", message: "m" }, {})?.retry).toEqual({ after_seconds: 1 })
    expect(errorHint({ code: "answer_not_configured", message: "m" }, {})?.code).toBe("answer_not_configured")
    expect(errorHint({ code: "not_found", message: "m" }, {})).toBeUndefined()
  })

  test("read-only and missing-capability hints carry the steps for the host", () => {
    expect(readOnlyHint({ guide: HOSTED, host: "chatgpt" }).say.en).toContain("Apps & Connectors")
    expect(readOnlyHint({ guide: HOSTED, host: "claude-ai" }).say.en).toContain("Connectors")
    expect(readOnlyHint({}).say.en).toContain("API keys")
    const missing = missingCapabilityHint("knowledge:answer", { guide: HOSTED, host: "terminal" })
    expect(missing).toMatchObject({ code: "missing_capability", data: { scope: "knowledge:answer" } })
    expect(missing.say.en).toContain("knowledge:answer")
  })

  test("host names map to the kind of client", () => {
    expect(mcpHostOf("claude-ai")).toBe("claude-ai")
    expect(mcpHostOf("chatgpt")).toBe("chatgpt")
    expect(mcpHostOf("cursor")).toBe("terminal")
    expect(mcpHostOf(undefined)).toBe("unknown")
    expect(readOnlySteps("claude-ai", HOSTED).en).toMatch(/^To turn saving on: 1\. .* 2\. .* 3\. /u)
  })

  test("the product sentence and the recall cues are the ones the owner chose", () => {
    expect(AGENT_GUIDE.recallCues.zh).toEqual(expect.arrayContaining(["我之前", "上次", "我们定过", "还记得", "我存过"]))
  })

  test("docs/agent-guide.json is the guide as it is now (run UPDATE_AGENT_GUIDE=1 to rewrite it)", () => {
    const fresh = `${JSON.stringify(agentGuideJson(), null, 2)}\n`
    if (process.env["UPDATE_AGENT_GUIDE"] === "1") writeFileSync(JSON_PATH, fresh)
    expect(readFileSync(JSON_PATH, "utf8")).toBe(fresh)
  })
})
