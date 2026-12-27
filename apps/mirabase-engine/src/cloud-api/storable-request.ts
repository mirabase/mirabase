import type { Context, MiddlewareHandler } from "hono"

import { UNSTORABLE_TEXT } from "../contracts/storable-input.js"
import { EngineError } from "../engine-error.js"
import { handlerRouteOf } from "../observability/http.js"
import type { CloudHonoEnv } from "./http.js"

/**
 * NUL and an unpaired surrogate as they stand in a URL. The surrogate has to be found before decoding, which replaces
 * it with U+FFFD: the route would then store or look up another name than the caller sent. In valid UTF-8 `%ED` is
 * followed by `%80` to `%9F`. A literal per cent sign is `%25`, so `%2500` does not match.
 */
const UNSTORABLE_ENCODED = /%00|%ed%[ab][0-9a-f]%[89ab][0-9a-f]/iu

function refused(field: string | undefined): EngineError {
  return new EngineError("validation_error", 422, UNSTORABLE_TEXT, field)
}

/** The name of a path parameter, from the pattern of the route that will answer. */
function pathParameter(context: Context, index: number): string | undefined {
  return /^:(\w+)/u.exec(handlerRouteOf(context)?.split(" ")[1]?.split("/")[index] ?? "")?.[1]
}

/**
 * Refuses NUL and unpaired surrogates in the path and the query string before any route reads them. The parameters
 * reach SQL as ids, filters and audit fields, some through jsonb, and the database answers each with another error.
 *
 * Mounted after the identity is resolved: without one the route answers 401, whatever the parameters are. Headers need
 * no check, because HTTP cannot carry either in them.
 */
export function storableRequest(): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    if (context.get("cloudAuth") !== undefined && UNSTORABLE_ENCODED.test(context.req.url)) {
      const { pathname, search } = new URL(context.req.url)
      const segment = pathname.split("/").findIndex((part) => UNSTORABLE_ENCODED.test(part))
      if (segment !== -1) throw refused(pathParameter(context, segment))
      const name = search.slice(1).split("&").find((part) => UNSTORABLE_ENCODED.test(part))?.split("=")[0]
      throw refused(name === undefined || !/^\w+$/u.test(name) ? undefined : name)
    }
    await next()
  }
}
