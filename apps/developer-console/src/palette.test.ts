// 控制台的配色与 mirabase.io 一致：数值钉着官网 FoundationGrid.module.css 的 `.tokens`，
// 深色跟随系统；样式表里不再有写死的旧深蓝和写死的墨色透明度（深色下会变成黑上加黑）。
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8")
const observe = readFileSync(new URL("./observe/observe.css", import.meta.url), "utf8")
const darkStart = css.indexOf("@media (prefers-color-scheme: dark)")
const light = css.slice(0, darkStart)
const dark = css.slice(darkStart, css.indexOf("}\n}\n", darkStart))
const value = (block: string, name: string) => new RegExp(`--${name}: ([^;]+);`).exec(block)?.[1]

test("the accent tokens carry the site's values in both schemes", () => {
  assert.equal(value(light, "accent-fill"), "#046af9")
  assert.equal(value(light, "accent-ink"), "#fff")
  assert.equal(value(light, "accent"), "#0558d6")
  assert.equal(value(dark, "accent"), "#5b9cff")
  assert.equal(value(light, "bg"), "#f4f4f1")
  assert.equal(value(dark, "bg"), "#111112")
  assert.equal(value(dark, "ink"), "#ececea")
  assert.match(dark, /color-scheme: dark;/)
})

test("hover, press and focus use the accent fill", () => {
  assert.match(css, /\.button:not\(\.button-link, \.button-danger\):hover:not\(:disabled, \.is-disabled\) \{ border-color: var\(--accent-fill\); background: var\(--accent-fill\); color: var\(--accent-ink\); \}/)
  assert.match(css, /\.button:not\(\.button-link, \.button-danger\):active:not\(:disabled, \.is-disabled\) \{[^}]*var\(--accent-fill\)/)
  assert.match(css, /:focus-visible \{ outline: 2px solid var\(--accent-fill\);/)
})

test("no colour is written out where a token belongs", () => {
  // 定义变量的那两段之外：只有弹窗的遮罩在深浅色下都该是暗的。
  const rules = css.slice(css.indexOf("}\n}\n", darkStart))
  for (const sheet of [rules, observe]) {
    assert.doesNotMatch(sheet, /#27486f|39 72 111|--ink-hover/)
    assert.deepEqual(sheet.match(/rgb\(20 20 20 \/ \d+%\)/g) ?? [], sheet === rules ? ["rgb(20 20 20 / 45%)"] : [])
  }
})

const luminance = (hex: string): number => {
  const channel = (at: number): number => {
    const v = Number.parseInt(hex.slice(at, at + 2), 16) / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

test("the language control's hover is the text accent at full opacity, 4.5:1 or more on both papers", () => {
  const rule = /\.topbar-language:hover \{([^}]*)\}/.exec(css)?.[1] ?? ""
  assert.equal(rule.trim(), "color: var(--accent);")
  assert.doesNotMatch(/\.topbar-language \{[^}]*\}/.exec(css)?.[0] ?? "", /opacity/)
  for (const [scheme, block] of [["light", light], ["dark", dark]] as const) {
    const accent = value(block, "accent") ?? ""
    for (const paper of ["bg", "surface"]) {
      const ground = value(block, paper) ?? value(light, paper) ?? ""
      assert.match(ground, /^#[0-9a-f]{6}$/, `${scheme} --${paper}`)
      assert.ok(contrast(accent, ground) >= 4.5, `${scheme}: --accent on --${paper} is ${contrast(accent, ground).toFixed(2)}:1`)
    }
  }
})
