#!/usr/bin/env node
// Copies the released images that ghcr.io has and Docker Hub lacks. The release (release.yml, jobs `dockerhub-engine`
// and `dockerhub-all-in-one`) and the daily job (docker-hub-sync.yml) both run this file:
//
//   node scripts/publish/dockerhub-sync.mjs --image mirabase-engine|mirabase [--check] [--report FILE]
//       every published final release (GitHub's list, without drafts and pre-releases), newest first, then X.Y and latest
//   node scripts/publish/dockerhub-sync.mjs --image … --version X.Y.Z[-rc.N] --digest sha256:… [--check] [--report FILE]
//       one version, from its own release run, where the GitHub release is still a draft
//
// The rules, in the order they are applied to a version:
//
// - A version tag on Docker Hub that points at another digest than on ghcr.io is never replaced: it is reported.
// - Nothing is copied before cosign has verified it on ghcr.io, by digest, as signed by this repository's release
//   workflow for that image, run for the tag of exactly that version (certificate identity
//   …/release-image.yml@refs/tags/vX.Y.Z, or release-image-all-in-one.yml). Another version's signature does not count.
// - It copies the index by digest, with no rebuild (imagetools copies a single index unchanged), and the signature
//   manifest as it is, so `cosign verify` works with the Docker Hub name; nothing is signed here. Each tag must then
//   read, logged out, as the same digest, and the signature must verify there.
// - X.Y and latest follow ghcr.io: they move to the version ghcr.io's own tag names, once that version is on Docker Hub,
//   and never to an older version than the one Docker Hub's tag names. A tag on an image that is no release is reported,
//   not moved.
//
// --check copies nothing and needs no login: what is missing is reported instead.
//
// Exit status: 0 when Docker Hub has everything, 1 when something is missing or was refused (the report says what), 2
// when a registry or GitHub could not be read (nothing is concluded). Reads are anonymous, as a user pulls. Copying
// needs docker with buildx logged in to Docker Hub, and cosign 2 (cosign 3 looks for another signature format).
// GITHUB_REPOSITORY, GITHUB_TOKEN (read) and DOCKERHUB_NAMESPACE (default `mirabase`) come from the environment.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** The workflow whose signature each image must carry. */
export const IMAGES = { 'mirabase-engine': 'release-image.yml', mirabase: 'release-image-all-in-one.yml' }

const REGISTRIES = { 'ghcr.io': 'https://ghcr.io', 'docker.io': 'https://registry-1.docker.io' }
const FINAL = /^[0-9]+\.[0-9]+\.[0-9]+$/u
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?$/u
const DIGEST = /^sha256:[0-9a-f]{64}$/u
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const lineOf = (version) => version.split('.').slice(0, 2).join('.')

/** Orders final versions; both must be X.Y.Z. */
export function compareFinals(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

/** What must be fixed by a person; it goes into the report. Any other error means that something could not be read. */
class Refused extends Error {}

/** Asks registries for digests over the registry API, without credentials (the token anyone can get). */
export class RegistryReader {
  #tokens = new Map()

  constructor(registries = REGISTRIES, pause = 2000) {
    this.registries = registries
    this.pause = pause
  }

  /** The digest `host/name` serves for a tag or digest, or undefined when it has none. */
  async digest(host, name, reference) {
    const url = `${this.registries[host]}/v2/${name}/manifests/${reference}`
    let last
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await sleep(this.pause * attempt)
      try {
        let response = await this.#head(url, host, name)
        if (response.status === 401) {
          await this.#login(response, host, name)
          response = await this.#head(url, host, name)
        }
        if (response.ok) {
          const digest = response.headers.get('docker-content-digest')
          if (!DIGEST.test(digest ?? '')) throw new Error('no digest in the answer')
          return digest
        }
        if (response.status === 404) return undefined
        // Both registries answer this for a private repository and for one that does not exist.
        if (response.status === 401 || response.status === 403)
          throw new Refused(`\`${host}/${name}\` cannot be read logged out: it does not exist or is private. Create it, or make it public (docs/releasing.md, One-time setup).`)
        last = new Error(`HTTP ${response.status}`)
      } catch (error) {
        if (error instanceof Refused) throw error
        last = error
      }
    }
    throw new Error(`${url}: ${last.message}`)
  }

  #head(url, host, name) {
    const token = this.#tokens.get(`${host}/${name}`)
    const headers = token === undefined ? { Accept: ACCEPT } : { Accept: ACCEPT, Authorization: `Bearer ${token}` }
    return fetch(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(30_000) })
  }

  async #login(response, host, name) {
    const challenge = response.headers.get('www-authenticate') ?? ''
    const realm = /realm="([^"]+)"/u.exec(challenge)?.[1]
    const service = /service="([^"]+)"/u.exec(challenge)?.[1]
    if (realm === undefined) return
    const url = new URL(realm)
    if (service !== undefined) url.searchParams.set('service', service)
    url.searchParams.set('scope', `repository:${name}:pull`)
    const answer = await fetch(url, { signal: AbortSignal.timeout(30_000) })
    // ghcr.io already refuses the token of a private package; the request is then refused below.
    if (answer.status === 401 || answer.status === 403) return
    if (!answer.ok) throw new Error(`${url.origin}: HTTP ${answer.status} for a token`)
    const body = await answer.json()
    this.#tokens.set(`${host}/${name}`, body.token ?? body.access_token)
  }
}

/** The published final releases of the repository: no draft, no pre-release, tag vX.Y.Z. */
export async function publishedFinals(repository, token, api = 'https://api.github.com') {
  const versions = []
  for (let page = 1; ; page++) {
    const response = await fetch(`${api}/repos/${repository}/releases?per_page=100&page=${page}`, {
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`the releases of ${repository}: HTTP ${response.status}`)
    const releases = await response.json()
    for (const release of releases) {
      const version = /^v(.+)$/u.exec(release.tag_name)?.[1] ?? ''
      if (!release.draft && !release.prerelease && FINAL.test(version)) versions.push(version)
    }
    if (releases.length < 100) return versions
  }
}

/**
 * Brings Docker Hub up to ghcr.io for one image. `only` is { version, digest } in a release, undefined for every
 * version in `finals`. `run(command, args)` runs docker and cosign and throws when they fail. Returns { problems, copied,
 * notes }: messages for a person, the tags that were written, and what is worth a line but no action.
 */
export async function syncImage({ repository, namespace, image, finals, only, check, reader, run }) {
  const workflow = IMAGES[image]
  if (workflow === undefined) throw new Error(`unknown image ${image}`)
  const owner = repository.split('/')[0].toLowerCase()
  const source = { host: 'ghcr.io', name: `${owner}/${image}` }
  const target = { host: 'docker.io', name: `${namespace}/${image}` }
  const ref = ({ host, name }) => `${host}/${name}`
  const read = (where, reference) => reader.digest(where.host, where.name, reference)
  const result = { problems: [], copied: [], notes: [] }

  const verify = (where, digest, version) =>
    run('cosign', [
      'verify', `${ref(where)}@${digest}`,
      '--certificate-identity', `https://github.com/${repository}/.github/workflows/${workflow}@refs/tags/v${version}`,
      '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com',
    ])
  // Writes one tag and reads it back; a new tag can take a moment to be served.
  const copy = async (tag, digest, options = []) => {
    run('docker', ['buildx', 'imagetools', 'create', ...options, '-t', `${ref(target)}:${tag}`, `${ref(source)}@${digest}`])
    let have
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await sleep(reader.pause * attempt)
      have = await read(target, tag)
      if (have === digest) {
        result.copied.push(`${ref(target)}:${tag}@${digest}`)
        return
      }
    }
    throw new Refused(`\`${ref(target)}:${tag}\` reads as ${have ?? 'nothing'} after the copy, not as ${digest}.`)
  }

  // Every release is known by its digest on ghcr.io, also in the run of one version: that is how the version behind a
  // moving tag of Docker Hub is found.
  const versions = [...new Set([...finals, ...(only !== undefined && FINAL.test(only.version) ? [only.version] : [])])].sort(compareFinals).reverse()
  const published = new Map()
  for (const version of versions) published.set(version, await read(source, version))
  const wanted = only === undefined ? versions : [only.version]
  if (only !== undefined && !published.has(only.version)) published.set(only.version, await read(source, only.version))

  const onHub = new Set()
  for (const version of wanted) {
    const digest = published.get(version)
    if (digest === undefined) {
      const text = `\`${ref(source)}:${version}\` does not exist.`
      // Older releases from before the image was part of the release have none. The newest must.
      if (only !== undefined || version === versions[0]) result.problems.push(`${text} The release's image job did not finish: re-run its failed jobs.`)
      else result.notes.push(text)
      continue
    }
    if (only?.digest !== undefined && only.digest !== digest) {
      result.problems.push(`\`${ref(source)}:${version}\` is ${digest}, not the ${only.digest} this release signed. Nothing was copied.`)
      continue
    }
    const have = await read(target, version)
    if (have !== undefined && have !== digest) {
      result.problems.push(`\`${ref(target)}:${version}\` is ${have}, but ghcr.io has ${digest}. A version tag is never replaced: find out who pushed it.`)
      continue
    }
    const signature = `${digest.replace(':', '-')}.sig`
    const signed = await read(source, signature)
    const signedOnHub = await read(target, signature)
    if (have === digest && signedOnHub !== undefined) {
      onHub.add(version)
      continue
    }
    if (check) {
      result.problems.push(have === undefined ? `\`${ref(target)}\` has no \`${version}\`.` : `\`${ref(target)}:${version}\` is there without its signature.`)
      continue
    }
    try {
      if (signed === undefined) throw new Refused(`\`${ref(source)}:${version}\` has no signature.`)
      try {
        verify(source, digest, version)
      } catch (error) {
        throw new Refused(`\`${ref(source)}:${version}@${digest}\` is not signed by ${workflow} for v${version}. ${error.message}`)
      }
      // The signature first: the version tag then never stands there without one. It is a single manifest, which
      // imagetools would wrap in an index without this option.
      if (signedOnHub === undefined) await copy(signature, signed, ['--prefer-index=false'])
      if (have === undefined) await copy(version, digest)
      verify(target, digest, version)
      onHub.add(version)
    } catch (error) {
      result.problems.push(`${version} was not copied to Docker Hub, or not completely: ${error.message}`)
    }
  }

  const tags = only === undefined ? [...new Set(versions.map(lineOf)), 'latest'] : FINAL.test(only.version) ? [lineOf(only.version), 'latest'] : []
  const versionOf = (digest) => versions.find((version) => published.get(version) === digest)
  for (const tag of tags) {
    const digest = await read(source, tag)
    if (digest === undefined) continue
    const version = versionOf(digest)
    if (version === undefined || (tag !== 'latest' && lineOf(version) !== tag)) {
      result.problems.push(`\`${ref(source)}:${tag}\` (${digest}) is no published release${tag === 'latest' ? '' : ` of ${tag}`}; Docker Hub's \`${tag}\` was left alone.`)
      continue
    }
    const have = await read(target, tag)
    if (have === digest) continue
    // Not on Docker Hub yet: reported above, or the task of that version's own run.
    if (!onHub.has(version)) continue
    if (have !== undefined) {
      const current = versionOf(have)
      if (current === undefined) {
        result.problems.push(`\`${ref(target)}:${tag}\` is ${have}, which is no published release. It was not moved: find out who pushed it.`)
        continue
      }
      if (compareFinals(current, version) > 0) {
        result.notes.push(`\`${ref(target)}:${tag}\` is ${current}, newer than ghcr.io's ${version}: not moved back.`)
        continue
      }
    }
    if (check) {
      result.problems.push(`\`${ref(target)}:${tag}\` is not ${version}, as it is on ghcr.io.`)
      continue
    }
    try {
      await copy(tag, digest)
    } catch (error) {
      result.problems.push(`Docker Hub's \`${tag}\` was not moved to ${version}: ${error.message}`)
    }
  }
  return result
}

/** The report of one image, in Markdown. */
export function report(image, { problems, copied, notes }) {
  const out = [`#### ${image}`, '']
  if (problems.length === 0) out.push('Docker Hub has every released version, and `X.Y` and `latest` are where ghcr.io has them.', '')
  for (const [title, lines] of [['To fix', problems], ['Copied', copied.map((line) => `\`${line}\``)], ['Notes', notes]])
    if (lines.length > 0) out.push(`${title}:`, '', ...lines.map((line) => `- ${line}`), '')
  return out.join('\n')
}

/** Runs a command; what it says goes into the error when it fails. */
function runCommand(command, args) {
  console.log(`+ ${command} ${args.join(' ')}`)
  const { status, error, stderr } = spawnSync(command, args, { encoding: 'utf8', timeout: 15 * 60_000 })
  if (status === 0) return
  const said = (error?.message ?? stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 500)
  throw new Error(`${command} failed: ${said || `exit ${status}`}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
  const image = option('--image')
  const version = option('--version')
  const digest = option('--digest')
  const repository = process.env.GITHUB_REPOSITORY || 'mirabase/mirabase'
  if (!(image in IMAGES) || (version === undefined) !== (digest === undefined) || (version !== undefined && !(VERSION.test(version) && DIGEST.test(digest)))) {
    console.error('usage: dockerhub-sync.mjs --image mirabase-engine|mirabase [--version X.Y.Z[-rc.N] --digest sha256:…] [--check] [--report FILE]')
    process.exit(2)
  }
  let text
  let failed
  try {
    const result = await syncImage({
      repository,
      image,
      namespace: process.env.DOCKERHUB_NAMESPACE || 'mirabase',
      finals: await publishedFinals(repository, process.env.GITHUB_TOKEN),
      only: version === undefined ? undefined : { version, digest },
      check: args.includes('--check'),
      reader: new RegistryReader(),
      run: runCommand,
    })
    text = report(image, result)
    failed = result.problems.length > 0
  } catch (error) {
    if (!(error instanceof Refused)) {
      console.error(`Docker Hub sync of ${image}: could not read a registry or GitHub, nothing concluded: ${error.message}`)
      process.exit(2)
    }
    text = report(image, { problems: [error.message], copied: [], notes: [] })
    failed = true
  }
  if (option('--report') !== undefined) writeFileSync(option('--report'), text)
  process.stdout.write(text)
  process.exit(failed ? 1 : 0)
}
