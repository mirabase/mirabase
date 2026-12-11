// A file parser plugin: teaches the engine iCalendar files (.ics). Load it with
// MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/this-file.mjs; there is nothing to select, a .ics file is parsed by it
// from then on. Each event becomes a short Markdown section, so "when is the design review" finds the event.
//
// The parser runs in the engine's extraction worker thread, under its time and memory budget. It gets the file's
// bytes, name and media type and returns text; it must not keep state between files.

// docs:parser:start
function unfold(text) {
  // RFC 5545: a line that starts with a space or a tab continues the line before it.
  return text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n")
}

function unescape(value) {
  return value.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1").trim()
}

function when(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/.exec(value)
  if (match === null) return value
  const [, year, month, day, hour, minute] = match
  return hour === undefined ? `${year}-${month}-${day}` : `${year}-${month}-${day} ${hour}:${minute}${value.endsWith("Z") ? " UTC" : ""}`
}

function parseCalendar(file) {
  const lines = unfold(new TextDecoder("utf-8").decode(file.bytes))
  if (!lines.some((line) => line.trim().toUpperCase() === "BEGIN:VCALENDAR")) throw new Error("not an iCalendar file")
  const events = []
  let calendar
  let event
  for (const line of lines) {
    const colon = line.indexOf(":")
    if (colon < 0) continue
    // "DTSTART;TZID=Europe/Zurich:20261121T140000": the name ends at the first ";" or ":".
    const name = line.slice(0, colon).split(";")[0].toUpperCase()
    const value = unescape(line.slice(colon + 1))
    if (name === "BEGIN" && value.toUpperCase() === "VEVENT") event = {}
    else if (name === "END" && value.toUpperCase() === "VEVENT") { events.push(event); event = undefined }
    else if (event !== undefined) event[name] = value
    else if (name === "X-WR-CALNAME") calendar = value
  }
  const sections = events.map((item) => [
    `## ${item.SUMMARY || "(untitled event)"}`,
    item.DTSTART === undefined ? undefined : `- When: ${when(item.DTSTART)}${item.DTEND === undefined ? "" : ` to ${when(item.DTEND)}`}`,
    item.LOCATION ? `- Where: ${item.LOCATION}` : undefined,
    item.DESCRIPTION ? `\n${item.DESCRIPTION}` : undefined,
  ].filter((part) => part !== undefined).join("\n"))
  return {
    content: sections.join("\n\n"),
    format: "markdown",
    title: calendar ?? file.filename.replace(/\.ics$/i, ""),
    meta: { events: events.length },
    noRecallableContent: "the calendar has no events",
  }
}

export default {
  name: "example-ics",
  register(api) {
    api.parser.register("ics", { extensions: [".ics"], mediaTypes: ["text/calendar"], parse: parseCalendar })
  },
}
// docs:parser:end
