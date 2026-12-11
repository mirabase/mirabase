/**
 * How long change events are kept (`change-event-retention.ts` sweeps older ones; an expired cursor gets 410
 * `cursor_expired`). Its own leaf module because reads at a moment (`paths/as-of.ts`, `cloud-api/as-of/window.ts`) take
 * their history window from it: the window is this number, never a copy of it.
 */
export const CHANGE_EVENT_RETENTION_DAYS = 90
