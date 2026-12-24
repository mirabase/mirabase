// Which context was sent with which user message, so that every later request can carry the same bytes again.
//
// A model provider caches a request by its prefix: it is read back from the start up to the first difference. Context
// that changes with every question therefore has to stand behind everything that stays, and has to stay itself: each
// block belongs to the user message of its own turn, goes at the end of that message, and is put back there in every
// later request. Then each request is a complete prefix of the next one.
//
// This file has no imports: `integrations/scripts/sync-shared.mjs` copies it into the framework integrations. Edit it
// in `sdk/src/developer/`.

type Fields = Record<PropertyKey, unknown>;

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null;
}

/**
 * Short fingerprint of a text (cyrb53), so that long pasted text is not kept a second time. It is not a cryptographic
 * hash and need not be: the texts compared are those of one conversation.
 */
function fingerprint(text: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    high = Math.imul(high ^ unit, 2654435761);
    low = Math.imul(low ^ unit, 1597334677);
  }
  high = Math.imul(high ^ (high >>> 16), 2246822507) ^ Math.imul(low ^ (low >>> 13), 3266489909);
  low = Math.imul(low ^ (low >>> 16), 2246822507) ^ Math.imul(high ^ (high >>> 13), 3266489909);
  return `${String(text.length)}.${(low >>> 0).toString(36)}${(high >>> 0).toString(36)}`;
}

const TEXT_PARTS: ReadonlySet<unknown> = new Set(["text", "input_text", "output_text"]);

function lastOf<T>(list: readonly T[]): T | undefined {
  return list[list.length - 1];
}

function textsOf(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) =>
    isObject(part) && TEXT_PARTS.has(part.type) && typeof part.text === "string" ? [part.text] : [],
  );
}

/**
 * What a message says: its role, its texts and the ids of its tool calls. Not the whole object: between two requests
 * callers move `cache_control`, drop thinking blocks and leave out empty fields, and the message is still the same one.
 */
function messageFingerprint(message: unknown): string {
  if (!isObject(message)) return "";
  const texts = textsOf(message.content).map((text) => text.trim()).filter((text) => text !== "");
  const ids: unknown[] = [message.call_id, message.tool_call_id];
  if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls as unknown[]) if (isObject(call)) ids.push(call.id);
  if (Array.isArray(message.content)) {
    for (const part of message.content as unknown[]) if (isObject(part)) ids.push(part.id, part.tool_use_id, part.toolCallId);
  }
  const known = ids.filter((id) => typeof id === "string");
  return fingerprint(JSON.stringify([message.role ?? message.type ?? null, texts, known]));
}

/** The message that opens a user's turn. */
export interface Opening {
  /** Where it stands in the messages. */
  readonly index: number;
  /** Undefined when it has no text (an image only). */
  readonly userText: string | undefined;
  /** True when messages follow it (tool calls and results, the reply). */
  readonly continued: boolean;
  /**
   * Tells this turn from the others of its conversation: what it says and what the openings before it said. Its text
   * alone would not separate two turns that both say "ok", and its position would change when a caller drops old tool
   * messages.
   */
  readonly id: string;
  /** Fingerprint of its text alone. */
  readonly text: string;
  /** Fingerprint of the message right after it. */
  readonly after: string | undefined;
}

/** A user message made only of tool results answers the model's tool calls; it opens no turn. */
function opensTurn(message: unknown): boolean {
  if (!isObject(message) || message.role !== "user") return false;
  const content = message.content;
  return !(
    Array.isArray(content) && content.length > 0 && content.every((part: unknown) => isObject(part) && part.type === "tool_result")
  );
}

/** Every message that opens a turn, oldest first. The last one is the turn the request is about. */
export function openingsOf(messages: readonly unknown[]): Opening[] {
  const found: Opening[] = [];
  let id = "";
  messages.forEach((message, index) => {
    if (!opensTurn(message)) return;
    const said = textsOf((message as Fields).content).join("\n").trim();
    const text = fingerprint(said);
    id = fingerprint(`${id}\n${text}`);
    const continued = index < messages.length - 1;
    found.push({
      index,
      userText: said === "" ? undefined : said,
      continued,
      id,
      text,
      after: continued ? messageFingerprint(messages[index + 1]) : undefined,
    });
  });
  return found;
}

/**
 * A copy of `messages` with each block at the end of its message; the messages given are not touched. Text content gets
 * the block after an empty line, a list of parts gets one more text part. `asParts` turns text into two parts instead:
 * for an API that reads a text and a list with that one text as the same thing, so a caller that switches between the
 * two (to set a cache breakpoint) still sends the same prefix.
 */
export function withBlocks(messages: readonly unknown[], blocks: ReadonlyMap<number, string>, asParts = false): unknown[] {
  return messages.map((message, index) => {
    const block = blocks.get(index);
    if (block === undefined || !isObject(message)) return message;
    const content = message.content;
    if (typeof content === "string") {
      if (!asParts) return { ...message, content: `${content}\n\n${block}` };
      return { ...message, content: [{ type: "text", text: content }, { type: "text", text: block }] };
    }
    if (!Array.isArray(content)) return message;
    // The Responses API names its parts `input_text`, `input_image`, …
    const input = content.some((part: unknown) => isObject(part) && typeof part.type === "string" && part.type.startsWith("input_"));
    return { ...message, content: [...(content as unknown[]), { type: input ? "input_text" : "text", text: block }] };
  });
}

/** One turn as it was sent. `block` is undefined when it went out without context. */
export interface SentTurn {
  readonly turn: string;
  readonly text: string;
  /** Unknown until a message follows the opening one. */
  after: string | undefined;
  readonly block: string | undefined;
  readonly citations: readonly string[];
}

/** What tells one conversation from another. Two that differ in any of it share nothing. */
export interface ConversationIdentity {
  readonly session_id: string;
  /** The Space turns are stored in. */
  readonly space: string;
  /** The Spaces context is read from. */
  readonly spaces: readonly string[] | "all";
  readonly budget_tokens: number | null;
}

/**
 * The context sent in one conversation, as plain JSON. **It holds memory text** in clear, as the model was sent it: store
 * it as carefully as the conversation. Pass it back to `restoreContext` and treat the rest as opaque.
 */
export interface SavedContext extends ConversationIdentity {
  readonly format: "mirabase.context";
  readonly version: 1;
  /** Only the SDK that wrote the state can read its fingerprints. */
  readonly sdk: "typescript";
  readonly turns: readonly {
    readonly turn: string;
    readonly text: string;
    readonly after: string | null;
    /** The text that was sent, or null for a turn that went out without context. */
    readonly block: string | null;
    readonly citations: readonly string[];
  }[];
}

export interface ContextTurnsLimits {
  /** Conversations kept. */
  readonly conversations: number;
  /** Characters of context kept, over all conversations. */
  readonly characters: number;
}

const DEFAULT_LIMITS: ContextTurnsLimits = { conversations: 1000, characters: 16_000_000 };
/** What a turn counts besides its block, so that turns without one are bounded too. */
const TURN_COST = 200;
/** Entries of one turn that nothing has followed yet: a message sent again and again without an answer. */
const MAX_UNANSWERED = 4;

interface Conversation {
  /** By turn, oldest first. A turn has several entries when it was asked again or its reply was regenerated. */
  readonly turns: Map<string, SentTurn[]>;
  /** The turns that say the same, by the fingerprint of their text. */
  readonly sayings: Map<string, Set<string>>;
  characters: number;
}

const cost = (entry: SentTurn): number => TURN_COST + (entry.block?.length ?? 0);

/**
 * The context sent, by conversation. It is bounded, and what does not fit is dropped by whole conversation, the one
 * unused for longest first: dropping single turns would change the start of every request of a long conversation.
 */
export class ContextTurns {
  // Private, so that logging or serialising what holds this never shows memory text.
  readonly #conversations = new Map<string, Conversation>();
  readonly #limits: ContextTurnsLimits;
  #characters = 0;

  constructor(limits: ContextTurnsLimits = DEFAULT_LIMITS) {
    this.#limits = limits;
  }

  /**
   * What the turn a request is about was already sent with; undefined when it is a new turn, or not known here. The
   * earlier turns are matched first, while no newer turn that says the same makes them ambiguous.
   */
  current(key: string, openings: readonly Opening[]): SentTurn | undefined {
    const conversation = this.#conversations.get(key);
    if (conversation === undefined) return undefined;
    const found = lastOf(openings.map((opening) => this.#find(conversation, opening)));
    return lastOf(openings)?.continued === true ? found : undefined;
  }

  #find(conversation: Conversation, opening: Opening): SentTurn | undefined {
    const entries = conversation.turns.get(opening.id);
    if (entries === undefined) return undefined;
    // The newest one, so from the end.
    const newest = (after: string | undefined) => lastOf(entries.filter((entry) => entry.after === after));
    const same = newest(opening.after);
    if (same !== undefined || opening.after === undefined) return same;
    let entry = newest(undefined);
    // The message after it is not the one seen before. A caller may drop tool messages of old turns or edit a reply, and
    // the turn is still this one. But when another turn says the same, this may be that one: a history cut at the front
    // can begin with the third "yes". A block on the wrong message is worse than none.
    if (entry === undefined && conversation.sayings.get(opening.text)?.size === 1) entry = lastOf(entries);
    if (entry !== undefined) entry.after = opening.after;
    return entry;
  }

  /** Notes what a turn is sent with, also when that is nothing. */
  record(key: string, opening: Opening, block: string | undefined, citations: readonly string[]): SentTurn {
    const entry: SentTurn = { turn: opening.id, text: opening.text, after: opening.after, block, citations };
    const conversation = this.#touch(key);
    const unanswered = conversation.turns.get(entry.turn)?.filter((other) => other.after === undefined) ?? [];
    if (unanswered.length >= MAX_UNANSWERED) this.#remove(conversation, unanswered[0] as SentTurn);
    this.#add(conversation, entry);
    this.#bound(key, [entry]);
    return entry;
  }

  /** The reply to a turn is known: two conversations that open with the same words are told apart by it. */
  answered(entry: SentTurn, reply: unknown): void {
    entry.after ??= messageFingerprint(reply);
  }

  /** The blocks to put back, by the index of their message, and the citation ids in them. */
  blocks(key: string, openings: readonly Opening[]): { readonly blocks: ReadonlyMap<number, string>; readonly citations: string[] } {
    const blocks = new Map<number, string>();
    const citations = new Set<string>();
    if (!this.#conversations.has(key)) return { blocks, citations: [] };
    const conversation = this.#touch(key);
    for (const opening of openings) {
      const entry = this.#find(conversation, opening);
      if (entry?.block === undefined) continue;
      blocks.set(opening.index, entry.block);
      for (const id of entry.citations) citations.add(id);
    }
    return { blocks, citations: [...citations] };
  }

  save(key: string, identity: ConversationIdentity): SavedContext {
    const entries = [...(this.#conversations.get(key)?.turns.values() ?? [])].flat();
    return {
      format: "mirabase.context",
      version: 1,
      sdk: "typescript",
      session_id: identity.session_id,
      space: identity.space,
      spaces: identity.spaces === "all" ? "all" : [...identity.spaces],
      budget_tokens: identity.budget_tokens,
      turns: entries.map(({ turn, text, after, block, citations }) => ({
        turn,
        text,
        after: after ?? null,
        block: block ?? null,
        citations: [...citations],
      })),
    };
  }

  /**
   * Adds the turns of a saved state to a conversation. What this process knows already stays as it is, so restoring
   * before every request is safe. `refuse` makes the error for a state that cannot be used; nothing is changed then.
   */
  restore(key: string, identity: ConversationIdentity, saved: unknown, refuse: (code: string, message: string) => Error): void {
    const restored = readSaved(saved, identity, refuse);
    const live = [...(this.#conversations.get(key)?.turns.values() ?? [])].flat();
    const known = new Set(live.map((entry) => `${entry.turn}\n${entry.after ?? ""}`));
    const added = restored.filter((entry) => !known.has(`${entry.turn}\n${entry.after ?? ""}`));
    if (added.length === 0) return;
    this.#drop(key);
    const conversation = this.#touch(key);
    // Older than what is known here, so they go in front.
    for (const entry of [...added, ...live]) this.#add(conversation, entry);
    this.#bound(key, []);
  }

  /** The conversation, as the one used last. */
  #touch(key: string): Conversation {
    const conversation = this.#conversations.get(key) ?? { turns: new Map(), sayings: new Map(), characters: 0 };
    this.#conversations.delete(key);
    this.#conversations.set(key, conversation);
    return conversation;
  }

  #add(conversation: Conversation, entry: SentTurn): void {
    const entries = conversation.turns.get(entry.turn);
    if (entries === undefined) conversation.turns.set(entry.turn, [entry]);
    else entries.push(entry);
    const saying = conversation.sayings.get(entry.text);
    if (saying === undefined) conversation.sayings.set(entry.text, new Set([entry.turn]));
    else saying.add(entry.turn);
    conversation.characters += cost(entry);
    this.#characters += cost(entry);
  }

  /** Only for an entry whose turn has others: the turn itself stays known. */
  #remove(conversation: Conversation, entry: SentTurn): void {
    const entries = conversation.turns.get(entry.turn);
    const at = entries?.indexOf(entry) ?? -1;
    if (entries === undefined || at < 0) return;
    entries.splice(at, 1);
    conversation.characters -= cost(entry);
    this.#characters -= cost(entry);
  }

  #drop(key: string): void {
    this.#characters -= this.#conversations.get(key)?.characters ?? 0;
    this.#conversations.delete(key);
  }

  /** `keep`: what a conversation that is too large on its own starts again with. */
  #bound(current: string, keep: readonly SentTurn[]): void {
    const over = () => this.#conversations.size > this.#limits.conversations || this.#characters > this.#limits.characters;
    for (const key of this.#conversations.keys()) {
      if (!over()) return;
      this.#drop(key);
      if (key === current) for (const entry of keep) this.#add(this.#touch(key), entry);
      // The current conversation is the last one, so nothing is left to drop after it.
      if (key === current) return;
    }
  }
}

const BLOCK = /^<mirabase_context>\n[^<\uFF1C\uFE64]*\n<\/mirabase_context>$/u;

function readSaved(value: unknown, identity: ConversationIdentity, refuse: (code: string, message: string) => Error): SentTurn[] {
  const invalid = (what: string) => refuse("invalid_saved_context", `This is not a state saveContext() returned: ${what}.`);
  if (!isObject(value) || value.format !== "mirabase.context") throw invalid('format is not "mirabase.context"');
  if (typeof value.version !== "number" || typeof value.sdk !== "string") throw invalid("version or sdk is missing");
  if (value.version !== 1 || value.sdk !== "typescript") {
    throw refuse(
      "unsupported_saved_context",
      `This state was written by version ${String(value.version)} of the ${value.sdk} SDK's format; this SDK reads version 1 of its own.`,
    );
  }
  const { session_id: session, space, spaces, budget_tokens: budget, turns } = value;
  if (typeof session !== "string") throw invalid("session_id is not a string");
  if (typeof space !== "string") throw invalid("space is not a string");
  if (spaces !== "all" && !isStrings(spaces)) throw invalid('spaces is neither a list of ids nor "all"');
  if (budget !== null && typeof budget !== "number") throw invalid("budget_tokens is neither a number nor null");
  if (!Array.isArray(turns)) throw invalid("turns is not a list");
  const read = (turns as unknown[]).map((entry, index): SentTurn => {
    const at = `turns[${String(index)}]`;
    if (!isObject(entry)) throw invalid(`${at} is not an object`);
    const { turn, text, after, block, citations } = entry;
    if (typeof turn !== "string" || typeof text !== "string") throw invalid(`${at}.turn or ${at}.text is not a string`);
    if (after !== null && typeof after !== "string") throw invalid(`${at}.after is neither a string nor null`);
    // Checked, not only typed: the block goes into a request, and nothing in it may close its tag.
    if (block !== null && (typeof block !== "string" || !BLOCK.test(block))) throw invalid(`${at}.block is not one <mirabase_context> block`);
    if (!isStrings(citations)) throw invalid(`${at}.citations is not a list of strings`);
    return { turn, text, after: after ?? undefined, block: block ?? undefined, citations: [...citations] };
  });
  const differs = (["session_id", "space", "spaces", "budget_tokens"] as const).filter(
    (name) => JSON.stringify(value[name]) !== JSON.stringify(identity[name]),
  );
  if (differs.length > 0) {
    throw refuse(
      "saved_context_mismatch",
      `This state belongs to another conversation: ${differs.join(", ")} differs. Restore it with the options its model calls take.`,
    );
  }
  return read;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
