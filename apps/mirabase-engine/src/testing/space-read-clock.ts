import { vi } from "vitest"

import { SPACE_READ_TTL_MS } from "../cloud-api/space-read-cache.js"

let skipped = 0

/**
 * Moves `Date.now` past the time a Space's status and map are remembered (`cloud-api/space-read-cache.ts`). For tests
 * that change rows behind the engine's back, which no change event reports. Undone by `vi.restoreAllMocks()`.
 */
export function skipSpaceReadTtl(): void {
  skipped += SPACE_READ_TTL_MS
  const ahead = skipped
  vi.spyOn(Date, "now").mockImplementation(() => performance.timeOrigin + performance.now() + ahead)
}
