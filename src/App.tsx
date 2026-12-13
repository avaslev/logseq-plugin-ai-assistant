import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelGeneration,
  continueGeneration,
  sendMessage,
  executeSlashCommand,
  getSessionModel,
  getSendState,
  getSentMessages,
  clearFailedSend,
  onSendState,
  syncCurrentSession,
  SESSION_NAMESPACE,
  type SendPhase,
  type SendState,
} from "./chat";
import { matchSlashCommand, skillToCommand, type SlashCommand } from "./commands";
import { pickModel } from "./llm";
import {
  caretOnFirstLine,
  caretOnLastLine,
  historyDown,
  historyUp,
  shouldSubmitOnEnter,
} from "./input";
import {
  expandTextPlaceholders,
  isLargePaste,
  makeTextPlaceholder,
  nextAttachmentId,
  removeTextPlaceholder,
  type TextAttachment,
} from "./paste";
import { formatTokenCount } from "./tokens";
import { findSkill, listSkills, type Skill } from "./skills";
import {
  getPendingConfirm,
  onConfirmRequest,
  resolveConfirm,
  type ConfirmRequest,
} from "./confirm";
import {
  getAvailableModels,
  getDefaultModel,
  onAvailableModels,
  onDefaultModelChanged,
} from "./settings";
import { onAssistantEvent, type AssistantEvent } from "./events";
import type { ChatEntry } from "./format";
import type { ActivityState } from "./activity";
import {
  formatSessionDate,
  formatSessionTitle,
  getRememberedSession,
  listSessions,
  loadSessionEntries,
  openSessionPageInMainView,
  rememberSession,
  type SessionSummary,
} from "./sessions";
import { ChatView, type StreamingEntry } from "./ui/ChatView";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { useAssistantPanel } from "./ui/useAssistantPanel";

const MAX_TEXTAREA_HEIGHT = 200;

function focusFormField(field: HTMLTextAreaElement | null): void {
  try {
    (window.frameElement as HTMLElement | null)?.focus();
  } catch {
    window.focus();
  }
  field?.focus();
}

function upsertEntry(entries: ChatEntry[], entry: ChatEntry): ChatEntry[] {
  const index = entries.findIndex((item) => item.uuid === entry.uuid);
  if (index === -1) return [...entries, entry];
  const next = entries.slice();
  next[index] = entry;
  return next;
}

function App() {
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState("");
  const [sessionPage, setSessionPage] = useState<string | null>(() =>
    getRememberedSession()
  );
  const sessionPageRef = useRef<string | null>(sessionPage);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  // Bumped whenever the user starts a new turn so the chat scrolls back to the
  // latest message even if they were reading the history above.
  const [scrollSignal, setScrollSignal] = useState(0);
  const requestScrollToLatest = useCallback(() => {
    setScrollSignal((value) => value + 1);
  }, []);
  const [streaming, setStreaming] = useState<StreamingEntry | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [models, setModels] = useState<string[]>(getAvailableModels());
  const [selectedModel, setSelectedModel] = useState<string>(() =>
    getDefaultModel()
  );

  // F17: pending confirmation request
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(
    () => getPendingConfirm()
  );
  // F15/F8: send phase, failure and token usage
  const [sendPhase, setSendPhase] = useState<SendPhase>(() =>
    getSendState().phase
  );
  const [failedMessage, setFailedMessage] = useState<string | null>(() =>
    getSendState().failedMessage
  );
  const [usage, setUsage] = useState<SendState["usage"]>(() =>
    getSendState().usage
  );
  const [continuation, setContinuation] = useState<SendState["continuation"]>(
    () => getSendState().continuation
  );
  const [activity, setActivity] = useState<ActivityState | null>(
    () => getSendState().activity
  );
  // F18: skills as dynamic slash commands
  const [skills, setSkills] = useState<SlashCommand[]>([]);
  // F22: sent-message history navigation
  const [historyEntries, setHistoryEntries] = useState<string[]>([]);
  const historyIndexRef = useRef<number | null>(null);
  const savedDraftRef = useRef<string>("");
  // F23: collapsed large text pastes
  const [textAttachments, setTextAttachments] = useState<TextAttachment[]>([]);

  const loadMessages = useCallback(async (page: string | null) => {
    if (!page) {
      setMessages([]);
      setStreaming(null);
      setLoadingHistory(false);
      return;
    }
    setLoadingHistory(true);
    try {
      const entries = await loadSessionEntries(page);
      if (sessionPageRef.current !== page) return;
      setMessages(entries);
      setStreaming(null);
    } finally {
      if (sessionPageRef.current === page) setLoadingHistory(false);
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      setSessions(await listSessions());
    } catch (err) {
      console.warn("[ai-assistant] unable to refresh sessions:", err);
    }
  }, []);

  const selectSession = useCallback(
    (name: string | null) => {
      sessionPageRef.current = name;
      setSessionPage(name);
      syncCurrentSession(name);
      rememberSession(name);
      setSessionsOpen(false);
      setStreaming(null);
      if (name) {
        void getSessionModel(name).then((stored) => {
          if (sessionPageRef.current !== name) return;
          setSelectedModel(
            pickModel(stored, getAvailableModels(), getDefaultModel())
          );
        });
      }
      void loadMessages(name);
      requestAnimationFrame(() => focusFormField(fieldRef.current));
    },
    [loadMessages]
  );

  const panel = useAssistantPanel({
    onOpened: () => {
      void refreshSessions();
      void loadMessages(sessionPageRef.current);
      focusFormField(fieldRef.current);
    },
  });

  useEffect(() => onAvailableModels(setModels), []);

  useEffect(
    () =>
      onConfirmRequest((request) => {
        setConfirmRequest(request);
        if (request) fieldRef.current?.blur();
      }),
    []
  );

  useEffect(
    () =>
      onSendState((state) => {
        setSendPhase(state.phase);
        setUsage(state.usage);
        setFailedMessage(state.failedMessage);
        setContinuation(state.continuation);
        setActivity(state.activity);
        if (state.phase !== "running") setStreaming(null);
      }),
    []
  );

  // Live updates from the graph writer. The graph stays the source of truth:
  // events only mirror what chat.ts has just written.
  useEffect(() => {
    const off = onAssistantEvent((event: AssistantEvent) => {
      switch (event.type) {
        case "session": {
          if (event.page === sessionPageRef.current) return;
          sessionPageRef.current = event.page;
          setSessionPage(event.page);
          syncCurrentSession(event.page);
          rememberSession(event.page);
          setStreaming(null);
          setMessages([]);
          void refreshSessions();
          break;
        }
        case "message": {
          if (event.page !== sessionPageRef.current) return;
          setMessages((prev) => upsertEntry(prev, event.entry));
          break;
        }
        case "stream": {
          if (event.page !== sessionPageRef.current) return;
          setStreaming(
            event.text ? { uuid: event.uuid, text: event.text } : null
          );
          break;
        }
        case "stream-final": {
          if (event.page !== sessionPageRef.current) return;
          setStreaming(null);
          setMessages((prev) => upsertEntry(prev, event.entry));
          void refreshSessions();
          break;
        }
        case "history-changed": {
          if (event.page && event.page !== sessionPageRef.current) return;
          void loadMessages(sessionPageRef.current);
          void refreshSessions();
          break;
        }
      }
    });
    return off;
  }, [loadMessages, refreshSessions]);

  // Restore the last session (if it still exists) and populate the list.
  useEffect(() => {
    syncCurrentSession(sessionPageRef.current);
    void refreshSessions();
    const stored = sessionPageRef.current;
    if (!stored) return;
    void (async () => {
      const entity = await logseq.Editor.getPage(stored).catch(() => null);
      if (!entity) {
        if (sessionPageRef.current === stored) selectSession(null);
        return;
      }
      await loadMessages(stored);
    })();
  }, [loadMessages, refreshSessions, selectSession]);

  // Sessions belong to the current graph; do not keep a page name from the
  // previous graph in memory.
  useEffect(() => {
    try {
      const off = logseq.App.onCurrentGraphChanged(() => {
        selectSession(null);
        void refreshSessions();
      });
      return () => {
        if (typeof off === "function") off();
      };
    } catch {
      return undefined;
    }
  }, [selectSession, refreshSessions]);

  // Escape closes the session picker before the panel itself.
  useEffect(() => {
    if (!sessionsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setSessionsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [sessionsOpen]);

  const loadSkills = useCallback(async (force = false) => {
    try {
      // Cached by default (3s TTL in skills.ts) so typing "/" is cheap;
      // pass force=true to bypass the cache.
      const list = await listSkills(force);
      setSkills(list.map(skillToCommand));
    } catch {
      // skill listing is best-effort
    }
  }, []);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills, sessionPage]);

  const loadHistory = useCallback(async (page: string | null) => {
    if (!page) {
      setHistoryEntries([]);
      historyIndexRef.current = null;
      return;
    }
    const entries = await getSentMessages(page);
    setHistoryEntries(entries);
    historyIndexRef.current = null;
  }, []);

  useEffect(() => {
    void loadHistory(sessionPage);
  }, [loadHistory, sessionPage]);

  useEffect(
    () =>
      onDefaultModelChanged((model) => {
        if (!sessionPageRef.current) setSelectedModel(model);
      }),
    []
  );

  const autoResize = useCallback(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = "auto";
    const height = Math.min(field.scrollHeight, MAX_TEXTAREA_HEIGHT);
    field.style.height = `${height}px`;
    field.style.overflowY =
      field.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
  }, []);

  // Escape cancels the pending confirmation (F17).
  useEffect(() => {
    if (!confirmRequest) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        resolveConfirm(false);
        focusFormField(fieldRef.current);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmRequest]);

  // Escape closes the panel when no confirmation is open.
  useEffect(() => {
    if (!panel.isOpen || confirmRequest) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      void panel.close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [panel.isOpen, panel.close, confirmRequest]);

  const model = selectedModel || getDefaultModel();

  const resetHistoryNav = (): void => {
    historyIndexRef.current = null;
    savedDraftRef.current = "";
  };

  const appendHistoryEntry = (text: string): void => {
    setHistoryEntries((prev) =>
      prev[prev.length - 1] === text ? prev : [...prev, text]
    );
    resetHistoryNav();
  };

  const runCommand = async (name: string): Promise<void> => {
    setPending(true);
    setDraft("");
    requestScrollToLatest();
    try {
      await executeSlashCommand(name, model);
      if (name === "skill") void loadSkills();
    } catch (err) {
      void logseq.UI.showMsg(
        `AI assistant: ${err instanceof Error ? err.message : String(err)}`,
        "error"
      );
    } finally {
      setPending(false);
      void refreshSessions();
      autoResize();
    }
  };

  const runMessage = async (
    text: string,
    historyText = text,
    skill: Skill | null = null
  ): Promise<void> => {
    setPending(true);
    setDraft("");
    setTextAttachments([]);
    resetHistoryNav();
    requestScrollToLatest();
    try {
      await sendMessage(text, model, { skill });
      appendHistoryEntry(historyText);
    } catch (err) {
      void logseq.UI.showMsg(
        `AI assistant: ${err instanceof Error ? err.message : String(err)}`,
        "error"
      );
    } finally {
      setPending(false);
      void refreshSessions();
      autoResize();
    }
  };

  const handleSend = async () => {
    const raw = draft;
    const text = raw.trim();
    if (!text || pending || confirmRequest) return;

    // F23: expand collapsed large-text placeholders before anything else.
    const expansion = expandTextPlaceholders(raw, textAttachments);
    if (expansion.orphanIds.length > 0) {
      setTextAttachments((prev) =>
        prev.filter((a) => !expansion.orphanIds.includes(a.id))
      );
    }
    const fullText = expansion.content.trim();
    if (!fullText) return;

    const cmd = matchSlashCommand(fullText, skills);
    if (cmd) {
      if (!cmd.exact) {
        setDraft(`/${cmd.name}`);
        autoResize();
        return;
      }
      if (cmd.extra) {
        // Skill invocation (F18): the rest of the line is the user request.
        const rest = fullText.slice(1 + cmd.name.length).trim();
        if (!rest) {
          void logseq.UI.showMsg(
            `AI assistant: type a request after /${cmd.name}`,
            "warning"
          );
          return;
        }
        try {
          const skill = await findSkill(cmd.name);
          if (!skill) {
            void logseq.UI.showMsg(
              `AI assistant: skill "${cmd.name}" not found`,
              "error"
            );
            return;
          }
          await runMessage(rest, fullText, skill);
        } catch (err) {
          void logseq.UI.showMsg(
            `AI assistant: ${err instanceof Error ? err.message : String(err)}`,
            "error"
          );
        }
        return;
      }
      await runCommand(cmd.name);
      return;
    }

    await runMessage(fullText);
  };

  // F15: retry the last failed message as-is.
  const handleRetry = async () => {
    const text = failedMessage;
    if (!text || pending) return;
    clearFailedSend();
    await runMessage(text);
  };

  // F25: append the rest of a reply cut off by the output token limit.
  const handleContinue = async () => {
    if (pending || !continuation) return;
    setPending(true);
    requestScrollToLatest();
    try {
      await continueGeneration();
    } finally {
      setPending(false);
      void refreshSessions();
      autoResize();
    }
  };

  const canSend = !pending && !!draft.trim();
  const slash = matchSlashCommand(draft, skills);

  const sendButtonStyle = pending
    ? {
        backgroundColor: "var(--ls-primary-accent-color, #6366f1)",
        color: "var(--ls-primary-accent-text-color, #ffffff)",
      }
    : canSend
      ? {
          backgroundColor: "var(--ls-primary-accent-color, #6366f1)",
          color: "var(--ls-primary-accent-text-color, #ffffff)",
        }
      : {
          backgroundColor: "var(--ls-secondary-background-color, transparent)",
          color: "var(--ls-secondary-text-color, #9ca3af)",
        };

  const handleButtonClick = () => {
    if (pending) {
      cancelGeneration();
      return;
    }
    void handleSend();
  };

  // F23: collapse a large pasted text into a placeholder token.
  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const text = event.clipboardData.getData("text/plain");
    if (!text || !isLargePaste(text)) return;
    event.preventDefault();
    const id = nextAttachmentId();
    const placeholder = makeTextPlaceholder(id, text.length);
    setTextAttachments((prev) => [...prev, { id, content: text }]);
    const field = event.currentTarget;
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    const next =
      field.value.slice(0, start) + placeholder + field.value.slice(end);
    setDraft(next);
    const caret = start + placeholder.length;
    requestAnimationFrame(() => {
      fieldRef.current?.setSelectionRange(caret, caret);
    });
    autoResize();
  };

  // F23: removing a chip drops the attachment and its placeholder token.
  const removeAttachment = (id: string) => {
    setTextAttachments((prev) => prev.filter((a) => a.id !== id));
    setDraft((prev) => removeTextPlaceholder(prev, id));
    autoResize();
  };

  // F22: arrow-key history navigation helpers.
  const navigateHistory = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
    direction: "up" | "down"
  ) => {
    const field = event.currentTarget;
    const caret = field.selectionStart ?? 0;
    if (direction === "up" && !caretOnFirstLine(field.value, caret)) return;
    if (direction === "down" && !caretOnLastLine(field.value, caret)) return;
    const result =
      direction === "up"
        ? historyUp({
            entries: historyEntries,
            index: historyIndexRef.current,
            draft: field.value,
          })
        : historyDown({
            entries: historyEntries,
            index: historyIndexRef.current,
            draft:
              historyIndexRef.current === null
                ? field.value
                : savedDraftRef.current,
          });
    if (!result) return;
    event.preventDefault();
    if (direction === "up" && historyIndexRef.current === null) {
      savedDraftRef.current = field.value;
    }
    historyIndexRef.current = result.index;
    setDraft(result.text);
    const caretPos = direction === "up" ? 0 : result.text.length;
    requestAnimationFrame(() => {
      fieldRef.current?.setSelectionRange(caretPos, caretPos);
    });
    autoResize();
  };

  const confirmCancel = () => {
    resolveConfirm(false);
    focusFormField(fieldRef.current);
  };

  const confirmOk = () => {
    resolveConfirm(true);
    focusFormField(fieldRef.current);
  };

  const openSessionsPicker = () => {
    setSessionsOpen((open) => !open);
    void refreshSessions();
  };

  const openCurrentPage = () => {
    if (!sessionPage) return;
    void openSessionPageInMainView(sessionPage);
  };

  return (
    <div
      className="ai-assistant-panel pointer-events-auto relative flex h-full w-full flex-col overflow-hidden"
      style={{
        backgroundColor: "var(--ls-primary-background-color, #111827)",
        borderLeft: "1px solid var(--ls-border-color, #374151)",
        color: "var(--ls-primary-text-color, #e5e7eb)",
      }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the assistant panel"
        title="Drag to resize"
        onPointerDown={panel.startResize}
        className="ai-assistant-resize-handle absolute bottom-0 left-0 top-0 z-30 w-1.5 cursor-col-resize"
        style={{ touchAction: "none" }}
      />
      <header
        className="flex items-center gap-1 border-b px-2 py-1.5"
        style={{ borderColor: "var(--ls-border-color, #374151)" }}
      >
        <div
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
          style={{
            backgroundColor: "var(--ls-secondary-background-color, #27272a)",
            color: "var(--ls-primary-accent-color, #6366f1)",
          }}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 8V4H8" />
            <rect width="16" height="12" x="4" y="8" rx="2" />
            <path d="M2 14h2" />
            <path d="M20 14h2" />
            <path d="M15 13v2" />
            <path d="M9 13v2" />
          </svg>
        </div>
        <button
          type="button"
          className="min-w-0 flex-1 rounded px-1 py-0.5 text-left hover:opacity-80"
          onClick={openSessionsPicker}
          title="Switch session"
        >
          <div className="truncate text-xs font-medium">
            {sessionPage ? formatSessionTitle(sessionPage) : "New chat"}
          </div>
          <div
            className="truncate text-[10px]"
            style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
          >
            {sessionPage ?? `${SESSION_NAMESPACE}/…`}
          </div>
        </button>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:opacity-80 disabled:opacity-40"
          onClick={() => selectSession(null)}
          title="New chat"
          disabled={!sessionPage && messages.length === 0}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M12 5v14" />
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:opacity-80 disabled:opacity-40"
          onClick={openCurrentPage}
          title="Open the session page in the graph"
          disabled={!sessionPage}
        >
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
          >
            <path d="M15 3h6v6" />
            <path d="M10 14 21 3" />
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          </svg>
        </button>
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded hover:opacity-80"
          onClick={() => void panel.close()}
          title="Close the assistant panel"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>
      </header>

      {sessionsOpen ? (
        <>
          <button
            type="button"
            aria-label="Close session list"
            className="absolute inset-0 z-10 cursor-default"
            style={{ backgroundColor: "transparent" }}
            onClick={() => setSessionsOpen(false)}
          />
          <div
            className="absolute left-2 right-2 top-12 z-20 max-h-[60vh] overflow-y-auto rounded-md border py-1 shadow-xl"
            style={{
              backgroundColor: "var(--ls-primary-background-color, #111827)",
              borderColor: "var(--ls-border-color, #374151)",
            }}
          >
            <button
              type="button"
              className="flex w-full items-center justify-between px-2 py-1.5 text-left text-xs hover:opacity-80"
              onClick={() => selectSession(null)}
            >
              <span className="font-medium">New chat</span>
              <span
                className="text-[10px]"
                style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
              >
                start fresh
              </span>
            </button>
            <div
              className="my-1 border-t"
              style={{ borderColor: "var(--ls-border-color, #374151)" }}
            />
            {sessions.length === 0 ? (
              <div
                className="px-2 py-2 text-[10px]"
                style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
              >
                No saved sessions yet.
              </div>
            ) : (
              sessions.map((session) => (
                <button
                  key={session.name}
                  type="button"
                  className="flex w-full items-center gap-2 px-2 py-1.5 text-left hover:opacity-80"
                  style={{
                    backgroundColor:
                      session.name === sessionPage
                        ? "var(--ls-secondary-background-color, #27272a)"
                        : "transparent",
                  }}
                  onClick={() => selectSession(session.name)}
                  title={session.name}
                >
                  <span className="min-w-0 flex-1 truncate text-xs">
                    {session.title}
                  </span>
                  <span
                    className="shrink-0 text-[10px]"
                    style={{
                      color: "var(--ls-secondary-text-color, #9ca3af)",
                    }}
                  >
                    {formatSessionDate(session.updatedAt)}
                  </span>
                </button>
              ))
            )}
          </div>
        </>
      ) : null}

      <ChatView
        messages={messages}
        streaming={streaming}
        running={pending || sendPhase === "running"}
        loading={loadingHistory}
        sessionPage={sessionPage}
        scrollSignal={scrollSignal}
        activity={
          activity && activity.page === sessionPage ? activity : null
        }
      />

      <form
        ref={formRef}
        className="relative flex w-full flex-col gap-1 border-t p-1.5"
        style={{
          backgroundColor: "var(--ls-secondary-background-color, transparent)",
          borderTopColor: "var(--ls-border-color, #52525b)",
          color: "var(--ls-primary-text-color, #e5e7eb)",
        }}
        onSubmit={(e) => {
          e.preventDefault();
          handleSend();
        }}
      >
        {textAttachments.length > 0 ? (
          <div className="flex flex-wrap gap-1 px-0.5">
            {textAttachments.map((attachment) => (
              <span
                key={attachment.id}
                className="flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]"
                style={{
                  borderColor: "var(--ls-secondary-border-color, #6b7280)",
                  color: "var(--ls-secondary-text-color, #9ca3af)",
                }}
              >
                {`inserted text, ${attachment.content.length.toLocaleString("en-US").replace(/,/g, " ")} chars`}
                <button
                  type="button"
                  className="hover:opacity-80"
                  title="Remove inserted text"
                  onClick={() => removeAttachment(attachment.id)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div
          className="ai-assistant-box flex items-end gap-1 rounded-md border p-1"
          style={{
            backgroundColor: "var(--ls-primary-background-color, transparent)",
            borderColor: "var(--ls-secondary-border-color, #6b7280)",
          }}
        >
          <div className="relative min-w-0 flex-1">
            <textarea
              ref={fieldRef}
              rows={1}
              value={draft}
              placeholder="Type a message…"
              className="max-h-[200px] w-full resize-none bg-transparent px-1 py-0.5 text-sm outline-none"
              style={{
                color: "var(--ls-primary-text-color, currentColor)",
              }}
              onChange={(e) => {
                setDraft(e.target.value);
                // Refresh the skill list while typing a slash command
                // (cached, so this is cheap on every keystroke).
                if (e.target.value.startsWith("/")) void loadSkills();
                autoResize();
              }}
              onScroll={(e) => {
                if (ghostRef.current) {
                  ghostRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Tab" && slash && !slash.exact) {
                  e.preventDefault();
                  setDraft(`/${slash.name}`);
                  autoResize();
                  return;
                }
                if (
                  e.key === "ArrowUp" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  navigateHistory(e, "up");
                  if (e.defaultPrevented) return;
                }
                if (
                  e.key === "ArrowDown" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  navigateHistory(e, "down");
                  if (e.defaultPrevented) return;
                }
                if (
                  shouldSubmitOnEnter({
                    key: e.key,
                    shiftKey: e.shiftKey,
                    isComposing: e.nativeEvent.isComposing,
                    keyCode: e.nativeEvent.keyCode,
                  })
                ) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            {slash && !slash.exact && slash.complete ? (
              <div
                ref={ghostRef}
                aria-hidden
                className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap px-1 py-0.5 text-sm"
                style={{
                  color: "var(--ls-secondary-text-color, #9ca3af)",
                  opacity: 0.75,
                }}
              >
                <span className="invisible">{draft}</span>
                <span>{slash.complete}</span>
              </div>
            ) : null}
          </div>
          {sendPhase === "failed" && failedMessage && !pending ? (
            <button
              type="button"
              onClick={() => void handleRetry()}
              className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:opacity-90"
              style={{
                backgroundColor:
                  "var(--ls-secondary-background-color, transparent)",
                color: "var(--ls-error-color, #ef4444)",
              }}
              title="Retry last message"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            </button>
          ) : null}
          {continuation && !pending ? (
            <button
              type="button"
              onClick={() => void handleContinue()}
              className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:opacity-90"
              style={{
                backgroundColor:
                  "var(--ls-secondary-background-color, transparent)",
                color: "var(--ls-primary-accent-color, #6366f1)",
              }}
              title="Continue the truncated reply"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 5v14" />
                <path d="m19 12-7 7-7-7" />
              </svg>
            </button>
          ) : null}
          <button
            type="button"
            disabled={!pending && !canSend}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleButtonClick}
            className="mb-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full hover:opacity-90 disabled:opacity-50"
            style={sendButtonStyle}
            title={pending ? "Stop generation" : "Send (Enter)"}
          >
            {pending ? (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <rect x="6" y="6" width="12" height="12" rx="1.5" />
              </svg>
            ) : (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="m5 12 7-7 7 7" />
                <path d="M12 19V5" />
              </svg>
            )}
          </button>
        </div>
        <div
          className="flex items-center justify-between gap-2 px-1"
          style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
        >
          <span className="truncate text-[10px]">
            Enter to send · Shift+Enter newline
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {usage ? (
              <span className="text-[10px]" title="Estimated tokens">
                ≈{formatTokenCount(usage.contextTokens)} ctx ·{" "}
                {formatTokenCount(usage.outputTokens)} out
              </span>
            ) : null}
            <select
              className="ai-assistant-model-select max-w-[160px] bg-transparent text-[10px] outline-none"
              style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              title="Model for this session"
            >
              {(models.length > 0
                ? models
                : selectedModel
                  ? [selectedModel]
                  : ["—"]
              ).map((modelName) => (
                <option key={modelName} value={modelName}>
                  {modelName}
                </option>
              ))}
            </select>
          </span>
        </div>
      </form>

      {confirmRequest ? (
        <ConfirmDialog
          request={confirmRequest}
          onCancel={confirmCancel}
          onConfirm={confirmOk}
        />
      ) : null}
    </div>
  );
}

export default App;
