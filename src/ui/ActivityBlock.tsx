import React, { useEffect, useState } from "react";

import {
  formatActivityChars,
  formatActivityDuration,
  summarizeTools,
  type ActivityEntry,
  type ActivityState,
} from "../activity";

// Live, panel-only trace of the current turn. It never reaches the graph: the
// page receives the final answer block. Once the turn ends the card collapses
// into one summary line above the answer.
export function ActivityBlock({ activity }: { activity: ActivityState }) {
  const [open, setOpen] = useState(activity.endedAt === null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setOpen(activity.endedAt === null);
  }, [activity.startedAt, activity.endedAt]);

  useEffect(() => {
    if (activity.endedAt !== null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activity.startedAt, activity.endedAt]);

  const elapsed = Math.max(
    0,
    (activity.endedAt ?? now) - activity.startedAt
  );
  const tools = summarizeTools(activity);
  const requestLabel = activity.requests === 1 ? "request" : "requests";
  const toolLabel = activity.tools === 1 ? "tool" : "tools";

  return (
    <div
      className="rounded-lg border px-2 py-1 text-xs"
      style={{
        borderColor: "var(--ls-border-color, #374151)",
        backgroundColor: "var(--ls-secondary-background-color, #1f2937)",
        color: "var(--ls-primary-text-color, #e5e7eb)",
      }}
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">Activity</span>
          <span style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}>
            {" · "}
            {activity.requests} {requestLabel}
            {" · "}
            {activity.tools} {toolLabel}
            {" · "}
            {formatActivityDuration(elapsed)}
          </span>
        </span>
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="shrink-0 transition-transform"
          style={{
            transform: open ? "rotate(180deg)" : "none",
            color: "var(--ls-secondary-text-color, #9ca3af)",
          }}
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {activity.endedAt === null && activity.status ? (
        <div
          className="mt-0.5 truncate px-0.5 text-[10px]"
          style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
          title={activity.status}
        >
          {activity.status}
        </div>
      ) : null}

      {open ? (
        <div className="mt-1 max-h-56 space-y-1 overflow-y-auto pr-1">
          {tools.length > 0 ? (
            <div
              className="truncate text-[10px]"
              style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
              title={tools
                .map((tool) => `${tool.name} ×${tool.count}`)
                .join(" · ")}
            >
              {tools.map((tool) => `${tool.name} ×${tool.count}`).join(" · ")}
            </div>
          ) : null}
          {activity.entries.length === 0 ? (
            <div
              className="px-0.5 text-[10px]"
              style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
            >
              Waiting for the first request…
            </div>
          ) : (
            activity.entries.map((entry) => (
              <ActivityRow key={entry.id} entry={entry} />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function ActivityRow({ entry }: { entry: ActivityEntry }) {
  const muted = { color: "var(--ls-secondary-text-color, #9ca3af)" };
  if (entry.kind === "notice") {
    return (
      <div className="px-0.5 text-[10px]" style={muted}>
        {entry.label}
      </div>
    );
  }

  return (
    <div className="flex items-start gap-1.5 px-0.5 text-[10px]">
      <span className="min-w-0 flex-1">
        <span
          className={
            entry.kind === "tool" ? "font-mono font-medium" : "font-medium"
          }
        >
          {entry.label}
        </span>
        {entry.detail ? (
          <span className="truncate" style={muted} title={entry.detail}>
            {" "}
            {entry.detail}
          </span>
        ) : null}
      </span>
      {entry.kind === "tool" ? (
        <span className="shrink-0" style={muted}>
          {entry.ok === undefined
            ? "running…"
            : `${entry.ok ? "ok" : "failed"} · ${formatActivityChars(
                entry.outputLength ?? 0
              )}${entry.durationMs != null ? ` · ${formatActivityDuration(entry.durationMs)}` : ""}`}
        </span>
      ) : null}
    </div>
  );
}
