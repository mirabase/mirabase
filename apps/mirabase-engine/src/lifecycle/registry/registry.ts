import { schemaBuild } from "../../migrations/registry.js"
import { CORE_DERIVATIVES } from "./derivatives.js"
import { CORE_STEPS } from "./steps.js"
import { CORE_TABLES } from "./core-tables.js"
import { LIFECYCLE_EVENTS, type DerivativeDecl, type LifecycleAction, type LifecycleEvent, type StepDecl, type TableDecl } from "./types.js"

/**
 * The lifecycle registry of the installed build: the core declarations plus the build's own (`SchemaBuild.tableRegistry`).
 * Read at call time, never at module load: reading the build locks the schema edition (`migrations/registry.ts`).
 */
export type LifecycleRegistry = {
  readonly tables: Readonly<Record<string, TableDecl>>
  readonly derivatives: Readonly<Record<string, DerivativeDecl>>
  readonly steps: Readonly<Record<string, StepDecl>>
}

export class LifecycleRegistryError extends Error {}

/** Merges the core registry with a build's. A table or step declared twice is an error. */
export function mergeRegistry(build: { readonly tables: Readonly<Record<string, TableDecl>>; readonly steps: Readonly<Record<string, StepDecl>> } | undefined): LifecycleRegistry {
  const tables: Record<string, TableDecl> = { ...CORE_TABLES }
  const steps: Record<string, StepDecl> = { ...CORE_STEPS }
  for (const [name, decl] of Object.entries(build?.tables ?? {})) {
    if (name in tables) throw new LifecycleRegistryError(`table ${name} is declared by the core and by the build`)
    tables[name] = decl
  }
  for (const [name, decl] of Object.entries(build?.steps ?? {})) {
    if (name in steps) throw new LifecycleRegistryError(`step ${name} is declared by the core and by the build`)
    steps[name] = decl
  }
  return { tables, derivatives: CORE_DERIVATIVES, steps }
}

let cached: { readonly build: object; readonly registry: LifecycleRegistry } | undefined

export function lifecycleRegistry(): LifecycleRegistry {
  const build = schemaBuild()
  if (cached?.build !== build) cached = { build, registry: mergeRegistry(build.tableRegistry) }
  return cached.registry
}

/** The steps an action names (none for `keep`, `cascade`, `setNull`, `notApplicable`). */
export function actionSteps(action: LifecycleAction): readonly string[] {
  return "steps" in action ? action.steps : []
}

export type StepClaim = { readonly subject: string; readonly kind: "table" | "derivative"; readonly event: LifecycleEvent; readonly action: LifecycleAction }

/** What each step claims: every (table or derivative, event) whose action names it. */
export function stepClaims(registry: LifecycleRegistry): ReadonlyMap<string, readonly StepClaim[]> {
  const claims = new Map<string, StepClaim[]>()
  const add = (subject: string, kind: StepClaim["kind"], events: TableDecl["events"]): void => {
    for (const event of LIFECYCLE_EVENTS) {
      const action = events[event]
      for (const step of actionSteps(action)) {
        const list = claims.get(step) ?? []
        list.push({ subject, kind, event, action })
        claims.set(step, list)
      }
    }
  }
  for (const [name, decl] of Object.entries(registry.tables)) add(name, "table", decl.events)
  for (const [name, decl] of Object.entries(registry.derivatives)) add(name, "derivative", decl.events)
  return claims
}

/** Tables whose rows a tenant deletion removes with the given step. */
export function tablesDeletedBy(registry: LifecycleRegistry, step: string): readonly string[] {
  return Object.entries(registry.tables)
    .filter(([, decl]) => actionSteps(decl.events.tenantDelete).includes(step))
    .map(([name]) => name)
}
