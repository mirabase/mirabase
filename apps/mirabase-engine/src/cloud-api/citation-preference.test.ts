import { describe, expect, test } from "vitest"

import { citationFormHeaders, requestedCitationForm, storedAnswerForm } from "./citation-preference.js"
import { CITATION_ID, DEFAULT_CITATION_FORM } from "../contracts/citation-ids.js"

describe("Prefer: citations", () => {
  test("only the two known values choose a form; anything else is ignored and gives the default", () => {
    expect(DEFAULT_CITATION_FORM).toBe("sequence")
    expect(requestedCitationForm(undefined)).toBe("sequence")
    expect(requestedCitationForm("citations=source")).toBe("source")
    expect(requestedCitationForm("Citations=Source")).toBe("source")
    expect(requestedCitationForm("respond-async, wait=5, citations=source")).toBe("source")
    expect(requestedCitationForm("citations=sequence")).toBe("sequence")
    for (const raw of ["", "citations", "citations=", "citations=letters", "wait=citations", "xcitations=source"]) {
      expect(requestedCitationForm(raw), raw).toBe("sequence")
    }
  })

  test("Preference-Applied only confirms what was asked, and the old form announces its end", () => {
    expect(citationFormHeaders("source", "citations=source")).toEqual({ "Preference-Applied": "citations=source" })
    expect(citationFormHeaders("sequence", undefined)).toEqual({ Deprecation: expect.stringMatching(/^@\d+$/u), Sunset: expect.stringMatching(/ GMT$/u) })
    expect(citationFormHeaders("sequence", "citations=sequence")["Preference-Applied"]).toBe("citations=sequence")
    // A replay of an answer stored in the other form is returned as stored, and does not claim otherwise.
    expect(citationFormHeaders("sequence", "citations=source")).not.toHaveProperty("Preference-Applied")
    expect(Date.parse(citationFormHeaders("sequence", undefined)["Sunset"] ?? "")).toBeGreaterThan(Number((citationFormHeaders("sequence", undefined)["Deprecation"] ?? "").slice(1)) * 1000)
  })

  test("a stored answer keeps the form it was made in", () => {
    const cites = (id: string) => ({ citations: [{ citation_id: id }] })
    expect(storedAnswerForm(cites("c1"), "source")).toBe("sequence")
    expect(storedAnswerForm(cites("m2"), "sequence")).toBe("source")
    expect(storedAnswerForm({ citations: [], evidence: [{ citation_id: "k1" }] }, "sequence")).toBe("source")
    expect(storedAnswerForm({ citations: [] }, "source")).toBe("source")
  })
})

test("the id pattern takes both forms and nothing that only looks like one", () => {
  for (const id of ["c1", "f1", "k12", "m3", "x1", "c4096"]) expect(CITATION_ID.test(id), id).toBe(true)
  for (const id of ["f0", "f01", "t1", "F1", "f", "1", "f1 ", "[f1]", "ff1", "f1k1"]) expect(CITATION_ID.test(id), id).toBe(false)
})
