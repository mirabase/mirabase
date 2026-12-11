// A processing hook plugin: keeps e-mail addresses and phone numbers out of the index, and refuses content that
// carries a private key. Load it with MIRABASE_PROVIDER_PLUGINS=/absolute/path/to/this-file.mjs.
//
// beforeIngest runs on the parsed text of every version before anything derived from it is stored: chunks, vectors,
// summaries and memories are made from what it returns. afterRetrieve runs on a finished context pack and covers
// content that was indexed before the hook was installed. A hook can keep, replace or reject on the way in, and drop
// or rewrite on the way out; it cannot add results.

// docs:hooks:start
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g
// Seven or more digits with the usual separators, optionally starting with "+"; dates such as 2026-11-21 are kept.
const PHONE = /(?<![\w.-])\+?\d[\d ()-]{5,}\d(?![\w-])/g
const DATE = /^\d{4}-\d{2}-\d{2}$/
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

function redact(text) {
  return text
    .replace(EMAIL, "[email]")
    .replace(PHONE, (match) => (DATE.test(match) || match.replace(/\D/g, "").length < 7 ? match : "[phone]"))
}

export default {
  name: "example-pii-redaction",
  register(api) {
    api.hooks.register("pii-redaction", {
      beforeIngest({ text, title }) {
        if (PRIVATE_KEY.test(text)) return { action: "reject", reason: "the content contains a private key" }
        // The title is indexed with the text (an e-mail's subject line, a PDF's title), so it is redacted with it.
        const redacted = redact(text)
        const heading = title === undefined ? undefined : redact(title)
        return redacted === text && heading === title ? undefined : { action: "replace", text: redacted, title: heading }
      },
      afterRetrieve({ results }) {
        // Keep every result (dropping is leaving one out), with the text redacted.
        return results.map((result) => ({ id: result.id, text: redact(result.text) }))
      },
    })
  },
}
// docs:hooks:end
