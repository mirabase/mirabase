import { Fragment, type ReactNode } from "react"

import { splitShape, type Arrangement, type Arranged } from "./layout.ts"

function Region({ items }: { readonly items: readonly Arranged<ReactNode>[] }) {
  const nodes = items.map((item) => <Fragment key={item.id}>{item.node}</Fragment>)
  return <>{nodes}</>
}

/**
 * Draws an arrangement (`layout.ts`): the top region, the main column beside the rail, then the bottom region. The
 * regions are plain stacks; their widths are the style sheet's (`modules.css`), measured on this element's own width.
 */
export function ModuleLayout({ arrangement, label }: { readonly arrangement: Arrangement<ReactNode>; readonly label?: string | undefined }) {
  const shape = splitShape(arrangement)
  return (
    <div className="modules">
      {arrangement.top.length > 0 && <div className="modules-top"><Region items={arrangement.top} /></div>}
      {shape !== "none" && (
        <div className="modules-split" data-shape={shape}>
          {arrangement.main.length > 0 && <div className="modules-main"><Region items={arrangement.main} /></div>}
          {arrangement.rail.length > 0 && <div className="modules-rail" role="complementary" aria-label={label}><Region items={arrangement.rail} /></div>}
        </div>
      )}
      {arrangement.bottom.length > 0 && <div className="modules-bottom"><Region items={arrangement.bottom} /></div>}
    </div>
  )
}
