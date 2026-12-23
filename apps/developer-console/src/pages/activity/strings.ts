/**
 * The Activity page's own texts, in English, Chinese and Spanish. Shared words (verbs, `Load more`, `Retry`) come from
 * the frame's table; error codes and their help from `observe/strings.ts`.
 */
import type { StringTables } from "../../i18n.ts"

const en = {
  "title": "Activity",
  "empty": "No requests in this range.",
  "denied": "An Owner or Admin can see requests.",
} as const

export type ActivityKey = keyof typeof en

export const ACTIVITY_STRINGS: StringTables<ActivityKey> = {
  en,
  zh: {
    "title": "活动",
    "empty": "此时间范围内没有请求。",
    "denied": "所有者或管理员可以查看请求。",
  },
  es: {
    "title": "Actividad",
    "empty": "No hay solicitudes en este intervalo.",
    "denied": "Un propietario o administrador puede ver las solicitudes.",
  },
}
