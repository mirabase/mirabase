import { expect, test } from "vitest"

import { hardenSnapshotMarkup, localizeSnapshot } from "./snapshot.js"

const noImages = { downloadImage: () => Promise.resolve(undefined), storeBlob: () => Promise.resolve("unused") }

test("a page whose link holds a character reference that names no character is still saved, with the link", async () => {
  for (const reference of ["&#x110000;", "&#99999999;", "&#xD800;", "&#0;"]) {
    const link = `<a href="https://example.test/?q=${reference}">text</a>`
    expect(hardenSnapshotMarkup(link)).toBe(link)
    const saved = await localizeSnapshot(`<html><head></head><body><p>before</p>${link}</body></html>`, "https://example.test/", noImages)
    expect(saved.html).toContain("<p>before</p>")
    expect(saved.html).toContain(link)
  }
})

test("a reference that names no character does not hide the protocol around it", () => {
  expect(hardenSnapshotMarkup('<a href="java&#115;cript:run()">a</a>')).not.toContain("href")
  expect(hardenSnapshotMarkup('<a href="javascript:run(\'&#x110000;\')">a</a>')).not.toContain("href")
})
