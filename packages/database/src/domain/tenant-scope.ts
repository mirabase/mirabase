/** The setting that row-level security policies read. The policy text in migration 0031 hard-codes the same name. */
export const TENANT_GUC = "mirabase.tenant"

/**
 * Space teardown marker used only by the tenant deletion transaction. Its value must equal both TENANT_GUC and the
 * tenant of the deleted row for the trigger of migration 0043 to allow physically deleting the default Space; it has no
 * effect outside a transaction or across tenants.
 */
export const TENANT_TEARDOWN_GUC = "mirabase.tenant_teardown"

/**
 * Sentinel for all tenants, used by paths that are cross-tenant by nature: migrations, queue claims (the owner of a job
 * is unknown when it is claimed) and background full-table scans (retention cleanup, deletion reconciliation,
 * provenance backfill).
 *
 * `*` can never be a tenant name (`assertSafeTenant` rejects it).
 */
export const ALL_TENANTS = "*"

/**
 * Why a call crosses tenants. A closed set, so that crossing tenants is one of a few named decisions rather than a free
 * label: a call site that fits none of them is a design question for review, not a new string.
 *
 * Every call site outside tests is also listed, file by file, in a pinned inventory that a test compares with the
 * source (`apps/mirabase-engine/src/access/all-tenants-call-sites.test.ts`, and the hosted one under `hosted/`). Adding
 * a call site, or changing the reason of one, fails that test until the inventory names it.
 *
 * A call that already knows its tenant belongs in `runInTenantScope`, never here: inside one tenant's scope row-level
 * security is a second guard against a query that forgets its `WHERE tenant = …`.
 */
export const ALL_TENANTS_REASONS = [
  /** Schema migrations and the checks the migration runner makes when a database is opened. */
  "schema-migration",
  /**
   * The shared work queues: claiming the next job, run or delivery (its owner is unknown until it is claimed), lease
   * reclaim, worker heartbeats, the watchdog and the fair-share ranks that span every tenant.
   */
  "work-queue",
  /**
   * Background scans that find due work in every tenant (backfills, schedulers, reconciliation, forgetting) and hand
   * each row to a view of its own tenant for the work itself.
   */
  "due-work-scan",
  /** Deleting rows by age or expiry across tenants (retention sweeps, TTL cleanup). */
  "retention-sweep",
  /**
   * Finding whose request or callback this is before any tenant is known: API keys, access tokens, console sessions,
   * sign-in, invitations, OAuth clients, payment provider callbacks, and reading a tenant's plan outside its scope.
   */
  "identity-lookup",
  /** Service-level records tagged with a tenant: request logs, usage meters, provider calls, product events, costs. */
  "service-telemetry",
  /** Operator commands and views of the whole service: queue controls, digests, analytics, index maintenance. */
  "operator",
  /** Provisioning and tearing down tenants, accounts and Spaces. */
  "tenant-lifecycle",
  /** Reading or forking a Space that another tenant published. */
  "published-space",
  /** Tests and test fixtures only. The call-site inventory refuses it anywhere else. */
  "test-fixture",
] as const

export type AllTenantsReason = (typeof ALL_TENANTS_REASONS)[number]

export type TenantScope =
  | { readonly kind: "tenant"; readonly tenant: string }
  /** Crossing tenants is a visible decision, not a default; `reason` names which one (`ALL_TENANTS_REASONS`). */
  | { readonly kind: "all"; readonly reason: AllTenantsReason }

/**
 * Allowed tenant names. Do not widen: the value is spliced into `SET LOCAL` as a literal (see `db-pg.ts`), and widening
 * would require escaping in the driver, where one mistake is an injection.
 *
 * Tenant ids come only from the JWT `tenant_id` claim and the `MIRABASE_TENANT` environment variable, both identifiers
 * already.
 */
const SAFE_TENANT = /^[A-Za-z0-9._:@-]{1,256}$/

export class UnsafeTenantError extends Error {
  override readonly name = "UnsafeTenantError"
  constructor(readonly tenant: string) {
    super(
      `tenant id ${JSON.stringify(tenant)} is outside the allowed set (A-Z a-z 0-9 . _ - : @, 1 to 256 characters). `
        + "it is written as a literal into SET LOCAL, so this check is the only guard",
    )
  }
}

/** Validates and returns the tenant name. Throws on an invalid value; never truncates or substitutes. */
export function assertSafeTenant(tenant: string): string {
  if (!SAFE_TENANT.test(tenant)) throw new UnsafeTenantError(tenant)
  return tenant
}

export function tenantScopeValue(scope: TenantScope): string {
  return scope.kind === "all" ? ALL_TENANTS : scope.tenant
}

/**
 * Maps a scope to one `SET LOCAL` statement. This is the only place that builds the literal.
 *
 * A literal is safe because `runInTenantScope` already restricts the value; it is validated again here as defense in
 * depth. A bound parameter would cost one more round trip per transaction (`SET` takes no parameters, so it would need
 * a separate `SELECT set_config(…, $1, true)`), while the literal shares one simple query with `BEGIN`.
 */
export function tenantScopeAssignment(scope: TenantScope | undefined): string {
  return `SET LOCAL ${TENANT_GUC} = '${gucLiteral(scope)}'`
}

/**
 * Session-level assignment. Only for dedicated connections (`createClientDb`: the migration command and the
 * one-connection-per-schema test setup), where no transaction-mode pooler sits in between. Never use it on a pooled
 * connection.
 */
export function tenantScopeSessionAssignment(scope: TenantScope | undefined): string {
  return `SET ${TENANT_GUC} = '${gucLiteral(scope)}'`
}

/**
 * Maps a scope to the setting literal. Without a scope it is the empty string rather than no statement: a session-level
 * value persists on a dedicated connection, and code that declared no scope would inherit the previous tenant. The
 * empty string matches no tenant, so access is denied.
 */
function gucLiteral(scope: TenantScope | undefined): string {
  if (scope === undefined) return ""
  const value = tenantScopeValue(scope)
  if (value !== ALL_TENANTS) assertSafeTenant(value)
  return value
}
