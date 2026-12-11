/**
 * The registry's types. They are defined in the platform layer (`migrations/lifecycle-declarations.ts`) because a
 * build's `SchemaBuild` carries the declarations of its own tables; read them from here everywhere else.
 */
export {
  LIFECYCLE_EVENTS,
  type BuildTableRegistry,
  type DerivativeDecl,
  type DerivativeLocator,
  type HoldsKind,
  type LifecycleAction,
  type LifecycleEvent,
  type StepDecl,
  type StepList,
  type TableClass,
  type TableDecl,
  type TableEvents,
  type TableOwner,
  type WorkspaceTableRule,
} from "../../migrations/lifecycle-declarations.js"
