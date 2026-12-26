import { z } from "zod"

export const OUTSIDE_STORABLE_YEARS = "must be between the years 1 and 9999 in UTC"

export function inStorableYears(milliseconds: number): boolean {
  const year = new Date(milliseconds).getUTCFullYear()
  return year >= 1 && year <= 9999
}

/**
 * An RFC 3339 time with an offset, for values that are converted to UTC before they reach PostgreSQL. In UTC it must
 * lie in the years 1 to 9999: PostgreSQL does not parse what JavaScript writes for other years. `0001-01-01T00:00:00+08:00`,
 * the empty date of some clients, is year 0 in UTC.
 */
export const StorableInstantSchema = z.iso.datetime({ offset: true }).refine((value) => {
  const time = new Date(value).getTime()
  // Not a time at all: the format check has already reported it.
  return Number.isNaN(time) || inStorableYears(time)
}, OUTSIDE_STORABLE_YEARS)
