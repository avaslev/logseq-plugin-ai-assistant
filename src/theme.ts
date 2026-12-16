// The plugin runs in a same-origin iframe, so Logseq's CSS variables do not
// reach it automatically. Copy the theme variables used by the assistant.

const THEME_VARS = [
  "--ls-primary-background-color",
  "--ls-secondary-background-color",
  "--ls-primary-text-color",
  "--ls-secondary-text-color",
  "--ls-primary-accent-color",
  "--ls-primary-accent-text-color",
  "--ls-error-color",
  "--ls-border-color",
  "--ls-secondary-border-color",
];

const WATCHED_ATTRIBUTES = ["style", "class", "data-theme"];

function isDarkRgb(r: number, g: number, b: number): boolean {
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

function colorBrightness(color: string): number | null {
  const rgbMatch = color.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)/
  );
  if (rgbMatch) {
    return (
      0.299 * Number(rgbMatch[1]) +
      0.587 * Number(rgbMatch[2]) +
      0.114 * Number(rgbMatch[3])
    );
  }
  const hex = color.trim().replace(/^#/, "");
  if (hex.length === 3 || hex.length === 6 || hex.length === 8) {
    const full =
      hex.length === 3
        ? hex
            .split("")
            .map((c) => c + c)
            .join("")
        : hex.slice(0, 6);
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    if ([r, g, b].some((v) => Number.isNaN(v))) return null;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return null;
}

function isDarkColor(color: string): boolean {
  const brightness = colorBrightness(color);
  return brightness !== null && brightness < 128;
}

export function syncThemeVars(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  let doc: Document;
  try {
    doc = window.parent.document;
  } catch {
    return;
  }
  const root = document.documentElement;
  if (!root || !doc?.documentElement) return;

  const view = doc.defaultView;
  const getStyle =
    view?.getComputedStyle?.bind(view) ??
    (typeof getComputedStyle === "function" ? getComputedStyle : null);
  if (!getStyle) return;

  const rootStyles = getStyle(doc.documentElement);
  const bodyStyles = doc.body ? getStyle(doc.body) : null;
  let primaryBackground = "";
  let accent = "";
  let accentText = "";
  for (const name of THEME_VARS) {
    const value =
      rootStyles.getPropertyValue(name).trim() ||
      bodyStyles?.getPropertyValue(name).trim() ||
      "";
    if (!value) continue;
    if (name === "--ls-primary-background-color") primaryBackground = value;
    if (name === "--ls-primary-accent-color") accent = value;
    if (name === "--ls-primary-accent-text-color") accentText = value;
    root.style.setProperty(name, value);
  }

  // Some themes do not define the accent text color. Pick a readable one
  // instead of leaving the white fallback on a light accent.
  if (accent && !accentText) {
    const brightness = colorBrightness(accent);
    if (brightness !== null) {
      root.style.setProperty(
        "--ls-primary-accent-text-color",
        isDarkColor(accent) ? "#ffffff" : "#111827"
      );
    }
  }

  const dark =
    doc.documentElement.getAttribute("data-theme") === "dark" ||
    isDarkColor(primaryBackground);
  root.style.colorScheme = dark ? "dark" : "light";
}

// Keep the copied variables in sync when Logseq changes the theme or the
// accent color while the plugin is running. Returns a cleanup function.
export function watchThemeVars(): () => void {
  if (typeof window === "undefined") return () => {};
  let doc: Document;
  try {
    doc = window.parent.document;
  } catch {
    return () => {};
  }
  const target = doc?.documentElement;
  if (!target) return () => {};

  const Observer =
    doc.defaultView?.MutationObserver ??
    (typeof MutationObserver !== "undefined" ? MutationObserver : null);
  if (!Observer) return () => {};

  let timer: number | null = null;
  const schedule = (): void => {
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      syncThemeVars();
    }, 50);
  };

  const observer = new Observer(schedule);
  // Theme mode/class and inline CSS variables usually live on html/body.
  const attributeOptions: MutationObserverInit = {
    attributes: true,
    attributeFilter: WATCHED_ATTRIBUTES,
  };
  observer.observe(target, attributeOptions);
  if (doc.body) observer.observe(doc.body, attributeOptions);
  // Theme CSS is injected or rewritten inside the parent's <head>.
  if (doc.head) {
    observer.observe(doc.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  syncThemeVars();

  return () => {
    observer.disconnect();
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
}
