import { describe, expect, it } from "vitest";
import {
  ASSISTANT_MARKER,
  chatEntriesFromTree,
  chatEntryFromText,
  historyFromTree,
  markAssistantContent,
  sanitizeSessionSlug,
  sentMessagesFromTree,
  shrinkMessagesForOverflow,
  toSingleBlockContent,
  trimHistoryToBudget,
} from "../src/format";
import {
  buildDefaultSystemPromptBody,
  buildSystemPrompt,
} from "../src/prompts/systemPrompt";
import type { ChatMessage } from "../src/llm";
import { THINKING_TEXT, TOOL_REPLY_TEXT } from "../src/strings";

describe("sanitizeSessionSlug", () => {
  it("keeps letters, digits, spaces, dashes and underscores", () => {
    expect(sanitizeSessionSlug("Fix login bug-2_test")).toBe(
      "Fix login bug-2_test"
    );
    expect(sanitizeSessionSlug("Заметки о проекте")).toBe("Заметки о проекте");
  });

  it("replaces special characters with spaces", () => {
    expect(sanitizeSessionSlug("a/b\\c:d*e?f")).toBe("a b c d e f");
    expect(sanitizeSessionSlug("при<>вет|мир")).toBe("при вет мир");
  });

  it("collapses whitespace and trims to 40 chars", () => {
    expect(sanitizeSessionSlug("   a    b   ")).toBe("a b");
    expect(sanitizeSessionSlug("x".repeat(60)).length).toBe(40);
  });
});

describe("toSingleBlockContent", () => {
  it("joins all lines into one block content with real line breaks", () => {
    expect(toSingleBlockContent("Intro:\n- Alice\n- Bob")).toBe(
      "Intro:\n• Alice\n• Bob"
    );
  });

  it("strips the leading bullet marker from the first line", () => {
    expect(toSingleBlockContent("• Hello there\nsecond line")).toBe(
      "Hello there\nsecond line"
    );
    expect(toSingleBlockContent("- Answer here")).toBe("Answer here");
  });

  it("trims lines and drops empty ones", () => {
    expect(toSingleBlockContent("  a  \n\n\n  b \n")).toBe("a\nb");
  });

  it("returns single trimmed line for single-line reply", () => {
    expect(toSingleBlockContent("  just text  ")).toBe("just text");
  });

  it("returns empty string for empty reply", () => {
    expect(toSingleBlockContent("\n\n")).toBe("");
  });

  it("drops think tag fragment lines", () => {
    expect(
      toSingleBlockContent("/think\n</think>\n37 × 43 = 1591.")
    ).toBe("37 × 43 = 1591.");
  });

  it("converts markdown bullets to plain bullet chars and strips headings", () => {
    expect(
      toSingleBlockContent("# Cities\n- Berlin\n- Paris")
    ).toBe("Cities\n• Berlin\n• Paris");
  });

  it("preserves nested list indentation", () => {
    expect(toSingleBlockContent("- Parent\n  - Child\n    - Grandchild")).toBe(
      "Parent\n  • Child\n    • Grandchild"
    );
  });

  it("converts ordered list markers to bullets", () => {
    expect(toSingleBlockContent("1. First\n2) Second\n3. Third")).toBe(
      "First\n• Second\n• Third"
    );
  });

  it("preserves indentation of nested ordered lists", () => {
    expect(toSingleBlockContent("1. Parent\n  1. Child\n    1. Grandchild")).toBe(
      "Parent\n  • Child\n    • Grandchild"
    );
  });

  it("does not treat years as ordered list markers", () => {
    expect(toSingleBlockContent("2024. A good year")).toBe("2024. A good year");
  });

  it("keeps fenced code blocks intact", () => {
    const reply = [
      "Example:",
      "",
      "```yaml",
      "- name: foo",
      "  value: 1",
      "",
      "# comment",
      "```",
      "Done",
    ].join("\n");
    expect(toSingleBlockContent(reply)).toBe(
      [
        "Example:",
        "```yaml",
        "- name: foo",
        "  value: 1",
        "",
        "# comment",
        "```",
        "Done",
      ].join("\n")
    );
  });

  it("does not treat think fragments inside code as service lines", () => {
    const reply = ["```", "</think>", "/think", "```"].join("\n");
    expect(toSingleBlockContent(reply)).toBe(reply);
  });

  it("supports tilde fences", () => {
    const reply = ["~~~sh", "- not a bullet", "~~~"].join("\n");
    expect(toSingleBlockContent(reply)).toBe(reply);
  });
});

describe("markAssistantContent", () => {
  it("prefixes replies with the assistant marker", () => {
    expect(markAssistantContent("hello")).toBe(`${ASSISTANT_MARKER}hello`);
    expect(markAssistantContent("")).toBe("");
  });

  it("does not duplicate the marker", () => {
    expect(markAssistantContent(`${ASSISTANT_MARKER}hello`)).toBe(
      `${ASSISTANT_MARKER}hello`
    );
  });

  it("puts the marker on its own line for tables and code fences", () => {
    const table = "| a | b |\n|---|---|\n| 1 | 2 |";
    expect(markAssistantContent(table)).toBe(`✦\n\n${table}`);

    const code = "```js\nconst x = 1;\n```";
    expect(markAssistantContent(code)).toBe(`✦\n\n${code}`);

    const tilde = "~~~sh\necho hi\n~~~";
    expect(markAssistantContent(tilde)).toBe(`✦\n\n${tilde}`);
  });

  it("puts the marker on its own line for headings, quotes and lists", () => {
    expect(markAssistantContent("# Title")).toBe("✦\n\n# Title");
    expect(markAssistantContent("- item")).toBe("✦\n\n- item");
    expect(markAssistantContent("1. first")).toBe("✦\n\n1. first");
    expect(markAssistantContent("> quote")).toBe("✦\n\n> quote");
    expect(markAssistantContent("plain text")).toBe("✦ plain text");
  });
});

describe("historyFromTree", () => {
  const tree = [
    { content: "AI Session" },
    { content: "hello" },
    {
      content: `${ASSISTANT_MARKER}greetings`,
      children: [{ content: "- extra detail" }],
    },
    { content: "how are you" },
    { content: `${ASSISTANT_MARKER}fine` },
  ];

  it("skips meta block and detects roles by the assistant marker", () => {
    const result = historyFromTree(tree);
    expect(result).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "greetings\n- extra detail" },
      { role: "user", content: "how are you" },
      { role: "assistant", content: "fine" },
    ]);
  });

  it("treats unmarked blocks as user messages", () => {
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "q" },
      { content: "legacy answer" },
    ]);
    expect(result).toEqual([
      { role: "user", content: "q" },
      { role: "user", content: "legacy answer" },
    ]);
  });

  it("keeps roles stable when a block is removed", () => {
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "q1" },
      { content: `${ASSISTANT_MARKER}a1` },
      { content: `${ASSISTANT_MARKER}a2` },
      { content: "q3" },
      { content: `${ASSISTANT_MARKER}a3` },
    ]);
    expect(result).toEqual([
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "q3" },
      { role: "assistant", content: "a3" },
    ]);
  });

  it("does not drop the first message when the meta block is missing", () => {
    const result = historyFromTree([
      { content: "first question" },
      { content: `${ASSISTANT_MARKER}first answer` },
    ]);
    expect(result).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
    ]);
  });

  it("skips leftover agent progress status blocks", () => {
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "q" },
      { content: "💭 Request 2/5 → model-a" },
      { content: "🔧 search_graph: logseq" },
      { content: "↩️ search_graph: ok · 1.2k" },
      { content: "⏳ Confirm: Create page?" },
      { content: `${ASSISTANT_MARKER}answer` },
    ]);
    expect(result).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: "answer" },
    ]);
  });

  it("limits history to the last N messages", () => {
    const longTree = Array.from({ length: 51 }, (_, i) => ({
      content: i % 2 === 1 ? `${ASSISTANT_MARKER}msg ${i}` : `msg ${i}`,
    }));
    const result = historyFromTree(longTree, 10);
    expect(result).toHaveLength(10);
    expect(result[0].content).toBe("msg 41");
    expect(result[9].content).toBe("msg 50");
  });

  it("keeps long messages intact", () => {
    const long = "x".repeat(8000);
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: long },
      { content: `${ASSISTANT_MARKER}${long}` },
    ]);
    expect(result).toHaveLength(2);
    expect(result[0].content).toBe(long);
    expect(result[1].content).toBe(long);
  });

  it("skips empty and thinking placeholders", () => {
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "q" },
      { content: THINKING_TEXT },
      { content: "  " },
      { content: `${ASSISTANT_MARKER}answer` },
    ]);
    expect(result).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: "answer" },
    ]);
  });

  it("skips error and cancel placeholders", () => {
    const result = historyFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "q1" },
      { content: "⚠️ LLM request failed: model runner stopped" },
      { content: "q2" },
      { content: "⏹ Cancelled" },
      { content: "q3" },
      { content: "(empty reply)" },
      { content: "q4" },
      { content: `${ASSISTANT_MARKER}final answer` },
    ]);
    expect(result).toEqual([
      { role: "user", content: "q1" },
      { role: "user", content: "q2" },
      { role: "user", content: "q3" },
      { role: "user", content: "q4" },
      { role: "assistant", content: "final answer" },
    ]);
  });
});

describe("trimHistoryToBudget", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "a".repeat(400) },
    { role: "assistant", content: "b".repeat(400) },
    { role: "user", content: "latest question" },
  ];

  it("keeps everything when the budget is enough", () => {
    expect(trimHistoryToBudget(messages, 100_000)).toEqual(messages);
  });

  it("drops the oldest messages until the estimate fits", () => {
    const trimmed = trimHistoryToBudget(messages, 20);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0].content).toBe("latest question");
  });

  it("always keeps the latest message", () => {
    const trimmed = trimHistoryToBudget(messages, 1);
    expect(trimmed).toHaveLength(1);
    expect(trimmed[0].content).toBe("latest question");
  });
});

describe("buildSystemPrompt", () => {
  it("describes the single-block answer format", () => {
    const prompt = buildSystemPrompt();
    expect(prompt).toContain("SINGLE Logseq block");
    expect(prompt).toContain("line breaks inside that same block");
    expect(prompt).toContain("((block-uuid))");
    expect(prompt).toContain("[[Page Name]]");
    expect(prompt).toContain("search_graph");
    expect(prompt).toContain("Never output the literal characters backslash+n");
  });

  it("appends the date line on top of the default body", () => {
    const body = buildDefaultSystemPromptBody();
    expect(body).not.toContain("Today's date");
    expect(buildSystemPrompt(new Date("2026-11-06T00:00:00Z"))).toBe(
      `${body}\n\nToday's date: 2026-11-06.`
    );
  });

  it("includes page editing rules only when write tools are enabled", () => {
    expect(buildDefaultSystemPromptBody(false)).not.toContain(
      "Page editing rules"
    );
    expect(buildDefaultSystemPromptBody(true)).toContain("Page editing rules");
    expect(buildDefaultSystemPromptBody(true)).toContain(
      "always name the page from the tool result"
    );
    expect(buildDefaultSystemPromptBody(true)).toContain(
      "Never say you added or updated a block unless a write tool returned ok"
    );
  });

  it("omits tool rules when the preset is off", () => {
    const prompt = buildDefaultSystemPromptBody(false, "off");
    expect(prompt).not.toContain("Graph reference rules");
    expect(prompt).not.toContain("Behavior rules");
    expect(prompt).not.toContain("search_graph");
    expect(buildSystemPrompt(new Date(), true, "off")).not.toContain(
      "Page editing rules"
    );
  });

  it("keeps graph rules but not writing or web rules in lite", () => {
    const prompt = buildDefaultSystemPromptBody(true, "lite");
    expect(prompt).toContain("Graph reference rules");
    expect(prompt).toContain("search_graph");
    expect(prompt).not.toContain("Page editing rules");
    expect(prompt).not.toContain("query_blocks");
  });

  it("uses a single list marker and no stale bullet instructions", () => {
    const prompt = buildDefaultSystemPromptBody();
    expect(prompt).toContain("Use '• ' lines for lists");
    expect(prompt).not.toContain("Use '- ' bullets");
    expect(prompt).not.toContain("Numbered lists are also flattened");
  });
});

describe("shrinkMessagesForOverflow", () => {
  const system: ChatMessage = { role: "system", content: "system" };

  it("keeps the system prompt and drops the oldest half of plain history", () => {
    const messages: ChatMessage[] = [
      system,
      { role: "user", content: "old 1" },
      { role: "assistant", content: "old 2" },
      { role: "user", content: "new 1" },
      { role: "assistant", content: "new 2" },
      { role: "user", content: "latest" },
    ];
    expect(shrinkMessagesForOverflow(messages)).toEqual([
      system,
      { role: "user", content: "new 1" },
      { role: "assistant", content: "new 2" },
      { role: "user", content: "latest" },
    ]);
  });

  it("drops tool call/result pairs as a unit", () => {
    const messages: ChatMessage[] = [
      system,
      { role: "user", content: "old" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "search_graph", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: "result" },
      { role: "user", content: "latest" },
    ];
    expect(shrinkMessagesForOverflow(messages)).toEqual([
      system,
      { role: "user", content: "latest" },
    ]);
  });

  it("keeps the current request when only two plain messages remain", () => {
    expect(
      shrinkMessagesForOverflow([
        system,
        { role: "assistant", content: "old answer" },
        { role: "user", content: "current request" },
      ])
    ).toEqual([system, { role: "user", content: "current request" }]);
  });

  it("does nothing when there is nothing safe to drop", () => {
    const single: ChatMessage[] = [system, { role: "user", content: "q" }];
    expect(shrinkMessagesForOverflow(single)).toBe(single);
  });
});

describe("sentMessagesFromTree", () => {
  it("returns only user messages, in order, untruncated", () => {
    const long = "y".repeat(600);
    const result = sentMessagesFromTree([
      { content: "AI Session\nmodel:: m\nstarted:: now" },
      { content: "first question" },
      { content: `${ASSISTANT_MARKER}first answer` },
      { content: THINKING_TEXT },
      { content: long },
      { content: `${ASSISTANT_MARKER}answer` },
    ]);
    expect(result).toEqual(["first question", long]);
    expect(result[1].length).toBe(600);
  });

  it("deduplicates consecutive identical messages", () => {
    const result = sentMessagesFromTree([
      { content: "q" },
      { content: "q" },
      { content: "other" },
      { content: "q" },
    ]);
    expect(result).toEqual(["q", "other", "q"]);
  });

  it("tolerates a malformed tree", () => {
    expect(sentMessagesFromTree(null as unknown as never[])).toEqual([]);
    expect(sentMessagesFromTree([{ content: null }])).toEqual([]);
  });
});

describe("chatEntriesFromTree", () => {
  it("returns user and assistant messages with UUIDs", () => {
    const entries = chatEntriesFromTree([
      { uuid: "u1", content: "hello", children: [] },
      { uuid: "a1", content: "✦ hi", children: [] },
    ]);
    expect(entries).toEqual([
      { uuid: "u1", role: "user", content: "hello" },
      { uuid: "a1", role: "assistant", content: "hi" },
    ]);
  });

  it("skips session metadata and transient statuses", () => {
    const entries = chatEntriesFromTree([
      { uuid: "meta", content: "AI Session\nmodel:: m\nstarted:: t" },
      { uuid: "s1", content: THINKING_TEXT },
      { uuid: "s2", content: "🔧 search_pages: query" },
      { uuid: "u1", content: "question" },
    ]);
    expect(entries.map((entry) => entry.uuid)).toEqual(["u1"]);
  });

  it("keeps final service messages as system entries", () => {
    const entries = chatEntriesFromTree([
      { uuid: "e1", content: "⚠️ network down" },
      { uuid: "e2", content: TOOL_REPLY_TEXT },
      { uuid: "e3", content: "⏹ Stopped" },
    ]);
    expect(entries).toEqual([
      { uuid: "e1", role: "system", content: "⚠️ network down" },
      { uuid: "e2", role: "system", content: TOOL_REPLY_TEXT },
      { uuid: "e3", role: "system", content: "⏹ Stopped" },
    ]);
  });

  it("appends non-transient child blocks to the message", () => {
    const entries = chatEntriesFromTree([
      {
        uuid: "u1",
        content: "root",
        children: [
          { content: "child" },
          { content: THINKING_TEXT },
        ],
      },
    ]);
    expect(entries[0].content).toBe("root\nchild");
  });
});

describe("chatEntryFromText", () => {
  it("strips the assistant marker", () => {
    expect(chatEntryFromText("a1", `${ASSISTANT_MARKER}answer`)).toEqual({
      uuid: "a1",
      role: "assistant",
      content: "answer",
    });
  });

  it("marks errors and service texts as system messages", () => {
    expect(chatEntryFromText("e1", "⚠️ failed").role).toBe("system");
    expect(chatEntryFromText("e2", "⏹ Stopped").role).toBe("system");
  });
});
