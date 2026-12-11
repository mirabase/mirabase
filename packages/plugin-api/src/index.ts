/**
 * The public interface of Mirabase plugins: what a plugin exports and what `register(api)` receives, the provider
 * ports, MCP tools, file parsers and processing hooks, the conformance kit and the checker behind
 * `mirabase-plugin check`. No dependency on the engine.
 */
export type {
  FileParserRegistration,
  McpToolRegistration,
  MirabasePlugin,
  MirabaseProviderPlugin,
  PluginRegistrationApi,
  PortRegistration,
  ProcessingHooksRegistration,
  ProviderCall,
  ProviderCallRecorder,
  ProviderContext,
  ProviderFactory,
  ProviderPort,
  ProviderRegistrationApi,
} from "./plugin.js"
export {
  BUILT_IN_PROVIDER_IDS,
  PROVIDER_ID_PATTERN,
  PROVIDER_PLUGINS_ENV,
  PROVIDER_PORTS,
  PROVIDER_SELECTION_ENV,
} from "./plugin.js"

export type {
  AnswerContext,
  AnswerDelta,
  AnswerHistoryTurn,
  AnswerModelProvider,
  AnswerOptions,
  AnswerResult,
  AsrProvider,
  ClassifyProvider,
  DistillProvider,
  EmbedKind,
  EmbeddingProvider,
  FilePayload,
  JsonChatResult,
  OcrProvider,
  PdfOcrSlice,
  RecognitionResult,
  RerankCandidate,
  RerankProvider,
  RerankResult,
  UntrustedPageContext,
  WebSearchPortProvider,
  WebSearchResult,
} from "./ports.js"

export type {
  McpToolBehavior,
  McpToolCapability,
  McpToolContext,
  McpToolError,
  McpToolForwardRequest,
  McpToolForwardResult,
  McpToolJsonSchema,
  McpToolPlugin,
  McpToolResult,
} from "./mcp-tool.js"
export {
  estimateMcpToolTokens,
  MCP_PLUGIN_TOOL_LIMITS,
  MCP_PLUGIN_TOOL_NAME_PATTERN,
  MCP_RESERVED_TOOL_PREFIXES,
  MCP_TOOL_CAPABILITIES,
  MCP_TOOL_FORWARD_HEADERS,
  mcpToolListing,
  mcpToolProblems,
} from "./mcp-tool.js"

export type {
  AfterRetrieveDecision,
  AfterRetrieveInput,
  BeforeIngestDecision,
  BeforeIngestInput,
  FileParser,
  FileParserOutput,
  HookContext,
  HookPoint,
  ProcessingHooks,
  RetrievedResult,
} from "./parser-hooks.js"
export {
  afterRetrieveDecisionProblem,
  beforeIngestDecisionProblem,
  DOCUMENT_MAX_CHARS,
  fileParserOutputProblems,
  fileParserProblems,
  HOOK_POINTS,
  HOOK_TIMEOUT_MS,
  PARSER_EXTENSION_PATTERN,
  PARSER_GENERIC_MEDIA_TYPES,
  PARSER_MEDIA_TYPE_PATTERN,
  PARSER_META_MAX_BYTES,
  processingHooksProblems,
} from "./parser-hooks.js"

export type {
  AfterRetrieveConformanceOptions,
  BeforeIngestConformanceOptions,
  ConformanceCheck,
  ConformancePort,
  ConformanceReport,
  EmbeddingConformanceOptions,
  FileParserConformanceOptions,
  RecognitionConformanceOptions,
  RerankConformanceOptions,
} from "./conformance.js"
export {
  checkAfterRetrieveHook,
  checkAnswerProvider,
  checkAsrProvider,
  checkBeforeIngestHook,
  checkEmbeddingProvider,
  checkFileParser,
  checkJsonChatProvider,
  checkOcrProvider,
  checkRerankProvider,
  checkWebSearchProvider,
  isAsrOutput,
  isOcrOutput,
} from "./conformance.js"

export type { PluginCheckOptions, PluginCheckReport } from "./check.js"
export { checkPlugin, formatPluginCheckReport, isPlugin, loadPluginModule } from "./check.js"
