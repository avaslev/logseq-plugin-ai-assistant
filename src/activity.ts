// Live trace of one assistant turn: how many LLM requests were made, which
// tools ran, how long they took and whether they succeeded. It exists only in
// the panel and is never written into the graph — the page gets the final
// answer block only.

export type ActivityEntryKind = "request" | "tool" | "notice";

export interface ActivityEntry {
  id: string;
  kind: ActivityEntryKind;
  label: string;
  detail?: string;
  ok?: boolean;
  outputLength?: number;
  startedAt: number;
  durationMs?: number;
}

export interface ActivityState {
  page: string | null;
  model: string;
  startedAt: number;
  endedAt: number | null;
  requests: number;
  tools: number;
  status: string | null;
  entries: ActivityEntry[];
}

export interface RequestActivity {
  iteration: number;
  maxIterations: number;
  wrapUp?: boolean;
}

export interface ToolActivityResult {
  ok: boolean;
  outputLength: number;
}

export function createActivity(
  model: string,
  page: string | null = null,
  now = Date.now()
): ActivityState {
  return {
    page,
    model,
    startedAt: now,
    endedAt: null,
    requests: 0,
    tools: 0,
    status: null,
    entries: [],
  };
}

export function setActivityPage(
  state: ActivityState,
  page: string
): ActivityState {
  return { ...state, page };
}

export function beginRequest(
  state: ActivityState,
  request: RequestActivity,
  now = Date.now()
): ActivityState {
  const label = request.wrapUp
    ? "Wrap-up request"
    : `Request ${request.iteration}`;
  return {
    ...state,
    requests: state.requests + 1,
    status: `${label} → ${state.model}`,
    entries: [
      ...state.entries,
      {
        id: `request-${request.iteration}-${now}`,
        kind: "request",
        label,
        detail: state.model,
        startedAt: now,
      },
    ],
  };
}

export function beginTool(
  state: ActivityState,
  id: string,
  name: string,
  detail = "",
  now = Date.now()
): ActivityState {
  return {
    ...state,
    tools: state.tools + 1,
    status: `Running ${name}${detail ? `: ${detail}` : ""}`,
    entries: [
      ...state.entries,
      {
        id,
        kind: "tool",
        label: name,
        detail: detail || undefined,
        startedAt: now,
      },
    ],
  };
}

export function finishTool(
  state: ActivityState,
  id: string,
  result: ToolActivityResult,
  now = Date.now()
): ActivityState {
  let changed = false;
  const entries = state.entries.map((entry) => {
    if (entry.id !== id || entry.kind !== "tool") return entry;
    changed = true;
    return {
      ...entry,
      ok: result.ok,
      outputLength: result.outputLength,
      durationMs: Math.max(0, now - entry.startedAt),
    };
  });
  if (!changed) return state;
  const entry = entries.find((item) => item.id === id && item.kind === "tool");
  return {
    ...state,
    status: entry
      ? `${entry.label}: ${result.ok ? "ok" : "failed"} · ${formatActivityChars(
          result.outputLength
        )}`
      : state.status,
    entries,
  };
}

export function addActivityNotice(
  state: ActivityState,
  text: string,
  now = Date.now()
): ActivityState {
  return {
    ...state,
    status: text,
    entries: [
      ...state.entries,
      {
        id: `notice-${now}-${state.entries.length}`,
        kind: "notice",
        label: text,
        startedAt: now,
      },
    ],
  };
}

export function setActivityStatus(
  state: ActivityState,
  status: string | null
): ActivityState {
  return { ...state, status };
}

export function finishActivity(
  state: ActivityState,
  now = Date.now()
): ActivityState {
  return { ...state, endedAt: now, status: null };
}

// Tool names with call counts, in first-seen order.
export function summarizeTools(state: ActivityState): Array<{
  name: string;
  count: number;
}> {
  const counts = new Map<string, number>();
  for (const entry of state.entries) {
    if (entry.kind !== "tool") continue;
    counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
  }
  return Array.from(counts, ([name, count]) => ({ name, count }));
}

export function formatActivityChars(length: number): string {
  if (length < 1000) return String(length);
  return `${(length / 1000).toFixed(1)}k`;
}

export function formatActivityDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}
