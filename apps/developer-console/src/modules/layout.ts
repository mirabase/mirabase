/**
 * Where the modules of a page go, kept apart from what they draw so the arrangement can be read and tested on its own.
 *
 * A page is four regions. `top` and `bottom` take the whole width. Between them `main` and `rail` sit side by side when
 * the page is wide enough (the rail is a narrow column on the right); on a narrower page the rail's modules pair up
 * under the main column, and on a phone everything is one column. Which width does which is in `modules.css`, measured
 * on the page's own width (a container query), not the window's, so a collapsed sidebar gives the modules the room.
 *
 * A placement names every module a page can hold, including ones not built yet: a module is added by writing it and
 * registering it under its id; nothing else on the page changes.
 */
export type ModuleRegion = "top" | "main" | "rail" | "bottom"

export const REGIONS: readonly ModuleRegion[] = ["top", "main", "rail", "bottom"]

export type Placement = { readonly region: ModuleRegion; readonly order: number }

/** A module a page can show: whether it applies to this context, and how to draw it. */
export type ModuleDef<C, R> = {
  readonly shown: (context: C) => boolean
  readonly render: (context: C) => R
}

export type Arranged<R> = { readonly id: string; readonly node: R }

export type Arrangement<R> = Readonly<Record<ModuleRegion, readonly Arranged<R>[]>>

/**
 * The modules to draw, region by region, in their order. A placed id without a module (a reserved slot) is skipped, and
 * so is a module that does not apply to this context. A module without a placement is a mistake: it is never drawn, so
 * that a module cannot appear somewhere nobody decided.
 */
export function arrangeModules<C, R>(
  placement: Readonly<Record<string, Placement>>,
  modules: Readonly<Partial<Record<string, ModuleDef<C, R>>>>,
  context: C,
): Arrangement<R> {
  const ids = Object.keys(placement).sort((a, b) => placement[a]!.order - placement[b]!.order || a.localeCompare(b))
  const regions: Record<ModuleRegion, Arranged<R>[]> = { top: [], main: [], rail: [], bottom: [] }
  for (const id of ids) {
    const module = modules[id]
    if (module === undefined || !module.shown(context)) continue
    regions[placement[id]!.region].push({ id, node: module.render(context) })
  }
  return regions
}

/** Ids that have a module but no placement: listed by the tests, so a forgotten placement is caught there. */
export function unplacedModules(placement: Readonly<Record<string, Placement>>, modules: Readonly<Partial<Record<string, unknown>>>): readonly string[] {
  return Object.keys(modules).filter((id) => placement[id] === undefined)
}

/**
 * Whether the page splits into a main column and a rail: only when both have something. A rail on its own spreads over
 * the whole width, and so does a main column without a rail.
 */
export function splitShape<R>(arrangement: Arrangement<R>): "split" | "main-only" | "rail-only" | "none" {
  const main = arrangement.main.length > 0
  const rail = arrangement.rail.length > 0
  if (main && rail) return "split"
  if (main) return "main-only"
  return rail ? "rail-only" : "none"
}
