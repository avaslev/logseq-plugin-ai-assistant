import { afterEach, describe, expect, it, vi } from "vitest";

import { syncThemeVars, watchThemeVars } from "../src/theme";

class FakeMutationObserver {
  static last: FakeMutationObserver | null = null;
  readonly callback: () => void;
  targets: Array<{ target: unknown; options: unknown }> = [];
  disconnected = false;

  constructor(callback: () => void) {
    this.callback = callback;
    FakeMutationObserver.last = this;
  }

  observe(target: unknown, options: unknown): void {
    this.targets.push({ target, options });
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    this.callback();
  }
}

function makeStyleContainer(initial: Record<string, string> = {}) {
  const properties = new Map<string, string>(
    Object.entries(initial)
  );
  return {
    properties,
    rootStyle: {
      colorScheme: "",
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
      getPropertyValue(name: string) {
        return properties.get(name) ?? "";
      },
    },
  };
}

function installTheme(options?: {
  rootVars?: Record<string, string>;
  bodyVars?: Record<string, string>;
  dataTheme?: string;
}) {
  const parentRootVars = new Map(
    Object.entries(options?.rootVars ?? {})
  );
  const parentBodyVars = new Map(
    Object.entries(options?.bodyVars ?? {})
  );
  const parentRoot = {
    getAttribute: (name: string) =>
      name === "data-theme" ? options?.dataTheme ?? null : null,
  };
  const parentBody = {};
  const parentHead = {};
  const parentDocument = {
    documentElement: parentRoot,
    body: parentBody,
    head: parentHead,
    defaultView: {
      getComputedStyle: (element: unknown) => ({
        getPropertyValue: (name: string) =>
          element === parentRoot
            ? parentRootVars.get(name) ?? ""
            : parentBodyVars.get(name) ?? "",
      }),
      MutationObserver: FakeMutationObserver,
    },
  };
  const iframe = makeStyleContainer();
  const iframeRoot = { style: iframe.rootStyle };
  const iframeDocument = { documentElement: iframeRoot };

  vi.stubGlobal("window", {
    parent: { document: parentDocument },
    setTimeout,
    clearTimeout,
  });
  vi.stubGlobal("document", iframeDocument);

  return {
    iframe,
    parentRootVars,
    parentDocument,
    iframeRootStyle: iframe.rootStyle,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeMutationObserver.last = null;
});

describe("syncThemeVars", () => {
  it("copies Logseq theme variables from the parent document into the iframe", () => {
    const { iframe } = installTheme({
      rootVars: {
        "--ls-primary-accent-color": "#ff5500",
        "--ls-primary-accent-text-color": "#ffffff",
        "--ls-primary-background-color": "#ffffff",
      },
      bodyVars: {
        "--ls-secondary-background-color": "#f3f4f6",
      },
      dataTheme: "light",
    });

    syncThemeVars();

    expect(iframe.properties.get("--ls-primary-accent-color")).toBe("#ff5500");
    expect(iframe.properties.get("--ls-primary-accent-text-color")).toBe(
      "#ffffff"
    );
    expect(iframe.properties.get("--ls-secondary-background-color")).toBe(
      "#f3f4f6"
    );
    expect((iframe.rootStyle as { colorScheme?: string }).colorScheme).toBe(
      "light"
    );
  });

  it("derives a readable accent text color when the theme omits it", () => {
    const light = installTheme({
      rootVars: { "--ls-primary-accent-color": "#ffee55" },
    });
    syncThemeVars();
    expect(light.iframe.properties.get("--ls-primary-accent-text-color")).toBe(
      "#111827"
    );

    const dark = installTheme({
      rootVars: { "--ls-primary-accent-color": "#1e1b4b" },
      dataTheme: "dark",
    });
    syncThemeVars();
    expect(dark.iframe.properties.get("--ls-primary-accent-text-color")).toBe(
      "#ffffff"
    );
    expect((dark.iframe.rootStyle as { colorScheme?: string }).colorScheme).toBe(
      "dark"
    );
  });

  it("ignores the parent document when it is inaccessible", () => {
    const iframe = makeStyleContainer();
    vi.stubGlobal("document", {
      documentElement: { style: iframe.rootStyle },
    });
    vi.stubGlobal("window", {
      get parent(): { document: Document } {
        throw new Error("cross-origin");
      },
    });

    expect(() => syncThemeVars()).not.toThrow();
    expect(iframe.properties.size).toBe(0);
  });
});

describe("watchThemeVars", () => {
  it("re-syncs when the parent theme changes and disconnects on cleanup", () => {
    vi.useFakeTimers();
    const { iframe, parentRootVars, parentDocument } = installTheme({
      rootVars: { "--ls-primary-accent-color": "#111111" },
    });

    const stop = watchThemeVars();
    expect(iframe.properties.get("--ls-primary-accent-color")).toBe("#111111");

    const observer = FakeMutationObserver.last;
    expect(observer).not.toBeNull();
    expect(observer!.targets.some((t) => t.target === parentDocument.head)).toBe(
      true
    );

    parentRootVars.set("--ls-primary-accent-color", "#22c55e");
    observer!.trigger();
    vi.advanceTimersByTime(100);
    expect(iframe.properties.get("--ls-primary-accent-color")).toBe("#22c55e");

    stop();
    expect(observer!.disconnected).toBe(true);
  });
});
