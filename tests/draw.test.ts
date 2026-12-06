import { describe, expect, it } from "vitest";

import {
  applyDrawingPatch,
  buildExcalidrawJson,
  makeDrawingName,
  normalizeShapes,
  summarizeDrawingElements,
} from "../src/draw";

describe("normalizeShapes", () => {
  it("applies defaults for a rectangle", () => {
    const { shapes, errors } = normalizeShapes([{ type: "rectangle" }]);
    expect(errors).toEqual([]);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: "rectangle",
      x: 100,
      y: 100,
      width: 160,
      height: 80,
      color: "#1e1e1e",
      background: "transparent",
    });
  });

  it("infers text type from text field", () => {
    const { shapes, errors } = normalizeShapes([{ text: "hello" }]);
    expect(errors).toEqual([]);
    expect(shapes[0].type).toBe("text");
  });

  it("accepts a JSON string", () => {
    const { shapes, errors } = normalizeShapes(
      '[{"type":"ellipse","x":10,"y":20}]'
    );
    expect(errors).toEqual([]);
    expect(shapes[0]).toMatchObject({ type: "ellipse", x: 10, y: 20 });
  });

  it("clamps non-finite numbers to defaults", () => {
    const { shapes, errors } = normalizeShapes([
      { type: "rectangle", x: "abc", y: Number.NaN, width: -5, height: 99999 },
    ]);
    expect(errors).toEqual([]);
    expect(shapes[0].x).toBe(100);
    expect(shapes[0].y).toBe(100);
    expect(shapes[0].width).toBe(2);
    expect(shapes[0].height).toBe(10000);
  });

  it("keeps valid colors and rejects others", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", color: "#e03131", background: "rgba(1,2,3,0.5)" },
      { type: "rectangle", color: "red", background: "not a color" },
    ]);
    expect(shapes[0].color).toBe("#e03131");
    expect(shapes[0].background).toBe("rgba(1,2,3,0.5)");
    expect(shapes[1].color).toBe("#1e1e1e");
    expect(shapes[1].background).toBe("transparent");
  });

  it("collects errors for unknown types and empty text", () => {
    const { shapes, errors } = normalizeShapes([
      { type: "star" },
      { type: "text" },
      "garbage",
      null,
    ]);
    expect(shapes).toHaveLength(0);
    expect(errors).toHaveLength(4);
  });

  it("reports malformed input", () => {
    expect(normalizeShapes("nope").errors).toEqual([
      "shapes is not valid JSON",
    ]);
    expect(normalizeShapes(42).errors).toEqual(["shapes must be an array"]);
    expect(normalizeShapes({"a":1}).errors).toEqual(["shapes must be an array"]);
    expect(normalizeShapes(undefined).shapes).toEqual([]);
  });

  it("estimates text size from content", () => {
    const { shapes } = normalizeShapes([{ type: "text", text: "ab" }]);
    expect(shapes[0].width).toBe(20 * 2 * 0.6);
    expect(shapes[0].height).toBe(20 * 1.25);
  });

  it("defaults arrow endpoints to x+width / y+height", () => {
    const { shapes } = normalizeShapes([
      { type: "arrow", x: 10, y: 10, x2: 200, y2: 300 },
      { type: "arrow", x: 10, y: 10 },
    ]);
    expect(shapes[0].x2).toBe(200);
    expect(shapes[0].y2).toBe(300);
    expect(shapes[1].x2).toBe(10 + 160);
    expect(shapes[1].y2).toBe(10 + 80);
  });
});

describe("buildExcalidrawJson", () => {
  it("builds a valid v2 document", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle" },
      { type: "text", text: "hi" },
    ]);
    const doc = JSON.parse(buildExcalidrawJson(shapes)) as {
      type: string;
      version: number;
      elements: Array<Record<string, unknown>>;
    };
    expect(doc.type).toBe("excalidraw");
    expect(doc.version).toBe(2);
    expect(doc.elements).toHaveLength(2);
  });

  it("emits arrow points relative to origin", () => {
    const { shapes } = normalizeShapes([
      { type: "arrow", x: 100, y: 100, x2: 300, y2: 400 },
    ]);
    const doc = JSON.parse(buildExcalidrawJson(shapes)) as {
      elements: Array<{ points: number[][]; width: number; height: number }>;
    };
    expect(doc.elements[0].points).toEqual([
      [0, 0],
      [200, 300],
    ]);
    expect(doc.elements[0].width).toBe(200);
    expect(doc.elements[0].height).toBe(300);
  });

  it("gives every element a unique id and seed", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle" },
      { type: "ellipse" },
      { type: "text", text: "x" },
    ]);
    const doc = JSON.parse(buildExcalidrawJson(shapes)) as {
      elements: Array<{ id: string; seed: number }>;
    };
    const ids = new Set(doc.elements.map((e) => e.id));
    const seeds = new Set(doc.elements.map((e) => e.seed));
    expect(ids.size).toBe(3);
    expect(seeds.size).toBe(3);
  });

  it("uniquifies duplicate model-provided ids", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", id: "x" },
      { type: "rectangle", id: "x" },
    ]);
    const doc = JSON.parse(buildExcalidrawJson(shapes)) as {
      elements: Array<{ id: string }>;
    };
    expect(doc.elements.map((e) => e.id)).toEqual(["x", "x-2"]);
  });
});

describe("arrow bindings", () => {
  type ShapeSpec = ReturnType<typeof normalizeShapes>["shapes"][number];

  interface ExcalidrawDoc {
    elements: Array<{
      id: string;
      type: string;
      x: number;
      y: number;
      width: number;
      points: number[][];
      startBinding: { elementId: string; focus: number; gap: number } | null;
      endBinding: { elementId: string; focus: number; gap: number } | null;
      boundElements: Array<{ id: string; type: string }> | null;
    }>;
  }

  const parse = (shapes: ShapeSpec[]): ExcalidrawDoc =>
    JSON.parse(buildExcalidrawJson(shapes)) as ExcalidrawDoc;

  it("binds an arrow to shapes by explicit from/to and snaps it to their borders", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", id: "a", x: 0, y: 0, width: 100, height: 60 },
      { type: "rectangle", id: "b", x: 300, y: 0, width: 100, height: 60 },
      { type: "arrow", from: "a", to: "b" },
    ]);
    const doc = parse(shapes);
    const rectA = doc.elements.find((e) => e.id === "a")!;
    const rectB = doc.elements.find((e) => e.id === "b")!;
    const arrow = doc.elements.find((e) => e.type === "arrow")!;

    expect(arrow.startBinding).toEqual({ elementId: "a", focus: 0, gap: 4 });
    expect(arrow.endBinding).toEqual({ elementId: "b", focus: 0, gap: 4 });
    expect(rectA.boundElements).toEqual([{ id: arrow.id, type: "arrow" }]);
    expect(rectB.boundElements).toEqual([{ id: arrow.id, type: "arrow" }]);

    // Start on the right border of a (plus gap), end on the left border of b.
    expect(arrow.x).toBe(104);
    expect(arrow.y).toBe(30);
    expect(arrow.points).toEqual([
      [0, 0],
      [192, 0],
    ]);
  });

  it("binds an arrow automatically when its endpoints touch shapes", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { type: "rectangle", x: 300, y: 0, width: 100, height: 60 },
      { type: "arrow", x: 50, y: 30, x2: 350, y2: 30 },
    ]);
    const doc = parse(shapes);
    const arrow = doc.elements.find((e) => e.type === "arrow")!;
    expect(arrow.startBinding?.elementId).toBe("ai-el-1");
    expect(arrow.endBinding?.elementId).toBe("ai-el-2");
    expect(doc.elements[0].boundElements).toEqual([
      { id: arrow.id, type: "arrow" },
    ]);
    expect(doc.elements[1].boundElements).toEqual([
      { id: arrow.id, type: "arrow" },
    ]);
  });

  it("snaps a nearby-but-missed endpoint to the closest shape", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { type: "rectangle", x: 300, y: 0, width: 100, height: 60 },
      { type: "arrow", x: 50, y: 30, x2: 415, y2: 30 },
    ]);
    const doc = parse(shapes);
    const arrow = doc.elements.find((e) => e.type === "arrow")!;
    expect(arrow.startBinding?.elementId).toBe("ai-el-1");
    expect(arrow.endBinding?.elementId).toBe("ai-el-2");
    expect(arrow.points).toEqual([
      [0, 0],
      [192, 0],
    ]);
  });

  it("leaves a loose arrow unbound and unchanged", () => {
    const { shapes } = normalizeShapes([
      { type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { type: "arrow", x: 500, y: 500, x2: 700, y2: 500 },
    ]);
    const doc = parse(shapes);
    const arrow = doc.elements.find((e) => e.type === "arrow")!;
    expect(arrow.startBinding).toBeNull();
    expect(arrow.endBinding).toBeNull();
    expect(arrow.x).toBe(500);
    expect(arrow.y).toBe(500);
    expect(arrow.points).toEqual([
      [0, 0],
      [200, 0],
    ]);
    expect(doc.elements[0].boundElements).toBeNull();
  });
});

describe("read and patch a drawing", () => {
  // Two shapes joined by an arrow: a (0..100) -> b (300..400), horizontal line.
  function sampleDoc(): Record<string, unknown> {
    const { shapes } = normalizeShapes([
      { type: "rectangle", x: 0, y: 0, width: 100, height: 60 },
      { type: "rectangle", x: 300, y: 0, width: 100, height: 60 },
      { type: "arrow", from: "ai-el-1", to: "ai-el-2" },
    ]);
    return JSON.parse(buildExcalidrawJson(shapes)) as Record<string, unknown>;
  }

  it("summarizes elements with ids, arrow endpoints and bindings", () => {
    const summary = summarizeDrawingElements(sampleDoc());
    expect(summary.map((e) => e.type)).toEqual(["rectangle", "rectangle", "arrow"]);
    const arrow = summary[2];
    expect(arrow.from).toBe("ai-el-1");
    expect(arrow.to).toBe("ai-el-2");
    expect(arrow.x).toBe(104);
    expect(arrow.y).toBe(30);
    expect(arrow.x2).toBe(296);
    expect(arrow.y2).toBe(30);
  });

  it("moves a shape and re-snaps the arrows bound to it", () => {
    const result = applyDrawingPatch(sampleDoc(), {
      updates: [{ id: "ai-el-2", x: 600, y: 0 }],
    });
    expect(result.updatedIds).toEqual(["ai-el-2"]);
    const doc = JSON.parse(result.json) as {
      elements: Array<{
        id: string;
        type: string;
        x: number;
        y: number;
        points: number[][];
      }>;
    };
    const shapeB = doc.elements.find((e) => e.id === "ai-el-2")!;
    expect(shapeB.x).toBe(600);
    const arrow = doc.elements.find((e) => e.type === "arrow")!;
    // Still horizontal: snapped to the borders of the moved shape.
    expect(arrow.y).toBe(30);
    expect(arrow.points).toEqual([
      [0, 0],
      [492, 0],
    ]);
  });

  it("adds elements that bind to existing ids", () => {
    const result = applyDrawingPatch(sampleDoc(), {
      additions: [
        { type: "rectangle", id: "third", x: 600, y: 0, width: 100, height: 60 },
        { type: "arrow", from: "ai-el-2", to: "third" },
      ],
    });
    expect(result.addedIds).toEqual(["third", "ai-el-4"]);
    const doc = JSON.parse(result.json) as {
      elements: Array<{
        id: string;
        type: string;
        startBinding: { elementId: string } | null;
        endBinding: { elementId: string } | null;
        boundElements: Array<{ id: string; type: string }> | null;
      }>;
    };
    const arrow = doc.elements.find((e) => e.id === "ai-el-4")!;
    expect(arrow.startBinding?.elementId).toBe("ai-el-2");
    expect(arrow.endBinding?.elementId).toBe("third");
    const second = doc.elements.find((e) => e.id === "ai-el-2")!;
    expect(second.boundElements?.map((b) => b.id).sort()).toEqual([
      "ai-el-3",
      "ai-el-4",
    ]);
  });

  it("removes elements and clears bindings pointing at them", () => {
    const result = applyDrawingPatch(sampleDoc(), {
      remove_ids: ["ai-el-2"],
    });
    expect(result.removedIds).toEqual(["ai-el-2"]);
    const doc = JSON.parse(result.json) as {
      elements: Array<{
        id: string;
        type: string;
        endBinding: { elementId: string } | null;
        boundElements: Array<{ id: string }> | null;
      }>;
    };
    expect(doc.elements.find((e) => e.id === "ai-el-2")).toBeUndefined();
    const arrow = doc.elements.find((e) => e.type === "arrow")!;
    expect(arrow.startBinding).not.toBeNull();
    expect(arrow.endBinding).toBeNull();
    const shapeA = doc.elements.find((e) => e.id === "ai-el-1")!;
    expect(shapeA.boundElements?.map((b) => b.id)).toEqual(["ai-el-3"]);
  });

  it("rebinds an arrow via from/to and reports unknown ids", () => {
    const result = applyDrawingPatch(sampleDoc(), {
      updates: [
        { id: "ai-el-3", from: "ai-el-1", to: "nope" },
        { id: "missing", x: 1 },
      ],
    });
    expect(result.warnings.some((w) => w.includes("nope"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("missing"))).toBe(true);
    const doc = JSON.parse(result.json) as {
      elements: Array<{
        id: string;
        startBinding: { elementId: string } | null;
        endBinding: { elementId: string } | null;
      }>;
    };
    const arrow = doc.elements.find((e) => e.id === "ai-el-3")!;
    expect(arrow.startBinding?.elementId).toBe("ai-el-1");
    expect(arrow.endBinding).toBeNull();
  });
});

describe("makeDrawingName", () => {
  it("formats a timestamp name", () => {
    expect(makeDrawingName(new Date(2026, 10, 8, 23, 4, 5))).toBe(
      "2026-11-08-23-04-05"
    );
  });
});
