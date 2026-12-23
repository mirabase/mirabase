/**
 * The Context page's own texts, in English, Chinese and Spanish. Shared words (`Retry`, `Copy`) come from the frame's
 * table; the names of sources, rules and stop reasons from `layers/strings.ts`.
 */
import type { StringTables } from "../../i18n.ts"

const en = {
  "title": "Context",
  "empty": "Ask a question to see what an agent would receive.",
  "stored.question": "The question is not stored. Enter it to run again.",
} as const

export type ContextKey = keyof typeof en

export const CONTEXT_STRINGS: StringTables<ContextKey> = {
  en,
  zh: {
    "title": "上下文",
    "empty": "输入一个问题，查看 Agent 会收到什么。",
    "stored.question": "问题没有保存。重新输入后可再次运行。",
  },
  es: {
    "title": "Contexto",
    "empty": "Haz una pregunta para ver qué recibiría un agente.",
    "stored.question": "La pregunta no se guarda. Escríbela para ejecutarla de nuevo.",
  },
}
