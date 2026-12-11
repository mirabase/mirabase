#!/usr/bin/env node
// Renders the Quickstart flowchart of each README (one source per language in quickstart-flow/<lang>.mmd) into
// docs/assets/quickstart-flow-<lang>-{light,dark}.svg. The README shows the SVG, not a Mermaid block, because the
// GitHub mobile app does not render Mermaid. Labels are plain SVG text (no foreignObject), so they render as an <img>.
//
//   node docs/assets/diagrams/quickstart-flow.mjs      # needs network once: npx fetches @mermaid-js/mermaid-cli
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
const HERE = dirname(fileURLToPath(import.meta.url))
const ASSETS = join(HERE, "..")
const TMP = mkdtempSync(join(tmpdir(), "quickstart-flow-"))
const LANGS = ["en", "zh-CN", "ja", "ko", "es", "de", "fr"]
const themes = {
  light: { bg: "#f4f4f1", text: "#141414", line: "#55555b", here: "fill:#e3e7ee,stroke:#27486f,color:#141414", hosted: "fill:#e5efe8,stroke:#2f6f4a,color:#141414", node: "#fbfbf9", nodeStroke: "#85858a" },
  dark: { bg: "#111112", text: "#ececea", line: "#a4a4aa", here: "fill:#1e2938,stroke:#9ec0ea,color:#ececea", hosted: "fill:#1c2a22,stroke:#8fd0a8,color:#ececea", node: "#1d1d20", nodeStroke: "#7c7c82" },
}
for (const loc of LANGS) {
  const source = readFileSync(join(HERE, "quickstart-flow", `${loc}.mmd`), "utf8")
  for (const [name, t] of Object.entries(themes)) {
    const input = join(TMP, `${loc}-${name}.mmd`), config = join(TMP, `${name}.json`)
    writeFileSync(input, source.replace(/classDef here .*/, `classDef here ${t.here}`).replace(/classDef hosted .*/, `classDef hosted ${t.hosted}`))
    writeFileSync(config, JSON.stringify({ theme: "base", htmlLabels: false, markdownAutoWrap: false, flowchart: { htmlLabels: false, wrappingWidth: 400, curve: "basis", padding: 14 }, themeVariables: {
      background: t.bg, primaryColor: t.node, primaryBorderColor: t.nodeStroke, primaryTextColor: t.text, lineColor: t.line, textColor: t.text,
      edgeLabelBackground: t.bg, fontFamily: "-apple-system, 'Segoe UI', 'Helvetica Neue', Arial, 'PingFang SC', 'Hiragino Sans', 'Noto Sans CJK SC', 'Malgun Gothic', sans-serif", fontSize: "15px" } }))
    const out = join(ASSETS, `quickstart-flow-${loc}-${name}.svg`)
    execFileSync("npx", ["-y", "@mermaid-js/mermaid-cli@11", "-i", input, "-o", out, "-c", config, "-b", t.bg], { stdio: "inherit" })
  }
}
