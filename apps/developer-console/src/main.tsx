import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { edition } from "#edition"
import { App } from "./App.tsx"
import { installCursorFeedback } from "./cursor-feedback.ts"
import { installPress } from "./press.ts"
import "./styles.css"
import "./shell/shell.css"
import "./modules/modules.css"
import "./observe/observe.css"
import "./shell/touch.css"
import "./cursor.css"

// The edition may send the page elsewhere first (the hosted console's old host name); then nothing is rendered.
if (edition.start()) {
  const root = document.getElementById("root")
  if (root === null) throw new Error("missing #root")
  installPress()
  installCursorFeedback()
  createRoot(root).render(<StrictMode><App /></StrictMode>)
}
