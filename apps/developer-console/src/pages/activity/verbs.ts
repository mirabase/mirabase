/**
 * What the verbs of a request do (`VERBS.request` in `x/registry.ts`). Read on first use by `x/verb-loaders.ts`. All
 * of them open an address or copy an id: nothing on Activity changes a record.
 */
import type { RequestLog } from "../../observe/types.ts"
import type { Verb } from "../../x/registry.ts"

export const REQUEST_VERBS: readonly Verb<RequestLog>[] = []
