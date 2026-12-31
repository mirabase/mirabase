/**
 * The Space in view, or every Space: the switch of the pages that can show both (Agents, Reviews). The page opens on
 * the Space in view; `scope=all` in the address is the one way to every Space. Choosing a Space in the sidebar writes
 * an address without it (`spaceHref`), so the page is back on one Space.
 */
import { useStrings, type StringTables } from "../i18n.ts"
import { setAddress } from "./open.ts"
import { RadioGroup } from "./RadioGroup.tsx"

const en = { "label": "Spaces shown", "all": "All Spaces", "see": "See all Spaces" } as const
export const SCOPE_STRINGS: StringTables<keyof typeof en> = {
  en,
  zh: { "label": "显示的 Space", "all": "所有 Space", "see": "查看所有 Space" },
  es: { "label": "Spaces mostrados", "all": "Todos los Spaces", "see": "Ver todos los Spaces" },
}

const showAll = (all: boolean): void => { setAddress({ scope: all ? "all" : undefined }) }

export function ScopeSwitch({ name, all }: { /** The name of the Space in view. */ readonly name: string; readonly all: boolean }) {
  const s = useStrings(SCOPE_STRINGS)
  return (
    <RadioGroup<"here" | "all">
      label={s("label")} value={all ? "all" : "here"} onChange={(to) => { showAll(to === "all") }}
      options={[{ id: "here", label: <span className="x-scope-name" title={name}>{name}</span> }, { id: "all", label: s("all") }]}
    />
  )
}

/** For an empty Space: the one step to every Space. */
export function SeeAll() {
  const s = useStrings(SCOPE_STRINGS)
  return <button type="button" className="x-button" onClick={() => { showAll(true) }}>{s("see")}</button>
}
