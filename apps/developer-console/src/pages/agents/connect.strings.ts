/**
 * The texts of the panels "Connect agent" and "New API key", in English, Chinese and Spanish. The steps of each client
 * are in `connect-clients.ts`.
 */
import type { StringTables } from "../../i18n.ts"

const en = {
  "title": "Connect agent",
  "newKey.title": "New API key",
  "waiting": "Waiting for the first request …",
  "connected": "Connected. First request {time}.",
} as const

export type ConnectKey = keyof typeof en

export const CONNECT_STRINGS: StringTables<ConnectKey> = {
  en,
  zh: {
    "title": "连接 Agent",
    "newKey.title": "新建 API Key",
    "waiting": "正在等待第一次请求…",
    "connected": "已连接。第一次请求：{time}。",
  },
  es: {
    "title": "Conectar agente",
    "newKey.title": "Nueva clave de API",
    "waiting": "Esperando la primera solicitud…",
    "connected": "Conectado. Primera solicitud: {time}.",
  },
}
