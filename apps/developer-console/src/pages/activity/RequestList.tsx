/** The requests of the range, newest first, with the filter bar above them. */
import type { PageProps } from "../../x/types.ts"
import type { ActivityFilters } from "./address.ts"

export type RequestListProps = PageProps & {
  readonly filters: ActivityFilters
  /** Id of the request open in the inspector. */
  readonly openId: string | undefined
}

export function RequestList(_: RequestListProps) {
  return null
}
