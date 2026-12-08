/**
 * 在 Worker 里排版：几百上千个节点的模拟要几百毫秒，放在主线程会卡住页面。
 * 一次请求一次回答，带上请求号，主线程只认最新的那一次。
 */
import { computeLayout, type LayoutRequest } from "./graph-layout.ts"

type Message = LayoutRequest & { readonly seq: number }

// 控制台的类型库是 DOM 的，`self` 的这两个成员在 Worker 里同名同形：`postMessage` 的第二个参数是带 `transfer` 的对象。
self.onmessage = (event: MessageEvent<Message>) => {
  const { seq, ...request } = event.data
  const started = performance.now()
  const result = computeLayout(request)
  const ids = [...result.keys()]
  const xy = new Float32Array(ids.length * 2)
  ids.forEach((id, at) => {
    const point = result.get(id)!
    xy[at * 2] = point.x
    xy[at * 2 + 1] = point.y
  })
  self.postMessage({ seq, ids, xy, ms: performance.now() - started }, { transfer: [xy.buffer] })
}
