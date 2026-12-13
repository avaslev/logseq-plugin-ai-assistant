import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  addActivityNotice,
  beginRequest,
  beginTool,
  createActivity,
  finishActivity,
  finishTool,
  formatActivityChars,
  formatActivityDuration,
  summarizeTools,
} from "../src/activity";
import { ActivityBlock } from "../src/ui/ActivityBlock";

const T0 = 1_700_000_000_000;

describe("activity trace", () => {
  it("starts empty", () => {
    const state = createActivity("m", "page", T0);
    expect(state.model).toBe("m");
    expect(state.page).toBe("page");
    expect(state.requests).toBe(0);
    expect(state.tools).toBe(0);
    expect(state.entries).toEqual([]);
    expect(state.endedAt).toBeNull();
  });

  it("counts requests and keeps the model in the status", () => {
    let state = createActivity("m", "page", T0);
    state = beginRequest(
      state,
      { iteration: 1, maxIterations: 10 },
      T0 + 10
    );
    expect(state.requests).toBe(1);
    expect(state.status).toBe("Request 1 → m");
    expect(state.entries[0]).toMatchObject({
      kind: "request",
      label: "Request 1",
      detail: "m",
    });

    state = beginRequest(
      state,
      { iteration: 3, maxIterations: 10, wrapUp: true },
      T0 + 20
    );
    expect(state.requests).toBe(2);
    expect(state.entries[1].label).toBe("Wrap-up request");
  });

  it("records a tool call and its result", () => {
    let state = createActivity("m", "page", T0);
    state = beginTool(state, "t1", "search_graph", "logseq docs", T0 + 100);
    expect(state.tools).toBe(1);
    expect(state.status).toBe("Running search_graph: logseq docs");

    state = finishTool(
      state,
      "t1",
      { ok: true, outputLength: 1500 },
      T0 + 600
    );
    expect(state.status).toBe("search_graph: ok · 1.5k");
    expect(state.entries[0]).toMatchObject({
      kind: "tool",
      label: "search_graph",
      detail: "logseq docs",
      ok: true,
      outputLength: 1500,
      durationMs: 500,
    });
  });

  it("keeps the trace on failure", () => {
    let state = createActivity("m", "page", T0);
    state = beginTool(state, "t1", "get_page", "", T0);
    state = finishTool(state, "t1", { ok: false, outputLength: 12 }, T0 + 5);
    expect(state.entries[0]).toMatchObject({ ok: false, durationMs: 5 });
    expect(state.status).toBe("get_page: failed · 12");
  });

  it("adds notices and ends the turn", () => {
    let state = createActivity("m", "page", T0);
    state = beginRequest(state, { iteration: 1, maxIterations: 10 }, T0);
    state = addActivityNotice(state, "Context overflow, retrying…", T0 + 1);
    expect(state.entries.at(-1)).toMatchObject({
      kind: "notice",
      label: "Context overflow, retrying…",
    });

    state = finishActivity(state, T0 + 1000);
    expect(state.endedAt).toBe(T0 + 1000);
    expect(state.status).toBeNull();
  });

  it("summarizes tool counts in first-seen order", () => {
    let state = createActivity("m", "page", T0);
    state = beginTool(state, "a", "get_page", "", T0);
    state = finishTool(state, "a", { ok: true, outputLength: 1 }, T0 + 1);
    state = beginTool(state, "b", "search_graph", "", T0);
    state = finishTool(state, "b", { ok: true, outputLength: 1 }, T0 + 1);
    state = beginTool(state, "c", "get_page", "", T0);
    state = finishTool(state, "c", { ok: true, outputLength: 1 }, T0 + 1);

    expect(summarizeTools(state)).toEqual([
      { name: "get_page", count: 2 },
      { name: "search_graph", count: 1 },
    ]);
  });

  it("formats sizes and durations", () => {
    expect(formatActivityChars(999)).toBe("999");
    expect(formatActivityChars(1500)).toBe("1.5k");
    expect(formatActivityDuration(500)).toBe("500ms");
    expect(formatActivityDuration(2400)).toBe("2.4s");
    expect(formatActivityDuration(65_000)).toBe("1m 5s");
  });
});

describe("ActivityBlock", () => {
  it("collapses to one summary line after the turn", () => {
    let state = createActivity("m", "page", T0);
    state = beginRequest(state, { iteration: 1, maxIterations: 5 }, T0);
    state = beginTool(state, "t1", "get_page", "", T0);
    state = finishTool(state, "t1", { ok: true, outputLength: 42 }, T0 + 10);
    state = finishActivity(state, T0 + 2000);

    const html = renderToStaticMarkup(<ActivityBlock activity={state} />);
    expect(html).toContain("Activity");
    expect(html).toContain("1 request");
    expect(html).toContain("1 tool");
    expect(html).toContain("2.0s");
    expect(html).not.toContain("get_page");
  });

  it("expands while the turn is running and lists its entries", () => {
    let state = createActivity("m", "page", T0);
    state = beginRequest(state, { iteration: 1, maxIterations: 5 }, T0);
    state = beginTool(
      state,
      "t1",
      "search_graph",
      "logseq docs",
      T0 + 10
    );

    const html = renderToStaticMarkup(<ActivityBlock activity={state} />);
    expect(html).toContain("Request 1");
    expect(html).toContain("search_graph");
    expect(html).toContain("logseq docs");
    expect(html).toContain("running…");
  });
});
