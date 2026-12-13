import React, { useEffect, useRef } from "react";
import type { ActivityState } from "../activity";
import type { ChatEntry } from "../format";
import { isTransientStatus } from "../format";
import { ActivityBlock } from "./ActivityBlock";
import { RichText } from "./RichText";

export interface StreamingEntry {
  uuid: string;
  text: string;
}

interface ChatViewProps {
  messages: ChatEntry[];
  streaming: StreamingEntry | null;
  running: boolean;
  loading: boolean;
  sessionPage: string | null;
  // Incremented when the user starts a new turn; forces the view to the bottom.
  scrollSignal: number;
  // Panel-only trace of the current turn; null for historical messages.
  activity: ActivityState | null;
}

export function ChatView({
  messages,
  streaming,
  running,
  loading,
  sessionPage,
  scrollSignal,
  activity,
}: ChatViewProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const isNearBottom = (): boolean => {
    const scroller = scrollerRef.current;
    if (!scroller) return true;
    return (
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90
    );
  };

  const scrollToBottom = (): void => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    scroller.scrollTop = scroller.scrollHeight;
  };

  useEffect(() => {
    stickToBottomRef.current = true;
    requestAnimationFrame(scrollToBottom);
  }, [sessionPage]);

  useEffect(() => {
    if (loading) return;
    stickToBottomRef.current = true;
    requestAnimationFrame(scrollToBottom);
  }, [loading]);

  // Sending a message is an explicit user action: always jump back to the
  // latest message, even when the user was reading the history above.
  useEffect(() => {
    stickToBottomRef.current = true;
    requestAnimationFrame(scrollToBottom);
  }, [scrollSignal]);

  useEffect(() => {
    if (stickToBottomRef.current) requestAnimationFrame(scrollToBottom);
  }, [messages, streaming, running, activity]);

  if (loading) {
    return (
      <div
        className="flex flex-1 items-center justify-center text-xs"
        style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
      >
        Loading messages…
      </div>
    );
  }

  if (!sessionPage && messages.length === 0) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
        style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
      >
        <div
          className="flex h-12 w-12 items-center justify-center rounded-full"
          style={{
            backgroundColor: "var(--ls-secondary-background-color, #27272a)",
            color: "var(--ls-primary-accent-color, #6366f1)",
          }}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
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
        <div className="text-sm font-medium" style={{ color: "var(--ls-primary-text-color, #e5e7eb)" }}>
          Start a new conversation
        </div>
        <div className="max-w-[260px] text-xs leading-relaxed">
          Messages are saved as regular pages in your graph. Pick an existing
          session above or type below.
        </div>
      </div>
    );
  }

  const streamingText = streaming?.text?.trim() ?? "";
  const streamingIsStatus =
    streaming !== null && isTransientStatus(streamingText);
  // Keep the activity card above the answer of the current turn: split the
  // history after the last user message.
  const lastUserIndex = messages.reduce(
    (last, message, index) => (message.role === "user" ? index : last),
    -1
  );
  const beforeActivity =
    lastUserIndex >= 0 ? messages.slice(0, lastUserIndex + 1) : messages;
  const afterActivity =
    lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];

  return (
    <div
      ref={scrollerRef}
      onScroll={() => {
        stickToBottomRef.current = isNearBottom();
      }}
      className="flex-1 space-y-3 overflow-y-auto px-3 py-3 min-h-0"
    >
      {beforeActivity.map((message) => (
        <MessageRow key={message.uuid} message={message} />
      ))}

      {activity ? <ActivityBlock activity={activity} /> : null}

      {afterActivity.map((message) => (
        <MessageRow key={message.uuid} message={message} />
      ))}

      {streamingText ? (
        streamingIsStatus ? (
          <div
            className="flex items-center gap-2 px-1 text-xs"
            style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
          >
            <span
              className="inline-block h-1.5 w-1.5 animate-pulse rounded-full"
              style={{
                backgroundColor: "var(--ls-primary-accent-color, #6366f1)",
              }}
            />
            <span className="truncate">{streamingText}</span>
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            <AssistantLabel />
            <div
              className="rounded-lg rounded-tl-sm px-3 py-2 text-sm"
              style={{
                backgroundColor: "var(--ls-secondary-background-color, #1f2937)",
                color: "var(--ls-primary-text-color, #e5e7eb)",
              }}
            >
              <RichText text={streamingText} />
              <span
                className="ml-0.5 inline-block h-3.5 w-1 animate-pulse align-text-bottom"
                style={{
                  backgroundColor: "var(--ls-primary-accent-color, #6366f1)",
                }}
              />
            </div>
          </div>
        )
      ) : running && !activity ? (
        <div
          className="flex items-center gap-2 px-1 text-xs"
          style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
        >
          <span
            className="inline-block h-1.5 w-1.5 animate-pulse rounded-full"
            style={{ backgroundColor: "var(--ls-primary-accent-color, #6366f1)" }}
          />
          Working…
        </div>
      ) : null}

      {messages.length === 0 && !streaming && !running ? (
        <div
          className="px-1 text-xs"
          style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
        >
          No messages in this session yet.
        </div>
      ) : null}
    </div>
  );
}

function AssistantLabel() {
  return (
    <span
      className="px-1 text-[10px] font-medium uppercase tracking-wide"
      style={{ color: "var(--ls-secondary-text-color, #9ca3af)" }}
    >
      Assistant
    </span>
  );
}

function MessageRow({ message }: { message: ChatEntry }) {
  if (message.role === "system") {
    const error = message.content.startsWith("⚠️");
    return (
      <div
        className="px-2 text-center text-xs"
        style={{
          color: error
            ? "var(--ls-error-color, #ef4444)"
            : "var(--ls-secondary-text-color, #9ca3af)",
        }}
      >
        <span className="whitespace-pre-wrap">{message.content}</span>
      </div>
    );
  }

  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div
          className="max-w-[88%] whitespace-pre-wrap rounded-lg rounded-tr-sm px-3 py-2 text-sm"
          style={{
            backgroundColor: "var(--ls-primary-accent-color, #6366f1)",
            color: "var(--ls-primary-accent-text-color, #ffffff)",
          }}
        >
          {message.content}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-0.5">
      <AssistantLabel />
      <div
        className="rounded-lg rounded-tl-sm px-3 py-2 text-sm"
        style={{
          backgroundColor: "var(--ls-secondary-background-color, #1f2937)",
          color: "var(--ls-primary-text-color, #e5e7eb)",
        }}
      >
        <RichText text={message.content} />
      </div>
    </div>
  );
}
