import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { assembleAudio, audioSegmentsMeta, type AudioSegment } from "@mirabase/document-parsing"
import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorSets } from "@mirabase/evidence"
import { classifyFile, isSupportedUpload, parseTextFile } from "./parsers.js"

const fixture = (name: string) => ({ filename: name, mime: "text/plain", bytes: readFileSync(new URL(`./fixtures/${name}`, import.meta.url)) })
const locations = (content: string, meta: unknown) => chunkLocatorSets(content, chunkSpans(content), meta).flatMap((chunk) => chunk.locations.filter((locator) => locator.type === "audio-range"))

test("SRT becomes clean text with the same millisecond evidence as recorded audio", () => {
  const parsed = parseTextFile(fixture("meeting.srt"))
  expect(parsed.content).toBe("[1:02] 你好，世界。 第二行\n[1:04] 继续讨论")
  expect(parsed.meta?.["subtitle"]).toEqual({ format: "srt", cue_count: 2, duration_ms: 65000 })
  const recorded = assembleAudio({ segments: [
    { id: "1", start_ms: 62345, end_ms: 64000, text: "你好，世界。 第二行", words: [] },
    { id: "2", start_ms: 64000, end_ms: 65000, text: "继续讨论", words: [] },
  ] })
  expect(locations(parsed.content, parsed.meta)).toEqual(locations(recorded.content, { modality: "audio", audio_segments: audioSegmentsMeta(recorded) }))
  expect(locations(parsed.content, parsed.meta)).toEqual([
    { type: "audio-range", start_ms: 62345, end_ms: 64000 },
    { type: "audio-range", start_ms: 64000, end_ms: 65000 },
  ])
})

test("VTT skips metadata, preserves speakers, decodes entities and deduplicates rolling cues", () => {
  const parsed = parseTextFile(fixture("meeting.vtt"))
  expect(parsed.content).toBe("[0:01] 小王：今天 & 明天 <计划>\n[0:02] 继续讨论")
  expect(parsed.meta?.["subtitle"]).toEqual({ format: "vtt", cue_count: 2, duration_ms: 4000 })
  expect(parsed.meta?.["audio_segments"]).toMatchObject({ segments: [
    { start_ms: 1000, end_ms: 2500, speaker: "小王" }, { start_ms: 2500, end_ms: 4000 },
  ] })
})

test.each(["application/x-subrip", "text/srt", "text/vtt"])("subtitle MIME %s is accepted", (mime) => {
  expect(isSupportedUpload("subtitle", mime)).toBe(true)
  expect(classifyFile("subtitle", mime)).toBe("text")
})

test("subtitle times accept over 99 hours, missing milliseconds, BOM and CRLF", () => {
  const parsed = parseTextFile({ filename: "long.srt", mime: "text/plain", bytes: Buffer.from("\ufeff100:01:02 --> 100:01:03.25\r\n{\\an8}边界\r\n") })
  expect(parsed.content).toBe("[100:01:02] 边界")
  expect(locations(parsed.content, parsed.meta)).toEqual([{ type: "audio-range", start_ms: 360062000, end_ms: 360063250 }])
})


test("growing duplicate cues retain the longest text once per speaker", () => {
  const parsed = parseTextFile({ filename: "rolling.vtt", mime: "text/vtt", bytes: Buffer.from("WEBVTT\n\n00:01 --> 00:02\n<v 小王>今天\n\n00:01 --> 00:02\n<v 小王>今天讨论预算\n\n00:01 --> 00:02\n<v 小王>今天讨论预算") })
  expect(parsed.content).toBe("[0:01] 小王：今天讨论预算")
  expect(parsed.meta?.["subtitle"]).toMatchObject({ cue_count: 1 })
})

describe("a cue with several voices", () => {
  const vtt = (...cues: string[]) => {
    const parsed = parseTextFile({ filename: "call.vtt", mime: "text/vtt", bytes: Buffer.from(["WEBVTT", ...cues.map((cue) => `00:01.000 --> 00:04.000\n${cue}`)].join("\n\n")) })
    const { segments } = parsed.meta?.["audio_segments"] as { segments: AudioSegment[] }
    return { lines: parsed.content.split("\n"), segments, content: Buffer.from(parsed.content) }
  }

  test("gives each speaker their own line and segment", () => {
    const { lines, segments, content } = vtt("<v Ann>We ship on Friday.</v>\n<v.loud Bo>No, we wait for legal.</v>")
    expect(lines).toEqual(["[0:01] Ann：We ship on Friday.", "[0:01] Bo：No, we wait for legal."])
    expect(segments.map(({ speaker, start_ms, end_ms }) => ({ speaker, start_ms, end_ms }))).toEqual([
      { speaker: "Ann", start_ms: 1000, end_ms: 4000 }, { speaker: "Bo", start_ms: 1000, end_ms: 4000 },
    ])
    expect(segments.map(({ start, end }) => content.subarray(start, end).toString("utf8"))).toEqual(lines)
  })

  test("keeps the order of turns when a speaker answers again", () => {
    expect(vtt("<v Ann>Ready?</v> <v Bo>No.</v> <v Ann>No?</v>").lines)
      .toEqual(["[0:01] Ann：Ready?", "[0:01] Bo：No.", "[0:01] Ann：No?"])
  })

  test("leaves text before the first voice without a speaker", () => {
    expect(vtt("(music) <v Ann>Hi.</v> <v Bo>Hello.</v>").lines).toEqual(["[0:01] (music)", "[0:01] Ann：Hi.", "[0:01] Bo：Hello."])
  })

  test("still completes a cue that grows", () => {
    expect(vtt("<v Ann>Ready?</v>", "<v Ann>Ready?</v> <v Bo>No</v>", "<v Ann>Ready?</v> <v Bo>No, not yet.</v>").lines)
      .toEqual(["[0:01] Ann：Ready?", "[0:01] Bo：No, not yet."])
  })

  test("keeps a cue with one voice whole", () => {
    expect(vtt("<v Ann>One.</v> and <v Ann>two.</v> (laughs)").lines).toEqual(["[0:01] Ann：One. and two. (laughs)"])
  })
})
