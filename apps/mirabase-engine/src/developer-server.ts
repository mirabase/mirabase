import { createDeveloperApp } from "./developer-app.js"
import { runEngineServer } from "./server-runtime.js"

// The developer API only (`/v2` and operations routes). Requires MIRABASE_DEVELOPER_API=on. This is the entry of the
// open build, whose secrets the operator writes by hand: a weak one stops the start (`bootstrap/secret-strength.ts`).
// A failed start is reported as one line and exits with 1 (`runEngineServer`).
await runEngineServer(createDeveloperApp, { weakSecrets: "refuse" })
