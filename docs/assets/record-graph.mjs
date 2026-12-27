#!/usr/bin/env node
// Records films/console-graph.gif and films/console-graph.png: the memory graph of the console that `mirabase web`
// serves (the self-hosted console, the same application Mirabase Cloud serves as its console).
//
// 1. Start the starter on a spare port, e.g. a stack named mbgraph, with these in its .env: MIRABASE_PORT=4710,
//    MIRABASE_EMBEDDING=hash, the stand-in settings of `./scripts/setup-models.sh --provider stand-in` (or a real
//    model), and MIRABASE_MEMORY_DREAMING=on, MIRABASE_MEMORY_LINKING=on, MIRABASE_MEMORY_PROFILE=on as on Mirabase
//    Cloud (grouping is what joins a memory that several files state into one node with several sources):
//      docker compose -p mbgraph -f compose.quickstart.yml up -d --wait
//      eval "$(docker compose -p mbgraph -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
// 2. Write the sample Space (graph-space.mjs: a fictional team; nothing real):
//      node docs/assets/record-graph.mjs seed
// 3. Build the CLI with the console (clients/mirabase-cli: node scripts/build-console.mjs && go build ./cmd/mirabase)
//    and start it in the same shell: mirabase web --addr 127.0.0.1:4711
// 4. Record (Playwright with Chromium; PLAYWRIGHT_MODULE names the module when it is not installed next to this file,
//    PLAYWRIGHT_CHANNEL=chrome uses the installed Chrome):
//      node docs/assets/record-graph.mjs record --url http://127.0.0.1:4711/open/... --out /tmp/console-graph
//    --url is the one-time link `mirabase web` printed; start it again for another run.
//    It writes <out>/console-graph-1600.mp4 (the source), <out>/console-graph.gif (960x540, about 17 s, loops; its
//    first frame is the whole map) and <out>/console-graph.png (that first frame). --gif-fps and --colors trade
//    smoothness for size (the README keeps a film under about 2 MB). That is the Spiral layout; --layout ribbon and
//    --layout ascii record the Ribbon and Grid layouts the same way, as console-graph-ribbon.* and
//    console-graph-grid.* (the README shows the three as folds that open one at a time).
//
// The page is recorded without browser chrome, so neither the address nor the page token appears. The key never
// reaches the browser: `mirabase web` keeps it.
import { execFileSync, spawn } from "node:child_process"
import { linkSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { edits, files } from "./graph-space.mjs"

const [command, ...rest] = process.argv.slice(2)
const option = (name, fallback) => {
  const at = rest.indexOf(`--${name}`)
  return at === -1 ? fallback : rest[at + 1]
}

async function api(method, path, body, type = "text/markdown") {
  const url = process.env.MIRABASE_API_URL
  const key = process.env.MIRABASE_API_KEY
  if (!url || !key) throw new Error("set MIRABASE_API_URL and MIRABASE_API_KEY (step 1)")
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": type },
    body,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`)
  return text === "" ? {} : JSON.parse(text)
}

const filesUrl = (path) => `/v2/spaces/default/files?path=${encodeURIComponent(path)}`

async function memoriesCount() {
  let count = 0
  let cursor
  do {
    const page = await api("GET", `/v2/memories?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    count += page.data.length
    cursor = page.has_more ? page.next_cursor : undefined
  } while (cursor)
  return count
}

async function settle(label) {
  // Waits until the memory count stops changing for a while (the stand-in distills in seconds; a real model takes longer).
  let last = -1
  let still = 0
  for (let round = 0; round < 120 && still < 4; round++) {
    await new Promise((resolve) => setTimeout(resolve, 3000))
    const now = await memoriesCount()
    still = now === last ? still + 1 : 0
    last = now
  }
  console.log(`${label}: ${last} memories`)
}

async function seed() {
  for (const [path, text] of Object.entries(files)) {
    await api("PUT", filesUrl(path), `${text}\n`)
    console.log(`wrote ${path}`)
  }
  await settle("first versions")
  for (const [path, text] of Object.entries(edits)) {
    await api("PUT", filesUrl(path), `${text}\n`)
    console.log(`edited ${path}`)
  }
  await settle("second versions")
}

/** The memory opened in the film: one sentence that three files say, so pointing at it lights three sources. */
const ZOOM_DELTA = -480
const ZOOM_MS = 1600
const TARGET = "The Tern launch is on March 18."
const W = 1280
const SCALE = 2
const FPS = 30

/** The cookie `mirabase web` gives for its one-time link. The film needs several browser contexts, and each gets it. */
let session
async function openLink() {
  const answer = await fetch(option("url"), { redirect: "manual" })
  const [name, value] = (answer.headers.getSetCookie()[0] ?? "").split(";")[0].split("=")
  if (!value) throw new Error(`--url did not open the console (HTTP ${answer.status}): ${await answer.text()}`)
  session = { name, value, url: new URL(option("url")).origin, httpOnly: true, sameSite: "Strict" }
}

async function openGraph(browser, height) {
  // The Ribbon's particles drift on every frame, which makes its GIF about three times the size budget; with reduced
  // motion the band holds still and the film shows the same layout and the same steps.
  const reducedMotion = option("layout", "galaxy") === "ribbon" ? "reduce" : "no-preference"
  const context = await browser.newContext({ viewport: { width: W, height }, deviceScaleFactor: SCALE, colorScheme: "dark", reducedMotion })
  await context.addCookies([session])
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.goto(`${session.url}/memory?view=graph`, { waitUntil: "networkidle" })
  await page.addStyleTag({ content: RECORDING_CSS })
  await page.locator(".memory-graph select").first().selectOption(option("layout", "galaxy"))
  // The graph scans its nodes in on load and after a change of layout; the film starts once it is still.
  await page.waitForFunction(() => document.querySelector(".graph-state")?.classList.contains("is-scanning") === false, null, { timeout: 30000 })
  await page.waitForTimeout(2500)
  // A headless screencast shows only the top 714 CSS pixels of a taller window: bring the frame up into them, just
  // under the sticky top bar. The graph keeps its height (it was sized to the window when the page loaded).
  await page.evaluate(() => {
    const filters = [...document.querySelectorAll("button")].find((button) => /^current/i.test(button.textContent.trim()))
    const bar = document.querySelector("header.topbar")?.getBoundingClientRect().bottom ?? 0
    scrollTo(0, Math.max(0, Math.round((filters?.getBoundingClientRect().top ?? 0) - (bar + 8 + 12))))
  })
  await page.waitForTimeout(500)
  return { context, page, errors }
}

/** The 16:9 frame: from the filter row above the graph to the legend under it, the graph's full width. */
async function frameOf(page) {
  return page.evaluate(() => {
    const graph = document.querySelector(".memory-graph").getBoundingClientRect()
    const filters = [...document.querySelectorAll("button")].find((button) => /^current/i.test(button.textContent.trim()))
    const top = (filters?.getBoundingClientRect().top ?? graph.top) - 12
    const left = graph.left - 14
    const width = graph.width + 28
    return { left, top, width, height: (width * 9) / 16, legendBottom: graph.bottom }
  })
}

/** The zoom of the film: wheel steps on the canvas at `at`, eased so that it starts and stops smoothly. */
async function wheelZoom(page, at, delta = ZOOM_DELTA, ms = ZOOM_MS) {
  const steps = Math.max(1, Math.round(ms / 16))
  for (let i = 0; i < steps; i++) {
    // Dispatched on the canvas, so that no step is coalesced or rounded away and every run ends at the same view.
    const deltaY = delta * (ease((i + 1) / steps) - ease(i / steps))
    await page.evaluate(({ x, y, deltaY }) => {
      document.querySelector(".memory-graph canvas").dispatchEvent(new WheelEvent("wheel", { clientX: x, clientY: y, deltaY, bubbles: true, cancelable: true }))
    }, { x: at.x, y: at.y, deltaY })
    await page.waitForTimeout(16)
  }
  await page.waitForTimeout(300)
}

/** The points of the canvas with a node under them (the canvas answers by its cursor), one per node, page coordinates. */
async function nodeSpots(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector(".memory-graph canvas")
    const box = canvas.getBoundingClientRect()
    const hits = []
    for (let y = 2; y < box.height; y += 2) {
      for (let x = 2; x < box.width; x += 2) {
        canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: box.left + x, clientY: box.top + y, pointerType: "mouse", bubbles: true }))
        if (canvas.style.cursor === "pointer") hits.push([box.left + x, box.top + y])
      }
    }
    canvas.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }))
    const groups = []
    for (const [x, y] of hits) {
      const group = groups.find((g) => Math.abs(g.x - x) <= 6 && Math.abs(g.y - y) <= 6)
      if (group) { group.sx += x; group.sy += y; group.n += 1 } else groups.push({ x, y, sx: x, sy: y, n: 1 })
    }
    return groups.map((g) => ({ x: g.sx / g.n, y: g.sy / g.n }))
  })
}

/** Opens the node at `spot` and returns the title of its card (empty when no card opens). */
async function titleAt(page, spot) {
  await page.mouse.click(spot.x, spot.y)
  return ((await page.locator("aside.detail h3").first().textContent({ timeout: 1000 }).catch(() => "")) ?? "").trim()
}

/**
 * Finds where TARGET is drawn on the whole map, and again after the film's zoom around it (the view keeps to the
 * graph's bounds, so the node does not stay under the pointer). After the zoom each candidate is opened on a fresh page,
 * since opening a card moves the view. Nothing of this is recorded.
 */
async function locateTarget(open) {
  const near = (to) => (a, b) => Math.hypot(a.x - to.x, a.y - to.y) - Math.hypot(b.x - to.x, b.y - to.y)
  let page = await open()
  const canvasWidth = await page.evaluate(() => document.querySelector(".memory-graph canvas").getBoundingClientRect().width)
  let before
  for (const spot of await nodeSpots(page)) {
    const title = await titleAt(page, spot)
    if (title === TARGET) { before = spot; break }
    if (title === "") continue
    // On the whole map a card is closed rather than the page opened again (quicker): the canvas narrows for the card,
    // and the map glides back once it is closed.
    await page.locator("aside.detail .detail-close").first().click()
    await page.waitForFunction((width) => document.querySelector(".memory-graph canvas").getBoundingClientRect().width === width, canvasWidth)
    await page.waitForTimeout(1500)
  }
  if (before === undefined) throw new Error(`no node shows "${TARGET}"; run the seed step first`)
  console.log(`on the whole map at ${before.x.toFixed(1)},${before.y.toFixed(1)}`)
  for (;;) {
    await page.context().close()
    page = await open()
    await page.mouse.move(before.x, before.y)
    await wheelZoom(page, before)
    const candidates = (await nodeSpots(page)).sort(near(before))
    for (const spot of candidates.slice(0, 12)) {
      if (await titleAt(page, spot) === TARGET) {
        await page.context().close()
        return { before, after: spot }
      }
      await page.context().close()
      page = await open()
      await page.mouse.move(before.x, before.y)
      await wheelZoom(page, before)
    }
    throw new Error(`"${TARGET}" is not near ${before.x},${before.y} after the zoom`)
  }
}

/** The files of each layout's film, by the value of the console's layout menu. Spiral is the README's first film. */
const STEMS = { galaxy: "console-graph", ribbon: "console-graph-ribbon", ascii: "console-graph-grid" }

async function record() {
  if (!option("url")) throw new Error("--url is the link mirabase web printed")
  if (!STEMS[option("layout", "galaxy")]) throw new Error("--layout is galaxy (Spiral), ribbon (Ribbon) or ascii (Grid)")
  const out = option("out", "out")
  mkdirSync(out, { recursive: true })
  await openLink()
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright")
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
    // Without it a headless screencast delivers frames at one pixel per CSS pixel, whatever the device scale factor.
    args: [`--force-device-scale-factor=${SCALE}`],
  })

  // The window's height is chosen so that the 16:9 frame ends just under the graph's legend.
  let height = 820
  let opened = await openGraph(browser, height)
  let frame = await frameOf(opened.page)
  const fitted = Math.round(height + (frame.top + frame.height - 10 - frame.legendBottom))
  if (Math.abs(fitted - height) > 1) {
    await opened.context.close()
    height = fitted
    opened = await openGraph(browser, height)
    frame = await frameOf(opened.page)
  }
  await opened.context.close()
  const given = option("target")?.split(",").map(Number)
  const { before: target, after: zoomed } = given?.length === 4
    ? { before: { x: given[0], y: given[1] }, after: { x: given[2], y: given[3] } }
    : await locateTarget(async () => (await openGraph(browser, height)).page)
  const where = [target.x, target.y, zoomed.x, zoomed.y].map((n) => n.toFixed(1)).join(",")
  console.log(`target at ${where} (--target ${where} skips the search next time)`)

  const { context, page, errors } = await openGraph(browser, height)
  await page.evaluate(CURSOR_SCRIPT)
  const fit = await page.getByRole("button", { name: /fit to canvas/i }).first().boundingBox()
  const rest = { x: frame.left + frame.width - 120, y: frame.top + frame.height - 90 }
  let mouse = rest
  const glide = async (to, ms) => {
    const from = mouse
    const steps = Math.max(1, Math.round(ms / 16))
    for (let i = 1; i <= steps; i++) {
      const k = ease(i / steps)
      await page.mouse.move(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k)
      await page.waitForTimeout(16)
    }
    mouse = to
  }
  await page.mouse.move(target.x, target.y)
  await page.waitForTimeout(200)
  if (await page.evaluate(() => document.querySelector(".memory-graph canvas").style.cursor) !== "pointer") {
    throw new Error("no node under the target point; search again without --target")
  }
  await page.mouse.move(rest.x, rest.y)
  await page.waitForTimeout(600)

  const session = await context.newCDPSession(page)
  const shots = []
  // PNG, not JPEG: a still page must give identical frames, or the GIF re-encodes the whole picture every frame.
  session.on("Page.screencastFrame", (event) => {
    shots.push({ t: event.metadata.timestamp, data: event.data })
    session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {})
  })
  await session.send("Page.startScreencast", { format: "png", everyNthFrame: 1, maxWidth: W * SCALE, maxHeight: height * SCALE })
  const started = Date.now()
  await page.waitForTimeout(1400) // the whole map
  await glide(target, 1100) // point at the memory: its three source files light up
  await page.waitForTimeout(700)
  await wheelZoom(page, mouse) // zoom in around it
  await page.waitForTimeout(500)
  await glide(zoomed, 500) // the view kept to the graph's bounds: follow the node
  await page.waitForTimeout(500)
  await page.mouse.click(mouse.x, mouse.y) // pin it: its card opens, with the files it came from
  await page.waitForTimeout(2600)
  const close = await page.locator("aside.detail .detail-close").first().boundingBox()
  await glide({ x: close.x + close.width / 2, y: close.y + close.height / 2 }, 700)
  await page.mouse.click(mouse.x, mouse.y)
  await page.waitForTimeout(700)
  await glide(zoomed, 600)
  await wheelZoom(page, mouse, -ZOOM_DELTA, 1200) // and out again
  await glide({ x: fit.x + fit.width / 2, y: fit.y + fit.height / 2 }, 700)
  await page.mouse.click(mouse.x, mouse.y) // settle on exactly the whole map the film began with
  await page.waitForTimeout(400)
  await glide(rest, 800)
  await page.waitForTimeout(1000)
  await session.send("Page.stopScreencast")
  console.log(`captured ${shots.length} frames in ${((Date.now() - started) / 1000).toFixed(1)} s`)
  if (errors.length > 0) console.log(`page errors:\n${errors.join("\n")}`)
  await browser.close()

  // Constant frame rate: each output frame is the last screencast frame at or before its time.
  const frames = join(out, "frames")
  rmSync(frames, { recursive: true, force: true })
  mkdirSync(frames)
  const t0 = shots[0].t
  let at = 0
  let count = 0
  const written = new Set()
  for (let f = 0; f / FPS <= shots[shots.length - 1].t - t0; f++) {
    while (at + 1 < shots.length && shots[at + 1].t <= t0 + f / FPS) at++
    const shot = join(frames, `shot-${at}.png`)
    if (!written.has(at)) { writeFileSync(shot, Buffer.from(shots[at].data, "base64")); written.add(at) }
    linkSync(shot, join(frames, `${String(f).padStart(5, "0")}.png`))
    count = f + 1
  }
  console.log(`${count} frames at ${FPS} fps`)

  // The screencast's own pixels per CSS pixel (headless Chrome may deliver less than the device scale factor).
  const first = Buffer.from(shots[0].data, "base64")
  const px = first.readUInt32BE(16) / W // the PNG header's width
  const crop = `crop=${Math.round(frame.width * px)}:${Math.round(frame.height * px)}:${Math.round(frame.left * px)}:${Math.round(frame.top * px)}`
  console.log(`screencast at ${px}x, ${crop}`)
  const stem = STEMS[option("layout", "galaxy")]
  const mp4 = join(out, `${stem}-1600.mp4`)
  const gif = join(out, `${stem}.gif`)
  const png = join(out, `${stem}.png`)
  const palette = join(out, "palette.png")
  const gifFps = option("gif-fps", "10")
  const colors = option("colors", "40")
  const ff = (args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { stdio: "inherit" })
  ff(["-framerate", String(FPS), "-i", join(frames, "%05d.png"), "-vf", `${crop},scale=1600:900:flags=lanczos`, "-c:v", "libx264", "-preset", "slow", "-crf", "12", "-pix_fmt", "yuv420p", mp4])
  const scale = `fps=${gifFps},${crop},scale=960:540:flags=lanczos`
  ff(["-framerate", String(FPS), "-i", join(frames, "%05d.png"), "-vf", `${scale},palettegen=max_colors=${colors}:stats_mode=full`, palette])
  ff(["-framerate", String(FPS), "-i", join(frames, "%05d.png"), "-i", palette, "-lavfi", `${scale}[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle`, "-loop", "0", gif])
  ff(["-i", join(frames, "00000.png"), "-vf", `${crop},scale=960:540:flags=lanczos`, "-update", "1", png])
  rmSync(frames, { recursive: true, force: true })
  rmSync(palette, { force: true })
  for (const file of [mp4, gif, png]) console.log(`${file} ${(statSync(file).size / 1e6).toFixed(2)} MB`)
}

/** Hides what a README film does not need: scroll bars, the text cursor, and the page's own focus rings. */
const RECORDING_CSS = `html { scrollbar-width: none } ::-webkit-scrollbar { display: none } * { caret-color: transparent !important }`

/** A drawn pointer that follows the mouse: screen recordings of a page carry no system cursor. */
const CURSOR_SCRIPT = `(() => {
  const cursor = document.createElement("div")
  cursor.innerHTML = '<svg width="20" height="24" viewBox="0 0 10 12" shape-rendering="crispEdges"><path d="M0 0h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1H5v1h1v1h1v1H5v-1H4v-1H3v1H2v1H1v1H0z" fill="#111"/><path d="M1 2h1v1h1v1h1v1h1v1h1v1h1v1H4v1h1v1h1v1H5v-1H4V9H3v1H2v1H1z" fill="#fff"/></svg>'
  Object.assign(cursor.style, { position: "fixed", left: "0", top: "0", zIndex: "2147483647", pointerEvents: "none", transform: "translate(-100px,-100px)" })
  document.body.append(cursor)
  addEventListener("mousemove", (event) => { cursor.style.transform = "translate(" + event.clientX + "px," + event.clientY + "px)" }, true)
})()`

function ease(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
}

if (command === "seed") await seed()
else if (command === "record") await record()
else {
  console.error("usage: record-graph.mjs seed | record --url <mirabase web address> [--out <dir>]")
  process.exit(2)
}
