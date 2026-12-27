/** The names of who sent a request, or changed something, in the words of the page. */
import { useCallback, useEffect, useMemo, useState } from "react"

import type { Api, Session } from "../../api.ts"
import { useI18n, useStrings } from "../../i18n.ts"
import { keptRead, keptWrite } from "../../kept.ts"
import type { RequestLog } from "../../observe/types.ts"
import { peopleOf } from "../../people.ts"
import type { AgentSource } from "../agents/contract.ts"
import { rowName } from "../agents/sources.ts"
import { whoOf, type Who } from "./activity-model.ts"
import { ACTIVITY_STRINGS } from "./strings.ts"

export type Words = {
  readonly icon: Who["icon"]
  /** `Claude Code`, `You`. */
  readonly name: string
  /** What stands after it: the person of an agent, or `Console`. */
  readonly after: string | undefined
  /** The person alone, for the export. */
  readonly person: string | undefined
  readonly who: Who
  /** The name is still being read: its place is kept, and no other name stands there first. */
  readonly pending: boolean
}

/** Names by principal, and whether they are still being read. */
export type People = { readonly names: ReadonlyMap<string, string>; readonly reading: boolean }

/** Names by principal. Read once, and only when something on the page needs the name of another person. */
export function usePeople(api: Api, self: string, needed: boolean): People {
  const s = useStrings(ACTIVITY_STRINGS)
  const you = s("you")
  const alone = useMemo(() => new Map([[self, you]]), [self, you])
  const [read, setRead] = useState<ReadonlyMap<string, string> | undefined>(() => keptRead(`people:${you}`))
  useEffect(() => {
    if (!needed) return
    let live = true
    void peopleOf(api, self, you).then(({ names }) => { keptWrite(`people:${you}`, names); if (live) setRead(names) })
    return () => { live = false }
  }, [api, self, you, needed])
  return useMemo(() => ({ names: read ?? alone, reading: needed && read === undefined }), [read, alone, needed])
}

const NONE: readonly AgentSource[] = []

/** `sources`: the rows of Agents, `undefined` while they are read. */
export function useWho(session: Pick<Session, "principal_id">, sources: readonly AgentSource[] | undefined, people: People): (log: RequestLog) => Words {
  const s = useStrings(ACTIVITY_STRINGS)
  const { language } = useI18n()
  return useCallback((log) => {
    const who = whoOf(log, sources ?? NONE, people.names)
    const person = who.personId === session.principal_id ? s("you") : who.person
    if (who.console) return { icon: who.icon, name: person ?? s("someone"), after: s("console"), person: person ?? who.personId, who, pending: person === undefined && people.reading }
    return { icon: who.icon, name: rowName({ name: who.name ?? "" }, language), after: person, person, who, pending: sources === undefined && log.key_id !== undefined }
  }, [session.principal_id, sources, people, s, language])
}
