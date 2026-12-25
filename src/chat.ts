import "@logseq/libs";
import {
  chatCompletion,
  isContextOverflowError,
  runToolLoop,
  stripThinkTags,
  STALL_ROUND_LIMIT,
  LlmError,
  type ChatMessage,
  type ChatResult,
  type ToolCall,
} from "./llm";
import {
  historyFromTree,
  markAssistantContent,
  sanitizeSessionSlug,
  sentMessagesFromTree,
  shrinkMessagesForOverflow,
  stripAssistantMarker,
  toSingleBlockContent,
  trimHistoryToBudget,
  chatEntryFromText,
  type HistoryNode,
} from "./format";
import { emitAssistantEvent } from "./events";
import { SESSION_NAMESPACE } from "./constants";
import {
  addActivityNotice,
  beginRequest,
  beginTool,
  createActivity,
  finishActivity,
  finishTool,
  setActivityPage,
  setActivityStatus,
  type ActivityState,
} from "./activity";
import {
  ASSISTANT_INFO_PREFIX,
  CANCELLED_TEXT,
  COMPRESSING_TEXT,
  EMPTY_REPLY_TEXT,
  ERROR_PREFIX,
  TOOL_REPLY_TEXT,
} from "./strings";
import { confirmAction, onConfirmRequest } from "./confirm";
import {
  calibrateTokenEstimate,
  estimateMessagesTokens,
  estimateTokens,
} from "./tokens";
import {
  buildSkillsCatalog,
  buildSkillPrompt,
  createSkillPage,
  listSkills,
  readSystemPromptOverride,
  type Skill,
} from "./skills";
import {
  executeLogseqTool,
} from "./logseqTools";
import {
  getLiteToolSpecs,
  getLogseqToolSpecs,
  getSkillToolSpecs,
  getWriteToolSpecs,
} from "./prompts/toolSpecs";
import { buildSystemPrompt } from "./prompts/systemPrompt";
import { executeWebTool, getWebToolSpecs, isWebTool } from "./webTools";
import {
  computeHistoryBudget,
  computeMaxToolRounds,
  computeResponseTokenBudget,
  detectContextWindow,
} from "./modelInfo";
import {
  callMcpTool,
  getMcpToolSpecs,
  mcpToolRoute,
  parseMcpServers,
} from "./mcp";
import { getSettings } from "./settings";
import { clearContentInset } from "./panel";

export { SESSION_NAMESPACE };

const MAX_HISTORY_BLOCKS_FALLBACK = 30;
const CONTEXT_RETRY_ATTEMPTS = 3;
// The panel is updated at most once a second while the answer streams; the
// graph is not touched until the final reply is ready.
const STREAM_UPDATE_INTERVAL_MS = 1000;
const TOOL_ARG_PREVIEW_FIELDS = [
  "query",
  "url",
  "status",
  "page",
  "title",
  "uuid",
  "name",
  "outline",
  "content",
];
const TOOL_ARG_PREVIEW_LIMIT = 60;

// The user-set ceiling wins over detection: a wrong auto-detected window is
// exactly the case the setting exists for.
function effectiveContextWindow(detected: number, override: number): number {
  return override > 0 ? override : detected;
}

function previewText(value: string): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > TOOL_ARG_PREVIEW_LIMIT
    ? `${flat.slice(0, TOOL_ARG_PREVIEW_LIMIT - 1)}…`
    : flat;
}

export function describeToolCall(call: ToolCall): string {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(call.function.arguments || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "";
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return "";
  }
  for (const field of TOOL_ARG_PREVIEW_FIELDS) {
    const value = args[field];
    if (typeof value === "string" && value.trim()) {
      return previewText(value);
    }
  }
  const json = JSON.stringify(args);
  return json && json !== "{}" ? previewText(json) : "";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateCompact(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(
    date.getDate()
  )}`;
}

function formatTimeCompact(date: Date): string {
  return `${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(
    date.getSeconds()
  )}`;
}

function formatTimestamp(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(
    date.getDate()
  )} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(
    date.getSeconds()
  )}`;
}

let currentSessionPage: string | null = null;
let abortController: AbortController | null = null;

export function getCurrentSessionPage(): string | null {
  return currentSessionPage;
}

export function syncCurrentSession(pageName: string | null): void {
  currentSessionPage = pageName;
}

// --- send state & token usage (F8, F15) --------------------------------------

export type SendPhase = "idle" | "running" | "failed";

export interface StopInfo {
  kind: "cancelled" | "network" | "rate-limit" | "server" | "error";
  retryable: boolean;
  text: string;
}

export interface Continuation {
  page: string;
  blockUuid: string;
  model: string;
}

export interface SendState {
  phase: SendPhase;
  usage: { contextTokens: number; outputTokens: number } | null;
  failed: StopInfo | null;
  failedMessage: string | null;
  // Set when the provider stopped at the output token limit, so the UI can
  // offer to continue the same reply (F25).
  continuation: Continuation | null;
  // Live per-turn trace (requests, tools, durations). Panel-only: it is never
  // written into the graph and disappears on reload.
  activity: ActivityState | null;
}

let sendState: SendState = {
  phase: "idle",
  usage: null,
  failed: null,
  failedMessage: null,
  continuation: null,
  activity: null,
};
const sendStateListeners = new Set<(state: SendState) => void>();

export function getSendState(): SendState {
  return sendState;
}

export function onSendState(cb: (state: SendState) => void): () => void {
  sendStateListeners.add(cb);
  return () => sendStateListeners.delete(cb);
}

function setSendState(patch: Partial<SendState>): void {
  sendState = { ...sendState, ...patch };
  sendStateListeners.forEach((cb) => cb(sendState));
}

export function clearFailedSend(): void {
  setSendState({
    phase: "idle",
    failed: null,
    failedMessage: null,
    continuation: null,
    activity: null,
  });
}

export function classifyStop(err: unknown, aborted: boolean): StopInfo {
  if (aborted) {
    return { kind: "cancelled", retryable: false, text: CANCELLED_TEXT };
  }
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof LlmError) {
    if (isContextOverflowError(err)) {
      return {
        kind: "error",
        retryable: false,
        text: `${ERROR_PREFIX} Context overflow: the request is larger than the model window. Lower History blocks, set Max context tokens, or run /compress.`,
      };
    }
    if (err.status === 0) {
      return {
        kind: "network",
        retryable: true,
        text: `${ERROR_PREFIX} No connection to the LLM server: ${message}`,
      };
    }
    if (err.status === 429) {
      return {
        kind: "rate-limit",
        retryable: true,
        text: `${ERROR_PREFIX} Rate limited by the provider: ${message}`,
      };
    }
    if (err.status >= 500) {
      return {
        kind: "server",
        retryable: true,
        text: `${ERROR_PREFIX} Server error (HTTP ${err.status}): ${message}`,
      };
    }
  }
  return { kind: "error", retryable: false, text: `${ERROR_PREFIX} ${message}` };
}

export function getSentMessages(pageName: string): Promise<string[]> {
  return (async () => {
    try {
      const tree =
        ((await logseq.Editor.getPageBlocksTree(
          pageName
        )) as unknown as HistoryNode[]) ?? [];
      return sentMessagesFromTree(tree);
    } catch {
      return [];
    }
  })();
}

export async function createSessionFromMessage(
  content: string,
  model: string
): Promise<string> {
  const slug = sanitizeSessionSlug(content) || formatTimeCompact(new Date());
  const base = `${SESSION_NAMESPACE}/${formatDateCompact(new Date())}_${slug}`;
  let name = base;
  let counter = 2;
  while (await logseq.Editor.getPage(name)) {
    name = `${base} (${counter++})`;
  }

  await logseq.Editor.createPage(
    name,
    {},
    { redirect: false, createFirstBlock: false }
  );
  currentSessionPage = name;
  emitAssistantEvent({ type: "session", page: name });

  await logseq.Editor.appendBlockInPage(
    name,
    `AI Session\nmodel:: ${model}\nstarted:: ${formatTimestamp(new Date())}`
  );

  return name;
}

export async function getSessionModel(
  pageName: string
): Promise<string | null> {
  try {
    const tree = await logseq.Editor.getPageBlocksTree(pageName);
    const first = tree?.[0];
    if (!first?.uuid) return null;
    const props = (await logseq.Editor.getBlockProperties(
      first.uuid
    )) as Record<string, unknown> | null;
    const model = props?.model;
    return typeof model === "string" && model.length > 0 ? model : null;
  } catch {
    return null;
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isSessionMetaContent(content: string): boolean {
  return (
    /^\s*AI Session\s*(?:\n|$)/i.test(content) ||
    (/(^|\n)\s*model::/.test(content) &&
      /(^|\n)\s*started::/.test(content))
  );
}

function assistantInfo(text: string): void {
  void logseq.UI.showMsg(`${ASSISTANT_INFO_PREFIX} ${text}`);
}

const COMPRESS_SYSTEM_PROMPT = [
  "You compress a chat session into a compact summary that will replace the session history.",
  "Keep key facts, decisions, open questions, names and any page/block references.",
  "Drop duplication, small talk and superseded details.",
  "Start the summary with a one-line heading \"Summary of the previous dialogue:\" translated into the language of the conversation.",
  "Reply with the summary only — no preamble.",
].join(" ");

// Name of the page currently open in the main view, or null when unknown.
async function getOpenPageName(): Promise<string | null> {
  try {
    const entity = (await logseq.Editor.getCurrentPage()) as {
      name?: string;
      page?: { name?: string };
    } | null;
    return entity?.page?.name ?? entity?.name ?? null;
  } catch {
    return null;
  }
}

interface RestoreOpenPageState {
  stopped: boolean;
  busy: boolean;
  didRestore: boolean;
  lastAttemptAt: number;
}

// Editor.deletePage asks Logseq to route to the home page even when the
// deleted page was not open in the main view. Put the page the user was
// actually working on back in the main view.
async function restoreOpenPage(
  openPageName: string,
  state: RestoreOpenPageState
): Promise<void> {
  if (state.stopped || state.busy) return;
  if (state.lastAttemptAt && Date.now() - state.lastAttemptAt < 250) return;
  state.busy = true;
  try {
    let nowOpen: string | null = null;
    try {
      nowOpen = await getOpenPageName();
    } catch {
      nowOpen = null;
    }
    if (nowOpen && nowOpen.toLowerCase() === openPageName.toLowerCase()) return;
    state.lastAttemptAt = Date.now();
    state.didRestore = true;
    try {
      console.info(
        `[ai-assistant] /remove: Logseq redirected the main view to "${
          nowOpen ?? "home"
        }", restoring "${openPageName}"`
      );
      logseq.App.replaceState("page", { name: openPageName });
    } catch {
      // navigation restore is cosmetic
    }
  } finally {
    state.busy = false;
  }
}

async function removeSession(): Promise<void> {
  const pageName = currentSessionPage;
  if (!pageName) {
    assistantInfo("No active session to remove");
    return;
  }
  const openPageName = await getOpenPageName();
  const shouldRestoreOpenPage =
    !!openPageName &&
    openPageName.toLowerCase() !== pageName.toLowerCase();

  const confirmed = await confirmAction({
    title: "Delete this session?",
    description: `Page "${pageName}" and all its messages will be deleted permanently. This action can not be undone.`,
    confirmLabel: "Delete",
    cancelLabel: "Cancel",
    danger: true,
  });
  if (!confirmed) {
    console.info("[ai-assistant] /remove cancelled by user");
    return;
  }

  const restoreState: RestoreOpenPageState = {
    stopped: false,
    busy: false,
    didRestore: false,
    lastAttemptAt: 0,
  };
  let offRoute: (() => void) | null = null;
  if (shouldRestoreOpenPage && openPageName) {
    try {
      const subscribe = logseq.App.onRouteChanged;
      if (typeof subscribe === "function") {
        const off = subscribe(() => {
          if (restoreState.stopped) return;
          void restoreOpenPage(openPageName, restoreState);
        });
        if (typeof off === "function") offRoute = off;
      }
    } catch {
      // route hook is optional on older Logseq builds
    }
  }

  try {
    console.info(`[ai-assistant] /remove: deleting page ${pageName}`);
    try {
      await logseq.Editor.deletePage(pageName);
    } catch (err) {
      console.warn("[ai-assistant] /remove: deletePage failed:", err);
      assistantInfo(
        `Failed to remove the session: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    if (shouldRestoreOpenPage && openPageName) {
      // The redirect may land during or right after deletePage resolves.
      // Check a few times; onRouteChanged also triggers an immediate restore.
      for (let attempt = 0; attempt < 8; attempt++) {
        if (restoreState.stopped) break;
        await new Promise((resolve) =>
          setTimeout(resolve, attempt === 0 ? 100 : 150)
        );
        let nowOpen: string | null = null;
        try {
          nowOpen = await getOpenPageName();
        } catch {
          nowOpen = null;
        }
        if (
          nowOpen &&
          nowOpen.toLowerCase() === openPageName.toLowerCase()
        ) {
          if (restoreState.didRestore) break;
          continue;
        }
        await restoreOpenPage(openPageName, restoreState);
      }
    }

    // Some Logseq builds keep the deleted page in the entity cache for a while,
    // so a lookup right after deletion is informational only.
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      if (await logseq.Editor.getPage(pageName)) {
        console.warn(
          `[ai-assistant] /remove: page ${pageName} is still visible after deletePage (stale cache or refused deletion)`
        );
      }
    } catch {
      // lookup failed — assume the page is gone
    }
  } finally {
    restoreState.stopped = true;
    if (offRoute) {
      try {
        offRoute();
      } catch {
        // hook is already gone
      }
    }
  }

  if (currentSessionPage === pageName) currentSessionPage = null;
  emitAssistantEvent({ type: "session", page: null });
  emitAssistantEvent({ type: "history-changed", page: null });
  assistantInfo(`Session removed: ${pageName}`);
}

async function compressSession(model: string): Promise<void> {
  const pageName = currentSessionPage;
  if (!pageName) {
    assistantInfo("No active session to compress");
    return;
  }

  abortController?.abort();
  const controller = new AbortController();
  abortController = controller;
  const signal = controller.signal;

  try {
    // The progress note lives in the panel only; the graph should not get a
    // temporary status block that a reader could see mid-flight.
    emitAssistantEvent({
      type: "stream",
      page: pageName,
      uuid: "compress",
      text: COMPRESSING_TEXT,
    });

    const tree =
      ((await logseq.Editor.getPageBlocksTree(
        pageName
      )) as unknown as HistoryNode[]) ?? [];
    const history = historyFromTree(tree, 1_000_000);
    if (history.length === 0) {
      emitAssistantEvent({
        type: "stream",
        page: pageName,
        uuid: "compress",
        text: "",
      });
      emitAssistantEvent({ type: "history-changed", page: pageName });
      assistantInfo("Nothing to compress: the session has no messages");
      return;
    }

    const settings = getSettings();
    const result = await chatCompletion({
      baseUrl: settings.apiBaseUrl,
      apiKey: settings.apiKey,
      model,
      messages: [
        { role: "system", content: COMPRESS_SYSTEM_PROMPT },
        ...history,
        {
          role: "user",
          content:
            "Compress the conversation above into the summary. Reply with the summary only.",
        },
      ],
      signal,
    });
    signal.throwIfAborted();

    const summary = toSingleBlockContent(stripThinkTags(result.content));
    if (!summary) throw new Error("Empty summary");

    const metaUuid = findSessionMetaBlock(tree)?.uuid ?? null;
    let removed = 0;
    for (const node of tree) {
      const uuid = String(node.uuid ?? "");
      if (!uuid || uuid === metaUuid) continue;
      try {
        await logseq.Editor.removeBlock(uuid);
        removed++;
      } catch {
        // already gone; keep going
      }
    }

    await logseq.Editor.appendBlockInPage(
      pageName,
      markAssistantContent(summary)
    );
    await refreshAnswerBlockRender();
    emitAssistantEvent({
      type: "stream",
      page: pageName,
      uuid: "compress",
      text: "",
    });
    emitAssistantEvent({ type: "history-changed", page: pageName });
    assistantInfo(`Session compressed: ${removed} blocks → 1 summary block`);
  } catch (err) {
    const aborted = signal.aborted;
    const stop = classifyStop(err, aborted);
    // Nothing technical is written to the graph: show the failure in the panel
    // for this turn only.
    emitAssistantEvent({
      type: "stream-final",
      page: pageName,
      entry: chatEntryFromText(
        `${pageName}#compress-${Date.now()}`,
        stop.text
      ),
    });
    await refreshAnswerBlockRender();
    if (!aborted) {
      assistantInfo(`Compression failed: ${stop.text}`);
    }
  } finally {
    if (abortController === controller) abortController = null;
  }
}

export async function executeSlashCommand(
  name: string,
  model: string
): Promise<void> {
  if (name === "compress") return compressSession(model);
  if (name === "remove") return removeSession();
  if (name === "skill") return createSkillFlow();
  throw new Error(`Unknown command: /${name}`);
}

async function createSkillFlow(): Promise<void> {
  const { page } = await createSkillPage("");
  try {
    logseq.App.pushState("page", { name: page });
  } catch {
    // navigation is cosmetic; the page exists in the graph anyway
  }
  assistantInfo(`Skill page created: ${page}`);
}

function findSessionMetaBlock(
  tree: HistoryNode[]
): { uuid: string; content: string } | null {
  for (const node of tree ?? []) {
    const content = String(node.content ?? "").trim();
    if (!content || !isSessionMetaContent(content)) continue;
    const uuid = String(node.uuid ?? "");
    if (uuid) return { uuid, content };
  }
  return null;
}

export async function persistSessionModel(
  page: string,
  model: string,
  tree?: HistoryNode[]
): Promise<void> {
  const nodes =
    tree ??
    ((await logseq.Editor.getPageBlocksTree(
      page
    )) as unknown as HistoryNode[]) ??
    [];
  const meta = findSessionMetaBlock(nodes);
  if (!meta) return;
  const stored = /(^|\n)\s*model::\s*(.*)/.exec(meta.content)?.[2]?.trim();
  if (stored === model) return;
  await logseq.Editor.upsertBlockProperty(meta.uuid, "model", model);
}

async function routeTool(
  call: ToolCall,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  const route = mcpToolRoute(call.function.name);
  if (!route) {
    if (isWebTool(call.function.name)) {
      // Web tools (F21) are read-only and independent of the graph.
      return executeWebTool(
        call.function.name,
        call.function.arguments,
        signal
      );
    }
    const result = await executeLogseqTool(
      call.function.name,
      call.function.arguments,
      signal
    );
    signal?.throwIfAborted();
    return result;
  }
  const server = parseMcpServers(getSettings().mcpServers).find(
    (item) => item.name === route.server
  );
  if (!server) return `Unknown MCP server: ${route.server}`;
  return callMcpTool(server, route.tool, call.function.arguments, { signal });
}

export function cancelGeneration(): void {
  abortController?.abort();
}

export async function isSessionPageFocused(): Promise<boolean> {
  let mainPageName = "";
  try {
    const entity = await logseq.Editor.getCurrentPage();
    if (entity) {
      const entityRecord = entity as {
        name?: string;
        page?: { name?: string };
      };
      mainPageName = entityRecord.page?.name ?? entityRecord.name ?? "";
    }
  } catch {
    return isParentFocusInsideRightSidebar();
  }
  if (
    mainPageName &&
    !mainPageName.toLowerCase().startsWith(`${SESSION_NAMESPACE}/`)
  ) {
    return isParentFocusInsideRightSidebar();
  }
  return true;
}

function isParentFocusInsideRightSidebar(): boolean {
  try {
    const doc = window.parent.document;
    const active = doc.activeElement;
    const sidebar = doc.getElementById("right-sidebar");
    return Boolean(
      active && sidebar && (active === sidebar || sidebar.contains(active))
    );
  } catch {
    return false;
  }
}

// While an editing session is active in the main editor, a programmatically
// updated block can stay rendered as raw text until the next focus change.
// Exiting edit mode after the final write makes the answer render immediately.
export async function refreshAnswerBlockRender(): Promise<void> {
  try {
    if (!(await isSessionPageFocused())) return;
    await logseq.Editor.exitEditingMode();
  } catch {
    // best-effort; older Logseq builds may not expose the API
  }
}

export function cleanupAssistantUi(): void {
  clearContentInset();
  try {
    const frame = window.frameElement as HTMLIFrameElement | null;
    if (frame) {
      frame.style.transition = "";
      frame.style.transform = "";
    }
  } catch {
    console.warn("[ai-assistant] unable to reset frame styles");
  }
}

export interface SendMessageOptions {
  skill?: Skill | null;
}

export async function sendMessage(
  content: string,
  model: string,
  options?: SendMessageOptions
): Promise<void> {
  abortController?.abort();
  const controller = new AbortController();
  abortController = controller;
  const signal = controller.signal;
  let activePage: string | null = null;
  let unsubscribeConfirm: (() => void) | null = null;
  let activity = createActivity(model);
  // Some OpenAI-compatible servers omit tool-call ids. The same call object is
  // passed to tool-start and tool-end, so remember the generated id per call.
  const toolEntryIds = new WeakMap<ToolCall, string>();
  let toolSeq = 0;
  const publishActivity = (next: ActivityState): void => {
    activity = next;
    setSendState({ activity });
  };
  setSendState({
    phase: "running",
    failed: null,
    failedMessage: null,
    continuation: null,
    activity,
  });

  try {
    let page = currentSessionPage;
    if (!page) {
      page = await createSessionFromMessage(content, model);
      signal.throwIfAborted();
    }
    activePage = page;
    publishActivity(setActivityPage(activity, page));

    const userBlock = await logseq.Editor.appendBlockInPage(page, content);
    emitAssistantEvent({
      type: "message",
      page,
      entry: {
        uuid: String(userBlock?.uuid ?? `${page}#user-${Date.now()}`),
        role: "user",
        content,
      },
    });

    const settings = getSettings();
    let tree: HistoryNode[] = [];
    try {
      tree =
        ((await logseq.Editor.getPageBlocksTree(
          page
        )) as unknown as HistoryNode[]) ?? [];
    } catch {
      tree = [];
    }
    const history = historyFromTree(
      tree,
      settings.historyBlocks || MAX_HISTORY_BLOCKS_FALLBACK
    );
    try {
      await persistSessionModel(page, model, tree);
    } catch (err) {
      console.warn("[ai-assistant] failed to persist session model:", err);
    }

    const preset = settings.toolPreset;
    const fullTools = preset === "full";
    const systemOverride = await readSystemPromptOverride();
    const basePrompt = systemOverride
      ? `${systemOverride}\n\nToday's date: ${new Date().toISOString().slice(0, 10)}.`
      : buildSystemPrompt(
          new Date(),
          fullTools && settings.enableWriteTools,
          preset
        );

    // Without an explicit /skill invocation, advertise the catalog and let
    // the model load a skill itself via the use_skill tool. Skills are one
    // more decision for the model, so they stay in the full preset only.
    const skill = options?.skill ?? null;
    const catalog =
      skill == null && fullTools
        ? buildSkillsCatalog(await listSkills())
        : "";
    const systemPrompt = [
      basePrompt,
      catalog,
      skill ? buildSkillPrompt(skill) : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const tools =
      preset === "off"
        ? []
        : fullTools
          ? [
              ...getLogseqToolSpecs(),
              ...getWebToolSpecs(),
              ...(settings.enableWriteTools ? getWriteToolSpecs() : []),
              ...(catalog ? getSkillToolSpecs() : []),
              ...(await getMcpToolSpecs(
                parseMcpServers(settings.mcpServers),
                { signal }
              )),
            ]
          : getLiteToolSpecs();

    const contextWindow = effectiveContextWindow(
      await detectContextWindow(
        settings.apiBaseUrl,
        settings.apiKey,
        model,
        signal
      ),
      settings.maxContextTokens
    );
    const toolsTokens =
      tools.length > 0 ? estimateTokens(JSON.stringify(tools)) : 0;
    const historyBudget = computeHistoryBudget(
      contextWindow,
      estimateTokens(systemPrompt) + toolsTokens
    );
    const trimmedHistory = trimHistoryToBudget(history, historyBudget);

    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt },
      ...trimmedHistory,
    ];
    setSendState({
      usage: {
        contextTokens: estimateMessagesTokens(messages),
        outputTokens: 0,
      },
    });
    const maxToolRounds = computeMaxToolRounds(
      contextWindow,
      estimateMessagesTokens(messages)
    );

    let lastUpdate = 0;
    let contentAccum = "";
    let lastToolStatus = "";
    const emitStream = (text: string): void => {
      emitAssistantEvent({
        type: "stream",
        page,
        uuid: "stream",
        text,
      });
    };

    // Streaming goes to the panel only. The graph receives the final answer
    // as one block at the end of the turn.
    const updateStreaming = (): void => {
      const now = Date.now();
      if (now - lastUpdate < STREAM_UPDATE_INTERVAL_MS) return;
      lastUpdate = now;
      const normalized = toSingleBlockContent(contentAccum);
      if (!normalized) return;
      emitStream(normalized);
    };

    const setStatus = (text: string): void => {
      publishActivity(setActivityStatus(activity, text));
    };

    const pushNotice = (text: string): void => {
      publishActivity(addActivityNotice(activity, text));
    };

    unsubscribeConfirm = onConfirmRequest((request) => {
      if (request) {
        pushNotice(`Waiting for confirmation: ${request.title}`);
      } else {
        setStatus(lastToolStatus || "Thinking…");
      }
    });

    const sendWithRetry = async (
      msgs: ChatMessage[],
      withTools = true
    ): Promise<ChatResult> => {
      let current = msgs;
      let transientRetried = false;
      let contextRetries = 0;
      for (;;) {
        const promptTokens =
          estimateMessagesTokens(current) + (withTools ? toolsTokens : 0);
        try {
          const result = await chatCompletion({
            baseUrl: settings.apiBaseUrl,
            apiKey: settings.apiKey,
            model,
            messages: current,
            tools: withTools ? tools : [],
            maxTokens: computeResponseTokenBudget(contextWindow, promptTokens),
            signal,
            onDelta: (text) => {
              contentAccum = text;
              updateStreaming();
            },
          });
          if (result.usage?.promptTokens) {
            calibrateTokenEstimate(promptTokens, result.usage.promptTokens);
          }
          return result;
        } catch (err) {
          if (signal.aborted) throw err;
          if (
            isContextOverflowError(err) &&
            contextRetries < CONTEXT_RETRY_ATTEMPTS
          ) {
            const shrunk = shrinkMessagesForOverflow(current);
            if (shrunk.length < current.length) {
              contextRetries += 1;
              current = shrunk;
              contentAccum = "";
              emitStream("");
              pushNotice("Context overflow, retrying with less history…");
              continue;
            }
          }
          const transient =
            err instanceof LlmError
              ? err.status === 0 || err.status >= 500
              : !(err instanceof Error && err.name === "AbortError");
          if (!transient || transientRetried) throw err;
          transientRetried = true;
          pushNotice(
            err instanceof LlmError && err.status > 0
              ? `Retrying (HTTP ${err.status})…`
              : "Retrying (network)…"
          );
          await abortableDelay(1500, signal);
        }
      }
    };

    const loop = await runToolLoop({
      messages,
      tools,
      send: sendWithRetry,
      sendFinal: (msgs) => sendWithRetry(msgs, false),
      execTool: routeTool,
      signal,
      maxIterations: maxToolRounds,
      onEvent: (event) => {
        if (event.type === "request") {
          contentAccum = "";
          emitStream("");
          publishActivity(
            beginRequest(activity, {
              iteration: event.iteration,
              maxIterations: event.maxIterations,
              wrapUp: event.wrapUp,
            })
          );
          return;
        }
        if (event.type === "repeat") {
          pushNotice(`Loop detected: ${event.signature}`);
          return;
        }
        if (event.type === "stall") {
          pushNotice(
            `No progress (${event.rounds}/${STALL_ROUND_LIMIT})`
          );
          return;
        }
        const name = event.call.function.name;
        if (event.type === "tool-start") {
          const summary = describeToolCall(event.call);
          lastToolStatus = `${name}${summary ? `: ${summary}` : ""}`;
          const entryId = event.call.id || `tool-${++toolSeq}`;
          toolEntryIds.set(event.call, entryId);
          publishActivity(
            beginTool(
              activity,
              entryId,
              name,
              summary
            )
          );
          return;
        }
        const entryId = toolEntryIds.get(event.call) ?? event.call.id;
        if (!entryId) return;
        publishActivity(
          finishTool(activity, entryId, {
            ok: event.ok,
            outputLength: event.outputLength,
          })
        );
      },
    });

    const answer =
      stripThinkTags(loop.content).trim() || loop.reasoning.trim();
    const replyText = markAssistantContent(toSingleBlockContent(answer));
    setSendState({
      phase: "idle",
      failed: null,
      failedMessage: null,
      continuation: null,
      usage: {
        contextTokens:
          loop.usage?.promptTokens || estimateMessagesTokens(loop.messages),
        outputTokens:
          loop.usage?.completionTokens || estimateTokens(loop.content),
      },
    });
    publishActivity(finishActivity(activity));
    if (!replyText) {
      const emptyText = loop.messages.some((message) => message.role === "tool")
        ? TOOL_REPLY_TEXT
        : EMPTY_REPLY_TEXT;
      // Nothing is written to the graph for an empty reply; the panel shows an
      // ephemeral system entry so the turn does not look stuck.
      emitAssistantEvent({
        type: "stream-final",
        page,
        entry: chatEntryFromText(`${page}#empty-${Date.now()}`, emptyText),
      });
      await refreshAnswerBlockRender();
      return;
    }

    const appended = await logseq.Editor.appendBlockInPage(page, replyText);
    const replyBlockUuid = appended?.uuid ?? null;
    if (loop.finishReason === "length" && replyBlockUuid) {
      setSendState({
        continuation: { page, blockUuid: replyBlockUuid, model },
      });
    }
    const finalUuid = replyBlockUuid ?? `${page}#reply-${Date.now()}`;
    emitAssistantEvent({
      type: "stream-final",
      page,
      entry: chatEntryFromText(finalUuid, replyText),
    });
    await refreshAnswerBlockRender();
  } catch (err) {
    const aborted = signal.aborted;
    const stop = classifyStop(err, aborted);
    publishActivity(finishActivity(activity));
    // The graph stays clean on failure: render the stop notice in the panel
    // only (it disappears on reload).
    if (activePage) {
      emitAssistantEvent({
        type: "stream-final",
        page: activePage,
        entry: chatEntryFromText(
          `${activePage}#stop-${Date.now()}`,
          stop.text
        ),
      });
    }
    await refreshAnswerBlockRender();
    if (!aborted) {
      setSendState({
        phase: "failed",
        failed: stop,
        failedMessage: content,
      });
      void logseq.UI.showMsg(
        `${ASSISTANT_INFO_PREFIX} ${stop.text}`,
        "error"
      );
    } else {
      setSendState({ phase: "idle" });
    }
  } finally {
    unsubscribeConfirm?.();
    if (abortController === controller) abortController = null;
  }
}

const CONTINUE_PROMPT =
  "Your previous reply was cut off by the output token limit. Continue exactly from where it stopped. Do not repeat text that is already written and do not add a preamble.";

// Appends the rest of a reply that the provider stopped at the output token
// limit (F25). Works on the same block so the answer stays a single message.
export async function continueGeneration(): Promise<void> {
  const continuation = getSendState().continuation;
  if (!continuation || abortController) return;
  const settings = getSettings();
  const controller = new AbortController();
  abortController = controller;
  const signal = controller.signal;
  setSendState({
    phase: "running",
    failed: null,
    failedMessage: null,
    continuation: null,
  });
  try {
    let tree: HistoryNode[] = [];
    try {
      tree =
        ((await logseq.Editor.getPageBlocksTree(
          continuation.page
        )) as unknown as HistoryNode[]) ?? [];
    } catch {
      tree = [];
    }
    const history = historyFromTree(
      tree,
      settings.historyBlocks || MAX_HISTORY_BLOCKS_FALLBACK
    );
    const preset = settings.toolPreset;
    const systemOverride = await readSystemPromptOverride();
    const basePrompt = systemOverride
      ? `${systemOverride}\n\nToday's date: ${new Date().toISOString().slice(0, 10)}.`
      : buildSystemPrompt(
          new Date(),
          preset === "full" && settings.enableWriteTools,
          preset
        );
    const contextWindow = effectiveContextWindow(
      await detectContextWindow(
        settings.apiBaseUrl,
        settings.apiKey,
        continuation.model,
        signal
      ),
      settings.maxContextTokens
    );
    const trimmedHistory = trimHistoryToBudget(
      history,
      computeHistoryBudget(contextWindow, estimateTokens(basePrompt))
    );
    const messages: ChatMessage[] = [
      { role: "system", content: basePrompt },
      ...trimmedHistory,
      { role: "user", content: CONTINUE_PROMPT },
    ];
    const promptTokens = estimateMessagesTokens(messages);
    const result = await chatCompletion({
      baseUrl: settings.apiBaseUrl,
      apiKey: settings.apiKey,
      model: continuation.model,
      messages,
      maxTokens: computeResponseTokenBudget(contextWindow, promptTokens),
      signal,
    });
    signal.throwIfAborted();
    if (result.usage?.promptTokens) {
      calibrateTokenEstimate(promptTokens, result.usage.promptTokens);
    }
    const extra = toSingleBlockContent(stripThinkTags(result.content)).trim();
    if (extra) {
      const block = await logseq.Editor.getBlock(continuation.blockUuid);
      if (block) {
        const existing = stripAssistantMarker(
          String(block.content ?? "")
        ).trim();
        const merged = markAssistantContent(
          toSingleBlockContent([existing, extra].filter(Boolean).join("\n"))
        );
        await logseq.Editor.updateBlock(continuation.blockUuid, merged);
        emitAssistantEvent({
          type: "stream-final",
          page: continuation.page,
          entry: chatEntryFromText(String(continuation.blockUuid), merged),
        });
      }
    }
    setSendState({
      phase: "idle",
      failed: null,
      failedMessage: null,
      continuation:
        result.finishReason === "length"
          ? {
              page: continuation.page,
              blockUuid: continuation.blockUuid,
              model: continuation.model,
            }
          : null,
      usage: {
        contextTokens: result.usage?.promptTokens || promptTokens,
        outputTokens:
          result.usage?.completionTokens || estimateTokens(result.content),
      },
    });
    await refreshAnswerBlockRender();
  } catch (err) {
    const aborted = signal.aborted;
    const stop = classifyStop(err, aborted);
    setSendState({
      phase: "idle",
      failed: null,
      failedMessage: null,
      continuation,
    });
    await refreshAnswerBlockRender();
    if (!aborted) {
      void logseq.UI.showMsg(`${ASSISTANT_INFO_PREFIX} ${stop.text}`, "error");
    }
  } finally {
    if (abortController === controller) abortController = null;
  }
}
