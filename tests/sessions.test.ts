import { beforeEach, describe, expect, it, vi } from "vitest";

const logseqMock = vi.hoisted(() => ({
  Editor: {
    getPagesFromNamespace: vi.fn(),
    getAllPages: vi.fn(),
    getPageBlocksTree: vi.fn(),
    getPage: vi.fn(),
  },
  App: {
    pushState: vi.fn(),
  },
}));

vi.mock("@logseq/libs", () => {
  (globalThis as { logseq?: unknown }).logseq = logseqMock;
  return { default: logseqMock, logseq: logseqMock };
});

import {
  formatSessionDate,
  formatSessionTitle,
  listSessions,
} from "../src/sessions";

describe("formatSessionTitle", () => {
  it("turns a dated session name into the slug", () => {
    expect(
      formatSessionTitle("ai_assistant/20261207_101500_fix_login_bug")
    ).toBe("fix login bug");
  });

  it("falls back to the date when the slug is empty", () => {
    expect(formatSessionTitle("ai_assistant/20261207_101500")).toBe(
      "2026-12-07 10:15"
    );
  });

  it("keeps names that do not match the dated pattern", () => {
    expect(formatSessionTitle("ai_assistant/custom")).toBe("custom");
  });
});

describe("formatSessionDate", () => {
  it("returns an empty string for missing timestamps", () => {
    expect(formatSessionDate(0)).toBe("");
  });

  it("returns a non-empty string for a valid timestamp", () => {
    expect(formatSessionDate(Date.UTC(2026, 11, 7, 10, 0, 0))).not.toBe("");
  });
});

describe("listSessions", () => {
  beforeEach(() => {
    logseqMock.Editor.getPagesFromNamespace.mockReset();
    logseqMock.Editor.getAllPages.mockReset();
  });

  it("filters out the system page and skills, then sorts by updatedAt", async () => {
    logseqMock.Editor.getPagesFromNamespace.mockResolvedValue([
      { name: "ai_assistant/20261201_100000_old", updatedAt: 1 },
      { name: "ai_assistant/20261202_100000_new", updatedAt: 3 },
      { name: "ai_assistant/20261203_100000_mid", updatedAt: 2 },
      { name: "ai_assistant/system", updatedAt: 9 },
      { name: "ai_assistant/skills", updatedAt: 9 },
      { name: "ai_assistant/skills/alpha", updatedAt: 9 },
      { name: "notes", updatedAt: 9 },
    ]);

    const sessions = await listSessions();

    expect(sessions.map((session) => session.name)).toEqual([
      "ai_assistant/20261202_100000_new",
      "ai_assistant/20261203_100000_mid",
      "ai_assistant/20261201_100000_old",
    ]);
  });

  it("falls back to getAllPages when the namespace API is unavailable", async () => {
    logseqMock.Editor.getPagesFromNamespace.mockRejectedValue(
      new Error("not supported")
    );
    logseqMock.Editor.getAllPages.mockResolvedValue([
      { name: "ai_assistant/20261201_100000_a", updatedAt: 1 },
      { name: "journal", updatedAt: 2 },
      { name: "ai_assistant/20261201_100001_b", updatedAt: 3 },
      { name: "ai_assistant/skills", updatedAt: 4 },
      { name: "ai_assistant/system", updatedAt: 5 },
    ]);

    const sessions = await listSessions();

    expect(sessions.map((session) => session.name)).toEqual([
      "ai_assistant/20261201_100001_b",
      "ai_assistant/20261201_100000_a",
    ]);
  });

  it("returns an empty list when page enumeration fails", async () => {
    logseqMock.Editor.getPagesFromNamespace.mockRejectedValue(
      new Error("blocked")
    );
    logseqMock.Editor.getAllPages.mockRejectedValue(new Error("blocked"));
    await expect(listSessions()).resolves.toEqual([]);
  });
});
