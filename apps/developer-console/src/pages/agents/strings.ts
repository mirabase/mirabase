/**
 * The Agents page's own texts, in English, Chinese and Spanish: the list, its filters and the inspector. The panels'
 * texts are in `connect.strings.ts`; shared words (verbs, statuses, `Load more`, `Retry`) in the frame's table.
 */
import type { StringTables } from "../../i18n.ts"

const en = {
  "title": "Agents",
  "group.agents": "Agents",
  "group.keys": "API keys",
  "group.found": "Found on this computer",
  "newKey": "New API key",
  "connect": "Connect agent",
  "empty": "No agents or keys yet.",
} as const

export type AgentsKey = keyof typeof en

export const AGENTS_STRINGS: StringTables<AgentsKey> = {
  en,
  zh: {
    "title": "Agent",
    "group.agents": "Agent",
    "group.keys": "API Key",
    "group.found": "在这台电脑上找到",
    "newKey": "新建 API Key",
    "connect": "连接 Agent",
    "empty": "还没有 Agent 或 API Key。",
  },
  es: {
    "title": "Agentes",
    "group.agents": "Agentes",
    "group.keys": "Claves de API",
    "group.found": "Encontrados en este equipo",
    "newKey": "Nueva clave de API",
    "connect": "Conectar agente",
    "empty": "Aún no hay agentes ni claves.",
  },
}
