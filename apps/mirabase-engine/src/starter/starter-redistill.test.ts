import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "vitest"

import { parseRedistillArgs, runStarterRedistill } from "./starter-redistill.js"

describe("starter redistill", () => {
  test("arguments", () => {
    expect(parseRedistillArgs([])).toEqual({ ratePerMinute: 30, dryRun: false })
    expect(parseRedistillArgs(["--dry-run", "--rate-per-minute", "5"])).toEqual({ ratePerMinute: 5, dryRun: true })
    expect(() => parseRedistillArgs(["--rate-per-minute", "0"])).toThrow("positive number")
    expect(() => parseRedistillArgs(["--apply"])).toThrow("unknown argument")
  })

  test("refuses while the engine still runs the stand-in, before it opens anything", async () => {
    const lines: string[] = []
    const standIn = { LLM_BASE_URL: "http://stub-model:4414/v1", LLM_MODEL: "stub-answer" }
    expect(await runStarterRedistill(standIn, { ratePerMinute: 30, dryRun: false }, (line) => lines.push(line))).toBe(1)
    expect(await runStarterRedistill({}, { ratePerMinute: 30, dryRun: false }, (line) => lines.push(line))).toBe(1)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain("./scripts/setup-models.sh")
  })

  // The command runs beside the serving engine, whose secrets live in the data volume and not in the container's
  // environment: without them the engine cannot be opened at all (found on a real stack, not by a unit test).
  test("with a real model but no starter state, says to start the engine instead of failing on a missing secret", async () => {
    const root = await mkdtemp(join(tmpdir(), "mirabase-redistill-"))
    try {
      const lines: string[] = []
      const env = { LLM_BASE_URL: "http://model.invalid/v1", LLM_MODEL: "some-model", MIRABASE_STORAGE_ROOT: root }
      expect(await runStarterRedistill(env, { ratePerMinute: 30, dryRun: true }, (line) => lines.push(line))).toBe(1)
      expect(lines).toEqual(["This starter has not been started yet: docker compose -f compose.quickstart.yml up -d --wait"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
