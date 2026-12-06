import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@logseq/libs", () => ({ default: {}, logseq: {} }));

import {
  animatePanelOut,
  applyPanelGeometry,
  clearContentInset,
  hidePanelFrame,
  PANEL_MIN_WIDTH,
  PANEL_PAGE_MIN_WIDTH,
  PANEL_SLIDE_MS,
  PANEL_WIDTH,
  persistPanelWidth,
  resizePanel,
  setFrameTransform,
} from "../src/panel";

const setStyle = vi.fn();
const hideUI = vi.fn();

function installWindow(options?: {
  header?: boolean;
  headerTop?: number;
  headerHeight?: number;
  restoredLayout?: boolean;
}): {
  content: { style: Record<string, string>; isConnected: boolean };
  store: Map<string, string>;
} {
  const headerTop = options?.headerTop ?? 0;
  const headerHeight = options?.headerHeight ?? 40;
  const frame: {
    style: Record<string, string>;
    offsetWidth: number;
    parentElement?: { dataset: Record<string, string | undefined> };
  } = {
    style: {},
    offsetWidth: 400,
  };
  if (options?.restoredLayout) {
    frame.parentElement = { dataset: { inited_layout: "true" } };
  }
  const content = {
    style: {
      paddingRight: "",
      transition: "",
    } as Record<string, string>,
    isConnected: true,
  };
  const store = new Map<string, string>();
  const parent = {
    innerWidth: 1200,
    innerHeight: 800,
    document: {
      documentElement: { clientWidth: 1200, clientHeight: 800 },
      querySelector: (selector: string) => {
        if (selector === "#main-container") return content;
        if (options?.header === false) return null;
        if (selector === "#head") {
          return {
            getBoundingClientRect: () => ({
              width: 1200,
              height: headerHeight,
              top: headerTop,
              bottom: headerTop + headerHeight,
            }),
          };
        }
        return null;
      },
    },
  };
  (globalThis as { window?: unknown }).window = {
    parent,
    innerWidth: 400,
    innerHeight: 800,
    frameElement: frame,
    logseq: { setMainUIInlineStyle: setStyle, hideMainUI: hideUI },
    setTimeout: (fn: () => void, ms?: number) =>
      setTimeout(fn, ms) as unknown as number,
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  };
  return { content, store };
}

afterEach(() => {
  if ((globalThis as { window?: unknown }).window) {
    resizePanel(PANEL_WIDTH);
    clearContentInset();
  }
  delete (globalThis as { window?: unknown }).window;
  setStyle.mockReset();
  hideUI.mockReset();
  vi.useRealTimers();
});

describe("applyPanelGeometry", () => {
  it("positions the panel on the right edge below the header", () => {
    installWindow();
    const rect = applyPanelGeometry();
    expect(rect).toEqual({
      left: 1200 - PANEL_WIDTH,
      top: 40,
      width: PANEL_WIDTH,
      height: 760,
    });
    expect(setStyle).toHaveBeenCalledWith(
      expect.objectContaining({
        position: "fixed",
        left: `${1200 - PANEL_WIDTH}px`,
        top: "40px",
        width: `${PANEL_WIDTH}px`,
        height: "760px",
      })
    );
  });

  it("falls back to the top of the window without a header", () => {
    installWindow({ header: false });
    const rect = applyPanelGeometry();
    expect(rect.top).toBe(0);
    expect(rect.height).toBe(800);
  });

  it("starts below a header offset by a native title bar", () => {
    // Windows Electron pushes #head down by the title bar height.
    installWindow({ headerTop: 32, headerHeight: 44 });
    const rect = applyPanelGeometry();
    expect(rect.top).toBe(76);
    expect(rect.height).toBe(800 - 76);
    expect(setStyle).toHaveBeenCalledWith(
      expect.objectContaining({ top: "76px", height: `${800 - 76}px` })
    );
  });

  it("drops Logseq's restored layout so the drawer geometry applies", () => {
    installWindow({ restoredLayout: true });
    applyPanelGeometry();
    const frame = (
      globalThis as {
        window: {
          frameElement: {
            parentElement?: { dataset: Record<string, string | undefined> };
          };
        };
      }
    ).window.frameElement;
    expect(frame.parentElement?.dataset.inited_layout).toBeUndefined();
  });
});

describe("panel width and page inset", () => {
  it("reserves space on the main page instead of covering it", () => {
    const { content } = installWindow();
    const rect = resizePanel(560);
    expect(rect.width).toBe(560);
    expect(rect.left).toBe(1200 - 560);
    expect(setStyle).toHaveBeenLastCalledWith(
      expect.objectContaining({ width: "560px", left: `${1200 - 560}px` })
    );
    expect(content.style.paddingRight).toBe("560px");
  });

  it("never goes below the current minimum width", () => {
    installWindow();
    expect(resizePanel(120).width).toBe(PANEL_MIN_WIDTH);
  });

  it("keeps room for the main page", () => {
    installWindow();
    expect(resizePanel(5000).width).toBe(1200 - PANEL_PAGE_MIN_WIDTH);
  });

  it("persists the chosen width", () => {
    const { store } = installWindow();
    persistPanelWidth(640);
    expect(store.get("ai-assistant:panel-width")).toBe("640");
  });

  it("restores the page width when the panel is hidden", () => {
    const { content } = installWindow();
    resizePanel(600);
    expect(content.style.paddingRight).toBe("600px");
    hidePanelFrame();
    expect(content.style.paddingRight).toBe("");
    expect(hideUI).toHaveBeenCalled();
  });

  it("animates the reserved page width away when closing", async () => {
    const { content } = installWindow();
    resizePanel(600);
    vi.useFakeTimers();
    const closing = animatePanelOut();
    expect(content.style.paddingRight).toBe("0px");
    expect(content.style.transition).toContain("padding-right");
    vi.advanceTimersByTime(PANEL_SLIDE_MS + 20);
    await closing;
  });
});

describe("setFrameTransform", () => {
  it("animates the iframe element", () => {
    installWindow();
    setFrameTransform("translateX(100%)", true);
    const frame = (globalThis as { window: { frameElement: { style: Record<string, string> } } })
      .window.frameElement;
    expect(frame.style.transform).toBe("translateX(100%)");
    expect(frame.style.transition).toContain("transform");
  });
});
