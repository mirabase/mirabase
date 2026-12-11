import { failUnstartedTreeJobsOfCredentials } from "../../tree-jobs/store.js"
import { disableWebhooksOfCredentials } from "../../webhooks/store.js"
import { auditGovernance, type GovernanceTx } from "./tx.js"

/**
 * The background work bound to revoked credentials stops in the transaction that revokes them, instead of at its next
 * run: webhooks of these principals or keys are disabled (`credential_revoked`, audited `webhook.update`), and their
 * tree jobs that never started fail (audited `tree_job.cancel`). Pass principals that lost every credential and keys
 * that were revoked.
 */
export async function stopWorkOfCredentials(
  g: GovernanceTx, credentials: { readonly principals: readonly string[]; readonly keys: readonly string[] },
): Promise<{ readonly webhooks: number; readonly jobs: number }> {
  const { principals, keys } = credentials
  if (principals.length === 0 && keys.length === 0) return { webhooks: 0, jobs: 0 }
  const hooks = await disableWebhooksOfCredentials(g.tx, g.tenant, principals, keys)
  for (const hook of hooks) await auditGovernance(g, "webhook.update", "webhook", hook.id, hook.space_id)
  const jobs = await failUnstartedTreeJobsOfCredentials(g.tx, g.tenant, principals, keys)
  for (const job of jobs) await auditGovernance(g, "tree_job.cancel", "job", job.id, job.space_id)
  return { webhooks: hooks.length, jobs: jobs.length }
}
