/**
 * Failures of the main chain when a service or the worker gave up and nothing was decided about the content. The code
 * is stored as the prefix of `versions.error`. A version that failed with one of them keeps its row in the fresh-text
 * buffer and stays findable by words (`fresh-text/buffer.ts`), and `jobs/processing-retry.ts` starts it again by
 * itself. Any other failure would end the same way again and waits for a person.
 *
 * - `processing_interrupted`: before the text was read (`parse`), the worker died, or a service or the database did not
 *   answer.
 * - `embedding_unavailable`: the embedding service did not answer, was over its rate limit, refused this deployment's
 *   key or model, or returned vectors of the wrong shape.
 * - `indexing_interrupted`: the worker died while indexing (out of memory, for one), or the database, the vector index
 *   or the object store did not answer.
 */
export const INTERRUPTED_FAILURE_CODES = ["processing_interrupted", "embedding_unavailable", "indexing_interrupted"] as const
export type InterruptedFailureCode = (typeof INTERRUPTED_FAILURE_CODES)[number]
