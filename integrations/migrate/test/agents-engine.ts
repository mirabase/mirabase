/** A stand-in for Mirabase that keeps what it is sent, and answers as the engine does where the import relies on it. */
import type { Target } from "../src/run.js";

export interface HeldMemory {
  id: string;
  entry_id: string;
  text: string;
  kind: string;
  status: "confirmed" | "superseded" | "forgotten";
  created_at: string;
  supersedes?: string;
  metadata?: unknown;
}
export interface HeldFile {
  id: string;
  path: string;
  versions: { id: string; text: string }[];
  trashed: boolean;
  /** Who made it, and who wrote its latest version. */
  owner: "importer" | "person";
  by: "importer" | "person";
  options?: unknown;
}

export const apiError = (status: number, code?: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(`HTTP ${String(status)} ${code ?? ""}`.trim()), { status, ...(code === undefined ? {} : { code }), ...extra });

export function engine(clock: () => Date = () => new Date()) {
  const memories: HeldMemory[] = [];
  const files: HeldFile[] = [];
  const replies = new Map<string, unknown>();
  const calls: string[] = [];
  let serial = 0;
  let before: ((method: string, args: unknown[]) => void) | undefined;
  let after: ((method: string) => Promise<void> | undefined) | undefined;
  /** How the engine treats the importer's key: as a person's, or as an agent's in a Space of 0.12.0 with either write mode. */
  let key: "person" | "agent" | "proposing agent" = "person";
  const next = (prefix: string) => `${prefix}${String((serial += 1))}`;
  const memory = (id: string) => {
    const found = memories.find((one) => one.id === id);
    if (found === undefined || found.status === "forgotten") throw apiError(404, "not_found");
    return found;
  };
  const once = <T>(key: string | undefined, make: () => T): T => {
    if (key !== undefined && replies.has(key)) return replies.get(key) as T;
    const reply = structuredClone(make());
    if (key !== undefined) replies.set(key, reply);
    return reply;
  };
  const add = (text: string, kind: string, supersedes?: string): HeldMemory => {
    const made: HeldMemory = { id: next("mem_"), entry_id: next("ent_"), text: text.trim(), kind, status: "confirmed", created_at: clock().toISOString(), ...(supersedes === undefined ? {} : { supersedes }) };
    memories.push(made);
    return made;
  };
  const correct = (id: string, text: string): HeldMemory => {
    const old = memory(id);
    if (old.status === "superseded") throw apiError(409, "memory_superseded");
    old.status = "superseded";
    return add(text, old.kind, id);
  };
  const forget = (id: string) => {
    for (let at: HeldMemory | undefined = memory(id); at !== undefined; at = memories.find((one) => one.id === at?.supersedes)) at.status = "forgotten";
  };
  const call = <A extends unknown[], T>(method: string, body: (...args: A) => T) => async (...args: A): Promise<T> => {
    calls.push(method);
    before?.(method, args);
    const result = body(...args);
    await after?.(method);
    return result;
  };
  const fileOf = (id: string) => {
    const file = files.find((one) => one.id === id);
    if (file === undefined) throw apiError(404, "not_found");
    return file;
  };
  const latestOf = (file: HeldFile) => file.versions[file.versions.length - 1] as HeldFile["versions"][number];
  const at = (path: string) => files.find((one) => one.path === path && !one.trashed);
  /** Memories belong to the project: this agent can only propose a change of one. */
  const directly = <T>(idempotencyKey: string | undefined, change: () => T): T => {
    if (key === "proposing agent") throw apiError(403, "proposal_required");
    return once(idempotencyKey, change);
  };
  /** The checks before a change of a file, in the engine's order. */
  const allow = (file: HeldFile | undefined, { ifMatch, createOnly }: { ifMatch?: string; createOnly?: boolean } = {}, deleting = false) => {
    if (file !== undefined && key === "proposing agent" && file.owner !== "importer") throw apiError(403, "proposal_required");
    const latest = file === undefined ? undefined : latestOf(file).id;
    if ((createOnly === true && latest !== undefined) || (ifMatch !== undefined && ifMatch !== latest)) throw apiError(412, "precondition_failed");
    if (file !== undefined && key !== "person" && ifMatch === undefined && (!deleting || file.by !== "importer")) throw apiError(428, "precondition_required");
  };
  const entryOf = (file: HeldFile) => ({ id: file.id, file: file.trashed ? null : { path: file.path }, latest_version_id: file.versions[file.versions.length - 1]?.id, ...(file.trashed ? { trash: { deleted_at: "x" } } : {}) });
  const target: Target = {
    memories: {
      create: call("memories.create", (body, options) =>
        directly(options?.idempotencyKey, () => memories.find((one) => one.status === "confirmed" && one.text === body.text.trim() && one.kind === body.kind) ?? add(body.text, body.kind)),
      ),
      correct: call("memories.correct", (id, text, options) => directly(options?.idempotencyKey, () => correct(id, text))),
      get: call("memories.get", (id) => ({ ...memory(id) })),
      forget: call("memories.forget", (id) => directly(undefined, () => forget(id))),
      list: async function* ({ status = "confirmed" } = {}) {
        calls.push("memories.list");
        for (const one of [...memories].reverse()) if (one.status === status) yield { ...one };
      },
    },
    entries: {
      ingest: call("entries.ingest", () => {
        throw new Error("not used");
      }),
      update: call("entries.update", (id, body) => {
        const found = memories.find((one) => one.entry_id === id);
        if (found !== undefined) found.metadata = body.metadata_patch;
      }),
      get: call("entries.get", (id) => entryOf(fileOf(id))),
      delete: call("entries.delete", (id, options) => {
        allow(fileOf(id), options, true);
        fileOf(id).trashed = true;
      }),
    },
    conversations: {
      add: call("conversations.add", () => {
        throw new Error("not used");
      }),
    },
    files: {
      write: call("files.write", (path, text, options) =>
        once(options?.idempotencyKey, () => {
          let file = at(path);
          allow(file, options);
          const previous = file?.versions[file.versions.length - 1];
          if (file === undefined) {
            file = { id: next("ent_"), path, versions: [], trashed: false, owner: "importer", by: "importer" };
            files.push(file);
          }
          file.options = options;
          const same = previous?.text === text;
          if (!same) {
            file.versions.push({ id: next("ver_"), text });
            file.by = "importer";
          }
          return { entry: entryOf(file), version_id: file.versions[file.versions.length - 1]?.id, version_created: !same, ...(previous === undefined || same ? {} : { previous_version_id: previous.id }) };
        }),
      ),
      read: call("files.read", (path) => {
        const file = at(path);
        if (file === undefined) throw apiError(404, "not_found");
        return { bytes: new TextEncoder().encode(latestOf(file).text), stat: { entryId: file.id, versionId: latestOf(file).id } };
      }),
      revert: call("files.revert", (path, version, options) => {
        const file = at(path);
        allow(file, options);
        const old = file?.versions.find((one) => one.id === version);
        if (file === undefined || old === undefined) throw apiError(404, "not_found");
        file.versions.push({ id: next("ver_"), text: old.text });
        file.by = "importer";
        return entryOf(file);
      }),
    },
    space: () => target,
    spaceFor: async () => target,
  };
  return {
    target,
    memories,
    files,
    calls,
    /** What the person sees: the memories in effect. */
    current: () => memories.filter((one) => one.status === "confirmed").map((one) => one.text).sort(),
    currentFiles: () => files.filter((one) => !one.trashed).map((one) => one.versions[one.versions.length - 1]?.text ?? ""),
    byText: (text: string) => memories.find((one) => one.status === "confirmed" && one.text === text) as HeldMemory,
    /** What the person does in Mirabase themselves. */
    person: {
      add: (text: string, kind = "preference") => add(text, kind),
      correct,
      forget,
      /** Writes a file, a new one when nothing is at the path. */
      write: (path: string, text: string): HeldFile => {
        let file = at(path);
        if (file === undefined) {
          file = { id: next("ent_"), path, versions: [], trashed: false, owner: "person", by: "person" };
          files.push(file);
        }
        file.versions.push({ id: next("ver_"), text });
        file.by = "person";
        return file;
      },
    },
    /** From here on the importer uses this kind of key. */
    as: (kind: typeof key) => {
      key = kind;
    },
    fileAt: (path: string) => {
      const file = at(path);
      return file === undefined ? undefined : latestOf(file).text;
    },
    /** Called before each request: throw to refuse it. */
    refuse: (check: typeof before) => {
      before = check;
    },
    /** Called after each request was carried out: what it returns is waited for before the answer. */
    lose: (check: typeof after) => {
      after = check;
    },
  };
}
