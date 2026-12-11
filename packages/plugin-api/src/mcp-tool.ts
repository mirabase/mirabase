/**
 * MCP tools added by a plugin. A tool is listed on the deployment's `/mcp` next to the built-in `mira.*` tools. Its
 * `run` receives a `forward` function and nothing else: every effect is a request to the public `/v2` API, made with the
 * credentials of the caller of the tool. Authorization, key narrowing, rate limits, quotas and audit are therefore
 * those of the REST route, and a tool cannot read or change anything its caller could not reach with the same key.
 *
 * Plugin tools have their own token budget (`MCP_PLUGIN_TOOL_LIMITS`), are not part of the generated API description,
 * and are listed on the full tool list only (not on `/mcp/lean`).
 */

/**
 * Hints for clients (MCP `Tool.annotations`). They are not permissions and the engine does not enforce them: a tool
 * declared `readOnly` can still forward a write, which the caller's key then allows or refuses.
 */
export type McpToolBehavior = {
  /** Changes nothing that is stored. */
  readonly readOnly: boolean
  /** Erases or removes existing content. */
  readonly destructive: boolean
  /** Calling again with the same arguments creates nothing more. */
  readonly idempotent: boolean
  /** Fetches content from outside this deployment. */
  readonly openWorld: boolean
}

/** Capabilities a key can hold. A tool names the one a caller needs to see and call it. */
export const MCP_TOOL_CAPABILITIES = [
  "knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm",
] as const
export type McpToolCapability = (typeof MCP_TOOL_CAPABILITIES)[number]

/** Request headers a tool may set. Identity headers are the engine's and cannot be set. */
export const MCP_TOOL_FORWARD_HEADERS = ["if-match", "if-none-match", "prefer"] as const

export type McpToolForwardRequest = {
  readonly method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"
  /** A path of the public API, starting with `/v2/`, with its query string. No dot segments. */
  readonly path: string
  /** The request body as text. `JSON.stringify` a JSON body yourself. */
  readonly body?: string
  /** Media type of `body`; `application/json` when absent. */
  readonly contentType?: string
  readonly idempotencyKey?: string
  /** Only the names in `MCP_TOOL_FORWARD_HEADERS`; any other name makes `forward` throw. */
  readonly headers?: Readonly<Record<string, string>>
}

/** The error envelope of `/v2`. */
export type McpToolError = {
  readonly code: string
  readonly status: number
  readonly message: string
  readonly retryable: boolean
  readonly request_id?: string | undefined
  readonly field?: string | undefined
  readonly [extra: string]: unknown
}

export type McpToolForwardResult =
  /** `body` is the decoded JSON of a 2xx response; `{ accepted: true }` for 204. */
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly status: number; readonly error: McpToolError }

/** What `run` receives. There is no database handle, no engine object and no credential in it. */
export type McpToolContext = {
  /**
   * Sends one request to `/v2` as the caller of the tool. Never rejects for an HTTP error; see the result. One call of
   * a tool may forward `MCP_PLUGIN_TOOL_LIMITS.maxForwardsPerCall` requests.
   */
  forward(request: McpToolForwardRequest): Promise<McpToolForwardResult>
  /** Aborted when the caller's request ends. */
  readonly signal: AbortSignal
}

/**
 * What `run` returns: a JSON value for the model, or an error envelope. The result of `forward` can be returned as is.
 */
export type McpToolResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly error: McpToolError }

export type McpToolJsonSchema = { readonly type: "object"; readonly [keyword: string]: unknown }

export type McpToolPlugin = {
  /** Dot-separated lowercase name with a prefix of your own, such as `acme.orders.list`. `mira.` is reserved. */
  readonly name: string
  /** Short name shown to people. */
  readonly title: string
  /** What the tool does and when to call it, for the model. At most 300 characters. */
  readonly description: string
  readonly behavior: McpToolBehavior
  /** A caller without it does not see the tool and cannot call it. */
  readonly requiredCapability: McpToolCapability
  /** `write` when `run` changes anything stored; the tool is then absent on replicas that serve reads only. */
  readonly lane: "read" | "write"
  /** JSON Schema of the arguments; the root is an object. The engine validates arguments against it before `run`. */
  readonly inputSchema: McpToolJsonSchema
  /** JSON Schema of a successful `body`, for clients that validate structured results. Declare only stable keys. */
  readonly outputSchema?: {
    readonly type: "object"
    readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>
    readonly required: readonly string[]
  }
  run(context: McpToolContext, input: Readonly<Record<string, unknown>>): Promise<McpToolResult>
}

/** `namespace.tool` or deeper: lowercase letters, digits and `_`, separated by dots; at most 64 characters. */
export const MCP_PLUGIN_TOOL_NAME_PATTERN = /^(?=.{3,64}$)[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u

/** Name prefixes of the built-in tools. */
export const MCP_RESERVED_TOOL_PREFIXES = ["mira.", "mirabase."] as const

/**
 * Limits of plugin tools. Tool definitions are resent with every tool listing, so their size is paid on every
 * connection. The engine counts tokens exactly (cl100k) when it starts and refuses to start over the budget;
 * `estimateMcpToolTokens` approximates the count without the tokenizer.
 */
export const MCP_PLUGIN_TOOL_LIMITS = {
  maxTools: 16,
  maxTitleChars: 80,
  maxDescriptionChars: 300,
  /** One tool's listing: name, title, description, input schema, output schema and annotations. */
  maxTokensPerTool: 500,
  /** All plugin tools of a deployment together. */
  maxTokensTotal: 2_500,
  /** Requests one call of a tool may `forward`. The next one makes `forward` throw. */
  maxForwardsPerCall: 16,
} as const

type McpToolListed = Pick<McpToolPlugin, "name" | "title" | "description" | "inputSchema" | "outputSchema" | "behavior">

/**
 * The entry a tool gets in `tools/list`, at its largest: `outputSchema` is sent to clients of protocol 2025-06-18 and
 * later, so it counts toward the token budget whenever it is declared.
 */
export function mcpToolListing(tool: McpToolListed) {
  return {
    name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    annotations: {
      title: tool.title, readOnlyHint: tool.behavior.readOnly, destructiveHint: tool.behavior.destructive,
      idempotentHint: tool.behavior.idempotent, openWorldHint: tool.behavior.openWorld,
    },
  }
}

/** Approximate token count of a tool's listing: JSON characters divided by 3.2, measured on the built-in tools. */
export function estimateMcpToolTokens(tool: McpToolListed): number {
  return Math.ceil(JSON.stringify(mcpToolListing(tool)).length / 3.2)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Lists what is wrong with a tool definition; empty when it can be registered. The engine runs the same checks at
 * startup, then counts tokens exactly and compiles the input schema.
 */
export function mcpToolProblems(value: unknown): readonly string[] {
  if (!isRecord(value)) return ["a tool is an object { name, title, description, behavior, requiredCapability, lane, inputSchema, run }"]
  const problems: string[] = []
  const name = value["name"]
  if (typeof name !== "string" || !MCP_PLUGIN_TOOL_NAME_PATTERN.test(name)) {
    problems.push("name: use a dot-separated lowercase name with your own prefix, such as acme.orders.list (3 to 64 characters)")
  } else if (MCP_RESERVED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    problems.push(`name: the prefix of "${name}" is reserved for built-in tools`)
  }
  const title = value["title"]
  if (typeof title !== "string" || title.trim() === "" || title.length > MCP_PLUGIN_TOOL_LIMITS.maxTitleChars) {
    problems.push(`title: a non-empty string of at most ${String(MCP_PLUGIN_TOOL_LIMITS.maxTitleChars)} characters`)
  }
  const description = value["description"]
  if (typeof description !== "string" || description.trim() === "" || description.length > MCP_PLUGIN_TOOL_LIMITS.maxDescriptionChars) {
    problems.push(`description: a non-empty string of at most ${String(MCP_PLUGIN_TOOL_LIMITS.maxDescriptionChars)} characters`)
  }
  const behavior = value["behavior"]
  const hints = ["readOnly", "destructive", "idempotent", "openWorld"] as const
  if (!isRecord(behavior) || hints.some((hint) => typeof behavior[hint] !== "boolean")) {
    problems.push("behavior: { readOnly, destructive, idempotent, openWorld }, each true or false")
  } else if (behavior["readOnly"] === true && behavior["destructive"] === true) {
    problems.push("behavior: a read-only tool cannot be destructive")
  }
  const capability = value["requiredCapability"]
  if (typeof capability !== "string" || !(MCP_TOOL_CAPABILITIES as readonly string[]).includes(capability)) {
    problems.push(`requiredCapability: one of ${MCP_TOOL_CAPABILITIES.join(", ")}`)
  }
  const lane = value["lane"]
  if (lane !== "read" && lane !== "write") problems.push("lane: read or write")
  else if (lane === "read" && isRecord(behavior) && behavior["readOnly"] === false) {
    problems.push("lane: a tool that changes stored content (behavior.readOnly false) uses lane write")
  }
  const schema = value["inputSchema"]
  if (!isRecord(schema) || schema["type"] !== "object") problems.push("inputSchema: a JSON Schema whose root has type object")
  const output = value["outputSchema"]
  if (output !== undefined && (!isRecord(output) || output["type"] !== "object" || !isRecord(output["properties"]) || !Array.isArray(output["required"]))) {
    problems.push("outputSchema: { type: \"object\", properties, required }")
  }
  if (typeof value["run"] !== "function") problems.push("run: a function (context, input) that returns a promise")
  if (problems.length === 0) {
    const tokens = estimateMcpToolTokens(value as McpToolPlugin)
    if (tokens > MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool * 2) {
      problems.push(`size: the listing is about ${String(tokens)} tokens; one tool has ${String(MCP_PLUGIN_TOOL_LIMITS.maxTokensPerTool)}`)
    }
  }
  return problems
}
