import "@logseq/libs";
import { syncThemeVars } from "./theme";

// Standalone right-hand drawer for the assistant. The plugin UI is an iframe
// owned by Logseq: we position it on the right edge, slide it with a CSS
// transform and reserve the same width in Logseq's layout so the page content
// is not covered.

export const PANEL_WIDTH = 400;
export const PANEL_MIN_WIDTH = PANEL_WIDTH;
// Keep at least this much room for the main page while dragging the divider.
export const PANEL_PAGE_MIN_WIDTH = 280;
export const PANEL_SLIDE_MS = 240;
export const PANEL_OPEN_DELAY_MS = 30;

export const PANEL_TOGGLE_EVENT = "ai-assistant:toggle-panel";

const PANEL_WIDTH_KEY = "ai-assistant:panel-width";
const CONTENT_SELECTORS = [
  "#main-container",
  "#main-content-container",
  "#left-container",
];

export interface PanelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function parentDocument(): Document | null {
  try {
    return window.parent.document;
  } catch {
    return null;
  }
}

function frameElement(): HTMLIFrameElement | null {
  try {
    return window.frameElement as HTMLIFrameElement | null;
  } catch {
    return null;
  }
}

function viewportSize(): { width: number; height: number } {
  let width = typeof window !== "undefined" ? window.innerWidth : 0;
  let height = typeof window !== "undefined" ? window.innerHeight : 0;
  const doc = parentDocument();
  try {
    width = window.parent.innerWidth || doc?.documentElement.clientWidth || width;
    height =
      window.parent.innerHeight ||
      doc?.documentElement.clientHeight ||
      height;
  } catch {
    // keep the iframe dimensions
  }
  return { width, height };
}

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(PANEL_WIDTH_KEY);
    const value = raw ? Number(raw) : NaN;
    if (Number.isFinite(value) && value >= PANEL_MIN_WIDTH) {
      return Math.round(value);
    }
  } catch {
    // storage is best-effort and may be unavailable in tests
  }
  return PANEL_WIDTH;
}

// The width the user picked. It is clamped to the current viewport on apply,
// but kept as-is so a temporarily narrow window does not shrink the drawer
// permanently.
let preferredWidth = readStoredWidth();
let lastRect: PanelRect | null = null;

let insetElement: HTMLElement | null = null;
let insetPreviousPaddingRight = "";
let insetPreviousTransition = "";

function clampWidth(width: number, viewportWidth: number): number {
  const min = Math.min(PANEL_MIN_WIDTH, Math.max(0, viewportWidth));
  const max = Math.max(min, viewportWidth - PANEL_PAGE_MIN_WIDTH);
  return Math.round(Math.min(Math.max(width, min), max));
}

export function getPanelWidth(): number {
  return lastRect?.width ?? preferredWidth;
}

// The drawer should start below Logseq's top bar instead of covering it.
// Different Logseq builds use slightly different markup, so probe a few
// well-known containers and fall back to the very top of the window.
function measureTopOffset(): number {
  const doc = parentDocument();
  if (!doc) return 0;
  const { width: viewportWidth, height: viewportHeight } = viewportSize();
  const candidates = ["#head", ".cp__header", "header", ".ls-top"];
  for (const selector of candidates) {
    const el = doc.querySelector<HTMLElement>(selector);
    if (!el) continue;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 8) continue;
      // The header is not always pinned to the very top: Electron builds with
      // a native title bar (Windows) or window controls offset it downwards.
      // What matters is that it sits in the upper part of the window and
      // spans most of its width, so its bottom is the real panel top.
      const inTopArea =
        viewportHeight <= 0 || rect.top < viewportHeight * 0.4;
      const spansWindow =
        viewportWidth <= 0 || rect.width >= viewportWidth * 0.4;
      if (inTopArea && spansWindow) return Math.round(rect.bottom);
    } catch {
      // try the next candidate
    }
  }
  return 0;
}

// Logseq remembers the geometry of a plugin's main UI and then ignores
// left/top/width/height from setMainUIInlineStyle. The assistant is a drawer,
// so drop that flag before applying its own geometry.
function clearRestoredLayout(): void {
  try {
    const container = frameElement()?.parentElement;
    if (container?.dataset?.inited_layout) {
      delete container.dataset.inited_layout;
    }
  } catch {
    // the container may be inaccessible; the API call below still runs
  }
}

function findContentElement(): HTMLElement | null {
  const doc = parentDocument();
  if (!doc) return null;
  for (const selector of CONTENT_SELECTORS) {
    const el = doc.querySelector<HTMLElement>(selector);
    if (el) return el;
  }
  return null;
}

// Reserve the drawer width to the right of the page, the same way Logseq
// reserves space for its own left sidebar. The header stays full width, so the
// toolbar buttons never end up under the assistant.
function applyContentInset(width: number, animate: boolean): void {
  if (insetElement && insetElement.isConnected === false) {
    insetElement = null;
  }
  const el = findContentElement();
  if (!el) return;
  if (el !== insetElement) {
    clearContentInset();
    insetElement = el;
    insetPreviousPaddingRight = el.style.paddingRight;
    insetPreviousTransition = el.style.transition;
  }
  el.style.transition = animate
    ? `padding-right ${PANEL_SLIDE_MS}ms ease`
    : "none";
  el.style.paddingRight = `${Math.max(0, Math.round(width))}px`;
}

function animateContentInsetOut(): void {
  if (!insetElement) return;
  insetElement.style.transition = `padding-right ${PANEL_SLIDE_MS}ms ease`;
  insetElement.style.paddingRight = "0px";
}

export function clearContentInset(): void {
  if (!insetElement) return;
  insetElement.style.paddingRight = insetPreviousPaddingRight;
  insetElement.style.transition = insetPreviousTransition;
  insetElement = null;
}

export function applyPanelGeometry(options: {
  animateInset?: boolean;
} = {}): PanelRect {
  const { width: viewportWidth, height: viewportHeight } = viewportSize();
  const width = clampWidth(preferredWidth, viewportWidth);
  const top = Math.min(measureTopOffset(), viewportHeight);
  const height = Math.max(0, viewportHeight - top);
  const left = Math.max(0, viewportWidth - width);

  const style: Record<string, string> = {
    position: "fixed",
    zIndex: "9",
    left: `${left}px`,
    top: `${top}px`,
    width: `${width}px`,
    height: `${height}px`,
  };

  clearRestoredLayout();

  // Apply directly as well: the Logseq bridge is asynchronous, and a direct
  // write keeps dragging the divider responsive.
  try {
    const container = frameElement()?.parentElement;
    if (container?.style) Object.assign(container.style, style);
  } catch {
    // direct DOM access is optional
  }

  try {
    window.logseq.setMainUIInlineStyle(style as never);
  } catch (err) {
    console.warn("[ai-assistant] unable to position the panel:", err);
  }

  applyContentInset(width, options.animateInset ?? false);

  lastRect = { left, top, width, height };
  return lastRect;
}

// Called while the user drags the left edge of the drawer.
export function resizePanel(width: number): PanelRect {
  preferredWidth = Math.max(PANEL_MIN_WIDTH, Math.round(width));
  return applyPanelGeometry({ animateInset: false });
}

export function persistPanelWidth(width: number = preferredWidth): void {
  try {
    window.localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // storage is best-effort
  }
}

export function setFrameTransform(transform: string, animate: boolean): void {
  const frame = frameElement();
  if (!frame) return;
  try {
    frame.style.transition = animate
      ? `transform ${PANEL_SLIDE_MS}ms ease`
      : "none";
    frame.style.transform = transform;
    if (!animate) {
      // Force the browser to commit the new transform before a transition
      // starts from it.
      void frame.offsetWidth;
    }
  } catch {
    // frame styling is cosmetic
  }
}

export function preparePanelFrame(): PanelRect {
  // Refresh theme variables when the panel opens in case the theme changed
  // while the iframe was hidden.
  syncThemeVars();
  const rect = applyPanelGeometry({ animateInset: true });
  setFrameTransform("translateX(100%)", false);
  try {
    // setMainUIInlineStyle targets the iframe's wrapper, so the iframe itself
    // must not receive its own absolute geometry (that would double-offset it).
    window.logseq.showMainUI({ autoFocus: true });
  } catch (err) {
    console.warn("[ai-assistant] unable to show the panel:", err);
  }
  return rect;
}

export function animatePanelIn(): void {
  setFrameTransform("translateX(0)", true);
}

export function animatePanelOut(): Promise<void> {
  setFrameTransform("translateX(100%)", true);
  animateContentInsetOut();
  return new Promise((resolve) =>
    window.setTimeout(resolve, PANEL_SLIDE_MS + 20)
  );
}

export function hidePanelFrame(): void {
  try {
    window.logseq.hideMainUI({ restoreEditingCursor: true });
  } catch (err) {
    console.warn("[ai-assistant] unable to hide the panel:", err);
  }
  setFrameTransform("", false);
  clearContentInset();
}

export function requestPanelToggle(): void {
  window.dispatchEvent(new CustomEvent(PANEL_TOGGLE_EVENT));
}

export function onPanelToggle(cb: () => void): () => void {
  window.addEventListener(PANEL_TOGGLE_EVENT, cb);
  return () => window.removeEventListener(PANEL_TOGGLE_EVENT, cb);
}
