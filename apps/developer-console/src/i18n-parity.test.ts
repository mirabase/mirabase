// The console's three languages: every message table has English, Chinese and Spanish with the same keys, no empty
// text, and the same placeholders per key (a variable English only counts by may be left out); the language the console opens in; the locale numbers and dates use.
import assert from "node:assert/strict"
import test from "node:test"

import {
  chooseLanguage, formatNumber, htmlLang, initialLanguage, joinNames, LANGUAGE_NAMES, LANGUAGES, languageOfTag, localeOf,
  MESSAGES, sentenceGap,
} from "./i18n.ts"
import { LAYER_STRINGS } from "./layers/strings.ts"
import { OBSERVE_STRINGS } from "./observe/strings.ts"

const TABLES: readonly { readonly name: string; readonly table: Readonly<Record<string, Readonly<Record<string, string>>>> }[] = [
  { name: "i18n.ts", table: MESSAGES },
  { name: "layers/strings.ts", table: LAYER_STRINGS },
  { name: "observe/strings.ts", table: OBSERVE_STRINGS },
]

/** The variables a text fills in: `{name}` and the counted `{n|one|other}`, by name only, each once. */
function placeholders(text: string): readonly string[] {
  return [...new Set([...text.matchAll(/\{(\w+)(?:\|[^}]*)?\}/gu)].map((match) => match[1] ?? ""))].sort()
}

/** The variables a text writes out (`{name}`), not the ones it only counts by (`{n|one|other}`). */
function written(text: string): readonly string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/gu)].map((match) => match[1] ?? ""))].sort()
}

/**
 * How a translation's variables differ from English's, or `undefined` when they agree: it writes out every variable
 * English writes out, and uses no variable English does not have. A variable English only counts by may be left out
 * where the language needs no plural there ("可从废纸篓恢复", for "restore {n|it|them}").
 */
function placeholderMismatch(english: string, other: string): string | undefined {
  const own = placeholders(other)
  const missing = written(english).filter((name) => !own.includes(name))
  const unknown = own.filter((name) => !placeholders(english).includes(name))
  return missing.length === 0 && unknown.length === 0 ? undefined : `missing {${missing.join(",")}}, unknown {${unknown.join(",")}}`
}

test("the languages are English, Chinese and Spanish, each named in its own language", () => {
  assert.deepEqual(LANGUAGES, ["en", "zh", "es"])
  assert.deepEqual(LANGUAGE_NAMES, { en: "English", zh: "中文", es: "Español" })
})

for (const { name, table } of TABLES) {
  test(`${name}: every language has the same keys`, () => {
    assert.deepEqual(Object.keys(table).sort(), [...LANGUAGES].sort())
    const english = Object.keys(table["en"] ?? {}).sort()
    assert.ok(english.length > 0)
    for (const language of LANGUAGES) {
      const keys = Object.keys(table[language] ?? {}).sort()
      assert.deepEqual(keys.filter((key) => !english.includes(key)), [], `${language}: keys English does not have`)
      assert.deepEqual(english.filter((key) => !keys.includes(key)), [], `${language}: keys missing`)
    }
  })

  test(`${name}: no text is empty`, () => {
    for (const language of LANGUAGES) {
      const empty = Object.entries(table[language] ?? {}).filter(([, text]) => text.trim() === "").map(([key]) => key)
      assert.deepEqual(empty, [], `${language}: empty text`)
    }
  })

  test(`${name}: every language fills in the same placeholders`, () => {
    const english = table["en"] ?? {}
    for (const language of LANGUAGES) {
      const other = table[language] ?? {}
      const wrong = Object.keys(english).flatMap((key) => {
        const mismatch = placeholderMismatch(english[key] ?? "", other[key] ?? "")
        return mismatch === undefined ? [] : [`${key}: ${mismatch}`]
      })
      assert.deepEqual(wrong, [], `${language}: placeholders differ from English`)
    }
  })
}

test("the placeholder check reads plain and counted variables by name", () => {
  assert.deepEqual(placeholders("{n|file|files} in {space}, {n} total"), ["n", "space"])
  assert.deepEqual(placeholders("{n|archivo|archivos} en {space}"), ["n", "space"])
  assert.deepEqual(placeholders("没有变量"), [])
  assert.equal(placeholderMismatch("{n|file|files} in {space}", "{n|archivo|archivos} en {space}"), undefined)
  assert.equal(placeholderMismatch("Restore {n|it|them}", "可恢复"), undefined, "a count used only for the plural may go")
  assert.equal(placeholderMismatch("{n} in {space}", "{n}"), "missing {space}, unknown {}")
  assert.equal(placeholderMismatch("{n} files", "{count} archivos"), "missing {n}, unknown {count}")
})

test("a language tag names the console's language by its base: zh-TW is Chinese, es-419 Spanish, fr none", () => {
  assert.equal(languageOfTag("en-GB"), "en")
  assert.equal(languageOfTag("zh-TW"), "zh")
  assert.equal(languageOfTag("zh_Hans"), "zh")
  assert.equal(languageOfTag("ES-419"), "es")
  assert.equal(languageOfTag(" es "), "es")
  assert.equal(languageOfTag("fr-FR"), undefined)
  assert.equal(languageOfTag(""), undefined)
  assert.equal(languageOfTag(null), undefined)
})

test("the starting language: the address's ?lang=, then the stored choice, then the browser", () => {
  assert.equal(chooseLanguage({ param: "es", stored: "zh", browser: "en-US" }), "es")
  assert.equal(chooseLanguage({ param: "zh", stored: "es", browser: "es-ES" }), "zh")
  assert.equal(chooseLanguage({ param: "fr", stored: "es", browser: "zh-CN" }), "es", "an unknown ?lang= is ignored")
  assert.equal(chooseLanguage({ stored: "zh", browser: "es-MX" }), "zh")
  assert.equal(chooseLanguage({ stored: "de", browser: "es-MX" }), "es", "an unknown stored value is ignored")
  assert.equal(chooseLanguage({ browser: "es-MX" }), "es")
  assert.equal(chooseLanguage({ browser: "zh-HK" }), "zh")
  assert.equal(chooseLanguage({ browser: "fr-FR" }), "en")
  assert.equal(chooseLanguage({}), "en")
})

/** Runs `body` with the browser globals `initialLanguage` reads replaced, and puts the real ones back. */
function withBrowser(
  { href, stored, browser }: { readonly href: string; readonly stored?: string; readonly browser: string },
  body: (state: { readonly replaced: string[]; readonly storage: Map<string, string> }) => void,
): void {
  const names = ["location", "history", "localStorage", "navigator"] as const
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const replaced: string[] = []
  const storage = new Map<string, string>(stored === undefined ? [] : [["mirabase-console-language", stored]])
  const define = (name: string, value: unknown) => { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) }
  define("location", { href })
  define("history", { state: { kept: true }, replaceState: (_state: unknown, _title: string, url: string) => { replaced.push(url) } })
  define("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value) } })
  define("navigator", { language: browser })
  try {
    body({ replaced, storage })
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, descriptor)
    }
  }
}

test("initialLanguage: ?lang= wins, is remembered, and is taken out of the address (other parameters and the hash stay)", () => {
  withBrowser({ href: "https://console.example/files?space=s1&lang=es#top", stored: "zh", browser: "en-US" }, ({ replaced, storage }) => {
    assert.equal(initialLanguage(), "es")
    assert.deepEqual(replaced, ["/files?space=s1#top"])
    assert.equal(storage.get("mirabase-console-language"), "es")
  })
})

test("initialLanguage: an unknown ?lang= is dropped from the address and the stored choice decides", () => {
  withBrowser({ href: "https://console.example/?lang=fr", stored: "zh", browser: "es-ES" }, ({ replaced, storage }) => {
    assert.equal(initialLanguage(), "zh")
    assert.deepEqual(replaced, ["/"])
    assert.equal(storage.get("mirabase-console-language"), "zh")
  })
})

test("initialLanguage: without ?lang= the stored choice, then the browser's language; the address is left alone", () => {
  withBrowser({ href: "https://console.example/keys", stored: "es", browser: "zh-CN" }, ({ replaced }) => {
    assert.equal(initialLanguage(), "es")
    assert.deepEqual(replaced, [])
  })
  withBrowser({ href: "https://console.example/keys", browser: "es-AR" }, ({ storage }) => {
    assert.equal(initialLanguage(), "es")
    assert.equal(storage.size, 0, "the browser's language is not stored as a choice")
  })
  withBrowser({ href: "https://console.example/keys", browser: "zh-TW" }, () => { assert.equal(initialLanguage(), "zh") })
  withBrowser({ href: "https://console.example/keys", browser: "de-DE" }, () => { assert.equal(initialLanguage(), "en") })
})

test("locales: zh-CN, es-ES and en-US for Intl; zh-CN, es and en for lang attributes", () => {
  assert.deepEqual(LANGUAGES.map(localeOf), ["en-US", "zh-CN", "es-ES"])
  assert.deepEqual(LANGUAGES.map(htmlLang), ["en", "zh-CN", "es"])
  assert.equal(formatNumber(12_345, "en"), "12,345")
  assert.equal(formatNumber(12_345, "zh"), "12,345")
  assert.equal(formatNumber(12_345, "es"), "12.345")
})

test("running text: Chinese sets sentences side by side and lists with 、; English and Spanish use a space and a comma", () => {
  assert.deepEqual(LANGUAGES.map(sentenceGap), [" ", "", " "])
  assert.equal(joinNames(["a", "b"], "en"), "a, b")
  assert.equal(joinNames(["a", "b"], "zh"), "a、b")
  assert.equal(joinNames(["a", "b"], "es"), "a, b")
})
