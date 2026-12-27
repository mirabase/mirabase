/** A PDF of blank pages, one per given set of page entries, such as `/MediaBox[0 0 612 792]`. Test-only. */
export function blankPdf(pages: readonly string[]): Buffer {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    `<</Type/Pages/Count ${String(pages.length)}/Kids[${pages.map((_, index) => `${String(index + 3)} 0 R`).join(" ")}]>>`,
    ...pages.map((entries) => `<</Type/Page/Parent 2 0 R${entries}>>`),
  ]
  let file = "%PDF-1.7\n"
  const offsets = objects.map((body, index) => {
    const offset = file.length
    file += `${String(index + 1)} 0 obj\n${body}\nendobj\n`
    return `${String(offset).padStart(10, "0")} 00000 n \n`
  })
  const size = String(objects.length + 1)
  return Buffer.from(`${file}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer<</Size ${size}/Root 1 0 R>>\nstartxref\n${String(file.length)}\n%%EOF`)
}
