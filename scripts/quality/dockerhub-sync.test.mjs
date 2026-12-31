// node --test scripts/quality/*.test.mjs
//
// scripts/publish/dockerhub-sync.mjs against two fake registries that speak the part of the registry API it reads, with
// the token exchange of the real ones. docker and cosign are stand-ins: `imagetools create` copies a manifest from one
// registry to the other, `cosign verify` knows who signed which digest. Nothing leaves this machine.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { compareFinals, publishedFinals, RegistryReader, report, syncImage, taggedFinals } from '../publish/dockerhub-sync.mjs'

const digestOf = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const ENGINE = 'mirabase/mirabase-engine'
const identity = (version, workflow = 'release-image.yml') => `https://github.com/mirabase/mirabase/.github/workflows/${workflow}@refs/tags/v${version}`
const sigTag = (digest) => `${digest.replace(':', '-')}.sig`

/** A registry with tags per repository. `denied` repositories answer 401 whatever the token; `failing` requests get a 503. */
async function registry(t) {
  const tags = new Map()
  const state = { tags, denied: new Set(), failing: 0, requests: 0 }
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://registry')
    if (url.pathname === '/token') {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ token: url.searchParams.get('scope') }))
    }
    state.requests++
    const [, name, reference] = /^\/v2\/(.+)\/manifests\/(.+)$/u.exec(url.pathname)
    if (request.headers.authorization !== `Bearer repository:${name}:pull` || state.denied.has(name)) {
      response.writeHead(401, { 'www-authenticate': `Bearer realm="${state.url}/token",service="fake"` })
      return response.end()
    }
    if (state.failing > 0) {
      state.failing--
      response.writeHead(503)
      return response.end()
    }
    const digest = tags.get(`${name}:${reference}`)
    response.writeHead(digest === undefined ? 404 : 200, digest === undefined ? {} : { 'docker-content-digest': digest })
    response.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  state.url = `http://127.0.0.1:${server.address().port}`
  return state
}

/** ghcr.io with signed releases, an empty Docker Hub, and the stand-ins for docker and cosign. */
async function world(t, versions = ['0.11.8', '0.12.0'], name = ENGINE, workflow = 'release-image.yml') {
  const ghcr = await registry(t)
  const hub = await registry(t)
  const signedBy = new Map() // digest -> certificate identity
  const commands = []
  const release = (version, { signer = identity(version, workflow) } = {}) => {
    const digest = digestOf(`${name} ${version}`)
    ghcr.tags.set(`${name}:${version}`, digest)
    ghcr.tags.set(`${name}:${sigTag(digest)}`, digestOf(`signature ${version}`))
    signedBy.set(digest, signer)
    return digest
  }
  const digests = Object.fromEntries(versions.map((version) => [version, release(version)]))
  for (const version of [...versions].sort(compareFinals)) for (const tag of [version.split('.').slice(0, 2).join('.'), 'latest']) ghcr.tags.set(`${name}:${tag}`, digests[version])
  const run = (command, args) => {
    commands.push([command, ...args].join(' '))
    if (command === 'cosign') {
      const [, host, repository, digest] = /^(ghcr\.io|docker\.io)\/(.+)@(sha256:.+)$/u.exec(args[1])
      const registryOf = host === 'ghcr.io' ? ghcr : hub
      assert.equal(args[args.indexOf('--certificate-oidc-issuer') + 1], 'https://token.actions.githubusercontent.com')
      if (!registryOf.tags.has(`${repository}:${sigTag(digest)}`)) throw new Error('no signatures found')
      if (signedBy.get(digest) !== args[args.indexOf('--certificate-identity') + 1]) throw new Error('none of the expected identities matched')
      return
    }
    assert.deepEqual([command, ...args.slice(0, 3)], ['docker', 'buildx', 'imagetools', 'create'])
    const [, to, tag] = /^docker\.io\/(.+):([^:]+)$/u.exec(args[args.indexOf('-t') + 1])
    const [, from, digest] = /^ghcr\.io\/(.+)@(sha256:.+)$/u.exec(args.at(-1))
    assert.ok([...ghcr.tags].some(([key, value]) => key.startsWith(`${from}:`) && value === digest), 'the source exists')
    // A single manifest without this option becomes an index of its own, with another digest.
    const single = tag.endsWith('.sig') && !args.includes('--prefer-index=false')
    hub.tags.set(`${to}:${tag}`, single ? digestOf(`index of ${digest}`) : digest)
  }
  const sync = (more = {}) =>
    syncImage({
      repository: 'mirabase/mirabase', namespace: 'mirabase', image: name.split('/')[1], finals: versions, check: false,
      reader: new RegistryReader({ 'ghcr.io': ghcr.url, 'docker.io': hub.url }, 1), run, ...more,
    })
  const onHub = () => Object.fromEntries([...hub.tags].filter(([key]) => !key.endsWith('.sig')).map(([key, digest]) => [key.split(':')[1], versions.find((version) => digests[version] === digest) ?? digest]))
  return { ghcr, hub, digests, release, signedBy, commands, run, sync, onHub }
}

test('copies every release that Docker Hub lacks, with its signature and the moving tags, and then has nothing to do', async (t) => {
  const w = await world(t, ['0.11.7', '0.11.8', '0.12.0'])
  const first = await w.sync()
  assert.deepEqual(first.problems, [])
  assert.deepEqual(w.onHub(), { '0.12.0': '0.12.0', '0.11.8': '0.11.8', '0.11.7': '0.11.7', 0.12: '0.12.0', 0.11: '0.11.8', latest: '0.12.0' })
  for (const digest of Object.values(w.digests)) assert.equal(w.hub.tags.get(`${ENGINE}:${sigTag(digest)}`), w.ghcr.tags.get(`${ENGINE}:${sigTag(digest)}`))
  // Each version was verified on ghcr.io before anything of it was written.
  const firstWrite = w.commands.findIndex((line) => line.startsWith('docker'))
  assert.match(w.commands[0], /^cosign verify ghcr\.io\/mirabase\/mirabase-engine@sha256:/u)
  assert.equal(firstWrite, 1)

  w.commands.length = 0
  assert.deepEqual(await w.sync(), { problems: [], copied: [], notes: [], unread: undefined })
  assert.deepEqual(w.commands, [])
})

test('the all-in-one image needs the signature of its own workflow', async (t) => {
  const w = await world(t, ['0.12.0'], 'mirabase/mirabase', 'release-image-all-in-one.yml')
  assert.deepEqual((await w.sync()).problems, [])
  assert.equal(w.onHub().latest, '0.12.0')
})

test('refuses what the release workflow did not sign for exactly that version', async (t) => {
  for (const signer of [
    'https://github.com/ada/mirabase/.github/workflows/release-image.yml@refs/tags/v0.12.0',
    'https://github.com/mirabase/mirabase/.github/workflows/release-image.yml@refs/heads/main',
    identity('0.12.0', 'ci.yml'),
    identity('0.11.8'), // an older release under the tag of a newer one
  ]) {
    const w = await world(t)
    w.signedBy.set(w.digests['0.12.0'], signer)
    const { problems } = await w.sync()
    assert.equal(problems.length, 1, signer)
    assert.match(problems[0], /0\.12\.0 is not on Docker Hub .* is not signed by release-image\.yml for v0\.12\.0/u)
    // The other release still goes out; latest does not move to an image that is not there.
    assert.deepEqual(w.onHub(), { '0.11.8': '0.11.8', 0.11: '0.11.8' })
  }
  const unsigned = await world(t, ['0.12.0'])
  unsigned.ghcr.tags.delete(`${ENGINE}:${sigTag(unsigned.digests['0.12.0'])}`)
  assert.match((await unsigned.sync()).problems[0], /has no signature/u)
  assert.equal(unsigned.hub.tags.size, 0)
})

test('a version that is already on Docker Hub needs the signature of the release too, and is verified before a tag moves to it', async (t) => {
  const signature = (w) => `${ENGINE}:${sigTag(w.digests['0.12.0'])}`
  const there = async () => {
    const w = await world(t)
    await w.sync()
    w.commands.length = 0
    for (const tag of ['0.12', 'latest']) w.hub.tags.delete(`${ENGINE}:${tag}`)
    return w
  }
  // No signature on ghcr.io, something under that name on Docker Hub.
  const unsigned = await there()
  unsigned.ghcr.tags.delete(signature(unsigned))
  unsigned.hub.tags.set(signature(unsigned), digestOf('bogus'))
  assert.match((await unsigned.sync()).problems.join(), /^`ghcr\.io\/mirabase\/mirabase-engine:0\.12\.0` has no signature/u)

  // Another signature than on ghcr.io, which does not verify.
  const bogus = await there()
  bogus.hub.tags.set(signature(bogus), digestOf('bogus'))
  const refuseHub = (command, args) => {
    if (command === 'cosign' && args[1].startsWith('docker.io/')) throw new Error('no matching signatures')
    return bogus.run(command, args)
  }
  assert.match((await bogus.sync({ run: refuseHub })).problems.join(), /the signature on Docker Hub .* does not verify/u)
  assert.equal(bogus.hub.tags.get(signature(bogus)), digestOf('bogus'))
  assert.match((await bogus.sync({ check: true })).notes[0], /another signature manifest than ghcr\.io/u)

  // The same signature on both, but not of the release workflow.
  const foreign = await there()
  foreign.signedBy.set(foreign.digests['0.12.0'], identity('0.12.0', 'ci.yml'))
  const { problems } = await foreign.sync()
  assert.equal(problems.length, 2)
  for (const problem of problems) assert.match(problem, /was not moved to 0\.12\.0: .* is not signed by release-image\.yml/u)

  for (const w of [unsigned, bogus, foreign]) {
    assert.deepEqual(w.onHub(), { '0.12.0': '0.12.0', '0.11.8': '0.11.8', 0.11: '0.11.8' })
    assert.ok(!w.commands.some((line) => line.startsWith('docker')))
  }

  // Signed again on ghcr.io since the copy: Docker Hub's signature is another one, and good.
  const again = await there()
  again.ghcr.tags.set(signature(again), digestOf('signed again'))
  assert.deepEqual((await again.sync()).problems, [])
  assert.equal(again.onHub().latest, '0.12.0')
})

test('while a release is not published yet, its moving tags are a note at most', async (t) => {
  const w = await world(t, ['0.11.8', '0.12.0', '0.13.0'])
  const daily = { finals: ['0.11.8', '0.12.0'], tagged: ['0.11.8', '0.12.0', '0.13.0'] }
  // ghcr.io's latest is the draft, Docker Hub's not yet.
  const before = await w.sync(daily)
  assert.deepEqual(before.problems, [])
  assert.match(before.notes.join(), /:latest` is 0\.13\.0, whose GitHub release is not published yet/u)
  assert.equal(w.onHub().latest, undefined)
  // An older version's job, run again in that time.
  assert.deepEqual((await w.sync({ ...daily, only: { version: '0.12.0', digest: w.digests['0.12.0'] } })).problems, [])
  // The release run has moved Docker Hub's as well: nothing to say.
  assert.deepEqual((await w.sync({ ...daily, only: { version: '0.13.0', digest: w.digests['0.13.0'] } })).problems, [])
  assert.deepEqual(await w.sync(daily), { problems: [], copied: [], notes: [], unread: undefined })
  // ghcr.io's went back by hand: Docker Hub's draft is not taken for a stranger's image, and stays.
  w.ghcr.tags.set(`${ENGINE}:latest`, w.digests['0.12.0'])
  const back = await w.sync(daily)
  assert.deepEqual(back.problems, [])
  assert.match(back.notes.join(), /is 0\.13\.0, newer than/u)
  // An image that no git tag stands for is still a problem.
  w.ghcr.tags.set(`${ENGINE}:latest`, digestOf('unknown'))
  assert.match((await w.sync(daily)).problems.join(), /is no published release/u)
})

test('never replaces a version tag that points at another digest', async (t) => {
  const w = await world(t)
  const other = digestOf('someone else’s')
  w.hub.tags.set(`${ENGINE}:0.12.0`, other)
  const { problems } = await w.sync()
  assert.equal(problems.length, 1)
  assert.match(problems[0], /never replaced/u)
  assert.equal(w.hub.tags.get(`${ENGINE}:0.12.0`), other)
  assert.equal(w.hub.tags.get(`${ENGINE}:latest`), undefined)
})

test('moves latest forward, never back, and not from an image that is no release', async (t) => {
  const w = await world(t, ['0.11.8', '0.12.0', '0.13.0'])
  await w.sync()
  // ghcr.io's latest went back by mistake; Docker Hub's stays.
  w.ghcr.tags.set(`${ENGINE}:latest`, w.digests['0.12.0'])
  const back = await w.sync()
  assert.deepEqual([back.problems, back.copied], [[], []])
  assert.match(back.notes[0], /is 0\.13\.0, newer than ghcr\.io's 0\.12\.0: not moved back/u)
  assert.equal(w.onHub().latest, '0.13.0')

  // Behind: moves.
  w.ghcr.tags.set(`${ENGINE}:latest`, w.digests['0.13.0'])
  w.hub.tags.set(`${ENGINE}:latest`, w.digests['0.11.8'])
  assert.equal((await w.sync()).copied.length, 1)
  assert.equal(w.onHub().latest, '0.13.0')

  // Unknown on either side: reported, left alone.
  const unknown = digestOf('unknown')
  w.hub.tags.set(`${ENGINE}:latest`, unknown)
  assert.match((await w.sync()).problems[0], /is no published release\. It was not moved/u)
  assert.equal(w.hub.tags.get(`${ENGINE}:latest`), unknown)
  w.ghcr.tags.set(`${ENGINE}:latest`, unknown)
  assert.match((await w.sync()).problems[0], /ghcr\.io\/mirabase\/mirabase-engine:latest` .* is no published release/u)
})

test('in a release run: its own version only, from the digest it signed, while the GitHub release is a draft', async (t) => {
  const w = await world(t, ['0.11.8', '0.12.0'])
  const only = { version: '0.12.0', digest: w.digests['0.12.0'] }
  const wrong = await w.sync({ finals: ['0.11.8'], only: { ...only, digest: digestOf('another build') } })
  assert.match(wrong.problems[0], /Nothing was copied/u)
  assert.equal(w.hub.tags.size, 0)

  assert.deepEqual((await w.sync({ finals: ['0.11.8'], only })).problems, [])
  assert.deepEqual(w.onHub(), { '0.12.0': '0.12.0', 0.12: '0.12.0', latest: '0.12.0' })
})

test('a patch for an older line moves its own line only, and a release candidate moves nothing', async (t) => {
  const w = await world(t, ['0.11.8', '0.11.9', '0.12.0'])
  w.hub.tags.set(`${ENGINE}:latest`, w.digests['0.12.0'])
  assert.deepEqual((await w.sync({ only: { version: '0.11.9', digest: w.digests['0.11.9'] } })).problems, [])
  assert.deepEqual(w.onHub(), { latest: '0.12.0', '0.11.9': '0.11.9', 0.11: '0.11.9' })

  const digest = w.release('0.13.0-rc.1')
  assert.deepEqual((await w.sync({ only: { version: '0.13.0-rc.1', digest } })).problems, [])
  assert.equal(w.onHub()['0.13.0-rc.1'], digest)
  assert.equal(w.onHub().latest, '0.12.0')
})

test('--check writes nothing and says what is missing, a missing signature too', async (t) => {
  const w = await world(t)
  w.hub.tags.set(`${ENGINE}:0.11.8`, w.digests['0.11.8'])
  const { problems } = await w.sync({ check: true })
  assert.deepEqual(problems, ['`docker.io/mirabase/mirabase-engine` has no `0.12.0`.', '`docker.io/mirabase/mirabase-engine:0.11.8` is there without its signature.'])
  assert.deepEqual(w.commands, [])
  assert.match(report('mirabase-engine', { problems, copied: [], notes: [] }), /To fix:\n\n- `docker\.io/u)
})

test('an older release without this image is a note, the newest one without it a problem', async (t) => {
  const w = await world(t, ['0.12.0'])
  const older = await w.sync({ finals: ['0.11.0', '0.12.0'] })
  assert.deepEqual([older.problems, older.notes.length], [[], 1])
  assert.match((await w.sync({ finals: ['0.12.0', '0.13.0'] })).problems[0], /0\.13\.0` does not exist/u)
})

test('a copy that did not arrive as the same digest is a problem', async (t) => {
  const w = await world(t, ['0.12.0'])
  const { problems } = await w.sync({
    run: (command, args) => {
      if (command === 'docker') w.hub.tags.set(`${ENGINE}:${args[args.indexOf('-t') + 1].split(':').at(-1)}`, digestOf('changed'))
    },
  })
  assert.match(problems[0], /after the copy, not as sha256:/u)
})

test('reads again when a registry is busy, stops when it stays so, and names a repository that is not public', async (t) => {
  const w = await world(t, ['0.12.0'])
  w.ghcr.failing = 2
  assert.deepEqual((await w.sync()).problems, [])
  w.ghcr.failing = 100
  const busy = await w.sync()
  assert.match(busy.unread, /HTTP 503/u)
  assert.doesNotMatch(report('mirabase-engine', busy), /has every released version/u)
  w.ghcr.failing = 0
  w.hub.denied.add(ENGINE)
  assert.match((await w.sync()).problems.join(), /`docker\.io\/mirabase\/mirabase-engine` cannot be read logged out/u)
})

test('keeps what it found when the reading stops halfway', async (t) => {
  const w = await world(t)
  w.hub.tags.set(`${ENGINE}:0.12.0`, digestOf('someone else’s'))
  const reader = new RegistryReader({ 'ghcr.io': w.ghcr.url, 'docker.io': w.hub.url }, 1)
  const digest = reader.digest.bind(reader)
  reader.digest = (host, name, reference) => (host === 'docker.io' && reference === '0.11.8' ? Promise.reject(new Error('HTTP 503')) : digest(host, name, reference))
  const result = await w.sync({ reader })
  assert.equal(result.unread, 'HTTP 503')
  const text = report('mirabase-engine', result)
  assert.match(text, /could not be read, so this is not complete: HTTP 503/u)
  assert.match(text, /never replaced/u)
})

test('takes only published final releases of the repository', async (t) => {
  const page = [
    { tag_name: 'v0.12.0' }, { tag_name: 'v0.13.0', draft: true }, { tag_name: 'v0.13.0-rc.1', prerelease: true },
    { tag_name: 'v0.13.0-rc.2' }, { tag_name: 'sdk-go/v0.12.0' }, { tag_name: 'v0.9' }, ...Array(94).fill({ tag_name: 'other' }),
  ]
  const server = createServer((request, response) => response.end(JSON.stringify(request.url.endsWith('page=1') ? page : [{ tag_name: 'v0.11.8' }])))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  assert.deepEqual(await publishedFinals('o/r', undefined, `http://127.0.0.1:${server.address().port}`), ['0.12.0', '0.11.8'])
})

test('takes the final versions of the git tags, also those without a published release', async (t) => {
  const server = createServer((request, response) => response.end(JSON.stringify(['v0.13.0', 'v0.13.0-rc.1', 'sdk-go/v0.13.0', 'v0.12.0'].map((name) => ({ name })))))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  assert.deepEqual(await taggedFinals('o/r', undefined, `http://127.0.0.1:${server.address().port}`), ['0.13.0', '0.12.0'])
})

const workflow = (file) => readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8')
/** The text of each job of a workflow, by name. */
const jobs = (text) => new Map(text.slice(text.search(/^jobs:$/mu)).split(/^(?= {2}[a-z][\w-]*:$)/mu).slice(1).map((job) => [/^ {2}([\w-]+):/u.exec(job)[1], job]))

test('the Docker Hub token is read only by jobs in the dockerhub environment that can write nothing else', () => {
  let readers = 0
  for (const file of readdirSync(new URL('../../.github/workflows/', import.meta.url))) {
    for (const [name, job] of jobs(workflow(file))) {
      if (!job.includes('secrets.DOCKERHUB_TOKEN')) continue
      readers++
      assert.match(job, /^ {4}environment: dockerhub$/mu, `${file}: ${name}`)
      assert.match(job, /^ {4}permissions:\n {6}contents: read\n(?! {6}\w)/mu, `${file}: ${name}`)
    }
  }
  assert.equal(readers, 3)
  assert.doesNotMatch(workflow('docker-hub-sync.yml'), /pull_request/u)
})

test('no package, chart or image of the release waits for Docker Hub', () => {
  const release = jobs(workflow('release.yml'))
  for (const [name, job] of release) {
    if (!/^ {4}needs: .*dockerhub/mu.test(job)) continue
    assert.match(name, /-notes$/u)
    assert.match(job, /^ {4}if: \$\{\{ !cancelled\(\) && /mu, `${name} runs when the copy failed`)
  }
  assert.ok(release.has('dockerhub-engine') && release.has('dockerhub-all-in-one'))
})
