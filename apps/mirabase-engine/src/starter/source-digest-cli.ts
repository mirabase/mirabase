/**
 * Prints `engineSourceDigest` of a directory (`starter/starter-build.ts`). The Dockerfile runs it after the build and
 * keeps the result in the image, so that the starter can say whether the image was built from the checkout next to it:
 *
 *   node dist/starter/source-digest-cli.js apps/mirabase-engine/src
 */

import { engineSourceDigest } from "./starter-build.js"

const dir = process.argv[2]
if (dir === undefined || dir === "") {
  console.error("usage: node dist/starter/source-digest-cli.js <engine src directory>")
  process.exitCode = 2
} else {
  console.log(await engineSourceDigest(dir))
}
