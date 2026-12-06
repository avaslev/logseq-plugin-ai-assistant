// Helpers for coordinating with Logseq's native right sidebar.
//
// Logseq does not expose an event for "right sidebar opened/closed", so we
// observe the class of #right-sidebar. The selector is centralized here so a
// future Logseq change only needs one fix, and every helper degrades to a
// no-op when the element is missing.

const RIGHT_SIDEBAR_ID = "right-sidebar";
const SETTLE_MS = 220;
const POLL_MS = 50;

function parentDocument(): Document | null {
  try {
    return window.parent.document;
  } catch {
    return null;
  }
}

// The plugin iframe has its own fixed size, so a parent resize never fires
// `resize` inside it. Return the parent window when it is reachable.
export function getParentWindow(): Window | null {
  try {
    const candidate = window.parent as unknown as
      | { addEventListener?: unknown }
      | null;
    if (candidate && typeof candidate.addEventListener === "function") {
      return candidate as unknown as Window;
    }
  } catch {
    // same-origin access blocked
  }
  return null;
}

export function getRightSidebar(): HTMLElement | null {
  try {
    return parentDocument()?.getElementById(RIGHT_SIDEBAR_ID) ?? null;
  } catch {
    return null;
  }
}

export function isRightSidebarOpen(): boolean {
  const sidebar = getRightSidebar();
  if (!sidebar) return false;
  // The class is toggled immediately, while the width animates. Relying on
  // width here would miss the opening transition and let the panel overlap.
  return sidebar.classList.contains("open");
}

export function closeRightSidebar(): void {
  try {
    window.logseq.App.setRightSidebarVisible(false);
  } catch (err) {
    console.warn("[ai-assistant] unable to close the right sidebar:", err);
  }
}

// Resolves once the sidebar is closed and its slide-out animation has had
// time to finish. Uses a short, bounded timer instead of an endless poll.
export function whenRightSidebarClosed(timeoutMs = 700): Promise<void> {
  if (!isRightSidebarOpen()) return Promise.resolve();
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      if (!isRightSidebarOpen() || Date.now() - started >= timeoutMs) {
        window.setTimeout(resolve, SETTLE_MS);
        return;
      }
      window.setTimeout(tick, POLL_MS);
    };
    tick();
  });
}

// Calls `cb` whenever the sidebar class or inline style changes. Also covers
// the case where #right-sidebar is not mounted yet at plugin start.
export function onRightSidebarChange(cb: () => void): () => void {
  let observer: MutationObserver | null = null;
  let observed: HTMLElement | null = null;
  let retry: number | undefined;
  let disposed = false;

  const attach = () => {
    if (disposed) return;
    const sidebar = getRightSidebar();
    if (!sidebar) {
      retry = window.setTimeout(attach, 500);
      return;
    }
    if (observed === sidebar) return;
    observer?.disconnect();
    observed = sidebar;
    observer = new MutationObserver(() => cb());
    observer.observe(sidebar, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  };

  attach();
  // The panel iframe keeps its own size, so a parent resize never fires a
  // resize event inside it. Watch the parent window when available.
  const resizeTarget: Window = getParentWindow() ?? window;
  resizeTarget.addEventListener("resize", cb);

  return () => {
    disposed = true;
    if (retry) window.clearTimeout(retry);
    observer?.disconnect();
    resizeTarget.removeEventListener("resize", cb);
  };
}
