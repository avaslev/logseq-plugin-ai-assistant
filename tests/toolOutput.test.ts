import { describe, expect, it } from "vitest";

import { compactToolOutput } from "../src/toolOutput";

describe("compactToolOutput", () => {
  it("cuts long strings at 1000 chars by default", () => {
    const raw = JSON.stringify({ content: "x".repeat(2000) });
    const out = compactToolOutput(raw);
    const parsed = JSON.parse(out) as { content: string };
    expect(parsed.content.startsWith("x".repeat(1000))).toBe(true);
    expect(parsed.content.length).toBeLessThan(2000);
    expect(out).toContain("truncated");
  });

  it("keeps strings verbatim with a raised text limit", () => {
    const raw = JSON.stringify({ content: "x".repeat(5000) });
    const out = compactToolOutput(raw, { textLimit: 50000, maxChars: 60000 });
    const parsed = JSON.parse(out) as { content: string };
    expect(parsed.content).toHaveLength(5000);
    expect(out).not.toContain("truncated");
  });

  it("still shrinks a full read that exceeds the relaxed ceiling", () => {
    const raw = JSON.stringify({
      blocks: Array.from({ length: 20 }, () => ({ content: "x".repeat(5000) })),
    });
    const out = compactToolOutput(raw, { textLimit: 50000, maxChars: 60000 });
    expect(out.length).toBeLessThanOrEqual(60000);
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("keeps the default behaviour when no options are given", () => {
    const raw = JSON.stringify({
      blocks: Array.from({ length: 50 }, (_, i) => ({
        uuid: `u${i}`,
        content: "y".repeat(2000),
      })),
    });
    const out = compactToolOutput(raw);
    expect(out.length).toBeLessThan(raw.length);
    expect(out).toContain("more items");
  });
});
