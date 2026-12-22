import { Fragment, memo, useMemo, type ReactNode } from "react"

import { parseMarkdown, stableStreamingText, type MdBlock, type MdInline } from "./markdown-model.ts"
import { highlight } from "./playground-model.ts"

/**
 * 把 `markdown-model.ts` 的节点画成 React 元素。只用 React 的元素和文字节点，不往 DOM 里塞 HTML 字符串：
 * 源文里的 HTML 到这里已经是文字。链接一律新窗口打开、不带来源、不传权重。
 */
export type MarkdownProps = {
  readonly text: string
  /** 给了就把 `[f1]` 画成它返回的元素（回答里的引用号）；不给时引用号就是文字。 */
  readonly renderCite?: (id: string, key: number) => ReactNode
  /** 这次响应的引用号，只有它们会被画出来；还不知道时（流式）不给，形状对的都画。 */
  readonly citeIds?: ReadonlySet<string> | undefined
  /** 文字里要标出来的词（命中原文的关键词高亮），代码里也标。 */
  readonly terms?: readonly string[]
  /** 回答还在流式到达：末尾没写完的结构先不画。 */
  readonly streaming?: boolean
  readonly className?: string
}

type Render = {
  readonly cite: ((id: string, key: number) => ReactNode) | undefined
  readonly terms: readonly string[]
}

function marked(text: string, render: Render): ReactNode {
  if (render.terms.length === 0) return text
  return highlight(text, render.terms).map((segment, index) => segment.match ? <mark key={index}>{segment.text}</mark> : segment.text)
}

function inline(nodes: readonly MdInline[], render: Render): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text": return <Fragment key={index}>{marked(node.text, render)}</Fragment>
      case "cite": return render.cite === undefined ? <Fragment key={index}>[{node.id}]</Fragment> : render.cite(node.id, index)
      case "strong": return <strong key={index}>{inline(node.children, render)}</strong>
      case "em": return <em key={index}>{inline(node.children, render)}</em>
      case "del": return <del key={index}>{inline(node.children, render)}</del>
      case "code": return <code key={index} className="md-code">{marked(node.text, render)}</code>
      case "br": return <br key={index} />
      case "link": return (
        <a key={index} href={node.href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer"
          className={node.image === true ? "md-link md-image" : "md-link"} title={node.title ?? (node.image === true ? node.href : undefined)}>
          {inline(node.children, render)}
        </a>
      )
    }
  })
}

const ALIGN = { left: "md-left", center: "md-center", right: "md-right" } as const

function block(node: MdBlock, key: number, render: Render): ReactNode {
  switch (node.kind) {
    case "paragraph": return <p key={key}>{inline(node.children, render)}</p>
    case "plain": return <Fragment key={key}>{inline(node.children, render)}</Fragment>
    case "heading": {
      // 回答和原文都在页面的二级标题下面：`#` 从 h3 起算，样式按源文的级别给。
      const Tag = `h${String(Math.min(node.level + 2, 6))}` as "h3" | "h4" | "h5" | "h6"
      return <Tag key={key} className={`md-h md-h${String(node.level)}`}>{inline(node.children, render)}</Tag>
    }
    case "code": return (
      <pre key={key} className="md-pre" tabIndex={0} {...(node.lang === "" ? {} : { "data-lang": node.lang })}>
        <code>{marked(node.text, render)}</code>
      </pre>
    )
    case "quote": return <blockquote key={key} className="md-quote">{blocks(node.children, render)}</blockquote>
    case "list": {
      const items = node.items.map((item, index) => (
        <li key={index} className={item.checked === undefined ? undefined : "md-task"}>
          {item.checked !== undefined && <input type="checkbox" checked={item.checked} disabled />}
          {blocks(item.children, render)}
        </li>
      ))
      return node.ordered
        ? <ol key={key} className="md-list" start={node.start === 1 ? undefined : node.start}>{items}</ol>
        : <ul key={key} className="md-list">{items}</ul>
    }
    case "table": return (
      <div key={key} className="md-table-wrap" tabIndex={0}>
        <table className="md-table">
          <thead><tr>{node.header.map((cell, index) => {
            const align = node.align[index]
            return <th key={index} scope="col" className={align === null || align === undefined ? undefined : ALIGN[align]}>{inline(cell, render)}</th>
          })}</tr></thead>
          {node.rows.length > 0 && (
            <tbody>{node.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>{row.map((cell, index) => {
                const align = node.align[index]
                return <td key={index} className={align === null || align === undefined ? undefined : ALIGN[align]}>{inline(cell, render)}</td>
              })}</tr>
            ))}</tbody>
          )}
        </table>
      </div>
    )
    case "hr": return <hr key={key} className="md-hr" />
  }
}

function blocks(nodes: readonly MdBlock[], render: Render): ReactNode[] {
  return nodes.map((node, index) => block(node, index, render))
}

/** 流式时每来一段文字都整段重解析一次：回答通常几 KB，词法分析是亚毫秒级；元素按位置做键，前面的段落不会重建。 */
export const Markdown = memo(function Markdown({ text, renderCite, citeIds, terms = [], streaming = false, className }: MarkdownProps) {
  const source = streaming ? stableStreamingText(text) : text
  const citations = renderCite === undefined ? undefined : citeIds ?? true
  const nodes = useMemo(() => parseMarkdown(source, citations === undefined ? {} : { citations }), [source, citations])
  return <div className={className === undefined ? "md" : `md ${className}`}>{blocks(nodes, { cite: renderCite, terms })}</div>
})
