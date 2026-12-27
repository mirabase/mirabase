/**
 * A stand-in for Mirabase that keeps what it is sent, for testing a client that recalls at the start of a session and
 * saves the conversation as it goes, such as a plugin for a coding agent. `fake.ts` scripts single answers; this one
 * has the memory and the faults a client meets in use: a slow service, a refused key, an answer lost on the way, two
 * saves at the same time. The list of cases to test with it is in `README.md`, next to this file.
 *
 * Which saves become an Entry of their own, and the errors, are those of the engine (`memory-service.test.ts` in
 * `../js/openai-agents/test` runs the same requests against both). Text is redacted and rendered by the engine's own
 * code. It listens on 127.0.0.1 and calls nothing.
 */
import { type FakeDeveloperServer, type RecordedRequest, type Scripted, apiError } from "../../sdk/test-support/fake-developer-server.js";
import { type IngestedConversation, serviceStores } from "./conversation.js";
import { contextPack, FakeDeveloperServer as Server, hit, json, SPACE } from "./fake.js";

export interface SavedConversation {
  readonly entryId: string;
  readonly sessionId: string;
  /** The messages as they arrived, before the service redacted anything. */
  readonly messages: IngestedConversation["messages"];
  /** The text the service keeps. */
  readonly text: string;
}

const CONTEXT_FIELDS = ["task", "space_ids", "purpose", "weights", "tier", "budget_tokens", "have_memory_etag", "filter", "render", "detail", "profile", "rerank", "min_score", "max_per_entry", "reference_time", "timezone", "as_of", "explain"];
const CONVERSATION_FIELDS = ["kind", "session_id", "messages", "title", "metadata", "memory_exclude", "redact_secrets", "memory_instructions", "memory_output_language"];

export class MemoryService {
  readonly apiKey = "mb_test_key";
  /** One Entry for each batch the service kept as new, in the order they arrived. */
  readonly saved: SavedConversation[] = [];
  /** The most saves that were waiting for an answer at the same time. One that the client gave up no longer waits. */
  savesAtOnce = 0;
  private waiting = 0;
  private refusal: 401 | 403 | undefined;
  private answersToLose = 0;
  private gate: () => Promise<void> = () => Promise.resolve();
  private readonly remembered: string[] = [];
  private readonly receipts = new Map<string, { input: string; receipt: object }>();
  private readonly entries = new Map<string, object>();

  private constructor(
    private readonly server: FakeDeveloperServer,
    /** The Space the client saves to: an id, or `ext:` and an external id. */
    readonly space: string,
  ) {}

  static async start(space = "ext:acme-web"): Promise<MemoryService> {
    const server = new Server().withDefaultSpace(SPACE);
    const service = new MemoryService(server, space);
    server.route("POST", "/v2/retrieval/context", (request) => service.recall(request));
    for (const ref of [space, encodeURIComponent(space), SPACE, "default"]) server.route("POST", `/v2/spaces/${ref}/ingest`, (request, closed) => service.save(request, closed));
    await server.start();
    return service;
  }

  get url(): string {
    return this.server.url;
  }

  /** Every request, also those refused or never answered. */
  get requests(): readonly RecordedRequest[] {
    return this.server.requests;
  }

  get recalls(): RecordedRequest[] {
    return this.server.to("POST", "/v2/retrieval/context");
  }

  get saves(): RecordedRequest[] {
    return this.server.requests.filter((request) => request.path.endsWith("/ingest"));
  }

  /** Something the Space already knows; a recall returns it, along with what was saved. */
  remember(text: string): void {
    this.remembered.push(text);
  }

  /** Answers every later request after `ms`. What a save sent is kept when it arrives, as in the real service. */
  slow(ms: number): void {
    this.gate = () => new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Answers no later request until the returned function is called. */
  hold(): () => void {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gate = () => released;
    return () => {
      this.gate = () => Promise.resolve();
      release();
    };
  }

  /** Refuses every later request: 401 for a revoked or mistyped key, 403 for a key without the capability. */
  refuse(status: 401 | 403): void {
    this.refusal = status;
  }

  accept(): void {
    this.refusal = undefined;
  }

  /** Keeps what the next save sends and cuts the connection, so the client cannot know that it was kept. */
  loseNextAnswer(): void {
    this.answersToLose += 1;
  }

  stop(): Promise<void> {
    return this.server.stop();
  }

  private refused(request: RecordedRequest, capability: string): Scripted | undefined {
    if (this.refusal === 401 || request.headers.authorization !== `Bearer ${this.apiKey}`) return apiError(401, "unauthorized", { action: "check_api_key" });
    if (this.refusal === 403) return apiError(403, "forbidden", { action: "check_permissions", required_capability: capability });
    return undefined;
  }

  private async recall(request: RecordedRequest): Promise<Scripted> {
    await this.gate();
    const refused = this.refused(request, "knowledge:read");
    if (refused !== undefined) return refused;
    const body = json(request);
    const invalid = unknownField(body, CONTEXT_FIELDS) ?? (typeof body["task"] === "string" && body["task"] !== "" ? undefined : "task");
    if (invalid !== undefined) return invalidField(invalid);
    return { json: contextPack([...this.remembered, ...this.saved.map((item) => item.text)].map((text, index) => hit(index + 1, text))) };
  }

  private async save(request: RecordedRequest, closed: Promise<void>): Promise<Scripted> {
    this.waiting += 1;
    this.savesAtOnce = Math.max(this.savesAtOnce, this.waiting);
    void closed.then(() => (this.waiting -= 1));
    const reply = this.keep(request);
    await this.gate();
    if (reply.status === 202 && this.answersToLose > 0) {
      this.answersToLose -= 1;
      return { drop: true };
    }
    return reply;
  }

  private keep(request: RecordedRequest): Scripted {
    const refused = this.refused(request, "knowledge:write");
    if (refused !== undefined) return refused;
    const body = json(request) as unknown as IngestedConversation & { kind?: string };
    const hasText = Array.isArray(body.messages) && body.messages.some((message) => typeof message.content === "string" && message.content.trim() !== "");
    const invalid =
      unknownField(body, CONVERSATION_FIELDS) ??
      (body.kind === "conversation" ? undefined : "kind") ??
      (typeof body.session_id === "string" && body.session_id.trim() !== "" ? undefined : "session_id") ??
      (hasText ? undefined : "messages");
    if (invalid !== undefined) return invalidField(invalid);

    // One `Idempotency-Key` stands for one body: the same again gets the first answer, another body is refused.
    const key = request.headers["idempotency-key"] as string | undefined;
    const input = request.body.toString("utf8");
    const before = key === undefined ? undefined : this.receipts.get(key);
    if (before !== undefined) return before.input === input ? { status: 202, json: before.receipt } : apiError(409, "conflict", { field: "Idempotency-Key", action: "use_new_idempotency_key" });

    // The same text in the same session is the Entry that is there; a batch that starts or ends elsewhere is a new one.
    const { stored, redacted } = serviceStores(body);
    const identity = JSON.stringify([body.session_id.trim(), stored]);
    const known = this.entries.get(identity);
    const number = this.saved.length + 1;
    const receipt = known ?? {
      entry_id: `ent_${number}`,
      version_id: `ver_${number}`,
      job_id: `job_${number}`,
      knowledge: { state: "searchable" },
      ...(redacted > 0 ? { secrets_redacted: redacted } : {}),
    };
    if (known === undefined) {
      this.entries.set(identity, receipt);
      this.saved.push({ entryId: `ent_${number}`, sessionId: body.session_id.trim(), messages: body.messages, text: stored });
    }
    if (key !== undefined) this.receipts.set(key, { input, receipt });
    return { status: 202, json: known === undefined ? receipt : { ...receipt, deduplicated: true } };
  }
}

const unknownField = (body: object, known: readonly string[]): string | undefined => Object.keys(body).find((field) => !known.includes(field));

const invalidField = (field: string): Scripted => apiError(422, "validation_error", { field, action: "fix_request" });
