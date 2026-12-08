import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

import { MIRABASE_ENGINE_VERSION } from "../version.js"

/**
 * Which engine this container runs, and whether the image was built from the checkout next to the Compose file.
 *
 * `docker compose -f compose.quickstart.yml up` builds the image only when none exists: after a `git pull` it runs the
 * image built from the old checkout, and nothing says so. So the image records what it was built from, and the starter
 * compares that with the checkout, which `compose.quickstart.yml` mounts read-only at `STARTER_CHECKOUT_DIR`:
 *
 * - the engine version (`version.ts`), against the checkout's `apps/mirabase-engine/package.json`;
 * - the digest of the engine sources (`engineSourceDigest`), which the Dockerfile computes after the build and keeps in
 *   `/app/engine-source.sha256`, against the same digest of the checkout's `apps/mirabase-engine/src`. It needs no git:
 *   an install from a release archive compares too, and a published image matches the archive of its tag;
 * - the commit, when the build was given one (`MIRABASE_SOURCE_REVISION`, a build argument that the release workflow
 *   sets). It is printed, not compared: the checkout's commit is not visible from the container.
 *
 * Every step that cannot read its input reports "not compared" instead of guessing.
 */

/** Where `compose.quickstart.yml` mounts the checkout's engine sources and package.json, read-only. */
export const STARTER_CHECKOUT_DIR = "/opt/mirabase/checkout"
/** Written by the Dockerfile next to `dist/`: the digest of the sources the image was built from. */
export const SOURCE_DIGEST_FILE = "engine-source.sha256"
const ENGINE_DIR = "apps/mirabase-engine"

/**
 * SHA-256 over the files of an engine `src` directory: one line `<sha256 of the file>  <path>` per file, sorted by path,
 * then the SHA-256 of those lines. Test files, dot files, `node_modules` and `dist` are left out, as `.dockerignore`
 * leaves them out of the build. Symbolic links are skipped. The same function runs in the Dockerfile and here, so the
 * two cannot disagree on the rule.
 */
export async function engineSourceDigest(srcDir: string): Promise<string> {
  const files: string[] = []
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") await walk(join(dir, entry.name), path)
      } else if (entry.isFile() && !entry.name.endsWith(".test.ts")) {
        files.push(path)
      }
    }
  }
  await walk(srcDir, "")
  files.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
  const listing = createHash("sha256")
  for (const path of files) {
    const content = await readFile(join(srcDir, path))
    listing.update(`${createHash("sha256").update(content).digest("hex")}  ${path}\n`)
  }
  return listing.digest("hex")
}

export type EngineBuild = {
  readonly version: string
  /** The commit given to the build (`MIRABASE_SOURCE_REVISION`), when there was one. */
  readonly revision: string | undefined
  /** `engineSourceDigest` of the sources the image was built from; undefined outside an image. */
  readonly sourceDigest: string | undefined
}

/** What this process was built from. `appDir` is the directory that holds `dist/` (`/app` in the image). */
export async function readEngineBuild(env: NodeJS.ProcessEnv, appDir: string): Promise<EngineBuild> {
  const revision = env["MIRABASE_SOURCE_REVISION"]?.trim() ?? ""
  let sourceDigest: string | undefined
  try {
    const text = (await readFile(join(appDir, SOURCE_DIGEST_FILE), "utf8")).trim()
    sourceDigest = /^[0-9a-f]{64}$/u.test(text) ? text : undefined
  } catch {
    sourceDigest = undefined
  }
  return { version: MIRABASE_ENGINE_VERSION, revision: revision === "" ? undefined : revision, sourceDigest }
}

export type CheckoutComparison =
  | { readonly kind: "same" }
  /** The image is not built from this checkout. Either field may be the reason; both are named when both differ. */
  | { readonly kind: "differs"; readonly checkoutVersion: string | undefined; readonly sourcesDiffer: boolean }
  | { readonly kind: "not_compared"; readonly reason: string }

async function checkoutVersion(checkoutDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(checkoutDir, ENGINE_DIR, "package.json"), "utf8"))
    const version = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["version"] : undefined
    return typeof version === "string" && version !== "" ? version : undefined
  } catch {
    return undefined
  }
}

async function checkoutDigest(checkoutDir: string): Promise<string | undefined> {
  try {
    return await engineSourceDigest(join(checkoutDir, ENGINE_DIR, "src"))
  } catch {
    return undefined
  }
}

/** Compares the image with the checkout mounted at `checkoutDir`. */
export async function compareWithCheckout(build: EngineBuild, checkoutDir: string): Promise<CheckoutComparison> {
  const [version, digest] = await Promise.all([checkoutVersion(checkoutDir), checkoutDigest(checkoutDir)])
  if (version === undefined && digest === undefined) {
    return { kind: "not_compared", reason: "the checkout is not mounted (compose.quickstart.yml mounts it)" }
  }
  const versionDiffers = version !== undefined && version !== build.version
  if (build.sourceDigest === undefined || digest === undefined) {
    if (versionDiffers) return { kind: "differs", checkoutVersion: version, sourcesDiffer: false }
    return { kind: "not_compared", reason: build.sourceDigest === undefined ? "this image records no source digest" : "the checkout's sources are not readable" }
  }
  const sourcesDiffer = digest !== build.sourceDigest
  return versionDiffers || sourcesDiffer ? { kind: "differs", checkoutVersion: version, sourcesDiffer } : { kind: "same" }
}

/** The banner's `Engine:` value: version, commit, and what the comparison found. */
export function engineLine(build: EngineBuild, comparison: CheckoutComparison): string {
  const commit = build.revision === undefined ? "commit not recorded" : `commit ${build.revision.slice(0, 12)}`
  const found = comparison.kind === "same" ? "built from this checkout"
    : comparison.kind === "differs" ? "NOT built from this checkout"
    : `not compared with this checkout: ${comparison.reason}`
  return `${build.version} (${commit}; ${found})`
}

/** Lines that say what differs and how to run this checkout's engine; none when nothing was found to differ. */
export function staleImageWarning(build: EngineBuild, comparison: CheckoutComparison): readonly string[] {
  if (comparison.kind !== "differs") return []
  const what = [
    ...(comparison.checkoutVersion !== undefined && comparison.checkoutVersion !== build.version
      ? [`the image is engine ${build.version}, this checkout is ${comparison.checkoutVersion}`] : []),
    ...(comparison.sourcesDiffer ? ["the engine sources differ from this checkout's"] : []),
  ]
  return [
    `This engine image was not built from this checkout: ${what.join("; ")}.`,
    "To run this checkout's engine, rebuild the image and restart:",
    "  docker compose -f compose.quickstart.yml up -d --wait --build",
    "(With MIRABASE_IMAGE naming a published image, set it to the image of this checkout's version instead.)",
  ]
}
