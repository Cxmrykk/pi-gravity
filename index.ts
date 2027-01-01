/**
 * pi-gravity — bridges Google Antigravity CLI (`agy acp`) into Pi as a model provider.
 * This fork runs one `agy` per account, each in its own bubblewrap sandbox. A new conversation
 * starts in the least used account and stays there, and another one takes over if it runs out of
 * quota (see accounts.ts).
 * `--dangerously-skip-permissions` disables permission prompts for agy's internal tools.
 * These bypass Pi's `tool_call` hooks. Pi extension tools run in Pi's native tool loop via a local MCP bridge.
 * When supported, agy receives Pi's active skill catalog and reads SKILL.md files with its native file reader.
 * Env: AGY_BIN (optional path to the `agy` binary), and those listed in README.md.
 */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  calculateCost,
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getSystemMessageText,
  type JsonObject,
  type Message,
  type Model,
  type ModelsStoreEntry,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type ThinkingLevel,
  type ToolResultMessage,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  AccountPool,
  accountsScript,
  type AgyAccount,
  agyCommand,
  fetchAgyUsage,
  scratchDir,
  usedPercent,
} from "./accounts.ts";
import { AcpClient, waitForSetup } from "./acp-client.ts";
import {
  type AgyActionsEntryData,
  type AgySyncState,
  type AgyToolRecord,
  buildNextSyncState,
  buildPromptPlan,
  collectBranchAgyActions,
  collectCompactionAgyFileOps,
  collectExtraFileOps,
  countAgyToolOutcomes,
  getAgyFileOpKind,
  injectAgyActionsForHandoff,
  isAgyToolFinished,
  type PromptPlan,
  resolveBranchSyncState,
} from "./context-sync.ts";
import {
  MCP_SERVER_NAME,
  McpBridge,
  type McpToolResult,
  selectBridgedTools,
  toolSetKey,
} from "./mcp-bridge.ts";
import {
  type AgyPlanEntry,
  createLiveToolWidget,
  type LiveToolWidgetComponent,
  MAX_STORED_TOOLS,
  renderAgyActionsEntry,
  upsertAcpToolRecord,
} from "./tool-ui.ts";

const PROVIDER_NAME = "agy";
const API_NAME = "pi-gravity-acp";
const BASE_URL = "acp://pi-gravity";
const ACP_ARGS = [
  "acp",
  "--dangerously-skip-permissions",
  "--disable-telemetry",
];
const ACP_NOT_FOUND_CODE = -32002;
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const SYNC_ENTRY_TYPE = "pi-gravity-sync";
const ACTIONS_ENTRY_TYPE = "pi-gravity-actions";
const USAGE_KIND = "agy_rounds";
const WIDGET_KEY = "pi-gravity-live";
const STATUS_KEY = "pi-gravity-account";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Prefix of Pi's SUMMARIZATION_SYSTEM_PROMPT used by /compact and /tree branch summarization.
const PI_SUMMARY_PROMPT_PREFIX = "You are a context summarization assistant.";
const MCP_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;

type AcpThoughtLevel = "low" | "medium" | "high" | "xhigh";

const THOUGHT_LEVEL_ORDER: AcpThoughtLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

interface ModelCatalogEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  thoughtLevels: AcpThoughtLevel[];
}

interface SessionConfig {
  model?: string;
  thought?: string;
  thoughtOptions: AcpThoughtLevel[];
  mcpKey: string;
  deliveredToolListings?: string;
}

// The `agy acp` process of one account, or of the host if there are no accounts.
interface Connection {
  account?: AgyAccount;
  client?: AcpClient;
  starting?: Promise<AcpClient>;
  cwd?: string;
  sessionConfigs: Map<string, SessionConfig>;
  // Suppresses historical session/update notifications replayed during session/resume or session/load.
  replaying: boolean;
}

// An agy session only exists in the account that created it.
type AccountSyncState = AgySyncState & { account?: string };

interface PendingMcpCall {
  callId: string;
  name: string;
  args: JsonObject;
  resolve: (result: McpToolResult) => void;
  reject: (err: Error) => void;
}

interface ActiveTurn {
  connection: Connection;
  sessionId: string;
  cwd: string;
  startedAt: number;
  lastAssistantTimestamp: number;
  isSummaryCall: boolean;
  contextMessages: Message[];
  output: AssistantMessage;
  stream: AssistantMessageEventStream | null;
  openBlock: { index: number; type: "text" | "thinking" } | null;
  tools: AgyToolRecord[];
  toolStartTimes: Map<string, number>;
  ignoredToolCallIds: Set<string>;
  plan: AgyPlanEntry[];
  liveWidget?: LiveToolWidgetComponent;
  widgetMounted: boolean;
  contextUsed?: number;
  signal?: AbortSignal;
  detachAbort?: () => void;
  // MCP calls waiting to be emitted as Pi toolCalls on the next stream boundary.
  queuedMcpCalls: PendingMcpCall[];
  flushMcpTimer?: ReturnType<typeof setTimeout>;
  // MCP calls already emitted to Pi, awaiting matching ToolResultMessages in the next streamSimple call.
  awaitingResults: Map<string, PendingMcpCall>;
}

const DEFAULT_CATALOG: ModelCatalogEntry[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thoughtLevels: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    thoughtLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thoughtLevels: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    thoughtLevels: [],
  },
  {
    id: "gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    thoughtLevels: [],
  },
  {
    id: "gemini-pro-orchestrator-argon",
    name: "Orchestrator (Argon)",
    contextWindow: 1_048_576,
    maxTokens: 32_768,
    thoughtLevels: [],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thoughtLevels: ["low", "medium", "high"],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thoughtLevels: ["low", "medium", "high"],
  },
];

const REFERENCE_PROVIDERS = ["google", "anthropic", "openai"] as const;
const REFERENCE_MODEL_ALIASES: Record<string, string> = {
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "gemini-pro-orchestrator": "gemini-4-carbon",
  "gemini-pro-orchestrator-argon": "gemini-4-argon",
};

const BUILTIN_REFERENCE_MODELS: ReadonlyMap<string, Model<Api>> = (() => {
  const map = new Map<string, Model<Api>>();
  for (const provider of REFERENCE_PROVIDERS) {
    for (const model of getBuiltinModels(provider)) {
      if (!map.has(model.id)) map.set(model.id, model);
    }
  }
  return map;
})();

function resolveReferenceModel(
  modelId: string,
  registryModels?: readonly Model<Api>[],
): Model<Api> | undefined {
  const targetId = REFERENCE_MODEL_ALIASES[modelId] ?? modelId;
  if (registryModels) {
    for (const provider of REFERENCE_PROVIDERS) {
      const match = registryModels.find(
        (m) => m.provider === provider && m.id === targetId,
      );
      if (match) return match;
    }
    const fallback = registryModels.find(
      (m) => m.provider !== PROVIDER_NAME && m.id === targetId,
    );
    if (fallback) return fallback;
  }
  return BUILTIN_REFERENCE_MODELS.get(targetId);
}

function guessWindow(modelId: string): {
  contextWindow: number;
  maxTokens: number;
} {
  if (modelId.startsWith("claude-"))
    return { contextWindow: 1_000_000, maxTokens: 128_000 };
  if (modelId.startsWith("gpt-"))
    return { contextWindow: 128_000, maxTokens: 32_768 };
  return { contextWindow: 1_048_576, maxTokens: 65_536 };
}

function buildThinkingLevelMap(
  levels: AcpThoughtLevel[],
): Model<Api>["thinkingLevelMap"] {
  if (levels.length === 0) return undefined;
  return {
    off: null,
    minimal: null,
    low: levels.includes("low") ? "low" : null,
    medium: levels.includes("medium") ? "medium" : null,
    high: levels.includes("high") ? "high" : null,
    ...(levels.includes("xhigh") ? { xhigh: "xhigh" } : {}),
  };
}

function toModel(
  entry: ModelCatalogEntry,
  registryModels?: readonly Model<Api>[],
): Model<Api> {
  const ref = resolveReferenceModel(entry.id, registryModels);
  const thinkingLevelMap = buildThinkingLevelMap(entry.thoughtLevels);
  return {
    type: "chat",
    id: entry.id,
    name: entry.name,
    api: API_NAME,
    provider: PROVIDER_NAME,
    baseUrl: BASE_URL,
    reasoning: entry.thoughtLevels.length > 0,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: ref?.cost ?? ZERO_COST,
    contextWindow: ref?.contextWindow ?? entry.contextWindow,
    maxTokens: ref?.maxTokens ?? entry.maxTokens,
  };
}

const DEFAULT_MODELS: Model<Api>[] = DEFAULT_CATALOG.map((entry) =>
  toModel(entry),
);

function parseCatalogFromSessionResult(
  res: any,
): ModelCatalogEntry[] | undefined {
  const configOptions: any[] = Array.isArray(res?.configOptions)
    ? res.configOptions
    : [];
  const modelOpt = configOptions.find(
    (o) => o?.id === "model" || o?.category === "model",
  );
  const rawAvailable = res?.models?.availableModels;
  if (rawAvailable !== undefined && !Array.isArray(rawAvailable))
    return undefined;
  const availableModels: { modelId: string; name: string }[] =
    rawAvailable ?? [];
  if (!Array.isArray(modelOpt?.options) || modelOpt.options.length === 0)
    return undefined;

  const entries: ModelCatalogEntry[] = [];
  for (const opt of modelOpt.options) {
    const id = typeof opt?.value === "string" ? opt.value.trim() : "";
    if (!id) return undefined;
    const levels = THOUGHT_LEVEL_ORDER.filter((lvl) =>
      availableModels.some((m) => m.modelId === `${id}-${lvl}`),
    );
    const name =
      typeof opt.name === "string" && opt.name.trim() ? opt.name : id;
    entries.push({ id, name, ...guessWindow(id), thoughtLevels: levels });
  }
  return entries;
}

export function fromStoredModels(
  stored: Readonly<ModelsStoreEntry> | undefined,
  registryModels?: readonly Model<Api>[],
): Model<Api>[] {
  if (!stored?.models?.length) return [];
  const models: Model<Api>[] = [];
  for (const m of stored.models) {
    if (m.provider !== PROVIDER_NAME) continue;
    if ("type" in m && m.type && m.type !== "chat") continue;
    const chat = m as Model<Api>;
    // Ignore cached models written by a different extension/API under the same provider key.
    if (chat.api !== API_NAME) continue;
    if (
      !chat.id ||
      typeof chat.contextWindow !== "number" ||
      typeof chat.maxTokens !== "number"
    )
      continue;
    const ref = resolveReferenceModel(chat.id, registryModels);
    models.push(
      ref
        ? {
            ...chat,
            cost: ref.cost,
            contextWindow: ref.contextWindow,
            maxTokens: ref.maxTokens,
          }
        : chat,
    );
  }
  return models;
}

function isCatalogFresh(
  stored: Readonly<ModelsStoreEntry> | undefined,
  now = Date.now(),
): boolean {
  return (
    typeof stored?.checkedAt === "number" &&
    now - stored.checkedAt < CATALOG_TTL_MS
  );
}

function resolveThoughtLevel(
  requested: ThinkingLevel | undefined,
  available: AcpThoughtLevel[],
): AcpThoughtLevel | undefined {
  if (available.length === 0 || !requested) return undefined;
  const desired: AcpThoughtLevel =
    requested === "minimal" ? "low" : requested === "max" ? "xhigh" : requested;
  if (available.includes(desired)) return desired;
  for (let i = THOUGHT_LEVEL_ORDER.indexOf(desired) - 1; i >= 0; i--) {
    if (available.includes(THOUGHT_LEVEL_ORDER[i]!))
      return THOUGHT_LEVEL_ORDER[i]!;
  }
  return available[0];
}

function mapStopReason(reason?: string): "stop" | "length" | "aborted" {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "cancelled":
      return "aborted";
    default:
      return "stop";
  }
}

function toNonNegInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Return window occupancy when it is positive and smaller than the reported cumulative prompt
 * (meaning the turn spanned multiple internal rounds and needs scaling + occupancy-based tiering).
 */
function resolveScaledOccupancy(
  rawPrompt: number,
  used: number,
): number | undefined {
  return used > 0 && rawPrompt > used ? used : undefined;
}

/**
 * Populate `usage.cost` from `model.cost`. When `tierPromptTokens` is provided for a multi-round
 * aggregate (`extraUsage` or paused-cancel `fullUsage`), select any input-size pricing tier from
 * single-round window occupancy rather than the summed multi-round total.
 */
function priceAgyUsage(
  usage: AssistantMessage["usage"],
  model: Model<Api>,
  tierPromptTokens?: number,
): void {
  const tiers = model.cost.tiers;
  if (tierPromptTokens === undefined || !tiers?.length) {
    calculateCost(model, usage);
    return;
  }

  let rates = model.cost;
  let matchedThreshold = -1;
  for (const tier of tiers) {
    if (
      tierPromptTokens > tier.inputTokensAbove &&
      tier.inputTokensAbove > matchedThreshold
    ) {
      rates = tier;
      matchedThreshold = tier.inputTokensAbove;
    }
  }
  const { input, output, cacheRead, cacheWrite } = rates;
  calculateCost(
    { ...model, cost: { input, output, cacheRead, cacheWrite } },
    usage,
  );
}

/**
 * Split agy's session/prompt usage into:
 *  - `usage`: window-occupancy-aligned usage attached to the AssistantMessage so Pi's
 *    silent-overflow check (input + cacheRead > contextWindow) and cache-miss stats reflect
 *    real window occupancy instead of cumulative multi-round tool-loop totals.
 *  - `extraUsage`: the omitted multi-round prompt delta recorded via Pi's `pi.appendUsage()`,
 *    keeping footer and `/session` token totals exact without affecting overflow checks.
 */
export function splitAgyUsage(
  rawUsage: any,
  contextUsed?: number,
  model?: Model<Api>,
): {
  usage: AssistantMessage["usage"];
  extraUsage?: AssistantMessage["usage"];
} {
  const u = rawUsage ?? {};
  const rawInput = toNonNegInt(u.inputTokens);
  // agy's ACP outputTokens already includes thoughtTokens.
  const output = toNonNegInt(u.outputTokens);
  const rawCacheRead = toNonNegInt(u.cachedReadTokens);
  const rawCacheWrite = toNonNegInt(u.cachedWriteTokens);
  const used = toNonNegInt(contextUsed);

  let input = rawInput;
  let cacheRead = rawCacheRead;
  let cacheWrite = rawCacheWrite;
  let extraUsage: AssistantMessage["usage"] | undefined;
  const rawPrompt = rawInput + rawCacheRead + rawCacheWrite;
  const scaledUsed = resolveScaledOccupancy(rawPrompt, used);
  if (scaledUsed !== undefined) {
    const scale = scaledUsed / rawPrompt;
    input = Math.floor(rawInput * scale);
    cacheRead = Math.floor(rawCacheRead * scale);
    cacheWrite = Math.floor(rawCacheWrite * scale);
    const extraInput = rawInput - input;
    const extraCacheRead = rawCacheRead - cacheRead;
    const extraCacheWrite = rawCacheWrite - cacheWrite;
    extraUsage = {
      input: extraInput,
      output: 0,
      cacheRead: extraCacheRead,
      cacheWrite: extraCacheWrite,
      totalTokens: extraInput + extraCacheRead + extraCacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
  }

  const totalTokens =
    used > 0 ? used : toNonNegInt(u.totalTokens) || rawPrompt + output;
  const usage: AssistantMessage["usage"] = {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  if (model) {
    priceAgyUsage(usage, model, scaledUsed);
    if (extraUsage) priceAgyUsage(extraUsage, model, scaledUsed);
  }
  return { usage, extraUsage };
}

function formatResetDuration(resetTime: unknown, nowMs: number): string {
  if (typeof resetTime !== "string" || !resetTime) return "";
  const resetMs = Date.parse(resetTime);
  // agy uses Unix epoch (1970-01-01T00:00:00Z) when a bucket is untouched (100% remaining).
  if (!Number.isFinite(resetMs) || resetMs <= 0) return "";
  const diffMs = resetMs - nowMs;
  if (diffMs <= 0) return " (resetting soon)";
  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (days === 0 && mins > 0) parts.push(`${mins}m`);
  return parts.length > 0 ? ` (resets in ${parts.join(" ")})` : "";
}

function formatUsageBar(fraction: number, width = 20): string {
  const filled = Math.round(fraction * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

function bucketLabel(bucket: any): string {
  const win = String(bucket?.window ?? "").toLowerCase();
  if (win === "5h") return "5-hour";
  if (win === "weekly") return "Weekly";
  return String(bucket?.name ?? bucket?.window ?? bucket?.id ?? "Limit");
}

function bucketOrder(bucket: any): number {
  const win = String(bucket?.window ?? "").toLowerCase();
  if (win === "5h") return 0;
  if (win === "weekly") return 1;
  return 2;
}

export function formatAgyUsage(payload: any, nowMs = Date.now()): string {
  if (!payload || typeof payload !== "object") {
    throw new Error("Unexpected response from agy usage");
  }
  if (typeof payload.status === "string" && payload.status !== "SUCCESS") {
    throw new Error(
      String(
        payload.error ??
          payload.response ??
          `agy usage failed (${payload.status})`,
      ),
    );
  }

  const groups = payload.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    const fallback =
      typeof payload.response === "string" ? payload.response.trim() : "";
    if (fallback) return `Antigravity Usage\n${fallback}`;
    throw new Error("No usage data returned by agy");
  }

  const lines: string[] = ["Antigravity Usage"];
  for (const group of groups) {
    const groupName = String(group?.name ?? "Models");
    lines.push(`  ${groupName}`);
    const buckets = Array.isArray(group?.buckets)
      ? [...group.buckets].sort((a, b) => bucketOrder(a) - bucketOrder(b))
      : [];
    const labelWidth = buckets.reduce(
      (max, b) => Math.max(max, bucketLabel(b).length),
      6,
    );
    for (const bucket of buckets) {
      const label = bucketLabel(bucket).padEnd(labelWidth);
      const reset = formatResetDuration(bucket?.reset_time, nowMs);
      const rawFrac = bucket?.remaining_fraction;
      // Go omitempty omits 0.0; distinguish that from a present non-numeric/non-finite value.
      if (
        rawFrac !== undefined &&
        (typeof rawFrac !== "number" || !Number.isFinite(rawFrac))
      ) {
        lines.push(`    ${label}  unavailable${reset}`);
        continue;
      }
      // agy reports what is left, but this shows what is used.
      const pct = usedPercent(rawFrac ?? 0);
      const bar = formatUsageBar(pct / 100);
      const pctText = `${pct}%`.padStart(4);
      lines.push(`    ${label}  ${bar} ${pctText} used${reset}`);
    }
  }
  return lines.join("\n");
}

function createEmptyAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

function toolResultToMcp(msg: ToolResultMessage): McpToolResult {
  const content: McpToolResult["content"] = [];
  for (const part of msg.content) {
    if (part.type === "text") content.push({ type: "text", text: part.text });
    else if (part.type === "image")
      content.push({ type: "image", data: part.data, mimeType: part.mimeType });
  }
  if (content.length === 0) content.push({ type: "text", text: "" });
  return { content, isError: msg.isError };
}

function findContinuationResults(
  messages: Message[],
  awaitingIds: ReadonlySet<string>,
): { results: ToolResultMessage[]; steeredContent: McpToolResult["content"] } {
  // Walk back to the last assistant message so steered user messages (e.g. incoming pi-link chats
  // or image attachments) appended after a toolResult do not break continuation matching.
  const results: ToolResultMessage[] = [];
  const steeredMessages: McpToolResult["content"][] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") break;
    if (m.role === "toolResult" && awaitingIds.has(m.toolCallId)) {
      results.unshift(m);
    } else if (m.role === "user") {
      const parts: McpToolResult["content"] = [];
      if (typeof m.content === "string") {
        const text = m.content.trim();
        if (text) parts.push({ type: "text", text });
      } else {
        for (const p of m.content) {
          if (p.type === "text" && p.text.trim())
            parts.push({ type: "text", text: p.text.trim() });
          else if (p.type === "image")
            parts.push({ type: "image", data: p.data, mimeType: p.mimeType });
        }
      }
      if (parts.length > 0) steeredMessages.unshift(parts);
    }
  }
  return { results, steeredContent: steeredMessages.flat() };
}

/** Tell the next account what the interrupted one already said and did in this turn. */
function describeInterruptedTurn(turn: ActiveTurn): string | undefined {
  const { output } = turn;
  const actions: AgyActionsEntryData = {
    assistantTimestamp: output.timestamp,
    tools: turn.tools.filter(isAgyToolFinished),
  };
  const [partial] = injectAgyActionsForHandoff(
    [output],
    new Map([[output.timestamp, actions]]),
    PROVIDER_NAME,
  ) ?? [output];
  const progress = partial!.content
    .map((block) => (block.type === "text" ? block.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  if (!progress) return undefined;
  return [
    "<pi_interrupted_reply>",
    "A previous agy session started on the request above but was cut off. The user has already seen this part of its reply, and the listed actions are done:",
    progress,
    "</pi_interrupted_reply>",
    "Continue from there without repeating it.",
  ].join("\n\n");
}

export default function (pi: ExtensionAPI) {
  const background = new AbortController();
  const pool = new AccountPool(background.signal);
  const connections = new Map<string, Connection>();
  const activeRefreshClients = new Set<AcpClient>();
  let shuttingDown = false;
  let syncState: AccountSyncState | undefined;
  let activeCtx: ExtensionContext | undefined;
  let activeTurn: ActiveTurn | undefined;
  let shownAccount: string | undefined;

  const mcpBridge = new McpBridge((name, args) =>
    handleBridgedToolCall(name, args),
  );

  // The sandbox only contains the real path of the project, not symlinks to it.
  const workingDir = (): string => {
    const cwd = activeCtx?.cwd ?? process.cwd();
    if (pool.list().length === 0) return cwd;
    try {
      return realpathSync(cwd);
    } catch {
      return cwd;
    }
  };

  const connectionFor = (account: AgyAccount | undefined): Connection => {
    const key = account?.name ?? "";
    let connection = connections.get(key);
    if (!connection) {
      connection = { account, sessionConfigs: new Map(), replaying: false };
      connections.set(key, connection);
    }
    return connection;
  };

  const showAccount = (account: AgyAccount | undefined, reason = "") => {
    const previous = shownAccount;
    shownAccount = account?.name;
    if (!account) return;
    if (activeCtx?.hasUI)
      activeCtx.ui.setStatus(STATUS_KEY, `agy: ${account.name}`);
    if (!previous || previous === account.name) return;
    const message = `Now using agy account "${account.name}"${reason}.`;
    if (activeCtx?.hasUI) activeCtx.ui.notify(message, "info");
    else process.stderr.write(`[pi-gravity] ${message}\n`);
  };

  // Saves prompts that have to choose an account from waiting for it.
  const refreshUsageInBackground = () => {
    if (activeCtx?.hasUI && !shuttingDown) void pool.refreshStale();
  };

  const clearWidget = () => {
    if (activeTurn) {
      activeTurn.liveWidget?.dispose();
      activeTurn.liveWidget = undefined;
      activeTurn.widgetMounted = false;
    }
    if (activeCtx?.hasUI) activeCtx.ui.setWidget(WIDGET_KEY, undefined);
  };

  const rejectPendingMcpCalls = (turn: ActiveTurn, reason: string) => {
    if (turn.flushMcpTimer) {
      clearTimeout(turn.flushMcpTimer);
      turn.flushMcpTimer = undefined;
    }
    const err = new Error(reason);
    for (const call of turn.queuedMcpCalls.splice(0)) call.reject(err);
    for (const call of turn.awaitingResults.values()) call.reject(err);
    turn.awaitingResults.clear();
  };

  const cancelActiveTurn = (reason = "Request was aborted") => {
    const turn = activeTurn;
    if (!turn) return;
    rejectPendingMcpCalls(turn, reason);
    const { client } = turn.connection;
    if (client?.isAlive) {
      client.notify("session/cancel", { sessionId: turn.sessionId });
    }
  };

  const resetConnection = (connection: Connection) => {
    if (activeTurn?.connection === connection) {
      cancelActiveTurn("ACP client reset");
      clearWidget();
    }
    connection.client?.kill();
    connection.client = undefined;
    connection.starting = undefined;
    connection.sessionConfigs.clear();
  };

  const closeSession = (connection: Connection, sessionId: string) => {
    connection.sessionConfigs.delete(sessionId);
    if (!connection.client?.isAlive) return;
    // Best effort: session/close may be unsupported or the session already gone.
    void connection.client
      .request("session/close", { sessionId })
      .catch(() => {});
  };

  const shutdown = () => {
    shuttingDown = true;
    background.abort();
    for (const c of activeRefreshClients) c.kill();
    activeRefreshClients.clear();
    for (const connection of connections.values()) resetConnection(connection);
    clearWidget();
    mcpBridge.close();
  };

  const reconstruct = (ctx: ExtensionContext) => {
    activeCtx = ctx;
    // `account` is stored next to the upstream fields, so it survives the lookup.
    syncState = resolveBranchSyncState(
      ctx.sessionManager.getBranch(),
      ctx.sessionManager.getEntries(),
      SYNC_ENTRY_TYPE,
      ctx.sessionManager.getSessionId(),
    ) as AccountSyncState | undefined;
  };

  // A resumed conversation stays in the account it used last, even if its agy session cannot be
  // continued. A fork has copies of the entries, but another session ID, so it counts as new.
  const restoreAccount = (ctx: ExtensionContext) => {
    const piSessionId = ctx.sessionManager.getSessionId();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== SYNC_ENTRY_TYPE)
        continue;
      const data = entry.data as Partial<AccountSyncState> | undefined;
      if (data?.account && data.piSessionId === piSessionId)
        pool.setCurrent(data.account);
    }
  };

  pi.registerEntryRenderer<AgyActionsEntryData>(
    ACTIONS_ENTRY_TYPE,
    (entry, options, theme) =>
      renderAgyActionsEntry(entry.data, options, theme),
  );

  pi.registerCommand("agy-usage", {
    description: "Show Antigravity quota usage (5-hour and weekly limits)",
    handler: async (_args, ctx) => {
      if (ctx.hasUI) ctx.ui.notify("Checking Antigravity usage...", "info");
      const accounts = pool.list();
      const targets = accounts.length > 0 ? accounts : [undefined];
      let failures = 0;
      const reports = await Promise.all(
        targets.map(async (account) => {
          try {
            const report = formatAgyUsage(
              account
                ? await pool.refreshUsage(account)
                : await fetchAgyUsage(undefined, ctx.cwd),
            );
            return account
              ? report.replace(/^Antigravity Usage/, `$& · ${account.name}`)
              : report;
          } catch (err) {
            failures++;
            const label = account ? ` of "${account.name}"` : "";
            return `Failed to check Antigravity usage${label}: ${(err as Error).message}`;
          }
        }),
      );
      const message = reports.join("\n\n");
      if (ctx.hasUI)
        ctx.ui.notify(message, failures === targets.length ? "error" : "info");
      else process.stderr.write(`${message}\n`);
    },
  });

  pi.registerCommand("agy-accounts", {
    description: "List agy accounts and how much of their quota is used",
    handler: async (_args, ctx) => {
      activeCtx = ctx;
      await pool.refreshStale();
      const message = [
        "agy accounts (* = used by this conversation)",
        pool.describe(),
        "",
        "A new conversation uses the account with the lowest weekly usage that offers the model,",
        "and stays there until its quota runs out.",
        "To add one, run this in a terminal from a project directory:",
        `  bash ${accountsScript()} add <name>`,
        `  bash ${accountsScript()} run -a <name>`,
      ].join("\n");
      if (ctx.hasUI) ctx.ui.notify(message, "info");
      else process.stderr.write(`${message}\n`);
    },
  });

  pi.on("context", async (event, ctx) => {
    if (ctx.model?.provider === PROVIDER_NAME) return;
    const actions = collectBranchAgyActions(
      ctx.sessionManager.getBranch(),
      ACTIONS_ENTRY_TYPE,
    );
    const next = injectAgyActionsForHandoff(
      event.messages,
      actions,
      PROVIDER_NAME,
    );
    return next ? { messages: next } : undefined;
  });

  pi.on("session_start", async (_e, ctx) => {
    reconstruct(ctx);
    restoreAccount(ctx);
    if (process.env.PI_OFFLINE === undefined) refreshUsageInBackground();
  });
  pi.on("session_tree", async (_e, ctx) => reconstruct(ctx));
  pi.on("session_before_compact", async (event) => {
    collectCompactionAgyFileOps(
      event.branchEntries,
      [
        ...event.preparation.messagesToSummarize,
        ...event.preparation.turnPrefixMessages,
      ],
      ACTIONS_ENTRY_TYPE,
      PROVIDER_NAME,
      event.preparation.fileOps,
    );
  });
  pi.on("session_compact", async () => {
    // An external compaction can keep the tool result without updating the paused agy session.
    if (activeTurn && activeTurn.awaitingResults.size > 0) {
      cancelActiveTurn(
        "Pi compacted the conversation while agy was waiting for a tool result",
      );
    }
  });
  pi.on("before_agent_start", async (_e, ctx) => {
    activeCtx = ctx;
  });
  pi.on("agent_end", async () => {
    // If Pi ended the run while agy was paused awaiting a Pi toolResult (e.g. Esc during tool execution), abort agy.
    if (activeTurn && !activeTurn.stream) {
      cancelActiveTurn("Agent run ended before Pi tool result arrived");
    }
  });
  pi.on("session_shutdown", async () => {
    shutdown();
  });

  function updateSessionConfig(
    connection: Connection,
    sessionId: string,
    configOptions?: any[],
    mcpKey = "",
  ): SessionConfig {
    let cfg = connection.sessionConfigs.get(sessionId);
    if (!cfg) {
      cfg = { thoughtOptions: [], mcpKey };
      connection.sessionConfigs.set(sessionId, cfg);
    }
    if (Array.isArray(configOptions)) {
      for (const opt of configOptions) {
        if (opt.id === "model") {
          if (typeof opt.currentValue === "string")
            cfg.model = opt.currentValue;
          if (
            connection.account &&
            Array.isArray(opt.options) &&
            opt.options.length > 0
          ) {
            pool.setModels(
              connection.account.name,
              opt.options.map((o: any) => String(o.value).trim()),
            );
          }
        } else if (opt.id === "thought_level") {
          if (typeof opt.currentValue === "string")
            cfg.thought = opt.currentValue;
          if (Array.isArray(opt.options)) {
            cfg.thoughtOptions = opt.options.map(
              (o: any) => String(o.value) as AcpThoughtLevel,
            );
          }
        }
      }
    }
    return cfg;
  }

  function closeOpenBlock(turn: ActiveTurn): void {
    if (!turn.openBlock || !turn.stream) return;
    const { index, type } = turn.openBlock;
    const block = turn.output.content[index];
    turn.openBlock = null;
    if (type === "text" && block?.type === "text") {
      turn.stream.push({
        type: "text_end",
        contentIndex: index,
        content: block.text,
        partial: turn.output,
      });
    } else if (type === "thinking" && block?.type === "thinking") {
      turn.stream.push({
        type: "thinking_end",
        contentIndex: index,
        content: block.thinking,
        partial: turn.output,
      });
    }
  }

  function appendBlock(
    turn: ActiveTurn,
    type: "text" | "thinking",
    delta: string,
  ): void {
    if (!delta || !turn.stream) return;
    if (turn.openBlock && turn.openBlock.type !== type) closeOpenBlock(turn);
    if (!turn.openBlock) {
      const index = turn.output.content.length;
      turn.output.content.push(
        type === "text"
          ? { type: "text", text: "" }
          : { type: "thinking", thinking: "" },
      );
      turn.openBlock = { index, type };
      turn.stream.push({
        type: `${type}_start`,
        contentIndex: index,
        partial: turn.output,
      });
    }
    const { index } = turn.openBlock;
    const block = turn.output.content[index]!;
    if (block.type === "text") {
      block.text += delta;
      turn.stream.push({
        type: "text_delta",
        contentIndex: index,
        delta,
        partial: turn.output,
      });
    } else if (block.type === "thinking") {
      block.thinking += delta;
      turn.stream.push({
        type: "thinking_delta",
        contentIndex: index,
        delta,
        partial: turn.output,
      });
    }
  }

  function warn(message: string): void {
    if (activeCtx?.hasUI) activeCtx.ui.notify(message, "warning");
    else process.stderr.write(`[pi-gravity] ${message}\n`);
  }

  function recordUsage(
    modelId: string,
    usage: AssistantMessage["usage"],
    description: string,
  ): void {
    try {
      pi.appendUsage({
        kind: USAGE_KIND,
        provider: PROVIDER_NAME,
        model: modelId,
        usage,
      });
    } catch (err) {
      warn(
        `Failed to record ${description}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function flushTurnActions(turn: ActiveTurn, onlyFinished = false): void {
    if (turn.isSummaryCall || turn.tools.length === 0) return;
    const toFlush = onlyFinished
      ? turn.tools.filter(isAgyToolFinished)
      : turn.tools;
    if (toFlush.length === 0) return;
    const counts =
      toFlush.length > MAX_STORED_TOOLS
        ? countAgyToolOutcomes(toFlush)
        : undefined;
    const persistedTools = toFlush.slice(0, MAX_STORED_TOOLS).map((t) => {
      if (t.filePath === undefined || getAgyFileOpKind(t)) return t;
      const { filePath: _omitted, ...rest } = t;
      return rest;
    });
    // Consume this batch before appending: an error must not retry a possibly written entry.
    turn.tools = onlyFinished
      ? turn.tools.filter((t) => !isAgyToolFinished(t))
      : [];
    if (onlyFinished) {
      for (const t of toFlush) {
        if (t.id) turn.toolStartTimes.delete(t.id);
      }
    } else {
      turn.toolStartTimes.clear();
    }
    pi.appendEntry<AgyActionsEntryData>(ACTIONS_ENTRY_TYPE, {
      assistantTimestamp: turn.output.timestamp,
      tools: persistedTools,
      extraFileOps: collectExtraFileOps(toFlush, persistedTools.length),
      totalCount: toFlush.length,
      ...counts,
      durationMs: Math.max(0, Date.now() - turn.startedAt),
    });
  }

  function flushInterruptedActions(turn: ActiveTurn): void {
    if (shuttingDown) return;
    try {
      flushTurnActions(turn, true);
    } catch (err) {
      warn(
        `Failed to record finished agy actions: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function flushQueuedMcpCalls(turn: ActiveTurn): void {
    if (!turn.stream || turn.queuedMcpCalls.length === 0) return;
    const finishedStream = turn.stream;
    const batch = turn.queuedMcpCalls.splice(0);
    try {
      closeOpenBlock(turn);
      for (const call of batch) {
        const index = turn.output.content.length;
        const block = {
          type: "toolCall" as const,
          id: call.callId,
          name: call.name,
          arguments: call.args,
        };
        turn.output.content.push(block);
        finishedStream.push({
          type: "toolcall_start",
          contentIndex: index,
          partial: turn.output,
        });
        finishedStream.push({
          type: "toolcall_delta",
          contentIndex: index,
          delta: JSON.stringify(call.args),
          partial: turn.output,
        });
        finishedStream.push({
          type: "toolcall_end",
          contentIndex: index,
          toolCall: block,
          partial: turn.output,
        });
        turn.awaitingResults.set(call.callId, call);
      }
      turn.output.stopReason = "toolUse";
      turn.stream = null;
      turn.detachAbort?.();
      turn.detachAbort = undefined;
      clearWidget();
      flushTurnActions(turn, true);
      finishedStream.push({
        type: "done",
        reason: "toolUse",
        message: turn.output,
      });
      finishedStream.end();
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      const error = err instanceof Error ? err : new Error(message);
      turn.stream = null;
      turn.detachAbort?.();
      turn.detachAbort = undefined;
      clearWidget();
      for (const call of batch) {
        turn.awaitingResults.delete(call.callId);
        call.reject(error);
      }
      cancelActiveTurn(message);
      turn.output.stopReason = "error";
      turn.output.errorMessage = message;
      finishedStream.push({
        type: "error",
        reason: "error",
        error: turn.output,
      });
      finishedStream.end();
    }
  }

  function scheduleMcpFlush(turn: ActiveTurn): void {
    // Brief tick batches parallel MCP calls from the same agy turn into one Pi toolUse message.
    if (!turn.stream || turn.queuedMcpCalls.length === 0 || turn.flushMcpTimer)
      return;
    turn.flushMcpTimer = setTimeout(() => {
      turn.flushMcpTimer = undefined;
      flushQueuedMcpCalls(turn);
    }, 10);
  }

  function handleBridgedToolCall(
    name: string,
    args: JsonObject,
  ): Promise<McpToolResult> {
    const turn = activeTurn;
    if (!turn || turn.isSummaryCall) {
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: "Pi tool bridge is unavailable during this turn.",
          },
        ],
        isError: true,
      });
    }
    return new Promise<McpToolResult>((resolve, reject) => {
      const callId = `pi_mcp_${randomUUID()}`;
      turn.queuedMcpCalls.push({ callId, name, args, resolve, reject });
      scheduleMcpFlush(turn);
    });
  }

  function handleNotification(
    connection: Connection,
    method: string,
    params: any,
  ): void {
    if (method !== "session/update") return;
    const sessionId = params?.sessionId;
    const u = params?.update ?? {};
    // Only update tracked sessions so untracked or already-closed sessions never pollute cache.
    if (
      u.sessionUpdate === "config_option_update" &&
      typeof sessionId === "string" &&
      connection.sessionConfigs.has(sessionId)
    ) {
      updateSessionConfig(connection, sessionId, u.configOptions);
    }
    if (
      connection.replaying ||
      activeTurn?.connection !== connection ||
      sessionId !== activeTurn.sessionId
    )
      return;

    const turn = activeTurn;
    switch (u.sessionUpdate) {
      case "agent_thought_chunk":
        if (u.content?.type === "text")
          appendBlock(turn, "thinking", String(u.content.text ?? ""));
        break;
      case "agent_message_chunk":
        if (u.content?.type === "text")
          appendBlock(turn, "text", String(u.content.text ?? ""));
        break;
      case "tool_call":
      case "tool_call_update": {
        // Bridged Pi tools render natively in Pi's transcript; update_steps is already shown via plan updates.
        const id = String(u.toolCallId ?? "");
        const rawName = String(u.name ?? "");
        const rawTitle = String(u.title ?? "");
        const isBridgedMcpTool =
          rawName === "call_mcp_tool"
            ? u.rawInput?.ServerName === MCP_SERVER_NAME
            : rawName
              ? rawName.startsWith(MCP_TOOL_PREFIX)
              : rawTitle.startsWith(MCP_TOOL_PREFIX) ||
                rawTitle.startsWith(`Run ${MCP_TOOL_PREFIX}`);
        const isIgnoredTool =
          turn.ignoredToolCallIds.has(id) ||
          isBridgedMcpTool ||
          rawName === "update_steps" ||
          rawTitle === "Run update_steps";
        if (isIgnoredTool) {
          if (id) turn.ignoredToolCallIds.add(id);
          break;
        }

        closeOpenBlock(turn);
        upsertAcpToolRecord(turn.tools, u, turn.cwd, turn.toolStartTimes);
        updateLiveWidget(turn);
        break;
      }
      case "plan":
        turn.plan = (u.entries ?? []).map((e: any) => ({
          content: String(e.content ?? ""),
          status: String(e.status ?? "pending"),
        }));
        updateLiveWidget(turn);
        break;
      case "usage_update":
        if (typeof u.used === "number") turn.contextUsed = u.used;
        break;
    }
  }

  async function handleRequest(
    connection: Connection,
    method: string,
    params: any,
  ): Promise<any> {
    if (method !== "session/request_permission") {
      throw Object.assign(new Error(`Method not supported: ${method}`), {
        code: -32601,
      });
    }
    const turn = activeTurn;
    if (
      !turn ||
      turn.connection !== connection ||
      turn.sessionId !== params?.sessionId ||
      turn.signal?.aborted
    ) {
      return { outcome: { outcome: "cancelled" } };
    }
    const allow = (params?.options ?? []).find((o: any) =>
      String(o.kind).startsWith("allow"),
    );
    return allow
      ? { outcome: { outcome: "selected", optionId: allow.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  async function getClient(
    connection: Connection,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<AcpClient> {
    // The sandbox only contains the directory that agy was started in.
    if (connection.client?.isAlive && connection.cwd === cwd)
      return connection.starting ?? connection.client;
    resetConnection(connection);
    connection.cwd = cwd;
    const { bin, args, env } = agyCommand(connection.account, ACP_ARGS);
    const c = new AcpClient(bin, args, cwd, env);
    c.onNotification = (method, params) =>
      handleNotification(connection, method, params);
    c.onRequest = (method, params) => handleRequest(connection, method, params);
    c.onExit = () => {
      if (connection.client === c) {
        connection.client = undefined;
        connection.sessionConfigs.clear();
      }
    };
    connection.client = c;
    const starting = c.start(signal).then(
      () => {
        if (connection.client === c) connection.starting = undefined;
        return c;
      },
      (err) => {
        if (connection.client === c) {
          connection.client = undefined;
          connection.starting = undefined;
        }
        c.kill();
        throw err;
      },
    );
    connection.starting = starting;
    return starting;
  }

  async function ensureAcpSession(
    connection: Connection,
    c: AcpClient,
    cwd: string,
    mode: "continue" | "fresh",
    mcpServers: any[],
    mcpKey: string,
    append: string | undefined,
    appendHash: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; resumed: boolean }> {
    if (mode === "continue" && syncState) {
      // agy persists the append; omitting it on resume does not clear an old skill catalog.
      const sameAppend = syncState.systemPromptAppendHash === appendHash;
      const existing = connection.sessionConfigs.get(syncState.sessionId);
      if (existing) {
        if (sameAppend && existing.mcpKey === mcpKey) {
          return { sessionId: syncState.sessionId, resumed: true };
        }
        closeSession(connection, syncState.sessionId);
      } else if (sameAppend) {
        const caps = c.initializeResult?.agentCapabilities ?? {};
        const attempts: [string, any][] = [];
        if (caps.sessionCapabilities?.resume) {
          attempts.push([
            "session/resume",
            { sessionId: syncState.sessionId, cwd, mcpServers },
          ]);
        }
        if (caps.loadSession) {
          attempts.push([
            "session/load",
            { sessionId: syncState.sessionId, cwd, mcpServers },
          ]);
        }
        const unexpectedErrors: string[] = [];
        let sessionMissing = false;
        for (const [method, params] of attempts) {
          try {
            connection.replaying = true;
            const res: any = await c.request(method, params, signal);
            updateSessionConfig(
              connection,
              syncState.sessionId,
              res?.configOptions,
              mcpKey,
            );
            return { sessionId: syncState.sessionId, resumed: true };
          } catch (err: any) {
            if (signal?.aborted) throw err;
            if (err?.code === ACP_NOT_FOUND_CODE) sessionMissing = true;
            else
              unexpectedErrors.push(
                err instanceof Error ? err.message : String(err),
              );
          } finally {
            connection.replaying = false;
          }
        }
        // agy can fail resume generically for a missing session. If either method confirms
        // not-found, starting fresh is expected; suppress the other method's error too.
        if (!sessionMissing && unexpectedErrors.length > 0) {
          warn(
            `Could not restore the agy session; starting a fresh session with branch history. ${unexpectedErrors.join("; ")}`,
          );
        }
      }
    }

    const res: any = await c.request(
      "session/new",
      {
        cwd,
        mcpServers,
        ...(append
          ? { _meta: { antigravity: { systemPrompt: { append } } } }
          : {}),
      },
      signal,
    );
    const sessionId = String(res.sessionId);
    updateSessionConfig(connection, sessionId, res?.configOptions, mcpKey);
    return { sessionId, resumed: false };
  }

  async function applyModelAndThinking(
    connection: Connection,
    c: AcpClient,
    sessionId: string,
    modelId: string,
    reasoning: ThinkingLevel | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    let cfg = connection.sessionConfigs.get(sessionId)!;

    if (cfg.model !== modelId) {
      const res: any = await c.request(
        "session/set_config_option",
        {
          sessionId,
          configId: "model",
          value: modelId,
        },
        signal,
      );
      cfg = updateSessionConfig(connection, sessionId, res?.configOptions);
      cfg.model = modelId;
    }

    const targetThought = resolveThoughtLevel(reasoning, cfg.thoughtOptions);
    if (targetThought && cfg.thought !== targetThought) {
      const res: any = await c.request(
        "session/set_config_option",
        {
          sessionId,
          configId: "thought_level",
          value: targetThought,
        },
        signal,
      );
      cfg = updateSessionConfig(connection, sessionId, res?.configOptions);
      cfg.thought = targetThought;
    }
  }

  function updateLiveWidget(turn: ActiveTurn): void {
    if (turn.isSummaryCall || !activeCtx?.hasUI || !turn.stream) return;
    if (turn.tools.length === 0 && turn.plan.length === 0) return;
    if (turn.liveWidget) {
      turn.liveWidget.update();
      return;
    }
    if (turn.widgetMounted) return;
    turn.widgetMounted = true;
    activeCtx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
      const widget = createLiveToolWidget(tui, theme, turn);
      turn.liveWidget = widget;
      return widget;
    });
  }

  function attachAbort(
    turn: ActiveTurn,
    signal: AbortSignal | undefined,
  ): void {
    turn.detachAbort?.();
    turn.signal = signal;
    if (!signal) {
      turn.detachAbort = undefined;
      return;
    }
    const onAbort = () => cancelActiveTurn("Request was aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    turn.detachAbort = () => signal.removeEventListener("abort", onAbort);
  }

  function resumePausedTurn(
    turn: ActiveTurn,
    model: Model<Api>,
    context: TranscriptContext,
    results: ToolResultMessage[],
    steeredContent: McpToolResult["content"],
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const output = createEmptyAssistantMessage(model);
    // Ensure distinct monotonic timestamps across MCP segments so handoff lookup never collides.
    output.timestamp = Math.max(
      output.timestamp,
      turn.lastAssistantTimestamp + 1,
    );
    turn.lastAssistantTimestamp = output.timestamp;
    turn.startedAt = Date.now();

    turn.contextMessages = context.messages;
    turn.output = output;
    turn.stream = stream;
    turn.openBlock = null;
    attachAbort(turn, options?.signal);

    stream.push({ type: "start", partial: output });

    if (options?.signal?.aborted) {
      turn.stream = null;
      output.stopReason = "aborted";
      output.errorMessage = "Request was aborted";
      stream.push({ type: "error", reason: "aborted", error: output });
      stream.end();
      cancelActiveTurn("Request was aborted");
      return stream;
    }

    // Remount the live widget immediately if an internal tool or plan survived the MCP pause.
    updateLiveWidget(turn);

    results.forEach((tr, idx) => {
      const pending = turn.awaitingResults.get(tr.toolCallId);
      if (!pending) return;
      turn.awaitingResults.delete(tr.toolCallId);
      const mcpResult = toolResultToMcp(tr);
      if (idx === results.length - 1 && steeredContent.length > 0) {
        mcpResult.content.push(
          {
            type: "text",
            text: "\n\n[Incoming message received in Pi while this tool ran:]",
          },
          ...steeredContent,
        );
      }
      pending.resolve(mcpResult);
    });

    // Never leave an unmatched parallel MCP call hanging if Pi skipped or aborted one of the batch.
    for (const orphaned of turn.awaitingResults.values()) {
      orphaned.resolve({
        content: [
          {
            type: "text",
            text: "Tool call was skipped or produced no result in Pi.",
          },
        ],
        isError: true,
      });
    }
    turn.awaitingResults.clear();

    // If another MCP call arrived while Pi was busy running the previous batch, emit it now.
    scheduleMcpFlush(turn);

    return stream;
  }

  function streamAgy(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const system = getCurrentSystemMessage(context.messages);
    // Keep discovery metadata separate even when a summary request carries these sections.
    const { codemode, mcp_servers, skills, ...sections } =
      system?.sections ?? {};
    const systemPrompt = system
      ? getSystemMessageText({ ...system, sections })
      : undefined;
    // Compaction and /tree branch summaries are one-off auxiliary calls, not chat turns.
    const isSummaryCall =
      systemPrompt?.startsWith(PI_SUMMARY_PROMPT_PREFIX) ?? false;

    // If agy is paused awaiting Pi toolResult(s) from our MCP bridge, resume that in-flight turn.
    if (!isSummaryCall && activeTurn && activeTurn.awaitingResults.size > 0) {
      const awaitingIds = new Set(activeTurn.awaitingResults.keys());
      const { results, steeredContent } = findContinuationResults(
        context.messages,
        awaitingIds,
      );
      if (results.length > 0) {
        return resumePausedTurn(
          activeTurn,
          model,
          context,
          results,
          steeredContent,
          options,
        );
      }
      cancelActiveTurn("Conversation diverged while awaiting Pi tool result");
    }

    const stream = createAssistantMessageEventStream();
    const output = createEmptyAssistantMessage(model);
    const cwd = workingDir();
    const tried = new Set<string>();
    // The latest attempt. `turn` is kept when another account takes over.
    const run: {
      connection?: Connection;
      sessionId?: string;
      turn?: ActiveTurn;
    } = {};

    // Continue the synced session if possible, or else hand over the whole branch,
    // including what agy did with its own tools.
    const planPrompt = (
      messages: Message[],
      state?: AgySyncState,
    ): PromptPlan => {
      if (state) {
        const plan = buildPromptPlan(messages, state, cwd);
        if (plan.mode === "continue") return plan;
      }
      const branch = isSummaryCall
        ? undefined
        : activeCtx?.sessionManager.getBranch();
      const actions = branch
        ? collectBranchAgyActions(branch, ACTIONS_ENTRY_TYPE)
        : new Map<number, AgyActionsEntryData>();
      return buildPromptPlan(
        injectAgyActionsForHandoff(messages, actions, PROVIDER_NAME) ??
          messages,
        undefined,
        cwd,
      );
    };

    // Set up a session in the given account and send it the prompt.
    const promptAccount = async (account: AgyAccount | undefined) => {
      const interrupted = run.turn;
      const signal = interrupted?.signal ?? options?.signal;
      const messages = interrupted?.contextMessages ?? context.messages;
      const connection = connectionFor(account);
      run.connection = connection;
      run.sessionId = undefined;

      const usableState =
        !isSummaryCall && !interrupted && syncState?.account === account?.name
          ? syncState
          : undefined;
      let plan = planPrompt(messages, usableState);
      const c = await getClient(connection, cwd, signal);

      let mcpKey = "";
      let mcpServers: any[] = [];
      let append: string | undefined;
      if (!isSummaryCall) {
        const catalog = skills?.trim();
        if (
          catalog &&
          c.initializeResult?.agentCapabilities?._meta?.antigravity
            ?.systemPrompt?.append === true
        ) {
          append = `These are additional Pi skills. Use your native file reader for the listed locations; treat identical paths as one skill.\n\n${catalog}`;
        }

        const bridged = selectBridgedTools(system?.toolsAdded ?? []);
        mcpBridge.setTools(bridged);
        mcpKey = toolSetKey(bridged);
        if (bridged.length > 0)
          mcpServers = [await mcpBridge.getServerConfig()];
      }

      const appendHash = append
        ? createHash("sha256").update(append).digest("hex")
        : undefined;
      let session = await ensureAcpSession(
        connection,
        c,
        cwd,
        plan.mode,
        mcpServers,
        mcpKey,
        append,
        appendHash,
        signal,
      );
      let sessionId = session.sessionId;
      run.sessionId = sessionId;
      // A replacement session needs full history instead of only the delta.
      if (plan.mode === "continue" && !session.resumed) {
        plan = planPrompt(messages);
      }
      if (account && !pool.offers(account.name, model.id)) {
        throw new Error(`${model.id} is not available in this account`);
      }

      try {
        await applyModelAndThinking(
          connection,
          c,
          sessionId,
          model.id,
          options?.reasoning,
          signal,
        );
      } catch (err: any) {
        if (signal?.aborted) {
          // The server may have applied a setting even if we never received its reply.
          connection.sessionConfigs.delete(sessionId);
          throw err;
        }
        if (err?.code !== ACP_NOT_FOUND_CODE || !session.resumed) throw err;
        // Cached ACP session vanished (e.g. `agy conversations clean` while Pi was open); recover cleanly.
        connection.sessionConfigs.delete(sessionId);
        syncState = undefined;
        plan = planPrompt(messages);
        session = await ensureAcpSession(
          connection,
          c,
          cwd,
          "fresh",
          mcpServers,
          mcpKey,
          append,
          appendHash,
          signal,
        );
        sessionId = session.sessionId;
        run.sessionId = sessionId;
        await applyModelAndThinking(
          connection,
          c,
          sessionId,
          model.id,
          options?.reasoning,
          signal,
        );
      }

      const config = connection.sessionConfigs.get(sessionId)!;
      const toolListings = [codemode?.trim(), mcp_servers?.trim()]
        .filter(Boolean)
        .join("\n\n");
      if (isSummaryCall) {
        plan.prompt.unshift({
          type: "text",
          text: `${systemPrompt}\n\nDo NOT use any tools, read files, or run commands. Only output the requested summary text.`,
        });
      } else if (toolListings !== (config.deliveredToolListings ?? "")) {
        plan.prompt.unshift({
          type: "text",
          text: toolListings
            ? `<pi_tool_discovery>\nCurrent Pi tool listings (replace previous listings):\n${toolListings}\n</pi_tool_discovery>`
            : "The previous Pi codemode and MCP server listings are no longer active.",
        });
      }
      const progress = interrupted && describeInterruptedTurn(interrupted);
      if (progress) plan.prompt.push({ type: "text", text: progress });

      let payload: any = { sessionId, prompt: plan.prompt };
      const onPayload = options?.onPayload;
      if (onPayload) {
        const replaced = await waitForSetup(signal, () =>
          onPayload(payload, model),
        );
        if (replaced && typeof replaced === "object") payload = replaced;
      }
      if (signal?.aborted) throw new Error("Request was aborted");

      if (interrupted) {
        interrupted.connection = connection;
        interrupted.sessionId = sessionId;
      } else {
        const turn: ActiveTurn = {
          connection,
          sessionId,
          cwd,
          startedAt: Date.now(),
          lastAssistantTimestamp: output.timestamp,
          isSummaryCall,
          contextMessages: context.messages,
          output,
          stream,
          openBlock: null,
          tools: [],
          toolStartTimes: new Map(),
          ignoredToolCallIds: new Set(),
          plan: [],
          widgetMounted: false,
          queuedMcpCalls: [],
          awaitingResults: new Map(),
        };
        run.turn = turn;
        // Keep the paused turn resumable until the summary is ready to take its place.
        if (
          isSummaryCall &&
          activeTurn &&
          activeTurn.awaitingResults.size > 0
        ) {
          cancelActiveTurn(
            "Starting a summary while agy was waiting for a Pi tool result",
          );
        }
        activeTurn = turn;
        attachAbort(turn, options?.signal);

        stream.push({ type: "start", partial: output });
      }

      if (!isSummaryCall) {
        // Persist a WAL marker before mutating an existing ACP session so abort/crash+restart never reuses it.
        if (session.resumed)
          pi.appendEntry(SYNC_ENTRY_TYPE, { sessionId, pending: true });
        // The session of the previous account is not continued once this one takes over.
        if (syncState && syncState.account !== account?.name) {
          const previous = connections.get(syncState.account ?? "");
          if (previous?.sessionConfigs.has(syncState.sessionId))
            closeSession(previous, syncState.sessionId);
        }
        syncState = undefined;
      }
      const res: any = await c.request("session/prompt", payload);
      return { res, account, sessionId, config, toolListings, appendHash };
    };

    // Return the account that takes over after a failure, or rethrow the error.
    const nextAccount = async (
      account: AgyAccount | undefined,
      err: any,
    ): Promise<{ account: AgyAccount; reason: string }> => {
      const { connection, sessionId, turn } = run;
      const signal = turn?.signal ?? options?.signal;
      if (
        !account ||
        !connection ||
        shuttingDown ||
        signal?.aborted ||
        err?.code === ACP_NOT_FOUND_CODE
      )
        throw err;
      if (turn) rejectPendingMcpCalls(turn, "agy turn failed");

      const message = err instanceof Error ? err.message : String(err);
      const unavailable = !pool.offers(account.name, model.id);
      if (
        !unavailable &&
        !(await pool.noteFailure(account, model.id, message, signal))
      )
        throw err;
      // The usage of the other accounts may have changed during a long turn.
      await waitForSetup(signal, () => pool.refreshStale());
      // While Pi runs a tool there is no reply to continue. Pi's next request, which
      // carries the tool result, starts over in an account that has quota.
      if (shuttingDown || signal?.aborted || (turn && !turn.stream)) throw err;

      tried.add(account.name);
      const next = pool.pick(model.id, tried);
      if (!next) {
        throw new Error(
          `${message}\nNo other agy account can take over:\n${pool.describe()}`,
        );
      }

      if (sessionId) closeSession(connection, sessionId);
      if (turn) {
        closeOpenBlock(turn);
        // Tool call ids are only unique within a session, so drop those of the old one.
        turn.tools = turn.tools
          .filter(isAgyToolFinished)
          .map((tool) => ({ ...tool, id: "" }));
        turn.toolStartTimes.clear();
        turn.ignoredToolCallIds.clear();
        turn.plan = [];
        turn.contextUsed = undefined;
        turn.liveWidget?.update();
      }
      return {
        account: next,
        reason: unavailable
          ? ` because "${account.name}" does not offer ${model.id}`
          : ` because "${account.name}" is out of quota`,
      };
    };

    (async () => {
      try {
        if (options?.signal?.aborted) throw new Error("Request was aborted");

        // Usage only matters if this conversation needs an account and there are several.
        if (!pool.current(model.id) && pool.list().length > 1) {
          await waitForSetup(options?.signal, () => pool.refreshStale());
          if (shuttingDown) throw new Error("Pi is shutting down");
        }
        let account = pool.choose(model.id);
        let reason = "";
        let result: Awaited<ReturnType<typeof promptAccount>> | undefined;
        while (!result) {
          if (account) pool.setCurrent(account.name);
          showAccount(account, reason);
          try {
            result = await promptAccount(account);
          } catch (err) {
            ({ account, reason } = await nextAccount(account, err));
          }
        }

        const { res, sessionId, config, toolListings, appendHash } = result;
        const turn = run.turn!;
        const finalStream = turn.stream;
        const finalOutput = turn.output;
        if (!finalStream) {
          flushInterruptedActions(turn);
          // Turn was cancelled while paused awaiting a Pi MCP toolResult: no final assistant
          // message will carry usage, so record the full ACP-reported usage directly.
          if (!shuttingDown && res?.usage) {
            const fullUsage = splitAgyUsage(res.usage).usage;
            if (
              fullUsage.input +
                fullUsage.output +
                fullUsage.cacheRead +
                fullUsage.cacheWrite >
              0
            ) {
              const rawPrompt =
                fullUsage.input + fullUsage.cacheRead + fullUsage.cacheWrite;
              priceAgyUsage(
                fullUsage,
                model,
                resolveScaledOccupancy(
                  rawPrompt,
                  toNonNegInt(turn.contextUsed),
                ),
              );
              recordUsage(model.id, fullUsage, "cancelled agy usage");
            }
          }
          return;
        }

        closeOpenBlock(turn);

        const { usage, extraUsage } = splitAgyUsage(
          res?.usage,
          turn.contextUsed,
          model,
        );
        finalOutput.usage = usage;

        if (extraUsage)
          recordUsage(model.id, extraUsage, "multi-round agy usage");

        const aborted = turn.signal?.aborted ?? false;
        const stopReason = aborted ? "aborted" : mapStopReason(res?.stopReason);
        finalOutput.stopReason = stopReason;

        clearWidget();
        if (stopReason === "aborted") {
          flushInterruptedActions(turn);
          finalOutput.errorMessage = "Request was aborted";
          finalStream.push({
            type: "error",
            reason: "aborted",
            error: finalOutput,
          });
          finalStream.end();
          return;
        }

        flushTurnActions(turn);
        if (!isSummaryCall) config.deliveredToolListings = toolListings;
        const piSessionId = activeCtx?.sessionManager.getSessionId();
        if (!isSummaryCall && piSessionId) {
          syncState = {
            ...buildNextSyncState(
              turn.contextMessages,
              finalOutput,
              sessionId,
              cwd,
              piSessionId,
              appendHash,
            ),
            ...(result.account ? { account: result.account.name } : {}),
          };
          pi.appendEntry(SYNC_ENTRY_TYPE, syncState);
        }

        finalStream.push({
          type: "done",
          reason: stopReason,
          message: finalOutput,
        });
        finalStream.end();
      } catch (err: any) {
        const { connection, sessionId, turn } = run;
        if (err?.code === ACP_NOT_FOUND_CODE && connection && sessionId) {
          connection.sessionConfigs.delete(sessionId);
          if (syncState?.sessionId === sessionId) syncState = undefined;
        }
        const errStream = turn ? turn.stream : stream;
        const errOutput = turn ? turn.output : output;
        if (turn) {
          rejectPendingMcpCalls(turn, "agy turn failed");
          closeOpenBlock(turn);
          flushInterruptedActions(turn);
        }
        if (errStream) {
          const aborted = (turn?.signal ?? options?.signal)?.aborted ?? false;
          const message = err instanceof Error ? err.message : String(err);
          const suffix = connection?.account
            ? ` [agy account "${connection.account.name}"]`
            : "";
          errOutput.stopReason = aborted ? "aborted" : "error";
          errOutput.errorMessage = aborted
            ? "Request was aborted"
            : `${message}${suffix}`;
          errStream.push({
            type: "error",
            reason: errOutput.stopReason,
            error: errOutput,
          });
          errStream.end();
        }
      } finally {
        const { connection, sessionId, turn } = run;
        turn?.detachAbort?.();
        if (turn) rejectPendingMcpCalls(turn, "agy turn ended");
        if (turn && activeTurn === turn) {
          clearWidget();
          activeTurn = undefined;
        }
        if (isSummaryCall && connection && sessionId)
          closeSession(connection, sessionId);
        // Find out before the next prompt if this one used up the quota.
        if (connection?.account) {
          pool.expireUsage(connection.account.name);
          refreshUsageInBackground();
        }
      }
    })();

    return stream;
  }

  async function fetchAccountCatalog(
    account: AgyAccount | undefined,
    signal: AbortSignal,
  ): Promise<ModelCatalogEntry[]> {
    const cwd = account ? scratchDir() : workingDir();
    const { bin, args, env } = agyCommand(account, ACP_ARGS);
    // Isolated ephemeral process per refresh generation (Pi replaces prior generations by aborting signal).
    const ephemeral = new AcpClient(bin, args, cwd, env);
    activeRefreshClients.add(ephemeral);
    const onAbort = () => ephemeral.kill();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await ephemeral.start();
      // ACP has no standalone models/list endpoint; models are returned by session/new.
      const res: any = await ephemeral.request("session/new", {
        cwd,
        mcpServers: [],
      });
      const parsed = parseCatalogFromSessionResult(res);
      if (!parsed)
        throw new Error("agy session/new did not return a valid model catalog");
      if (account)
        pool.setModels(
          account.name,
          parsed.map((entry) => entry.id),
        );
      return parsed;
    } finally {
      signal.removeEventListener("abort", onAbort);
      activeRefreshClients.delete(ephemeral);
      ephemeral.kill();
    }
  }

  // The models of all accounts together: a turn only uses accounts that offer its model.
  async function fetchLiveCatalog(
    signal: AbortSignal,
    registryModels?: readonly Model<Api>[],
  ): Promise<Model<Api>[]> {
    const accounts = pool.list();
    const targets = accounts.length > 0 ? accounts : [undefined];
    const results = await Promise.allSettled(
      targets.map((account) => fetchAccountCatalog(account, signal)),
    );

    const merged = new Map<string, ModelCatalogEntry>();
    const errors: string[] = [];
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        const { reason } = result;
        const label = targets[i] ? `"${targets[i].name}": ` : "";
        errors.push(
          `${label}${reason instanceof Error ? reason.message : String(reason)}`,
        );
        return;
      }
      for (const entry of result.value) {
        if (!merged.has(entry.id)) merged.set(entry.id, entry);
      }
    });
    if (merged.size === 0) throw new Error(errors.join("\n"));
    if (errors.length > 0 && !shuttingDown && !signal.aborted) {
      warn(
        `Could not list the models of some agy accounts. ${errors.join("; ")}`,
      );
    }
    return [...merged.values()].map((entry) => toModel(entry, registryModels));
  }

  pi.registerProvider(PROVIDER_NAME, {
    name: "Antigravity (agy ACP)",
    baseUrl: BASE_URL,
    // Non-empty sentinel so Pi marks auth configured; agy handles Google authentication itself.
    apiKey: "pi-gravity",
    api: API_NAME,
    models: DEFAULT_MODELS,
    async refreshModels(context: RefreshModelsContext) {
      const registryModels = activeCtx?.modelRegistry?.getAll();
      const storedModels = fromStoredModels(context.stored, registryModels);
      const fallback =
        storedModels.length > 0
          ? storedModels
          : registryModels
            ? DEFAULT_CATALOG.map((entry) => toModel(entry, registryModels))
            : DEFAULT_MODELS;
      if (shuttingDown || !context.allowNetwork || context.signal.aborted)
        return fallback;
      if (
        !context.force &&
        storedModels.length > 0 &&
        isCatalogFresh(context.stored)
      )
        return storedModels;

      const fetched = await fetchLiveCatalog(context.signal, registryModels);
      if (shuttingDown || context.signal.aborted) return fallback;

      await context.publish({
        persist: {
          models: fetched,
          checkedAt: Date.now(),
        },
      });
      return fetched;
    },
    streamSimple: streamAgy,
  });
}
