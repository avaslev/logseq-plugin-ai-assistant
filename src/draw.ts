// Excalidraw drawings: create a draws/<name>.excalidraw file with AI-generated
// elements and embed it into the current page as a page-ref. Logseq renders
// any [[...]] page-ref ending in .excalidraw as an inline editable canvas.
// File creation goes through the host-scope internal save-excalidraw! (same
// function Logseq's own /Draw command uses); there is no public API for it.

const DEFAULT_VIEW_BACKGROUND = "#FFFFFF";

export interface DrawShapeInput {
  type?: unknown;
  text?: unknown;
  x?: unknown;
  y?: unknown;
  x2?: unknown;
  y2?: unknown;
  width?: unknown;
  height?: unknown;
  color?: unknown;
  background?: unknown;
  id?: unknown;
  from?: unknown;
  to?: unknown;
}

export interface DrawElement extends Record<string, unknown> {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ShapeSpec {
  type: DrawElement["type"];
  text: string;
  x: number;
  y: number;
  x2: number;
  y2: number;
  width: number;
  height: number;
  color: string;
  background: string;
  id: string;
  from: string;
  to: string;
}

const SHAPE_TYPES = new Set(["rectangle", "ellipse", "text", "arrow"]);

// Distance from a shape border where a bound arrow endpoint rests.
const BINDING_GAP = 4;
// A loose arrow endpoint still binds to a shape center within this distance.
const BINDING_SNAP_DISTANCE = 80;

function clampNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clampCoord(value: unknown, fallback: number): number {
  const n = clampNumber(value, fallback);
  return Math.min(Math.max(n, -10000), 10000);
}

function colorString(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(v) || /^rgba?\(/.test(v) ? v : fallback;
}

function shortId(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 100) : "";
}

export function normalizeShapes(input: unknown): {
  shapes: ShapeSpec[];
  errors: string[];
} {
  const errors: string[] = [];
  let rows: unknown[] = [];
  if (Array.isArray(input)) rows = input;
  else if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(input);
      if (Array.isArray(parsed)) rows = parsed;
      else errors.push("shapes must be an array");
    } catch {
      errors.push("shapes is not valid JSON");
    }
  } else if (input != null) {
    errors.push("shapes must be an array");
  }
  const shapes: ShapeSpec[] = [];
  rows.forEach((row, i) => {
    const label = `shapes[${i}]`;
    if (typeof row !== "object" || row === null) {
      errors.push(`${label}: not an object`);
      return;
    }
    const raw = row as DrawShapeInput;
    let type =
      typeof raw.type === "string" && SHAPE_TYPES.has(raw.type.trim())
        ? (raw.type.trim() as ShapeSpec["type"])
        : null;
    const text = typeof raw.text === "string" ? raw.text : "";
    if (!type) {
      if (text) type = "text";
      else {
        errors.push(`${label}: unknown type`);
        return;
      }
    }
    if (type === "text" && !text.trim()) {
      errors.push(`${label}: text shape without text`);
      return;
    }
    const fontSize = 20;
    const lines = text ? text.split("\n") : [];
    const lineWidth = lines.length
      ? Math.max(...lines.map((l) => l.length)) * fontSize * 0.6
      : 0;
    const lineHeight = lines.length * fontSize * 1.25;
    const width = clampCoord(
      raw.width,
      type === "text" ? Math.max(20, lineWidth) : 160
    );
    const height = clampCoord(
      raw.height,
      type === "text" ? Math.max(20, lineHeight) : type === "ellipse" ? 90 : 80
    );
    shapes.push({
      type,
      text,
      x: clampCoord(raw.x, 100),
      y: clampCoord(raw.y, 100),
      x2: clampCoord(raw.x2, clampCoord(raw.x, 100) + width),
      y2: clampCoord(raw.y2, clampCoord(raw.y, 100) + height),
      width: Math.min(Math.max(width, 2), 20000),
      height: Math.min(Math.max(height, 2), 20000),
      color: colorString(raw.color, "#1e1e1e"),
      background: colorString(raw.background, "transparent"),
      id: shortId(raw.id),
      from: shortId(raw.from),
      to: shortId(raw.to),
    });
  });
  return { shapes, errors };
}

function baseElement(
  id: string,
  type: string,
  shape: ShapeSpec,
  seed: number
): DrawElement {
  return {
    id,
    type,
    x: shape.x,
    y: shape.y,
    width: shape.width,
    height: shape.height,
    angle: 0,
    strokeColor: shape.color,
    backgroundColor: type === "text" ? "transparent" : shape.background,
    fillStyle: "hachure",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    roundness: type === "rectangle" ? { type: 3 } : null,
    seed,
    version: 1,
    versionNonce: seed + 1,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
  };
}

interface Point {
  x: number;
  y: number;
}

interface Binding {
  elementId: string;
  focus: number;
  gap: number;
}

// Final element ids: prefer model-provided ids, keep them unique.
function uniqueIds(shapes: ShapeSpec[]): string[] {
  const used = new Set<string>();
  return shapes.map((shape, i) => {
    const base = shape.id || `ai-el-${i + 1}`;
    let id = base;
    let n = 2;
    while (used.has(id)) id = `${base}-${n++}`;
    used.add(id);
    return id;
  });
}

function isBindableTarget(shape: ShapeSpec): boolean {
  return shape.type !== "arrow";
}

function shapeCenter(shape: ShapeSpec): Point {
  return { x: shape.x + shape.width / 2, y: shape.y + shape.height / 2 };
}

function containsPoint(shape: ShapeSpec, point: Point): boolean {
  if (shape.type === "ellipse") {
    const a = shape.width / 2;
    const b = shape.height / 2;
    const dx = (point.x - (shape.x + a)) / a;
    const dy = (point.y - (shape.y + b)) / b;
    return dx * dx + dy * dy <= 1.1;
  }
  return (
    point.x >= shape.x - 4 &&
    point.x <= shape.x + shape.width + 4 &&
    point.y >= shape.y - 4 &&
    point.y <= shape.y + shape.height + 4
  );
}

function nearestShape(
  shapes: ShapeSpec[],
  selfIndex: number,
  point: Point,
  maxDistance: number
): number | null {
  let best: number | null = null;
  let bestDistance = maxDistance;
  shapes.forEach((shape, i) => {
    if (i === selfIndex || !isBindableTarget(shape)) return;
    const center = shapeCenter(shape);
    const distance = Math.hypot(center.x - point.x, center.y - point.y);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  });
  return best;
}

// Where an arrow endpoint attaches: the shape under the point, or the closest
// shape center within a small snap distance.
function findShapeAt(
  shapes: ShapeSpec[],
  selfIndex: number,
  point: Point
): number | null {
  for (let i = 0; i < shapes.length; i++) {
    if (i === selfIndex || !isBindableTarget(shapes[i])) continue;
    if (containsPoint(shapes[i], point)) return i;
  }
  return nearestShape(shapes, selfIndex, point, BINDING_SNAP_DISTANCE);
}

// Point where a ray from the shape center toward the target leaves the shape.
function borderPoint(shape: ShapeSpec, target: Point): Point {
  const center = shapeCenter(shape);
  const dx = target.x - center.x;
  const dy = target.y - center.y;
  if (dx === 0 && dy === 0) return center;
  if (shape.type === "ellipse") {
    const a = shape.width / 2;
    const b = shape.height / 2;
    const k = (dx * dx) / (a * a) + (dy * dy) / (b * b);
    const t = k > 0 ? 1 / Math.sqrt(k) : 0;
    return { x: center.x + dx * t, y: center.y + dy * t };
  }
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  const tx = dx !== 0 ? halfWidth / Math.abs(dx) : Infinity;
  const ty = dy !== 0 ? halfHeight / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: center.x + dx * t, y: center.y + dy * t };
}

// Border point offset outwards by the binding gap.
function bindPoint(shape: ShapeSpec, target: Point): Point {
  const border = borderPoint(shape, target);
  const center = shapeCenter(shape);
  let dx = border.x - center.x;
  let dy = border.y - center.y;
  const length = Math.hypot(dx, dy);
  if (length > 0) {
    dx = (dx / length) * BINDING_GAP;
    dy = (dy / length) * BINDING_GAP;
  }
  return { x: border.x + dx, y: border.y + dy };
}

interface ArrowAttachment {
  start: number | null;
  end: number | null;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

// Resolve which shapes an arrow connects to (explicit from/to first, then
// proximity of the endpoints) and snap its endpoints to the shape borders.
function attachArrow(
  shapes: ShapeSpec[],
  selfIndex: number,
  idToIndex: Map<string, number>
): ArrowAttachment {
  const shape = shapes[selfIndex];
  const rawStart: Point = { x: shape.x, y: shape.y };
  const rawEnd: Point = { x: shape.x2, y: shape.y2 };

  const resolveExplicit = (name: string): number | null => {
    if (!name) return null;
    const index = idToIndex.get(name);
    if (index === undefined || index === selfIndex) return null;
    if (!isBindableTarget(shapes[index])) return null;
    return index;
  };

  let start = resolveExplicit(shape.from) ?? findShapeAt(shapes, selfIndex, rawStart);
  let end = resolveExplicit(shape.to) ?? findShapeAt(shapes, selfIndex, rawEnd);

  // Both ends point at each other's shapes, so compute from the raw points
  // first, then refine with the snapped counterpart.
  const startOnShape = start !== null ? bindPoint(shapes[start], end !== null ? shapeCenter(shapes[end]) : rawEnd) : rawStart;
  const endOnShape =
    end !== null
      ? bindPoint(shapes[end], start !== null ? shapeCenter(shapes[start]) : startOnShape)
      : rawEnd;

  return {
    start,
    end,
    startX: startOnShape.x,
    startY: startOnShape.y,
    endX: endOnShape.x,
    endY: endOnShape.y,
  };
}

interface BoundRef {
  id: string;
  type: string;
}

function makeTextElement(
  id: string,
  shape: ShapeSpec,
  seed: number,
  boundElements: BoundRef[] | null
): DrawElement {
  return {
    ...baseElement(id, "text", shape, seed),
    boundElements,
    text: shape.text,
    fontSize: 20,
    fontFamily: 1,
    textAlign: "left",
    verticalAlign: "top",
    containerId: null,
    originalText: shape.text,
    lineHeight: 1.25,
    baseline: 18,
  };
}

function makeArrowElement(
  id: string,
  shape: ShapeSpec,
  seed: number,
  attachment: ArrowAttachment,
  startId: string | null,
  endId: string | null
): DrawElement {
  const x = attachment.startX;
  const y = attachment.startY;
  return {
    ...baseElement(id, "arrow", shape, seed),
    x,
    y,
    width: attachment.endX - x,
    height: attachment.endY - y,
    points: [
      [0, 0],
      [attachment.endX - x, attachment.endY - y],
    ],
    lastCommittedPoint: null,
    startArrowhead: null,
    endArrowhead: "arrow",
    startBinding:
      startId === null ? null : { elementId: startId, focus: 0, gap: BINDING_GAP },
    endBinding:
      endId === null ? null : { elementId: endId, focus: 0, gap: BINDING_GAP },
  };
}

function makeShapeElement(
  id: string,
  shape: ShapeSpec,
  seed: number,
  boundElements: BoundRef[] | null
): DrawElement {
  return { ...baseElement(id, shape.type, shape, seed), boundElements };
}

// Pure: build an excalidraw v2 document JSON from shape specs.
export function buildExcalidrawJson(shapes: ShapeSpec[]): string {
  const ids = uniqueIds(shapes);
  const idToIndex = new Map<string, number>();
  ids.forEach((id, i) => idToIndex.set(id, i));
  const boundElementsByShape = new Map<number, BoundRef[]>();

  const attachments = new Map<number, ArrowAttachment>();
  shapes.forEach((shape, i) => {
    if (shape.type !== "arrow") return;
    const attachment = attachArrow(shapes, i, idToIndex);
    attachments.set(i, attachment);
    for (const target of [attachment.start, attachment.end]) {
      if (target === null) continue;
      const list = boundElementsByShape.get(target) ?? [];
      list.push({ id: ids[i], type: "arrow" });
      boundElementsByShape.set(target, list);
    }
  });

  const elements = shapes.map((shape, i) => {
    const boundElements = boundElementsByShape.get(i) ?? null;
    if (shape.type === "text") {
      return makeTextElement(ids[i], shape, 100000 + i * 7919, boundElements);
    }
    if (shape.type === "arrow") {
      const attachment = attachments.get(i)!;
      return makeArrowElement(
        ids[i],
        shape,
        100000 + i * 7919,
        attachment,
        attachment.start === null ? null : ids[attachment.start],
        attachment.end === null ? null : ids[attachment.end]
      );
    }
    return makeShapeElement(ids[i], shape, 100000 + i * 7919, boundElements);
  });
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "logseq-plugin-ai-assistant",
    elements,
    appState: {
      viewBackgroundColor: DEFAULT_VIEW_BACKGROUND,
      gridSize: null,
    },
    files: {},
  });
}

// Compact view of a drawing for the model: element ids, geometry, text,
// colors and arrow bindings. Arrows expose x2/y2 derived from their points.
export interface DrawingElementSummary {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  x2?: number;
  y2?: number;
  text?: string;
  color?: string;
  background?: string;
  from?: string;
  to?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function arrowTail(element: Record<string, unknown>): { x2: number; y2: number } {
  const points = Array.isArray(element.points) ? element.points : [];
  const last = asRecord(points.length > 0 ? points[points.length - 1] : null);
  const dx = clampNumber(last?.[0], element.width as number);
  const dy = clampNumber(last?.[1], element.height as number);
  return {
    x2: clampNumber(element.x, 0) + dx,
    y2: clampNumber(element.y, 0) + dy,
  };
}

export function summarizeDrawingElements(
  doc: unknown
): DrawingElementSummary[] {
  const elements = asRecord(doc)?.elements;
  if (!Array.isArray(elements)) return [];
  const result: DrawingElementSummary[] = [];
  for (const raw of elements) {
    const el = asRecord(raw);
    if (!el || typeof el.id !== "string" || typeof el.type !== "string") continue;
    if (el.isDeleted === true) continue;
    const summary: DrawingElementSummary = {
      id: el.id,
      type: el.type,
      x: clampNumber(el.x, 0),
      y: clampNumber(el.y, 0),
      width: clampNumber(el.width, 0),
      height: clampNumber(el.height, 0),
    };
    if (el.type === "arrow") {
      const tail = arrowTail(el);
      summary.x2 = tail.x2;
      summary.y2 = tail.y2;
      const start = asRecord(el.startBinding);
      const end = asRecord(el.endBinding);
      if (typeof start?.elementId === "string") summary.from = start.elementId;
      if (typeof end?.elementId === "string") summary.to = end.elementId;
    }
    if (typeof el.text === "string" && el.text) summary.text = el.text;
    if (typeof el.strokeColor === "string") summary.color = el.strokeColor;
    if (typeof el.backgroundColor === "string" && el.backgroundColor !== "transparent") {
      summary.background = el.backgroundColor;
    }
    result.push(summary);
  }
  return result;
}

export interface DrawingPatchInput {
  updates?: unknown;
  additions?: unknown;
  remove_ids?: unknown;
}

export interface DrawingPatchResult {
  json: string;
  updatedIds: string[];
  addedIds: string[];
  removedIds: string[];
  warnings: string[];
}

interface UpdateSpec {
  id: string;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  width?: number;
  height?: number;
  text?: string;
  color?: string;
  background?: string;
  from?: string;
  to?: string;
}

function parseUpdates(input: unknown): { updates: UpdateSpec[]; warnings: string[] } {
  const rows = Array.isArray(input) ? input : [];
  const warnings: string[] = [];
  const updates: UpdateSpec[] = [];
  rows.forEach((row, i) => {
    const el = asRecord(row);
    const id = typeof el?.id === "string" ? el.id.trim() : "";
    if (!el || !id) {
      warnings.push(`updates[${i}]: id required`);
      return;
    }
    const update: UpdateSpec = { id };
    if (el.x !== undefined) update.x = clampCoord(el.x, 0);
    if (el.y !== undefined) update.y = clampCoord(el.y, 0);
    if (el.x2 !== undefined) update.x2 = clampCoord(el.x2, 0);
    if (el.y2 !== undefined) update.y2 = clampCoord(el.y2, 0);
    if (el.width !== undefined) {
      update.width = Math.min(Math.max(clampNumber(el.width, 0), 2), 20000);
    }
    if (el.height !== undefined) {
      update.height = Math.min(Math.max(clampNumber(el.height, 0), 2), 20000);
    }
    if (typeof el.text === "string") update.text = el.text;
    if (el.color !== undefined) update.color = colorString(el.color, "");
    if (el.background !== undefined) {
      update.background = colorString(el.background, "");
    }
    if (typeof el.from === "string") update.from = shortId(el.from);
    if (typeof el.to === "string") update.to = shortId(el.to);
    updates.push(update);
  });
  if (input != null && !Array.isArray(input)) {
    warnings.push("updates must be an array");
  }
  return { updates, warnings };
}

function bumpVersion(element: DrawElement): void {
  element.version = clampNumber(element.version, 1) + 1;
  element.versionNonce = Math.floor(Math.random() * 2000000000);
  element.updated = Date.now();
}

function specFromElement(element: DrawElement): ShapeSpec {
  const tail =
    element.type === "arrow" ? arrowTail(element as never) : { x2: 0, y2: 0 };
  return {
    type: element.type,
    text: typeof element.text === "string" ? element.text : "",
    x: element.x,
    y: element.y,
    x2: tail.x2,
    y2: tail.y2,
    width: element.width,
    height: element.height,
    color:
      typeof element.strokeColor === "string"
        ? element.strokeColor
        : "#1e1e1e",
    background:
      typeof element.backgroundColor === "string"
        ? element.backgroundColor
        : "transparent",
    id: element.id,
    from: "",
    to: "",
  };
}

// Patch an existing excalidraw document in place: updates merge by element id,
// additions append new elements (arrows rebind via from/to or endpoints),
// remove_ids delete elements and clear bindings pointing at them. Arrows
// attached to touched shapes are re-snapped to the new borders, like Excalidraw
// does natively.
export function applyDrawingPatch(
  doc: unknown,
  patch: DrawingPatchInput
): DrawingPatchResult {
  const warnings: string[] = [];
  const source = asRecord(doc);
  const rawElements = Array.isArray(source?.elements) ? source!.elements : [];
  let elements: DrawElement[] = rawElements
    .map((el) => asRecord(el) as DrawElement | null)
    .filter((el): el is DrawElement => Boolean(el && el.id && el.type))
    .filter((el) => el.isDeleted !== true);

  const byId = new Map<string, DrawElement>();
  elements.forEach((el) => byId.set(el.id, el));

  // 1. Removals: drop elements and clear arrow bindings pointing at them.
  const removeIds = Array.isArray(patch.remove_ids)
    ? patch.remove_ids.map((v) => String(v).trim()).filter(Boolean)
    : [];
  const removedIds: string[] = [];
  const removedSet = new Set<string>();
  for (const id of removeIds) {
    if (!byId.has(id) || removedSet.has(id)) {
      if (!removedSet.has(id)) warnings.push(`remove_ids: unknown id "${id}"`);
      continue;
    }
    removedSet.add(id);
    removedIds.push(id);
  }
  if (removedIds.length > 0) {
    for (const el of elements) {
      if (el.type !== "arrow") continue;
      for (const side of ["startBinding", "endBinding"] as const) {
        const binding = asRecord(el[side]);
        if (binding && removedSet.has(String(binding.elementId))) {
          el[side] = null;
        }
      }
    }
    elements = elements.filter((el) => !removedSet.has(el.id));
    removedIds.forEach((id) => byId.delete(id));
  }

  // 2. Updates: merge fields into existing elements.
  const { updates, warnings: updateWarnings } = parseUpdates(patch.updates);
  warnings.push(...updateWarnings);
  const touchedShapeIds = new Set<string>();
  const touchedArrowIds = new Set<string>();
  const rebindTargets = new Map<string, { from?: string; to?: string }>();
  for (const update of updates) {
    const el = byId.get(update.id);
    if (!el) {
      warnings.push(`updates: unknown id "${update.id}"`);
      continue;
    }
    if (update.x !== undefined) el.x = update.x;
    if (update.y !== undefined) el.y = update.y;
    if (el.type === "arrow") {
      touchedArrowIds.add(el.id);
      const tail = arrowTail(el);
      const endX = update.x2 ?? tail.x2;
      const endY = update.y2 ?? tail.y2;
      el.width = endX - el.x;
      el.height = endY - el.y;
      el.points = [
        [0, 0],
        [el.width, el.height],
      ];
      if (update.from !== undefined || update.to !== undefined) {
        const currentFrom = asRecord(el.startBinding)?.elementId;
        const currentTo = asRecord(el.endBinding)?.elementId;
        rebindTargets.set(el.id, {
          from:
            update.from ??
            (typeof currentFrom === "string" ? currentFrom : ""),
          to:
            update.to ?? (typeof currentTo === "string" ? currentTo : ""),
        });
      }
    } else {
      touchedShapeIds.add(el.id);
      if (update.width !== undefined) el.width = update.width;
      if (update.height !== undefined) el.height = update.height;
      if (update.text !== undefined) {
        el.text = update.text;
        el.originalText = update.text;
      }
    }
    if (update.color) el.strokeColor = update.color;
    if (update.background) el.backgroundColor = update.background;
    bumpVersion(el);
  }

  // 3. Additions: new elements reuse the creation pipeline; new arrows attach
  //    against every element currently in the document.
  const { shapes: additionSpecs } = normalizeShapes(patch.additions);
  const addedIds: string[] = [];
  if (additionSpecs.length > 0) {
    const used = new Set(elements.map((el) => el.id));
    // Continue the auto-generated ai-el-N numbering after the highest one.
    let next = 1;
    for (const id of used) {
      const match = /^ai-el-(\d+)$/.exec(id);
      if (match) next = Math.max(next, Number(match[1]) + 1);
    }
    const ids = additionSpecs.map((spec) => {
      if (!spec.id) {
        let id = `ai-el-${next++}`;
        while (used.has(id)) id = `ai-el-${next++}`;
        used.add(id);
        return id;
      }
      let id = spec.id;
      let n = 2;
      while (used.has(id)) id = `${spec.id}-${n++}`;
      used.add(id);
      return id;
    });

    const views = elements.map(specFromElement);
    const allShapes = [...views, ...additionSpecs];
    const allIds = [
      ...elements.map((el) => el.id),
      ...ids,
    ];
    const idToIndex = new Map<string, number>();
    allIds.forEach((id, i) => idToIndex.set(id, i));

    additionSpecs.forEach((spec, i) => {
      const id = ids[i];
      const seed = 100000 + (elements.length + i) * 7919;
      addedIds.push(id);
      if (spec.type === "arrow") {
        const selfIndex = views.length + i;
        const attachment = attachArrow(allShapes, selfIndex, idToIndex);
        const element = makeArrowElement(
          id,
          spec,
          seed,
          attachment,
          attachment.start === null ? null : allIds[attachment.start],
          attachment.end === null ? null : allIds[attachment.end]
        );
        elements.push(element);
        byId.set(id, element);
        touchedArrowIds.add(id);
        return;
      }
      const element =
        spec.type === "text"
          ? makeTextElement(id, spec, seed, null)
          : makeShapeElement(id, spec, seed, null);
      elements.push(element);
      byId.set(id, element);
      touchedShapeIds.add(id);
    });
  }

  // 4. Re-snap arrows that were touched or bound to a touched shape: keep the
  //    bindings, recompute the endpoints on the (possibly moved) borders.
  for (const el of elements) {
    if (el.type !== "arrow") continue;
    const rebind = rebindTargets.get(el.id);
    if (rebind) {
      const applySide = (side: "startBinding" | "endBinding", name?: string) => {
        if (name === undefined) return;
        const target = name ? byId.get(name) : null;
        if (name && (!target || target.type === "arrow")) {
          warnings.push(`updates: unknown binding target "${name}"`);
        }
        el[side] =
          target && target.type !== "arrow"
            ? { elementId: target.id, focus: 0, gap: BINDING_GAP }
            : null;
      };
      applySide("startBinding", rebind.from);
      applySide("endBinding", rebind.to);
      touchedArrowIds.add(el.id);
    }
    const boundToTouched = ["startBinding", "endBinding"].some((side) => {
      const binding = asRecord(el[side]);
      return Boolean(binding && touchedShapeIds.has(String(binding.elementId)));
    });
    if (!touchedArrowIds.has(el.id) && !boundToTouched) continue;

    const startTarget = asRecord(el.startBinding);
    const endTarget = asRecord(el.endBinding);
    const startEl = startTarget ? byId.get(String(startTarget.elementId)) : null;
    const endEl = endTarget ? byId.get(String(endTarget.elementId)) : null;
    const startShape =
      startEl && startEl.type !== "arrow" ? specFromElement(startEl) : null;
    const endShape =
      endEl && endEl.type !== "arrow" ? specFromElement(endEl) : null;
    if (!startShape && !endShape) continue;

    const rawStart: Point = { x: el.x, y: el.y };
    const tail = arrowTail(el);
    const rawEnd: Point = { x: tail.x2, y: tail.y2 };
    const startX = startShape
      ? bindPoint(startShape, endShape ? shapeCenter(endShape) : rawEnd)
      : rawStart;
    const endX = endShape
      ? bindPoint(endShape, startShape ? shapeCenter(startShape) : startX)
      : rawEnd;
    el.x = startX.x;
    el.y = startX.y;
    el.width = endX.x - startX.x;
    el.height = endX.y - startX.y;
    el.points = [
      [0, 0],
      [el.width, el.height],
    ];
    bumpVersion(el);
  }

  // 5. Rebuild boundElements everywhere from the final bindings.
  for (const el of elements) {
    el.boundElements = null;
  }
  for (const el of elements) {
    if (el.type !== "arrow") continue;
    for (const side of ["startBinding", "endBinding"] as const) {
      const binding = asRecord(el[side]);
      const target = binding ? byId.get(String(binding.elementId)) : null;
      if (!target || target === el) continue;
      const list = (target.boundElements as BoundRef[] | null) ?? [];
      if (!list.some((ref) => ref.id === el.id)) {
        list.push({ id: el.id, type: "arrow" });
      }
      target.boundElements = list;
    }
  }

  return {
    json: JSON.stringify({
      ...(source ?? {}),
      type: "excalidraw",
      version: 2,
      elements,
    }),
    updatedIds: updates.map((u) => u.id).filter((id) => byId.has(id)),
    addedIds,
    removedIds,
    warnings,
  };
}

// Same default content frontend.handler.draw/default-content uses.
function defaultJson(): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "https://logseq.com",
    elements: [],
    appState: { viewBackgroundColor: "#FFF", gridSize: null },
  });
}

export function makeDrawingName(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}` +
    `-${p(now.getHours())}-${p(now.getMinutes())}-${p(now.getSeconds())}`
  );
}

type HostApi = Record<string, (...args: unknown[]) => unknown>;

interface HostScope {
  $APP?: Record<string, unknown>;
  logseq?: {
    api?: HostApi;
  };
}

interface ProbePage {
  uuid: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHostScope(): HostScope | null {
  try {
    return logseq.Experiments.ensureHostScope() as HostScope;
  } catch {
    return null;
  }
}

export interface CreateDrawingResult {
  path: string;
  elements: number;
  pageCreated: boolean;
  insertedBlock: string | null;
  note?: string;
}

export async function createDrawing(
  shapesInput: unknown
): Promise<CreateDrawingResult> {
  const { shapes, errors } = normalizeShapes(shapesInput);
  if (errors.length && !shapes.length) {
    throw new Error(errors.join("; "));
  }
  if (!shapes.length) {
    throw new Error("shapes is empty");
  }
  const app = getHostScope()?.$APP;
  const save = app?.$frontend$handler$draw$save_excalidraw_BANG_$$ as
    | ((path: string, data: string) => Promise<unknown>)
    | undefined;
  if (typeof save !== "function") {
    throw new Error("host save_excalidraw! недоступен");
  }
  const name = `draws/ai-drawing-${makeDrawingName(new Date())}.excalidraw`;
  const existing = await logseq.Editor.getPage(name);
  if (existing) {
    throw new Error(`Страница ${name} уже существует`);
  }
  // save-excalidraw! creates draws/, writes the file and transacts the
  // page/file records — everything create_draw_with_default_content does.
  await save(name, defaultJson());
  await sleep(300);
  const page = (await logseq.Editor.getPage(name)) as ProbePage | null;
  if (!page) throw new Error("страница рисунка не создалась");
  await save(name, buildExcalidrawJson(shapes));
  await sleep(300);
  let insertedBlock: string | null = null;
  const notes: string[] = [];
  notes.push(...errors.map((e) => `warning: ${e}`));
  const current = (await logseq.Editor.getCurrentPage()) as ProbePage | null;
  if (current?.uuid) {
    const block = (await logseq.Editor.insertBlock(
      current.uuid,
      `[[${name}]]`
    )) as { uuid?: string } | null;
    insertedBlock = block?.uuid ?? null;
  } else {
    notes.push(`нет открытой страницы: вставьте [[${name}]] вручную`);
  }
  return {
    path: name,
    elements: shapes.length,
    pageCreated: true,
    insertedBlock,
    note: notes.length ? notes.join("; ") : undefined,
  };
}

type HostFn = (...args: unknown[]) => unknown;

function hostFunction(name: string): HostFn | undefined {
  const value = getHostScope()?.$APP?.[name];
  return typeof value === "function" ? (value as HostFn) : undefined;
}

// Accepts "draws/x.excalidraw", "x.excalidraw", "x" or "[[draws/x.excalidraw]]".
export function normalizeDrawingPath(input: string): string {
  let path = input.trim().replace(/^\[\[/, "").replace(/\]\]$/, "");
  if (path.startsWith("file://")) path = path.slice("file://".length);
  if (!path.endsWith(".excalidraw")) path = `${path}.excalidraw`;
  if (!path.startsWith("draws/")) path = `draws/${path}`;
  return path.replace(/^\/+/, "");
}

// Read the raw excalidraw document JSON from the graph. Uses the same internal
// handlers the draw component itself relies on.
export async function loadDrawingJson(path: string): Promise<unknown> {
  const loaders: Array<() => Promise<unknown>> = [];
  const loadFile = hostFunction("$frontend$handler$file$load_file$$");
  const repoFn = hostFunction("$frontend$state$get_current_repo$$");
  if (loadFile) {
    const repo = repoFn ? repoFn() : null;
    loaders.push(() => Promise.resolve(loadFile(repo, path)));
  }
  const loadDraw = hostFunction("$frontend$handler$draw$load_excalidraw_file$$");
  if (loadDraw) {
    loaders.push(() => Promise.resolve(loadDraw(path, (value: unknown) => value)));
  }
  if (loaders.length === 0) {
    throw new Error("Чтение .excalidraw недоступно в этой сборке Logseq");
  }

  let content: string | null = null;
  for (const load of loaders) {
    try {
      const value = await load();
      if (typeof value === "string" && value.trim()) {
        content = value;
        break;
      }
    } catch {
      // try the next loader
    }
  }
  if (content === null) {
    throw new Error(`Файл ${path} не найден или пуст`);
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`Файл ${path} содержит некорректный JSON`);
  }
}

async function saveDrawingJson(path: string, json: string): Promise<void> {
  const save = hostFunction("$frontend$handler$draw$save_excalidraw_BANG_$$");
  if (!save) {
    throw new Error("host save_excalidraw! недоступен");
  }
  await save(path, json);
}

export interface ReadDrawingResult {
  path: string;
  elements: DrawingElementSummary[];
}

export async function readDrawing(rawPath: string): Promise<ReadDrawingResult> {
  const path = normalizeDrawingPath(rawPath);
  const doc = await loadDrawingJson(path);
  return { path, elements: summarizeDrawingElements(doc) };
}

export interface EditDrawingResult {
  path: string;
  updated: string[];
  added: string[];
  removed: string[];
  warnings: string[];
}

export async function editDrawing(
  rawPath: string,
  patch: DrawingPatchInput
): Promise<EditDrawingResult> {
  const path = normalizeDrawingPath(rawPath);
  const doc = await loadDrawingJson(path);
  const result = applyDrawingPatch(doc, patch);
  await saveDrawingJson(path, result.json);
  // Same settle delay as createDrawing: the host writes the file async.
  await sleep(300);
  return {
    path,
    updated: result.updatedIds,
    added: result.addedIds,
    removed: result.removedIds,
    warnings: result.warnings,
  };
}
