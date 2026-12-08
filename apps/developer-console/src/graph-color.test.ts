import assert from "node:assert/strict"
import { test } from "node:test"

import { parseColor } from "./graph-scene.ts"

test("脑图颜色解析：认三位十六进制，生产构建把 #ffffff 压成 #fff 时底色不能读成黑色", () => {
  assert.deepEqual(parseColor("#fff"), [255, 255, 255])
  assert.deepEqual(parseColor(" #FFF "), [255, 255, 255])
})

test("脑图颜色解析：认六位、四位、八位十六进制和 rgb()", () => {
  assert.deepEqual(parseColor("#1f251a"), [31, 37, 26])
  assert.deepEqual(parseColor("#e56f"), [238, 85, 102])
  assert.deepEqual(parseColor("#e5673e80"), [229, 103, 62])
  assert.deepEqual(parseColor("rgb(229 103 62 / 28%)"), [229, 103, 62])
  assert.deepEqual(parseColor("rgba(1, 2, 3, 0.5)"), [1, 2, 3])
})

test("脑图颜色解析：认不出的值用调用方给的默认色", () => {
  assert.deepEqual(parseColor("color-mix(in srgb, red, blue)", [255, 255, 255]), [255, 255, 255])
  assert.deepEqual(parseColor("#12345", [9, 9, 9]), [9, 9, 9])
})
