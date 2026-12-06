import "@logseq/libs";

import { SESSION_NAMESPACE } from "./constants";
import type { ChatEntry } from "./format";
import { chatEntriesFromTree } from "./format";

export interface SessionSummary {
  name: string;
  title: string;
  updatedAt: number;
}

const LAST_SESSION_KEY = "ai-assistant:last-session";

function pageTimestamp(page: { updatedAt?: number }): number {
  return typeof page.updatedAt === "number" ? page.updatedAt : 0;
}

// Technical pages under the namespace that are not chat sessions: the
// system prompt and the skills namespace container.
const TECHNICAL_SLUGS = new Set(["system", "skills"]);

function isSessionName(name: string): boolean {
  if (!name.startsWith(`${SESSION_NAMESPACE}/`)) return false;
  const rest = name.slice(SESSION_NAMESPACE.length + 1);
  if (!rest) return false;
  const slug = rest.toLowerCase();
  // Exclude the service pages themselves and the skill pages inside the
  // skills namespace ("skills/…" comes from getPagesFromNamespace results).
  if (TECHNICAL_SLUGS.has(slug)) return false;
  if (slug.startsWith("skills/")) return false;
  return true;
}

export function formatSessionTitle(name: string): string {
  const raw = name.startsWith(`${SESSION_NAMESPACE}/`)
    ? name.slice(SESSION_NAMESPACE.length + 1)
    : name;
  const match = /^(\d{8})_(\d{6})[_-]?(.*)$/.exec(raw);
  if (!match) return raw;
  const [, date, time, tail] = match;
  const title = tail.replace(/_/g, " ").trim();
  if (title) return title;
  const prettyDate = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  const prettyTime = `${time.slice(0, 2)}:${time.slice(2, 4)}`;
  return `${prettyDate} ${prettyTime}`;
}

export function formatSessionDate(updatedAt: number): string {
  if (!updatedAt) return "";
  try {
    const date = new Date(updatedAt);
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    return date.toLocaleDateString(undefined, {
      day: "2-digit",
      month: "short",
    });
  } catch {
    return "";
  }
}

export async function listSessions(): Promise<SessionSummary[]> {
  let pages: Array<{
    name: string;
    updatedAt?: number;
  }> = [];

  try {
    if (typeof logseq.Editor.getPagesFromNamespace === "function") {
      const namespacePages = await logseq.Editor.getPagesFromNamespace(
        SESSION_NAMESPACE
      );
      if (namespacePages) pages = namespacePages;
    }
  } catch (err) {
    console.warn("[ai-assistant] getPagesFromNamespace failed:", err);
  }

  if (pages.length === 0) {
    try {
      const all = (await logseq.Editor.getAllPages()) ?? [];
      pages = all.filter((page) => isSessionName(String(page.name ?? "")));
    } catch (err) {
      console.warn("[ai-assistant] unable to list sessions:", err);
      return [];
    }
  }

  return pages
    .filter((page) => isSessionName(String(page.name ?? "")))
    .map((page) => {
      const name = String(page.name);
      return {
        name,
        title: formatSessionTitle(name),
        updatedAt: pageTimestamp(page),
      };
    })
    .sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return b.name.localeCompare(a.name);
    });
}

export async function loadSessionEntries(page: string): Promise<ChatEntry[]> {
  try {
    const tree = await logseq.Editor.getPageBlocksTree(page);
    return chatEntriesFromTree((tree ?? []) as never);
  } catch (err) {
    console.warn("[ai-assistant] unable to load session messages:", err);
    return [];
  }
}

export async function openSessionPageInMainView(
  page: string
): Promise<void> {
  try {
    const entity = await logseq.Editor.getPage(page);
    if (entity) logseq.App.pushState("page", { name: entity.name });
  } catch (err) {
    console.warn("[ai-assistant] unable to open the session page:", err);
  }
}

export function getRememberedSession(): string | null {
  try {
    return window.localStorage.getItem(LAST_SESSION_KEY);
  } catch {
    return null;
  }
}

export function rememberSession(page: string | null): void {
  try {
    if (page) window.localStorage.setItem(LAST_SESSION_KEY, page);
    else window.localStorage.removeItem(LAST_SESSION_KEY);
  } catch {
    // storage is best-effort
  }
}
