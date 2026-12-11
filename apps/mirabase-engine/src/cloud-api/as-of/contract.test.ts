import { describe, expect, test } from "vitest"

import { AS_OF_CONTRACT_ENV, asOfContract, asOfContractOn } from "../../developer-api/as-of-contract-config.js"
import { CHANGE_EVENT_RETENTION_DAYS } from "../../lifecycle/change-event-retention.js"
import { AS_OF_LAYERS, AS_OF_ROUTE_COVERAGE, coverageField, coverageHeader } from "./coverage.js"
import { asOfBeforeHistory, asOfBeforeMemoryLedger, asOfNotSupported } from "./errors.js"
import { asOfCoverageMember, asOfResponseHeaders, planAsOfBody, planAsOfQuery, refuseAsOf } from "./plan.js"
import { AS_OF_HISTORY_DAYS, historyWindowStart } from "./window.js"

// The contract table of reads at a moment, without a database: what each route reports, the
// messages of both contracts, and the switch.

const ON = { [AS_OF_CONTRACT_ENV]: "2026-12" }
const OFF = {}

describe("the switch", () => {
  test("unset or empty is 2026-11; only the two values are accepted", () => {
    expect(asOfContract({})).toBe("2026-11")
    expect(asOfContract({ [AS_OF_CONTRACT_ENV]: " " })).toBe("2026-11")
    expect(asOfContract({ [AS_OF_CONTRACT_ENV]: "2026-12" })).toBe("2026-12")
    expect(asOfContractOn({ [AS_OF_CONTRACT_ENV]: "2026-11" })).toBe(false)
    expect(() => asOfContract({ [AS_OF_CONTRACT_ENV]: "on" })).toThrow(/MIRABASE_AS_OF_CONTRACT must be one of 2026-11, 2026-12/u)
  })
})

describe("the capability table", () => {
  test("each route has one mode per layer it reads, and the context pack lists what it leaves out", () => {
    expect(AS_OF_ROUTE_COVERAGE).toEqual({
      "files.by_id": { files: "version" },
      "files.by_path": { files: "replay" },
      tree: { files: "replay" },
      memories: { memories: "replay" },
      "retrieval.search": { passages: "filter", memories: "filter" },
      "retrieval.answer": { passages: "filter", memories: "filter" },
      "retrieval.context": {
        passages: "filter", memories: "filter", memory_view: "omitted", knowledge: "omitted", changes: "omitted", standing: "omitted", fresh: "omitted",
      },
    })
  })

  test("the header and the field list layers in one fixed order", () => {
    const coverage = { fresh: "omitted", passages: "filter", files: "replay" } as const
    expect(coverageHeader(coverage)).toBe("files=replay;passages=filter;fresh=omitted")
    expect(Object.keys(coverageField(coverage))).toEqual(["files", "passages", "fresh"])
    expect(AS_OF_LAYERS[0]).toBe("files")
  })

  test("the history window is the change feed's retention", () => {
    expect(AS_OF_HISTORY_DAYS).toBe(CHANGE_EVENT_RETENTION_DAYS)
    expect(historyWindowStart(90 * 86_400_000).getTime()).toBe(0)
  })
})

describe("errors under each contract", () => {
  const earliest = new Date("2026-09-12T00:00:00.000Z")

  test("2026-11 keeps the one window message every layer shared", () => {
    for (const layer of ["files", "memories", "retrieval"] as const) {
      expect(asOfBeforeHistory("2026-11", layer, { days: 90, earliest })).toMatchObject({
        code: "as_of_out_of_range", status: 422, field: "as_of",
        message: "paths and trash state are on record for 90 days; as_of may not be earlier than 2026-09-12T00:00:00.000Z (versions of an entry can be read by id for any time)",
      })
    }
    expect(asOfBeforeMemoryLedger("2026-11").message).toBe("as_of is earlier than the history of memories on record")
    expect(asOfNotSupported("2026-11", "account_memories")).toMatchObject({ code: "validation_error", status: 422 })
  })

  test("2026-12 names the layer and never the ledger's start", () => {
    expect(asOfBeforeHistory("2026-12", "memories", { days: 90, earliest }).message)
      .toBe("memory history is on record from 2026-09-12T00:00:00.000Z; as_of may not be earlier (versions of an entry can be read by id for any time)")
    expect(asOfBeforeHistory("2026-12", "files", { days: 90, earliest }).message).toMatch(/^paths and trash state history is on record from /u)
    expect(asOfBeforeMemoryLedger("2026-12").message)
      .toBe("memory history starts later for this account; as_of may not be earlier (versions of an entry can be read by id for any time)")
    expect(asOfNotSupported("2026-12", "forgotten_memories"))
      .toMatchObject({ code: "as_of_not_supported", status: 422, message: "as_of is not available with status=forgotten" })
  })
})

describe("plans", () => {
  const now = new Date().toISOString()

  test("2026-11: no headers, no coverage member, knowledge untouched", () => {
    const plan = planAsOfQuery(OFF, "tree", { as_of: [now] })
    if (plan === undefined) throw new Error("no plan")
    expect(plan.asOf.contract).toBe("2026-11")
    expect(asOfResponseHeaders(plan)).toEqual({})
    expect(asOfCoverageMember(plan)).toEqual({})
    expect(() => { refuseAsOf(OFF, { as_of: [now] }) }).not.toThrow()
  })

  test("2026-12: the moment and its coverage; knowledge refused", () => {
    const plan = planAsOfBody(ON, "retrieval.search", now)
    if (plan === undefined) throw new Error("no plan")
    expect(asOfResponseHeaders(plan)).toEqual({ "mirabase-as-of": now, "mirabase-as-of-coverage": "memories=filter;passages=filter" })
    expect(asOfCoverageMember(plan)).toEqual({ coverage: { memories: "filter", passages: "filter" } })
    expect(() => { refuseAsOf(ON, { as_of: [now] }) }).toThrow(expect.objectContaining({ code: "as_of_not_supported" }))
    expect(() => { refuseAsOf(ON, {}) }).not.toThrow()
  })

  test("without as_of there is no plan; file reads refuse version, branch and snapshot alongside it", () => {
    expect(planAsOfQuery(ON, "files.by_path", {})).toBeUndefined()
    expect(planAsOfBody(ON, "retrieval.context", undefined)).toBeUndefined()
    for (const other of ["version", "branch", "snapshot"]) {
      expect(() => planAsOfQuery(ON, "files.by_path", { as_of: [now], [other]: ["x"] }))
        .toThrow(expect.objectContaining({ code: "validation_error", message: `as_of and ${other} cannot be combined` }))
    }
    // Memories take none of those parameters, so nothing is checked for them here.
    expect(planAsOfQuery(ON, "memories", { as_of: [now], version: ["x"] })).toBeDefined()
  })

  test("retrieval checks the window when the plan is made: 89 days in, 91 days out", () => {
    expect(() => planAsOfBody(ON, "retrieval.search", new Date(Date.now() - 91 * 86_400_000).toISOString()))
      .toThrow(expect.objectContaining({ code: "as_of_out_of_range" }))
    expect(planAsOfBody(ON, "retrieval.search", new Date(Date.now() - 89 * 86_400_000).toISOString())).toBeDefined()
  })
})
