import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@logseq/libs", () => ({ logseq: {} }));

import { resetSkillsCache } from "../src/skills";
import {
  executeLogseqTool,
  filterBlocks,
  filterPageNames,
  journalDayNumber,
  journalRowsToBlocks,
  parseJournalDate,
  normalizeQueryRows,
  queryBlocks,
  searchGraph,
  searchJournal,
  searchTasks,
} from "../src/logseqTools";
import {
  getLogseqToolSpecs,
  getSkillToolSpecs,
  getWriteToolSpecs,
} from "../src/prompts/toolSpecs";

function mockLogseqEditor(editor: Record<string, unknown>): void {
  (globalThis as { logseq?: unknown }).logseq = {
    DB: { q: () => Promise.resolve([]) },
    Editor: editor,
  };
}

describe("filterPageNames", () => {
  const rows = [["journals"], ["AI Assistant/20261104_x"], ["projects"]];

  it("filters page names by substring, case-insensitive", () => {
    expect(filterPageNames(rows, "assistant")).toEqual([
      "AI Assistant/20261104_x",
    ]);
    expect(filterPageNames(rows, "JOURNALS")).toEqual(["journals"]);
  });

  it("returns empty for blank query or malformed rows", () => {
    expect(filterPageNames(rows, "  ")).toEqual([]);
    expect(filterPageNames(null, "x")).toEqual([]);
    expect(filterPageNames("oops", "x")).toEqual([]);
  });
});

describe("filterBlocks", () => {
  const rows = [
    ["uuid-1", "Logseq is a tool", "journals"],
    ["uuid-2", "Meeting notes about logseq plugins", "projects"],
    ["uuid-3", "unrelated", "journals"],
  ];

  it("filters block contents by substring", () => {
    const result = filterBlocks(rows, "LOGSEQ");
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      uuid: "uuid-1",
      content: "Logseq is a tool",
      page: "journals",
      marker: "",
    });
  });

  it("drops malformed rows and limits results", () => {
    expect(filterBlocks([[null, "x"]], "x")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => [
      `uuid-${i}`,
      "logseq",
      "p",
    ]);
    expect(filterBlocks(many, "logseq")).toHaveLength(15);
  });
});

describe("tool specs", () => {
  const specs = getLogseqToolSpecs();
  const names = specs.map((s) => s.function.name);

  it("declares the read-only graph tools", () => {
    expect(names).toEqual([
      "search_graph",
      "search_tasks",
      "get_page",
      "get_block",
      "get_selected_blocks",
      "query_blocks",
      "search_journal",
      "get_recent_pages",
    ]);
  });

  it("requires arguments for search and lookups", () => {
    for (const spec of specs) {
      if (spec.function.name === "get_page") continue;
      if (spec.function.name === "get_selected_blocks") continue;
      if (spec.function.name === "search_tasks") continue;
      if (spec.function.name === "search_journal") continue;
      if (spec.function.name === "get_recent_pages") continue;
      expect(
        (spec.function.parameters.required as string[]).length
      ).toBeGreaterThan(0);
    }
  });
});

describe("searchGraph", () => {
  it("uses the built-in DSL query for blocks and getAllPages for pages", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getAllPages: vi.fn().mockResolvedValue([{ name: "AI Assistant" }]),
        getPage: vi.fn().mockResolvedValue({ name: "AI Assistant" }),
      },
      DB: { q, datascriptQuery },
    };
    q.mockResolvedValue([
      { uuid: "u1", content: "AI assistant notes", page: 7 },
    ]);

    const first = await searchGraph("assistant");
    expect(first).toEqual({
      pages: ["AI Assistant"],
      blocks: [
        {
          uuid: "u1",
          content: "AI assistant notes",
          page: "AI Assistant",
          marker: "",
        },
      ],
    });
    expect(q).toHaveBeenCalledTimes(1);
    expect(q.mock.calls[0][0]).toBe('"assistant"');
    expect(datascriptQuery).not.toHaveBeenCalled();

    const second = await searchGraph("assistant");
    expect(second).toEqual(first);
    expect(q).toHaveBeenCalledTimes(1);
  });

  it("escapes quotes in the DSL literal", async () => {
    const q = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([]) },
      DB: { q, datascriptQuery: vi.fn().mockResolvedValue([]) },
    };
    q.mockResolvedValue([]);
    await searchGraph('he said "hi"');
    expect(
      q.mock.calls.some((call) =>
        String(call[0]).includes('"he said \\"hi\\""')
      )
    ).toBe(true);
  });

  it("resolves page names via getBlock when the DSL row has no page hint", async () => {
    const q = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getAllPages: vi.fn().mockResolvedValue([]),
        getBlock: vi.fn().mockResolvedValue({ page: { id: 9 } }),
        getPage: vi.fn().mockResolvedValue({ name: "Named page" }),
      },
      DB: { q, datascriptQuery: vi.fn().mockResolvedValue([]) },
    };
    q.mockResolvedValue([{ uuid: "u6", title: "Db graph hit" }]);

    const result = await searchGraph("db graph");
    expect(result).toEqual({
      pages: [],
      blocks: [
        { uuid: "u6", content: "Db graph hit", page: "Named page", marker: "" },
      ],
    });
    expect(q.mock.calls[0][0]).toBe('"db graph"');
  });

  it("falls back to datascriptQuery when the DSL query fails", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([]) },
      DB: { q, datascriptQuery },
    };
    q.mockRejectedValue(new Error("DSL unsupported"));
    datascriptQuery.mockResolvedValue([["u3", "Probe block", "Probe page"]]);

    const result = await searchGraph("probe");
    expect(result).toEqual({
      pages: [],
      blocks: [
        { uuid: "u3", content: "Probe block", page: "Probe page", marker: "" },
      ],
    });
    expect(datascriptQuery).toHaveBeenCalledTimes(1);
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/content");
    expect(datascriptQuery.mock.calls[0][1]).toBe("probe");
  });

  it("tries the title attribute for DB graphs", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([]) },
      DB: { q, datascriptQuery },
    };
    q.mockResolvedValue([]);
    datascriptQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([["u4", "Db title hit", "DbPage"]]);

    const result = await searchGraph("db title");
    expect(result).toEqual({
      pages: [],
      blocks: [
        { uuid: "u4", content: "Db title hit", page: "DbPage", marker: "" },
      ],
    });
    expect(datascriptQuery).toHaveBeenCalledTimes(2);
    expect(datascriptQuery.mock.calls[1][0]).toContain(":block/title");
  });

  it("refines an empty multi-word query with the longest keyword", async () => {
    const q = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([{ name: "Проекты" }]) },
      DB: { q, datascriptQuery: vi.fn().mockResolvedValue([]) },
    };
    q.mockResolvedValue([]);

    const result = await searchGraph("какие есть проекты");
    expect(result).toEqual({ pages: ["Проекты"], blocks: [] });

    const second = await searchGraph("какие есть проекты");
    expect(second).toEqual(result);
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("falls back to a datalog page scan when getAllPages is unavailable", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {},
      DB: { q, datascriptQuery },
    };
    q.mockResolvedValue([]);
    datascriptQuery
      .mockResolvedValueOnce([["Scanword page"]])
      .mockResolvedValue([]);

    const result = await searchGraph("scanword");
    expect(result).toEqual({
      pages: ["Scanword page"],
      blocks: [],
    });
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/name");
  });

  it("falls back to a full block scan when the filtered queries fail", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([{ name: "Probeword page" }]) },
      DB: { q, datascriptQuery },
    };
    q.mockRejectedValue(new Error("DSL unsupported"));
    datascriptQuery
      .mockRejectedValueOnce(new Error("clojure.string unavailable"))
      .mockRejectedValueOnce(new Error("clojure.string unavailable"))
      .mockResolvedValueOnce([["u5", "Probeword block", "Probeword page"]]);

    const result = await searchGraph("probeword");
    expect(result).toEqual({
      pages: ["Probeword page"],
      blocks: [
        {
          uuid: "u5",
          content: "Probeword block",
          page: "Probeword page",
          marker: "",
        },
      ],
    });
    expect(datascriptQuery).toHaveBeenCalledTimes(3);
    expect(datascriptQuery.mock.calls[2][0]).not.toContain("includes?");
  });
});

describe("executeLogseqTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports invalid JSON arguments", async () => {
    const result = await executeLogseqTool("search_graph", "{broken");
    expect(result).toBe("Invalid JSON arguments");
  });

  it("reports unknown tools", async () => {
    const result = await executeLogseqTool("write_everything", "{}");
    expect(result).toBe("Unknown tool: write_everything");
  });

  it("wraps tool errors as strings", async () => {
    const result = await executeLogseqTool("get_block", "{bad json}");
    expect(result).toBe("Invalid JSON arguments");
  });
});

describe("getWriteToolSpecs", () => {
  const specs = getWriteToolSpecs();
  const names = specs.map((s) => s.function.name);

  it("declares the write tools", () => {
    expect(names).toEqual([
      "create_page",
      "append_journal",
      "insert_block",
      "insert_outline",
      "prepend_block",
      "update_block",
      "remove_block",
      "move_block",
      "upsert_block_property",
      "create_drawing",
      "read_drawing",
      "edit_drawing",
    ]);
  });

  it("requires arguments for every write tool", () => {
    for (const spec of specs) {
      expect(
        (spec.function.parameters.required as string[]).length
      ).toBeGreaterThan(0);
    }
  });
});

describe("skill tool (use_skill)", () => {
  beforeEach(() => {
    resetSkillsCache();
  });

  it("declares the use_skill spec", () => {
    const specs = getSkillToolSpecs();
    expect(specs).toHaveLength(1);
    expect(specs[0].function.name).toBe("use_skill");
    expect(specs[0].function.parameters).toMatchObject({
      type: "object",
      required: ["name"],
    });
  });

  it("returns the raw skill prompt for a known skill", async () => {
    mockLogseqEditor({
      getPage: vi.fn().mockResolvedValue({ uuid: "p1" }),
      getPageBlocksTree: vi.fn().mockResolvedValue([
        { content: "AI Skill\nname:: Explain Code\ndescription:: d" },
        { content: "Step 1: read the code" },
      ]),
      getAllPages: vi.fn().mockResolvedValue([]),
    });
    const result = await executeLogseqTool(
      "use_skill",
      '{"name":"Explain Code"}'
    );
    expect(result).toContain("Skill: Explain Code");
    expect(result).toContain("Step 1: read the code");
    expect(result.startsWith("{")).toBe(false);
  });

  it("lists available skills when the name is unknown", async () => {
    mockLogseqEditor({
      getPage: vi
        .fn()
        .mockImplementation(async (name: string) =>
          name === "ai_assistant/skills/alpha" ? { uuid: "p1" } : null
        ),
      getPageBlocksTree: vi.fn().mockResolvedValue([
        { content: "AI Skill\nname:: Alpha" },
        { content: "Do alpha things" },
      ]),
      getAllPages: vi
        .fn()
        .mockResolvedValue([
          { name: "ai_assistant/skills/alpha" },
          { name: "other/page" },
        ]),
    });
    const result = await executeLogseqTool("use_skill", '{"name":"beta"}');
    expect(result).toContain("Unknown skill: beta");
    expect(result).toContain("Available: Alpha");
  });

  it("explains when no skills exist at all", async () => {
    mockLogseqEditor({
      getPage: vi.fn().mockResolvedValue(null),
      getPageBlocksTree: vi.fn().mockResolvedValue([]),
      getAllPages: vi.fn().mockResolvedValue([]),
    });
    const result = await executeLogseqTool("use_skill", '{"name":"nope"}');
    expect(result).toContain("Unknown skill: nope");
    expect(result).toContain("No skills are defined");
  });
});

describe("write tools", () => {
  const currentPage = { name: "projects", uuid: "page-uuid", id: 42 };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("insert_block appends to the current page", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "new-1" });
    const scrollToBlockInPage = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "new-1", content: "hello", page: { id: 42 } }),
      scrollToBlockInPage,
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"hello"}')
    );
    expect(result).toEqual({
      ok: true,
      uuid: "new-1",
      page: "projects",
      content: "hello",
    });
    expect(appendBlockInPage).toHaveBeenCalledWith("page-uuid", "hello");
    expect(scrollToBlockInPage).toHaveBeenCalledWith("projects", "new-1");
  });

  it("insert_block resolves the page when the cursor is on a block", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "new-2" });
    mockLogseqEditor({
      getCurrentPage: vi
        .fn()
        .mockResolvedValue({
          uuid: "block-uuid",
          page: { name: "projects", uuid: "page-uuid", id: 42 },
        }),
      appendBlockInPage,
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "new-2", content: "x", page: { id: 42 } }),
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.ok).toBe(true);
    expect(appendBlockInPage).toHaveBeenCalledWith("page-uuid", "x");
  });

  it("insert_block inserts after a uuid on the current page", async () => {
    const insertBlock = vi.fn().mockResolvedValue({ uuid: "new-3" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "u1",
        content: "x",
        page: { id: 42 },
      }),
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_block",
        '{"content":"x","after_uuid":"u1"}'
      )
    );
    expect(result).toEqual({
      ok: true,
      uuid: "new-3",
      insertedAfter: "u1",
      page: "projects",
      content: "x",
    });
    expect(insertBlock).toHaveBeenCalledWith("u1", "x", { sibling: true });
  });

  it("update_block refuses blocks from another page", async () => {
    const updateBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({ uuid: "u2", page: { id: 99 } }),
      updateBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "update_block",
        '{"uuid":"u2","content":"x"}'
      )
    );
    expect(result.error).toContain("not on the current page");
    expect(updateBlock).not.toHaveBeenCalled();
  });

  it("remove_block refuses ai_assistant session pages", async () => {
    const removeBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi
        .fn()
        .mockResolvedValue({
          name: "ai_assistant/20261105_120000_note",
          uuid: "page-uuid",
          id: 42,
        }),
      removeBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool("remove_block", '{"uuid":"u1"}')
    );
    expect(result.error).toContain("session page");
    expect(removeBlock).not.toHaveBeenCalled();
  });

  it("update_block updates a block on the current page", async () => {
    const updateBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "u1",
        content: "new text",
        page: { id: 42 },
      }),
      updateBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "update_block",
        '{"uuid":"u1","content":"new text"}'
      )
    );
    expect(result).toEqual({
      ok: true,
      uuid: "u1",
      page: "projects",
      content: "new text",
    });
    expect(updateBlock).toHaveBeenCalledWith("u1", "new text");
  });

  it("move_block validates both source and target blocks", async () => {
    const moveBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 } })
        .mockResolvedValueOnce({ uuid: "u2", page: { id: 777 } }),
      moveBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "move_block",
        '{"uuid":"u1","target_uuid":"u2","before":true}'
      )
    );
    expect(result.error).toContain("u2");
    expect(moveBlock).not.toHaveBeenCalled();
  });

  it("upsert_block_property sets a property on the current page", async () => {
    const upsertBlockProperty = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "u1",
        content: "status:: done",
        page: { id: 42 },
      }),
      upsertBlockProperty,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "upsert_block_property",
        '{"uuid":"u1","key":"status","value":"done"}'
      )
    );
    expect(result).toEqual({
      ok: true,
      uuid: "u1",
      key: "status",
      page: "projects",
      content: "status:: done",
    });
    expect(upsertBlockProperty).toHaveBeenCalledWith("u1", "status", "done");
  });

  it("insert_block flattens markdown lists into one block", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "new-4" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      getBlock: vi.fn().mockResolvedValue({
        uuid: "new-4",
        content: "a\n• b",
        page: { id: 42 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_block",
        JSON.stringify({ content: "- a\n- b" })
      )
    );
    expect(result.ok).toBe(true);
    expect(appendBlockInPage).toHaveBeenCalledWith(
      "page-uuid",
      "a\n• b"
    );
  });

  it("prepend_block flattens markdown lists into one block", async () => {
    const prependBlockInPage = vi.fn().mockResolvedValue({ uuid: "new-5" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      prependBlockInPage,
      getBlock: vi.fn().mockResolvedValue({
        uuid: "new-5",
        content: "a\n• b",
        page: { id: 42 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "prepend_block",
        JSON.stringify({ content: "1. a\n2. b" })
      )
    );
    expect(result.ok).toBe(true);
    expect(prependBlockInPage).toHaveBeenCalledWith(
      "page-uuid",
      "a\n• b"
    );
  });

  it("update_block flattens markdown lists into one block", async () => {
    const updateBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "u1",
        content: "a\n• b",
        page: { id: 42 },
      }),
      updateBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "update_block",
        JSON.stringify({ uuid: "u1", content: "- a\n- b" })
      )
    );
    expect(result.ok).toBe(true);
    expect(updateBlock).toHaveBeenCalledWith("u1", "a\n• b");
  });

  it("rejects flat content that normalizes to nothing", async () => {
    const appendBlockInPage = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_block",
        JSON.stringify({ content: "   \n\n  " })
      )
    );
    expect(result.error).toContain("content is required");
    expect(appendBlockInPage).not.toHaveBeenCalled();
  });

  it("insert_outline creates real nested blocks", async () => {
    const appendBlockInPage = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "n1" })
      .mockResolvedValueOnce({ uuid: "n4" });
    const insertBlock = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "n2" })
      .mockResolvedValueOnce({ uuid: "n3" });
    const scrollToBlockInPage = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      insertBlock,
      scrollToBlockInPage,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({ outline: "- A\n  - a1\n  - a2\n- B" })
      )
    );
    expect(result.ok).toBe(true);
    expect(result.blocks).toEqual([
      {
        uuid: "n1",
        content: "A",
        children: [
          { uuid: "n2", content: "a1", children: [] },
          { uuid: "n3", content: "a2", children: [] },
        ],
      },
      { uuid: "n4", content: "B", children: [] },
    ]);
    expect(insertBlock).toHaveBeenNthCalledWith(1, "n1", "a1", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, "n2", "a2", {
      sibling: true,
    });
    expect(scrollToBlockInPage).toHaveBeenCalledWith("projects", "n1");
  });

  it("insert_outline flattens items deeper than one child level", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "n1" });
    const insertBlock = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "n2" })
      .mockResolvedValueOnce({ uuid: "n3" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({ outline: "- A\n  - B\n    - C\n  - D" })
      )
    );
    expect(result.blocks).toEqual([
      {
        uuid: "n1",
        content: "A",
        children: [
          { uuid: "n2", content: "B\n• C", children: [] },
          { uuid: "n3", content: "D", children: [] },
        ],
      },
    ]);
    expect(insertBlock).toHaveBeenNthCalledWith(1, "n1", "B\n• C", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, "n2", "D", {
      sibling: true,
    });
  });

  it("insert_outline collapses a single-child chain", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "n1" });
    const insertBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({ outline: "- A\n  - B" })
      )
    );
    expect(result.blocks).toEqual([
      { uuid: "n1", content: "A\n• B", children: [] },
    ]);
    expect(insertBlock).not.toHaveBeenCalled();
  });

  it("insert_outline inserts after a block", async () => {
    const insertBlock = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "n1" })
      .mockResolvedValueOnce({ uuid: "n2" })
      .mockResolvedValueOnce({ uuid: "n3" })
      .mockResolvedValueOnce({ uuid: "n4" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({ uuid: "u1", page: { id: 42 } }),
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({
          outline: "- A\n  - a1\n  - a2\n- B",
          after_uuid: "u1",
        })
      )
    );
    expect(result.ok).toBe(true);
    expect(insertBlock).toHaveBeenNthCalledWith(1, "u1", "A", {
      sibling: true,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, "n1", "a1", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(3, "n2", "a2", {
      sibling: true,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(4, "n1", "B", {
      sibling: true,
    });
  });

  it("insert_outline inserts as children of a block", async () => {
    const insertBlock = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "n1" })
      .mockResolvedValueOnce({ uuid: "n2" })
      .mockResolvedValueOnce({ uuid: "n3" })
      .mockResolvedValueOnce({ uuid: "n4" });
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue({ uuid: "u1", page: { id: 42 } }),
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({
          outline: "- A\n  - a1\n  - a2\n- B",
          parent_uuid: "u1",
        })
      )
    );
    expect(result.ok).toBe(true);
    expect(insertBlock).toHaveBeenNthCalledWith(1, "u1", "A", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, "n1", "a1", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(3, "n2", "a2", {
      sibling: true,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(4, "n1", "B", {
      sibling: true,
    });
  });

  it("insert_outline rejects after_uuid and parent_uuid together", async () => {
    const insertBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({
          outline: "- A",
          after_uuid: "u1",
          parent_uuid: "u2",
        })
      )
    );
    expect(result.error).toContain("either after_uuid or parent_uuid");
    expect(insertBlock).not.toHaveBeenCalled();
  });

  it("insert_outline enforces the block limit", async () => {
    const appendBlockInPage = vi.fn();
    const insertBlock = vi.fn();
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      insertBlock,
    });
    const outline = Array.from({ length: 101 }, (_, i) => `- item ${i}`).join(
      "\n"
    );
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({ outline })
      )
    );
    expect(result.error).toContain("limit is 100");
    expect(appendBlockInPage).not.toHaveBeenCalled();
    expect(insertBlock).not.toHaveBeenCalled();
  });

  it("insert_block reports an error when Logseq returns no block", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue(null);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.error).toContain("insert failed");
    expect(result.error).toContain("NOT made");
  });

  it("insert_block reports an error when the block cannot be read back", async () => {
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage: vi.fn().mockResolvedValue({ uuid: "new-6" }),
      getBlock: vi.fn().mockResolvedValue(null),
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.error).toContain("insert failed");
    expect(result.ok).toBeUndefined();
  });

  it("update_block reports an error when the block disappears", async () => {
    const updateBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 } })
        .mockResolvedValueOnce(null),
      updateBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "update_block",
        '{"uuid":"u1","content":"new text"}'
      )
    );
    expect(result.error).toContain("update failed");
    expect(updateBlock).toHaveBeenCalledWith("u1", "new text");
  });

  it("remove_block verifies the block is gone", async () => {
    const removeBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 } })
        .mockResolvedValueOnce(null),
      removeBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool("remove_block", '{"uuid":"u1"}')
    );
    expect(result).toEqual({ ok: true, removed: "u1", page: "projects" });
  });

  it("remove_block reports an error when the block survives", async () => {
    const removeBlock = vi.fn().mockResolvedValue(undefined);
    const block = { uuid: "u1", page: { id: 42 } };
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi.fn().mockResolvedValue(block),
      removeBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool("remove_block", '{"uuid":"u1"}')
    );
    expect(result.error).toContain("remove failed");
    expect(result.error).toContain("NOT made");
  });

  it("move_block verifies the block became a child", async () => {
    const moveBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 } })
        .mockResolvedValueOnce({ uuid: "u2", page: { id: 42 } })
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 }, parent: { id: 77 } })
        .mockResolvedValueOnce({ id: 77, uuid: "u2", page: { id: 42 } }),
      moveBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "move_block",
        '{"uuid":"u1","target_uuid":"u2","as_child":true}'
      )
    );
    expect(result).toEqual({
      ok: true,
      moved: "u1",
      target: "u2",
      page: "projects",
    });
  });

  it("move_block reports an error when the block is not a child", async () => {
    const moveBlock = vi.fn().mockResolvedValue(undefined);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      getBlock: vi
        .fn()
        .mockResolvedValueOnce({ uuid: "u1", page: { id: 42 } })
        .mockResolvedValueOnce({ uuid: "u2", page: { id: 42 } })
        .mockResolvedValueOnce({
          uuid: "u1",
          page: { id: 42 },
          parent: { id: 99 },
        })
        .mockResolvedValueOnce({ id: 77, uuid: "u2", page: { id: 42 } }),
      moveBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "move_block",
        '{"uuid":"u1","target_uuid":"u2","as_child":true}'
      )
    );
    expect(result.error).toContain("did not become a child");
  });

  it("insert_outline reports a partial failure", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "n1" });
    const insertBlock = vi.fn().mockResolvedValue(null);
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage,
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "insert_outline",
        JSON.stringify({ outline: "- A\n  - a1\n  - a2" })
      )
    );
    expect(result.error).toContain("partially applied");
    expect(result.ok).toBeUndefined();
  });

  it("create_page reports a warning for a partially applied outline", async () => {
    const insertBlock = vi.fn().mockResolvedValue(null);
    mockLogseqEditor({
      getPage: vi.fn().mockResolvedValue(null),
      createPage: vi.fn().mockResolvedValue({ name: "New Page", uuid: "np-uuid" }),
      appendBlockInPage: vi.fn().mockResolvedValue({ uuid: "c1" }),
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        JSON.stringify({
          title: "New Page",
          requested: true,
          outline: "- A\n  - a1\n  - a2",
        })
      )
    );
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("partially applied");
    expect(result.blocks).toBeUndefined();
  });

  it("insert_block reports an error when the block lands on another page", async () => {
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage: vi.fn().mockResolvedValue({ uuid: "new-7" }),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "new-7",
        content: "x",
        page: { id: 99 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.error).toContain("landed on a different page");
    expect(result.ok).toBeUndefined();
  });

  it("insert_block tolerates scroll failures", async () => {
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(currentPage),
      appendBlockInPage: vi.fn().mockResolvedValue({ uuid: "new-8" }),
      getBlock: vi.fn().mockResolvedValue({
        uuid: "new-8",
        content: "x",
        page: { id: 42 },
      }),
      scrollToBlockInPage: vi.fn().mockRejectedValue(new Error("no render")),
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.ok).toBe(true);
  });

  it("reports when no page is open", async () => {
    mockLogseqEditor({
      getCurrentPage: vi.fn().mockResolvedValue(null),
    });
    const result = JSON.parse(
      await executeLogseqTool("insert_block", '{"content":"x"}')
    );
    expect(result.error).toContain("No page is currently open");
  });
});

describe("parseJournalDate", () => {
  const now = new Date(2026, 10, 10);

  it("parses relative days and defaults to today", () => {
    expect(parseJournalDate("", now)).toBe(20261110);
    expect(parseJournalDate("today", now)).toBe(20261110);
    expect(parseJournalDate("  TODAY  ", now)).toBe(20261110);
    expect(parseJournalDate("yesterday", now)).toBe(20261109);
    expect(parseJournalDate("tomorrow", now)).toBe(20261111);
  });

  it("parses ISO dates and rejects the rest", () => {
    expect(parseJournalDate("2026-01-05", now)).toBe(20260105);
    expect(parseJournalDate("2026-02-30", now)).toBeNull();
    expect(parseJournalDate("2026-13-01", now)).toBeNull();
    expect(parseJournalDate("March 5", now)).toBeNull();
  });
});

describe("append_journal tool", () => {
  function mockJournalDb(datascriptQuery: unknown, editor: Record<string, unknown> = {}): void {
    (globalThis as { logseq?: unknown }).logseq = {
      DB: { q: vi.fn(), datascriptQuery },
      Editor: editor,
    };
  }

  it("appends a note to the journal page without the page being open", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "j1" });
    const getCurrentPage = vi.fn();
    mockJournalDb(vi.fn().mockResolvedValue([["2026-11-10", "j-uuid"]]), {
      getCurrentPage,
      appendBlockInPage,
      getBlock: vi.fn().mockResolvedValue({
        uuid: "j1",
        content: "buy milk",
        page: { id: 1 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        '{"date":"2026-11-10","content":"buy milk"}'
      )
    );
    expect(result).toEqual({
      ok: true,
      page: "2026-11-10",
      uuid: "j1",
      content: "buy milk",
      day: 20261110,
    });
    expect(appendBlockInPage).toHaveBeenCalledWith("j-uuid", "buy milk");
    expect(getCurrentPage).not.toHaveBeenCalled();
  });

  it("flattens markdown lists in journal notes", async () => {
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "j2" });
    mockJournalDb(vi.fn().mockResolvedValue([["2026-11-10", "j-uuid"]]), {
      appendBlockInPage,
      getBlock: vi.fn().mockResolvedValue({
        uuid: "j2",
        content: "a\n• b",
        page: { id: 1 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        JSON.stringify({ date: "today", content: "- a\n- b" })
      )
    );
    expect(result.content).toBe("a\n• b");
    expect(appendBlockInPage).toHaveBeenCalledWith("j-uuid", "a\n• b");
  });

  it("creates the journal page when it does not exist yet", async () => {
    const datascriptQuery = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([["2026-11-11", "j3"]]);
    const createPage = vi.fn().mockResolvedValue({ uuid: "p3" });
    const appendBlockInPage = vi.fn().mockResolvedValue({ uuid: "j3" });
    mockJournalDb(datascriptQuery, {
      createPage,
      appendBlockInPage,
      getBlock: vi.fn().mockResolvedValue({
        uuid: "j3",
        content: "plan the day",
        page: { id: 1 },
      }),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        '{"date":"2026-11-11","content":"plan the day"}'
      )
    );
    expect(result.ok).toBe(true);
    expect(result.page).toBe("2026-11-11");
    expect(createPage).toHaveBeenCalledWith("2026-11-11", {}, {
      redirect: false,
      createFirstBlock: false,
      journal: true,
    });
    expect(appendBlockInPage).toHaveBeenCalledWith("j3", "plan the day");
  });

  it("reports an error when the journal page cannot be created", async () => {
    const datascriptQuery = vi.fn().mockResolvedValue([]);
    mockJournalDb(datascriptQuery, {
      createPage: vi.fn().mockResolvedValue(null),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        '{"date":"2026-11-11","content":"x"}'
      )
    );
    expect(result.error).toContain("could not be created");
    expect(result.error).toContain("NOT made");
  });

  it("rejects an invalid date", async () => {
    mockJournalDb(vi.fn());
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        '{"date":"March 5","content":"x"}'
      )
    );
    expect(result.error).toContain("invalid date");
  });

  it("reports an error when the block cannot be read back", async () => {
    mockJournalDb(vi.fn().mockResolvedValue([["2026-11-10", "j-uuid"]]), {
      appendBlockInPage: vi.fn().mockResolvedValue(null),
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "append_journal",
        '{"date":"2026-11-10","content":"x"}'
      )
    );
    expect(result.error).toContain("append failed");
    expect(result.ok).toBeUndefined();
  });
});

describe("create_page tool", () => {
  const createPage = vi.fn();
  const appendBlockInPage = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockForCreate(getPageResult: unknown = null): void {
    createPage.mockResolvedValue({ name: "New Page", uuid: "np-uuid" });
    appendBlockInPage.mockResolvedValue({ uuid: "b1" });
    mockLogseqEditor({
      getPage: vi.fn().mockResolvedValue(getPageResult),
      createPage,
      appendBlockInPage,
    });
  }

  it("creates the page immediately when the user explicitly requested it", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"New Page","requested":true}'
      )
    );
    expect(result).toEqual({
      ok: true,
      name: "New Page",
      uuid: "np-uuid",
      created: true,
    });
    expect(createPage).toHaveBeenCalledWith(
      "New Page",
      {},
      { redirect: false, createFirstBlock: false }
    );
    expect(appendBlockInPage).not.toHaveBeenCalled();
  });

  it("appends the first block when provided", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"New Page","requested":true,"first_block":"intro text"}'
      )
    );
    expect(result.ok).toBe(true);
    expect(appendBlockInPage).toHaveBeenCalledWith("New Page", "intro text");
  });

  it("normalizes markdown in the first block into single-block content", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"New Page","requested":true,"first_block":"# Проект\\n- цель a\\n- цель b"}'
      )
    );
    expect(result.ok).toBe(true);
    expect(appendBlockInPage).toHaveBeenCalledWith(
      "New Page",
      "Проект\n• цель a\n• цель b"
    );
  });

  it("keeps code fences in the first block", async () => {
    mockForCreate(null);
    await executeLogseqTool(
      "create_page",
      '{"title":"New Page","requested":true,"first_block":"```sh\\nls -la\\n```"}'
    );
    expect(appendBlockInPage).toHaveBeenCalledWith(
      "New Page",
      "```sh\nls -la\n```"
    );
  });

  it("skips the first block when it normalizes to nothing", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"New Page","requested":true,"first_block":"   \\n\\n  "}'
      )
    );
    expect(result.ok).toBe(true);
    expect(appendBlockInPage).not.toHaveBeenCalled();
  });

  it("asks the user for confirmation when the agent proposes the page", async () => {
    mockForCreate(null);
    const { onConfirmRequest, resolveConfirm } = await import("../src/confirm");
    const unsubscribe = onConfirmRequest((request) => {
      if (!request) return;
      expect(request.title).toBe("Create page?");
      expect(request.description).toContain("Agent Page");
      resolveConfirm(true);
    });

    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"Agent Page","requested":false}'
      )
    );
    expect(result).toEqual({
      ok: true,
      name: "Agent Page",
      uuid: "np-uuid",
      created: true,
    });
    expect(createPage).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("does not create the page when the user declines", async () => {
    mockForCreate(null);
    const { onConfirmRequest, resolveConfirm } = await import("../src/confirm");
    const unsubscribe = onConfirmRequest(() => resolveConfirm(false));

    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"Agent Page","requested":false}'
      )
    );
    expect(result.error).toContain("declined");
    expect(createPage).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("reuses an existing page instead of duplicating it", async () => {
    mockForCreate({ name: "Existing Page", uuid: "old-uuid" });
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"Existing Page","requested":true}'
      )
    );
    expect(result).toEqual({
      ok: true,
      name: "Existing Page",
      uuid: "old-uuid",
      existed: true,
    });
    expect(createPage).not.toHaveBeenCalled();
  });

  it("refuses to create pages in the ai_assistant namespace", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        '{"title":"ai_assistant/skills/hack","requested":true}'
      )
    );
    expect(result.error).toContain("ai_assistant");
    expect(createPage).not.toHaveBeenCalled();
  });

  it("creates a structured page from an outline", async () => {
    const insertBlock = vi
      .fn()
      .mockResolvedValueOnce({ uuid: "c2" })
      .mockResolvedValueOnce({ uuid: "c3" });
    createPage.mockResolvedValue({ name: "New Page", uuid: "np-uuid" });
    appendBlockInPage
      .mockResolvedValueOnce({ uuid: "c1" })
      .mockResolvedValueOnce({ uuid: "c4" });
    mockLogseqEditor({
      getPage: vi.fn().mockResolvedValue(null),
      createPage,
      appendBlockInPage,
      insertBlock,
    });
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        JSON.stringify({
          title: "New Page",
          requested: true,
          outline: "- A\n  - a1\n  - a2\n- B",
        })
      )
    );
    expect(result.ok).toBe(true);
    expect(result.blocks).toEqual([
      {
        uuid: "c1",
        content: "A",
        children: [
          { uuid: "c2", content: "a1", children: [] },
          { uuid: "c3", content: "a2", children: [] },
        ],
      },
      { uuid: "c4", content: "B", children: [] },
    ]);
    expect(appendBlockInPage).toHaveBeenNthCalledWith(1, "New Page", "A");
    expect(appendBlockInPage).toHaveBeenNthCalledWith(2, "New Page", "B");
    expect(insertBlock).toHaveBeenNthCalledWith(1, "c1", "a1", {
      sibling: false,
    });
    expect(insertBlock).toHaveBeenNthCalledWith(2, "c2", "a2", {
      sibling: true,
    });
  });

  it("rejects both first_block and outline", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        JSON.stringify({
          title: "New Page",
          requested: true,
          first_block: "intro",
          outline: "- A",
        })
      )
    );
    expect(result.error).toContain("either first_block or outline");
    expect(createPage).not.toHaveBeenCalled();
  });

  it("rejects an outline that exceeds the block limit", async () => {
    mockForCreate(null);
    const outline = Array.from({ length: 101 }, (_, i) => `- item ${i}`).join(
      "\n"
    );
    const result = JSON.parse(
      await executeLogseqTool(
        "create_page",
        JSON.stringify({ title: "New Page", requested: true, outline })
      )
    );
    expect(result.error).toContain("limit is 100");
    expect(createPage).not.toHaveBeenCalled();
  });

  it("requires a title", async () => {
    mockForCreate(null);
    const result = JSON.parse(
      await executeLogseqTool("create_page", '{"requested":true}')
    );
    expect(result.error).toContain("title is required");
  });
});

describe("searchTasks", () => {
  it("uses the built-in (task ...) DSL query and normalizes markers", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getPage: vi
          .fn()
          .mockImplementation(async (id: number) => ({
            name: id === 3 ? "Journal" : "Reading",
          })),
      },
      DB: { q, datascriptQuery },
    };
    q.mockResolvedValue([
      { uuid: "t1", content: "NOW сделать проект", marker: "now", page: 3 },
      { uuid: "t2", content: "LATER прочитать", marker: ["later"], page: 4 },
    ]);

    const result = await searchTasks();
    expect(q).toHaveBeenCalledTimes(1);
    expect(q.mock.calls[0][0]).toBe("(task todo doing now later waiting)");
    expect(result).toEqual([
      {
        uuid: "t1",
        content: "NOW сделать проект",
        page: "Journal",
        marker: "now",
      },
      {
        uuid: "t2",
        content: "LATER прочитать",
        marker: "later",
        page: "Reading",
      },
    ]);
    expect(datascriptQuery).not.toHaveBeenCalled();
  });

  it("passes the status filter into the DSL query", async () => {
    const q = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getPage: vi.fn().mockResolvedValue({ name: "Journal" }) },
      DB: { q, datascriptQuery: vi.fn() },
    };
    q.mockResolvedValue([
      { uuid: "t3", content: "NOW срочно", marker: "now", page: 1 },
    ]);

    const result = await searchTasks("NOW, doing");
    expect(q.mock.calls[0][0]).toBe("(task now doing)");
    expect(result).toEqual([
      { uuid: "t3", content: "NOW срочно", page: "Journal", marker: "now" },
    ]);
  });

  it("falls back to a datalog marker scan when the DSL query fails", async () => {
    const q = vi.fn();
    const datascriptQuery = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([]) },
      DB: { q, datascriptQuery },
    };
    q.mockRejectedValue(new Error("DSL unsupported"));
    datascriptQuery.mockResolvedValue([
      ["t4", "TODO buy milk", "Notes", "todo"],
      ["t5", "LATER thing", "Notes", "later"],
    ]);

    const result = await searchTasks("todo");
    expect(result).toEqual([
      { uuid: "t4", content: "TODO buy milk", page: "Notes", marker: "todo" },
    ]);
    expect(datascriptQuery).toHaveBeenCalledTimes(1);
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/marker");
  });
});

describe("queryBlocks (F9)", () => {
  const uuidA = "a7b40f24-1111-4222-8333-444455556666";

  it("rejects an empty query", async () => {
    const q = vi.fn();
    (globalThis as { logseq?: unknown }).logseq = { DB: { q } };
    const result = await queryBlocks("   ");
    expect(result).toEqual({ error: "query is required" });
    expect(q).not.toHaveBeenCalled();
  });

  it("normalizes DSL entity rows into blocks with page names", async () => {
    const q = vi.fn().mockResolvedValue([
      { uuid: uuidA, content: "rating:: 5", marker: "todo", page: 3 },
    ]);
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getPage: vi.fn().mockResolvedValue({ name: "Books" }),
      },
      DB: { q },
    };
    const result = await queryBlocks("(property rating 5)");
    expect(result).toEqual({
      via: "dsl",
      blocks: [
        { uuid: uuidA, content: "rating:: 5", page: "Books", marker: "todo" },
      ],
    });
    expect(q).toHaveBeenCalledWith("(property rating 5)");
  });

  it("maps datalog tuples with uuids into blocks", async () => {
    const datascriptQuery = vi
      .fn()
      .mockResolvedValue([[uuidA, "block text", "SomePage", "todo"]]);
    (globalThis as { logseq?: unknown }).logseq = {
      DB: { q: vi.fn(), datascriptQuery },
    };
    const result = await queryBlocks(
      "[:find ?b :where [?b :block/uuid]]",
      "datalog"
    );
    expect(result).toEqual({
      via: "datalog",
      blocks: [
        { uuid: uuidA, content: "block text", page: "SomePage", marker: "todo" },
      ],
    });
  });

  it("returns raw rows for tuples without uuids", async () => {
    const datascriptQuery = vi
      .fn()
      .mockResolvedValue([["count", 42], ["name", "x", 1, 2, 3]]);
    (globalThis as { logseq?: unknown }).logseq = {
      DB: { q: vi.fn(), datascriptQuery },
    };
    const result = await queryBlocks("[:find ?x :where ...]", "datalog");
    expect(result).toEqual({
      via: "datalog",
      blocks: [],
      rows: [
        ["count", "42"],
        ["name", "x", "1", "2", "3"],
      ],
    });
  });

  it("reports query errors as strings", async () => {
    const q = vi.fn().mockRejectedValue(new Error("bad query"));
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn().mockResolvedValue([]) },
      DB: { q, datascriptQuery: vi.fn() },
    };
    const result = await queryBlocks("(broken");
    expect(result).toEqual({ error: "bad query" });
  });
});

describe("normalizeQueryRows", () => {
  const uuid = "a7b40f24-1111-4222-8333-444455556666";

  it("detects entity rows and slices to the limit", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      uuid: `${uuid.slice(0, -1)}${i % 10}`,
      content: `c${i}`,
    }));
    const { entities, tuples } = normalizeQueryRows(rows);
    expect(entities).toHaveLength(15);
    expect(tuples).toHaveLength(0);
  });

  it("wraps non-array rows into tuples", () => {
    const { tuples } = normalizeQueryRows(["a", 42, ["b", 1]]);
    expect(tuples).toEqual([["a"], [42], ["b", 1]]);
  });

  it("tolerates non-array input", () => {
    expect(normalizeQueryRows(null)).toEqual({ entities: [], tuples: [] });
  });
});

describe("searchJournal (F10)", () => {
  const uuid = "a7b40f24-1111-4222-8333-444455556666";
  const today = journalDayNumber(new Date());

  it("keeps only blocks inside the day window, newest first", () => {
    const oldDate = new Date();
    oldDate.setDate(oldDate.getDate() - 30);
    const blocks = journalRowsToBlocks(
      [
        [uuid, "today note", "Nov 6th, 2026", "", today],
        [uuid, "yesterday note", "Nov 5th, 2026", "", today - 1],
        [uuid, "old note", "old page", "", journalDayNumber(oldDate)],
      ],
      7
    );
    expect(blocks.map((block) => block.content)).toEqual([
      "today note",
      "yesterday note",
    ]);
    expect(blocks[0].day).toBe(today);
  });

  it("sorts days descending across the window", () => {
    const d1 = new Date();
    d1.setDate(d1.getDate() - 3);
    const d2 = new Date();
    d2.setDate(d2.getDate() - 1);
    const blocks = journalRowsToBlocks(
      [
        [uuid, "d1", "p", "", journalDayNumber(d1)],
        [uuid, "d2", "p", "", journalDayNumber(d2)],
      ],
      7
    );
    expect(blocks.map((block) => block.day)).toEqual([
      journalDayNumber(d2),
      journalDayNumber(d1),
    ]);
  });

  it("queries journal pages via datalog and returns matching blocks", async () => {
    const datascriptQuery = vi
      .fn()
      .mockImplementationOnce(() => Promise.resolve([]))
      .mockImplementationOnce(() =>
        Promise.resolve([[uuid, "journal entry", "Nov 6th, 2026", "", today]])
      );
    (globalThis as { logseq?: unknown }).logseq = {
      DB: { q: vi.fn(), datascriptQuery },
    };
    const result = (await searchJournal(7)) as {
      via: string;
      days: number;
      blocks: unknown[];
    };
    expect(result.via).toBe("datalog");
    expect(result.days).toBe(7);
    expect(result.blocks).toHaveLength(1);
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/journal?");
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/journal-day");
  });

  it("clamps the days window and returns an empty result on failures", async () => {
    const datascriptQuery = vi.fn().mockRejectedValue(new Error("no dsl"));
    (globalThis as { logseq?: unknown }).logseq = {
      DB: { q: vi.fn(), datascriptQuery },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = (await searchJournal(1000)) as { days: number; blocks: unknown[] };
    expect(result.days).toBe(90);
    expect(result.blocks).toEqual([]);
    warnSpy.mockRestore();
  });
});

describe("getRecentPages (F10)", () => {
  it("lists pages by updatedAt via datalog, excluding assistant pages", async () => {
    const datascriptQuery = vi.fn().mockResolvedValue([
      ["old-page", 100],
      ["fresh-page", 300],
      ["ai_assistant/20261105_test", 999],
      ["mid-page", 200],
    ]);
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages: vi.fn() },
      DB: { q: vi.fn(), datascriptQuery },
    };
    const result = (await executeLogseqTool("get_recent_pages", "{}")) as string;
    expect(JSON.parse(result)).toEqual({
      via: "datalog",
      pages: [
        { name: "fresh-page", updatedAt: 300 },
        { name: "mid-page", updatedAt: 200 },
        { name: "old-page", updatedAt: 100 },
      ],
    });
    expect(datascriptQuery.mock.calls[0][0]).toContain(":block/updated-at");
  });

  it("falls back to getAllPages when datalog fails", async () => {
    const datascriptQuery = vi.fn().mockRejectedValue(new Error("no attr"));
    const getAllPages = vi.fn().mockResolvedValue([
      { name: "alpha", updatedAt: 5 },
      { name: "beta", updatedAt: 50 },
    ]);
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getAllPages },
      DB: { q: vi.fn(), datascriptQuery },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = JSON.parse(
      (await executeLogseqTool("get_recent_pages", '{"limit": 1}')) as string
    );
    expect(result).toEqual({
      via: "getAllPages",
      pages: [{ name: "beta", updatedAt: 50 }],
    });
    warnSpy.mockRestore();
  });
});

describe("get_selected_blocks (F10)", () => {
  it("returns the selected blocks", async () => {
    const getSelectedBlocks = vi.fn().mockResolvedValue([
      { uuid: "u1", content: "selected text" },
    ]);
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: { getSelectedBlocks },
    };
    const result = JSON.parse(
      (await executeLogseqTool("get_selected_blocks", "{}")) as string
    );
    expect(result).toEqual({
      blocks: [
        {
          uuid: "u1",
          content: "selected text",
          children: 0,
          depth: 0,
          parentUuid: null,
        },
      ],
    });
  });

  it("returns an empty list when nothing is selected or the API fails", async () => {
    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getSelectedBlocks: vi.fn().mockResolvedValue(null),
      },
    };
    expect(JSON.parse(
      (await executeLogseqTool("get_selected_blocks", "{}")) as string
    )).toEqual({ blocks: [] });

    (globalThis as { logseq?: unknown }).logseq = {
      Editor: {
        getSelectedBlocks: vi.fn().mockRejectedValue(new Error("blocked")),
      },
    };
    expect(JSON.parse(
      (await executeLogseqTool("get_selected_blocks", "{}")) as string
    )).toEqual({ blocks: [] });
  });
});

describe("get_block_subtree", () => {
  it("renders the nested subtree as an outline with blockRefs", async () => {
    const getBlock = vi.fn().mockResolvedValue({
      uuid: "root",
      content: "open questions",
      children: [
        {
          uuid: "q1",
          content: "question 1",
          children: [{ uuid: "a1", content: "answer 1", children: [] }],
        },
        { uuid: "q2", content: "question 2", children: [] },
      ],
    });
    mockLogseqEditor({ getBlock });
    const result = JSON.parse(
      (await executeLogseqTool("get_block_subtree", '{"uuid":"root"}')) as string
    );
    expect(result).toEqual({
      uuid: "root",
      outline: [
        "- open questions",
        "  - question 1",
        "    - answer 1",
        "  - question 2",
      ].join("\n"),
      blockRefs: [
        { uuid: "root", depth: 0 },
        { uuid: "q1", depth: 1 },
        { uuid: "a1", depth: 2 },
        { uuid: "q2", depth: 1 },
      ],
    });
    expect(getBlock).toHaveBeenCalledWith("root", { includeChildren: true });
  });
  it("reports missing and empty blocks", async () => {
    mockLogseqEditor({
      getBlock: vi.fn().mockResolvedValue(null),
    });
    expect(JSON.parse(
      (await executeLogseqTool("get_block_subtree", '{"uuid":"nope"}')) as string
    )).toEqual({ error: 'Block "nope" not found' });
  });
});

describe("get_block full read and content window", () => {
  it("returns long content verbatim with full=true", async () => {
    const long = "x".repeat(5000);
    mockLogseqEditor({
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "u1", content: long, children: [] }),
    });
    const result = JSON.parse(
      (await executeLogseqTool(
        "get_block",
        '{"uuid":"u1","full":true}'
      )) as string
    );
    expect(result.content).toHaveLength(5000);
    expect(result.contentHint).toBeUndefined();
  });

  it("hints at full=true when long content goes out uncut", async () => {
    const long = "y".repeat(3000);
    mockLogseqEditor({
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "u2", content: long, children: [] }),
    });
    const result = JSON.parse(
      (await executeLogseqTool("get_block", '{"uuid":"u2"}')) as string
    );
    expect(result.content).toBe(long);
    expect(result.contentHint).toContain("full=true");
  });

  it("pages through content with content_offset/content_limit", async () => {
    const content = "a".repeat(3000);
    mockLogseqEditor({
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "u3", content, children: [] }),
    });
    const result = JSON.parse(
      (await executeLogseqTool(
        "get_block",
        '{"uuid":"u3","content_offset":1000,"content_limit":800}'
      )) as string
    );
    expect(result.content).toHaveLength(800);
    expect(result.contentLength).toBe(3000);
    expect(result.contentOffset).toBe(1000);
    expect(result.contentNextOffset).toBe(1800);
    expect(result.contentTruncated).toBe(true);
  });

  it("caps full reads at the content ceiling and points to the next chunk", async () => {
    const content = "b".repeat(60000);
    mockLogseqEditor({
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "u4", content, children: [] }),
    });
    const result = JSON.parse(
      (await executeLogseqTool(
        "get_block",
        '{"uuid":"u4","full":true}'
      )) as string
    );
    expect(result.content).toHaveLength(50000);
    expect(result.contentLength).toBe(60000);
    expect(result.contentNextOffset).toBe(50000);
    expect(result.contentHint).toContain("content_offset");
  });

  it("keeps short content untouched and hint-free", async () => {
    mockLogseqEditor({
      getBlock: vi
        .fn()
        .mockResolvedValue({ uuid: "u5", content: "short", children: [] }),
    });
    const result = JSON.parse(
      (await executeLogseqTool("get_block", '{"uuid":"u5"}')) as string
    );
    expect(result.content).toBe("short");
    expect(result.contentHint).toBeUndefined();
    expect(result.contentLength).toBeUndefined();
  });
});
