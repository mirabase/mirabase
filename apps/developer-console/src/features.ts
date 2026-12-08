import { useEffect, useState } from "react"

import type { Api } from "./api.ts"

/**
 * The optional features of this deployment (`Api.features`, from `/.well-known/mirabase`), read once per page.
 * `undefined` until the list is read: a page waits for it rather than showing a part and then taking it away.
 * A part whose feature is off is not rendered at all: no placeholder, no request to copy.
 */
export function useFeatures(api: Pick<Api, "features">): ReadonlySet<string> | undefined {
  const [features, setFeatures] = useState<ReadonlySet<string> | undefined>(rememberedFeatures)
  useEffect(() => {
    let stopped = false
    void prefetchFeatures(api).then((found) => {
      if (!stopped) setFeatures(found)
    })
    return () => { stopped = true }
  }, [api])
  return features
}

/**
 * Starts reading the list now; `api.features()` shares the one read with every later caller. The console calls it at
 * boot, beside the session check: the list then lands before the shell is drawn, so the sidebar is final on its first
 * frame instead of gaining Tasks a round trip later.
 */
export function prefetchFeatures(api: Pick<Api, "features">): Promise<ReadonlySet<string>> {
  return api.features().then((found) => {
    remember(found)
    return found
  })
}

/**
 * The list this browser last read. The list
 * describes the deployment, not the account, so it is the same for everyone who signs in here; the page draws from it
 * at once and the fresh read corrects it. A feature that was switched off since shows until that read lands.
 */
const FEATURES_KEY = "mb_console_features"

function rememberedFeatures(): ReadonlySet<string> | undefined {
  try {
    const raw = localStorage.getItem(FEATURES_KEY)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? new Set(parsed) : undefined
  } catch {
    return undefined
  }
}

function remember(found: ReadonlySet<string>): void {
  try {
    localStorage.setItem(FEATURES_KEY, JSON.stringify([...found].sort()))
  } catch {
    // Storage refused: the next page load waits for the read again.
  }
}

/**
 * Whether this deployment's `/mcp` takes a sign-in (`Api.mcpSignIn`), kept the same way as the feature list: it
 * decides which prompt the "Connect an agent" panel copies, and the panel used to wait for it and then push the page
 * down. Read at boot; the panel draws from the last answer at once.
 */
const SIGN_IN_KEY = "mb_console_mcp_sign_in"

export function useMcpSignIn(api: Pick<Api, "mcpSignIn">): boolean | undefined {
  const [signIn, setSignIn] = useState<boolean | undefined>(rememberedSignIn)
  useEffect(() => {
    let stopped = false
    void prefetchMcpSignIn(api).then((found) => {
      if (!stopped) setSignIn(found)
    })
    return () => { stopped = true }
  }, [api])
  return signIn
}

export function prefetchMcpSignIn(api: Pick<Api, "mcpSignIn">): Promise<boolean> {
  return api.mcpSignIn().then((found) => {
    try {
      localStorage.setItem(SIGN_IN_KEY, found ? "1" : "0")
    } catch {
      // Storage refused: the next page load waits for the read again.
    }
    return found
  })
}

function rememberedSignIn(): boolean | undefined {
  try {
    const raw = localStorage.getItem(SIGN_IN_KEY)
    return raw === "1" ? true : raw === "0" ? false : undefined
  } catch {
    return undefined
  }
}
