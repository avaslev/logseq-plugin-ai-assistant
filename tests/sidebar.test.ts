import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  closeRightSidebar,
  getRightSidebar,
  isRightSidebarOpen,
  onRightSidebarChange,
  whenRightSidebarClosed,
} from "../src/sidebar";

const logseqMock = {
  App: {
    setRightSidebarVisible: vi.fn(),
  },
};

interface FakeSidebar {
  classes: Set<string>;
  width: number;
  classList: { contains: (name: string) => boolean };
  getBoundingClientRect: () => { width: number };
}

function makeSidebar(open: boolean, width = 360): FakeSidebar {
  const classes = new Set<string>(open ? ["open"] : []);
  return {
    classes,
    width,
    classList: { contains: (name: string) => classes.has(name) },
    getBoundingClientRect: () => ({ width }),
  };
}

function installWindow(sidebar: FakeSidebar | null): void {
  const fakeWindow = {
    parent: {
      innerWidth: 1200,
      innerHeight: 800,
      document: {
        getElementById: (id: string) =>
          id === "right-sidebar" ? sidebar : null,
      },
    },
    logseq: logseqMock,
    setTimeout: (fn: () => void, ms?: number) =>
      setTimeout(fn, ms) as unknown as number,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
  vi.useRealTimers();
});

describe("right sidebar helpers", () => {
  it("reports an open sidebar", () => {
    installWindow(makeSidebar(true));
    expect(getRightSidebar()).not.toBeNull();
    expect(isRightSidebarOpen()).toBe(true);
  });

  it("treats a closed or missing sidebar as closed", () => {
    installWindow(makeSidebar(false));
    expect(isRightSidebarOpen()).toBe(false);
    installWindow(null);
    expect(isRightSidebarOpen()).toBe(false);
  });

  it("trusts the open class while the width animates", () => {
    // The class flips before the slide-in animation reaches full width, so a
    // zero-width element with .open is an opening sidebar, not a closed one.
    installWindow(makeSidebar(true, 0));
    expect(isRightSidebarOpen()).toBe(true);
  });

  it("closes the sidebar through the Logseq API", () => {
    installWindow(makeSidebar(true));
    closeRightSidebar();
    expect(logseqMock.App.setRightSidebarVisible).toHaveBeenCalledWith(false);
  });

  it("resolves immediately when the sidebar is already closed", async () => {
    installWindow(makeSidebar(false));
    await expect(whenRightSidebarClosed()).resolves.toBeUndefined();
  });

  it("waits for the sidebar class to disappear", async () => {
    const sidebar = makeSidebar(true);
    installWindow(sidebar);
    const waiting = whenRightSidebarClosed(600);
    setTimeout(() => {
      sidebar.classes.delete("open");
      sidebar.width = 0;
    }, 30);
    await expect(waiting).resolves.toBeUndefined();
  });

  it("observes sidebar attribute changes", () => {
    const sidebar = makeSidebar(true);
    installWindow(sidebar);

    const callbacks: Array<() => void> = [];
    class FakeMutationObserver {
      constructor(private cb: () => void) {
        callbacks.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    }
    (globalThis as { MutationObserver?: unknown }).MutationObserver =
      FakeMutationObserver;

    const onChange = vi.fn();
    const off = onRightSidebarChange(onChange);
    callbacks[0]();
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });
});
