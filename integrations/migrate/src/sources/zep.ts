/**
 * Zep has no export file: you save what its list endpoints return (v3 responses, or v4 pages
 * `{ items, next_cursor, total_size }`). This reads those responses, alone or put together in one object, and
 * classifies each row on its own, so a list that mixes kinds is read correctly.
 *
 * - Messages of a thread become one conversation (`zep-<thread id>`), with their times.
 * - Graph edges (facts) that still hold become memories, with the edge name and the two node names; facts the source
 *   marked as no longer true are left out, or with `includeHistory` kept as dated text Entries.
 * - Text and JSON episodes become text Entries; message episodes repeat a thread and are left out.
 * - Users and threads pages build an owner map, so rows that carry only `user_uuid` land under the user's id.
 * - Nodes, observations and thread summaries are derived data and are counted, not imported.
 *
 * Graphiti (`flavour: "graphiti"`) is read by the same code from a dump of its graph (see the README for the
 * queries): every row's `group_id` is its owner, message episodes become one conversation per group ordered by
 * time, and text episodes become text Entries.
 */
import {
  compact,
  conversation,
  type Fields,
  finish,
  instant,
  isObject,
  keyOf,
  type PageCount,
  type Plan,
  type PlanItem,
  type PlanMessage,
  SkipLog,
  type Source,
  statement,
  strings,
  text,
  textItem,
} from "../plan.js";

const ROLES: Record<string, string | undefined> = { user: "user", human: "user", assistant: "assistant", ai: "assistant" };
const DROPPED_ROLES = new Set(["system", "tool", "function", "norole"]);

export interface ZepOwnerMap {
  /** User uuid to user id. */
  readonly users: ReadonlyMap<string, string>;
  /** Thread uuid or id to the thread's id and user. */
  readonly threads: ReadonlyMap<string, { readonly id?: string; readonly user?: string }>;
}

export interface ZepOptions {
  /** Stands in for a thread id the file does not carry (the file's name). */
  readonly name?: string | undefined;
  readonly flavour?: "zep" | "graphiti" | undefined;
  readonly owners?: ZepOwnerMap | undefined;
  /** Keep facts the source marked as no longer true, as dated text Entries. */
  readonly includeHistory?: boolean | undefined;
}

type Kind = "edge" | "message" | "episode" | "thread" | "user" | "derived" | "legacy_fact" | "unknown";

function kindOf(row: unknown): Kind {
  if (!isObject(row)) return "unknown";
  if (typeof row.fact === "string") return "edge";
  if (typeof row.content === "string") {
    if (typeof row.source === "string") return "episode";
    if (typeof row.role === "string" || typeof row.role_type === "string") return "message";
    return "legacy_fact";
  }
  if (typeof row.observation === "string") return "derived";
  if (typeof row.summary === "string" || Array.isArray(row.labels)) return "derived";
  if (Array.isArray(row.messages)) return "thread";
  if (typeof row.thread_id === "string") return "thread";
  if (typeof row.user_id === "string" && (row.email !== undefined || row.first_name !== undefined || row.last_name !== undefined || row.uuid !== undefined || row.metadata !== undefined)) return "user";
  return "unknown";
}

const isEdge = (row: unknown) => kindOf(row) === "edge";

const ENVELOPE_KEYS = ["items", "messages", "threads", "sessions", "users", "edges", "facts", "episodes", "nodes"];

/** A saved response (a page) rather than a row: several pages can be saved together as one JSON array. */
function isEnvelope(value: unknown): value is Fields {
  return isObject(value) && ENVELOPE_KEYS.some((name) => Array.isArray(value[name]));
}

/** Users and threads found in any of the files, so the others can name their owner. */
export function zepOwnerMap(roots: readonly unknown[]): ZepOwnerMap {
  const users = new Map<string, string>();
  const threads = new Map<string, { id?: string; user?: string }>();
  const visit = (row: unknown) => {
    if (!isObject(row)) return;
    const user = text(row.user_id);
    if (kindOf(row) === "user" && user !== undefined && text(row.uuid) !== undefined) users.set(row.uuid as string, user);
    if (kindOf(row) === "thread") {
      const id = text(row.thread_id) ?? text(row.session_id);
      for (const key of [text(row.uuid), text(row.thread_uuid), id]) {
        if (key === undefined) continue;
        // A page of messages names its thread without its user: it must not hide what a thread list said.
        const known = threads.get(key);
        threads.set(key, { ...known, ...(id === undefined ? {} : { id }), ...(user === undefined ? {} : { user }) });
      }
    }
  };
  const walk = (root: unknown): void => {
    if (Array.isArray(root)) {
      for (const row of root) (isEnvelope(row) ? walk(row) : visit(row));
      return;
    }
    if (!isObject(root)) return;
    visit(root);
    for (const name of ["items", "users", "threads", "sessions"]) if (Array.isArray(root[name])) for (const row of root[name] as unknown[]) visit(row);
  };
  for (const root of roots) walk(root);
  return { users, threads };
}

class Reader {
  readonly skipped = new SkipLog();
  readonly items: PlanItem[] = [];
  readonly notes: string[] = [];
  readonly pages: PageCount[] = [];
  readonly nodeNames = new Map<string, string>();
  private readonly source: Source;

  constructor(private readonly options: ZepOptions) {
    this.source = options.flavour === "graphiti" ? "graphiti" : "zep";
  }

  ownerOf(...holders: (Fields | undefined)[]): string | undefined {
    for (const holder of holders) {
      if (holder === undefined) continue;
      if (this.source === "graphiti") {
        const group = text(holder.group_id);
        if (group !== undefined) return group;
        continue;
      }
      const user = text(holder.user_id);
      if (user !== undefined) return user;
      const uuid = text(holder.user_uuid);
      if (uuid !== undefined) return this.options.owners?.users.get(uuid) ?? uuid;
      const thread = text(holder.thread_uuid) ?? text(holder.thread_id);
      const mapped = thread === undefined ? undefined : this.options.owners?.threads.get(thread)?.user;
      if (mapped !== undefined) return mapped;
    }
    for (const holder of holders) {
      const graph = holder === undefined ? undefined : (text(holder.graph_id) ?? text(holder.group_id));
      if (graph !== undefined) return `graph:${graph}`;
    }
    return undefined;
  }

  messagesOf(list: readonly unknown[]): PlanMessage[] {
    const messages: PlanMessage[] = [];
    for (const row of list) {
      if (!isObject(row)) {
        this.skipped.add("not_an_object");
        continue;
      }
      // v3 has the kind of speaker in `role_type` and a display name in `role`; v4 has the kind in `role`.
      const named = text(row.role_type) ?? text(row.role) ?? "";
      const lower = named.toLowerCase();
      const content = text(row.content);
      if (content === undefined) {
        this.skipped.add("empty");
        continue;
      }
      if (DROPPED_ROLES.has(lower)) {
        this.skipped.add(`message_role_${lower}`);
        continue;
      }
      const timestamp = instant(row.reference_time) ?? instant(row.created_at);
      const id = text(row.uuid) ?? text(row.id);
      messages.push({ role: ROLES[lower] ?? (named === "" ? "user" : named), content, ...(timestamp === undefined ? {} : { timestamp }), ...(id === undefined ? {} : { id }) });
    }
    return messages;
  }

  facts(list: readonly unknown[], owner: string | undefined): void {
    list.forEach((raw, index) => {
      const row = typeof raw === "string" ? { fact: raw } : raw;
      if (!isObject(row)) return this.skipped.add("not_an_object");
      const body = text(row.fact) ?? text(row.content);
      if (body === undefined) return this.skipped.add("empty");
      const id = text(row.uuid);
      const factOwner = this.ownerOf(row) ?? owner;
      const subject = text(row.source_name) ?? text(row.source_node_name) ?? this.nodeNames.get(text(row.source_node_uuid) ?? "");
      const object = text(row.target_name) ?? text(row.target_node_name) ?? this.nodeNames.get(text(row.target_node_uuid) ?? "");
      const meta = compact({
        source_kind: text(row.name),
        source_subject: subject,
        source_object: object,
        source_created_at: instant(row.created_at),
        source_episodes: strings(row.episode_uuids ?? row.episodes).slice(0, 8),
      });
      const ended = instant(row.invalid_at) ?? instant(row.expired_at);
      if (ended !== undefined || text(row.invalid_at) !== undefined || text(row.expired_at) !== undefined) {
        if (this.options.includeHistory !== true) return this.skipped.add("fact_no_longer_valid");
        const date = (ended ?? "").slice(0, 10);
        this.items.push(
          textItem(this.source, id === undefined ? undefined : `history\u0000${id}`, `Earlier fact (ended ${date === "" ? "unknown date" : date})`, body.trim(), {
            sourceId: id,
            owner: factOwner,
            occurredAt: instant(row.valid_at) ?? instant(row.created_at),
            meta: { ...meta, source_kind: "earlier_fact" },
          }),
        );
        return;
      }
      this.items.push(
        statement(this.source, id, body.trim(), {
          owner: factOwner,
          occurredAt: instant(row.valid_at) ?? instant(row.created_at),
          label: this.source === "graphiti" ? "Graphiti fact" : "Zep fact",
          meta,
          legacyId: `fact-${String(index)}`,
        }),
      );
    });
  }

  episodes(list: readonly Fields[], owner: string | undefined, edgesPresent: boolean): void {
    const chats = new Map<string, { owner: string | undefined; rows: Fields[] }>();
    list.forEach((row, index) => {
      const body = text(row.content);
      if (body === undefined) return this.skipped.add("empty");
      if (row.source === "message") {
        if (this.source !== "graphiti") return this.skipped.add("episode_of_a_thread_message");
        const group = text(row.group_id) ?? "default";
        const chat = chats.get(group) ?? { owner: this.ownerOf(row) ?? owner, rows: [] };
        chat.rows.push(row);
        chats.set(group, chat);
        return;
      }
      if (row.source === "fact_triple" && edgesPresent) return this.skipped.add("fact_triple");
      const id = text(row.uuid) ?? `episode-${String(index)}`;
      const occurredAt = instant(row.valid_at) ?? instant(row.reference_time) ?? instant(row.created_at);
      const described = text(row.source_description) ?? text(row.name);
      const label = this.source === "graphiti" ? "Graphiti episode" : "Zep episode";
      this.items.push(
        textItem(this.source, id, `${label}: ${described ?? Array.from(body.trim().split("\n", 1)[0] ?? "").slice(0, 80).join("")}`, body, {
          owner: this.ownerOf(row) ?? owner,
          occurredAt,
          meta: compact({ source_kind: text(row.source), source_created_at: instant(row.created_at) }),
          legacyKey: keyOf(this.source, "text", id, body),
        }),
      );
    });
    for (const [group, chat] of chats) {
      const ordered = [...chat.rows].sort((left, right) => (instant(left.valid_at) ?? instant(left.created_at) ?? "").localeCompare(instant(right.valid_at) ?? instant(right.created_at) ?? ""));
      const messages: PlanMessage[] = ordered.map((row) => {
        const content = row.content as string;
        const split = content.indexOf(": ");
        const head = split > 0 ? content.slice(0, split) : "";
        const usable = head !== "" && Array.from(head).length <= 128 && !/[\r\n]/u.test(head);
        const named = usable ? head : "user";
        const role = ROLES[named.toLowerCase()] ?? named;
        const timestamp = instant(row.valid_at) ?? instant(row.created_at);
        const id = text(row.uuid);
        return { role, content: usable ? content.slice(split + 2) : content, ...(timestamp === undefined ? {} : { timestamp }), ...(id === undefined ? {} : { id }) };
      });
      this.items.push(...conversation(this.source, `graphiti-${group}`, messages, { owner: chat.owner, title: `Graphiti group ${group}` }));
    }
  }

  thread(holder: Fields, list: readonly unknown[], fallbackId: string | undefined, owner: string | undefined, inBundle: boolean): void {
    const first = list.find((row): row is Fields => isObject(row) && (text(row.thread_uuid) !== undefined || text(row.thread_id) !== undefined));
    const uuid = text(holder.thread_uuid) ?? text(first?.thread_uuid);
    const mapped = uuid === undefined ? undefined : this.options.owners?.threads.get(uuid)?.id;
    const id =
      text(holder.thread_id) ?? text(holder.session_id) ?? text(holder.thread_uuid) ?? text(holder.uuid) ?? text(holder.id) ?? text(first?.thread_id) ?? mapped ?? uuid ?? fallbackId;
    const messages = this.messagesOf(list);
    if (messages.length === 0) {
      if (list.length === 0 || inBundle) this.skipped.add("empty_thread");
      return;
    }
    if (id === undefined) {
      throw new Error("A Zep thread in the file has no id: give it `thread_id` (or `session_id`, `thread_uuid`, `uuid`, `id`), or import the file on its own so its name is used.");
    }
    const total = typeof holder.total_count === "number" ? holder.total_count : typeof holder.total_size === "number" ? holder.total_size : undefined;
    if (total !== undefined) this.pages.push({ scope: `zep thread ${id}`, what: `messages of thread ${id}`, total, rows: list.length });
    this.items.push(...conversation(this.source, `zep-${id}`, messages, { owner: this.ownerOf(holder, first) ?? owner, title: `Zep thread ${id}` }));
  }

  /** A list whose rows may be of any kind. */
  list(holder: Fields, list: readonly unknown[], fallbackId: string | undefined, owner: string | undefined): void {
    for (const row of list) {
      if (isObject(row) && text(row.uuid) !== undefined && text(row.name) !== undefined && kindOf(row) === "derived") this.nodeNames.set(row.uuid as string, row.name as string);
    }
    const messages: unknown[] = [];
    const edges: unknown[] = [];
    const episodes: Fields[] = [];
    for (const row of list) {
      const kind = kindOf(row);
      if (kind === "message") messages.push(row);
      else if (kind === "edge") edges.push(row);
      else if (kind === "episode") episodes.push(row as Fields);
      else if (kind === "derived") this.skipped.add("zep_derived_summary");
      else if (kind === "user") this.skipped.add("zep_user_record");
      else if (kind === "thread") {
        const inner = (row as Fields).messages;
        if (Array.isArray(inner)) this.thread(row as Fields, inner, undefined, owner, true);
        else this.skipped.add("zep_thread_record");
      } else if (kind === "legacy_fact") edges.push(row);
      else this.skipped.add("unknown_row");
    }
    if (edges.length > 0) this.facts(edges, this.ownerOf(holder) ?? owner);
    if (episodes.length > 0) this.episodes(episodes, this.ownerOf(holder) ?? owner, edges.length > 0);
    if (messages.length > 0) this.thread(holder, messages, fallbackId, owner, false);
  }

  root(root: unknown): void {
    if (Array.isArray(root) && root.length > 0 && root.every(isEnvelope)) {
      for (const page of root) this.root(page);
      return;
    }
    if (Array.isArray(root)) {
      if (root.length > 0 && root.every((row) => kindOf(row) === "unknown")) throw new Error("Not a Zep list: expected messages, graph edges or episodes.");
      this.list({}, root, this.options.name, undefined);
      return;
    }
    if (!isObject(root)) throw new Error("Not a Zep response: expected a JSON object or array.");
    const owner = this.ownerOf(root);
    let read = false;
    if (Array.isArray(root.nodes)) {
      for (const node of root.nodes) if (isObject(node) && text(node.uuid) !== undefined && text(node.name) !== undefined) this.nodeNames.set(node.uuid as string, node.name as string);
    }
    for (const name of ["threads", "sessions"]) {
      const list = root[name];
      if (!Array.isArray(list)) continue;
      read = true;
      for (const holder of list) {
        if (!isObject(holder)) {
          this.skipped.add("not_an_object");
          continue;
        }
        const inner = Array.isArray(holder.messages) ? holder.messages : Array.isArray(holder.items) ? holder.items : undefined;
        if (inner === undefined) this.skipped.add("zep_thread_record");
        else this.thread(holder, inner, undefined, owner, true);
      }
    }
    if (Array.isArray(root.users)) {
      read = true;
      this.skipped.add("zep_user_record", root.users.length);
    }
    if (Array.isArray(root.messages)) {
      read = true;
      this.thread(root, root.messages, this.options.name, owner, false);
    }
    for (const name of ["edges", "facts", "relevant_facts"]) {
      const list = root[name];
      if (!Array.isArray(list)) continue;
      read = true;
      // The oldest responses list facts as plain strings.
      this.facts(
        list.filter((row) => {
          const keep = typeof row === "string" || isEdge(row) || kindOf(row) === "legacy_fact";
          if (!keep) this.skipped.add("unknown_row");
          return keep;
        }),
        owner,
      );
    }
    if (Array.isArray(root.episodes)) {
      read = true;
      const rows = root.episodes.filter((row): row is Fields => {
        if (!isObject(row)) this.skipped.add("not_an_object");
        return isObject(row);
      });
      this.episodes(rows, owner, Array.isArray(root.edges) && root.edges.length > 0);
    }
    if (Array.isArray(root.items)) {
      read = true;
      this.list(root, root.items, this.options.name, owner);
      const total = typeof root.total_size === "number" ? root.total_size : undefined;
      const isThread = root.items.some((row) => kindOf(row) === "message");
      if (total !== undefined && !isThread) this.pages.push({ scope: `zep list ${text(root.graph_id) ?? text(root.user_id) ?? "graph"}`, what: "rows", total, rows: root.items.length });
    }
    if (Array.isArray(root.nodes)) {
      read = true;
      this.skipped.add("zep_derived_summary", root.nodes.length);
    }
    if (typeof root.summary === "string" || isObject(root.summary)) {
      read = true;
      this.skipped.add("zep_derived_summary");
    }
    if (!read) {
      const kind = kindOf(root);
      if (kind === "derived" || kind === "user" || kind === "thread") {
        this.skipped.add(kind === "user" ? "zep_user_record" : kind === "thread" ? "zep_thread_record" : "zep_derived_summary");
        return;
      }
      throw new Error("Not a Zep response: expected `messages`, `items`, `threads`, `edges`, `facts` or `episodes`.");
    }
    if (typeof root.next_cursor === "string" && root.next_cursor !== "") {
      this.notes.push("The file is one page of a longer list (`next_cursor` is set): export the other pages too.");
    }
  }
}

export function planZep(root: unknown, options: ZepOptions = {}): Plan {
  const reader = new Reader(options);
  if (options.flavour === "graphiti" && Array.isArray(root)) {
    // A dump is rows of three kinds; the facts are read first, so fact-triple episodes know about them.
    for (const row of root) if (isObject(row) && text(row.uuid) !== undefined && text(row.name) !== undefined && kindOf(row) === "derived") reader.nodeNames.set(row.uuid as string, row.name as string);
  }
  reader.root(root);
  const plan = finish(options.flavour === "graphiti" ? "graphiti" : "zep", reader.items, reader.skipped, reader.notes);
  return reader.pages.length === 0 ? plan : { ...plan, pages: reader.pages };
}

export function planGraphiti(root: unknown, options: Omit<ZepOptions, "flavour"> = {}): Plan {
  return planZep(root, { ...options, flavour: "graphiti" });
}
