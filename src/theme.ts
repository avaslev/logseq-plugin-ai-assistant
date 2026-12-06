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

function isDarkRgb(r: number, g: number, b: number): boolean {
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

function isDarkColor(color: string): boolean {
  const rgbMatch = color.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (rgbMatch) {
    return isDarkRgb(
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3])
    );
  }
  const hex = color.replace(/^#/, "");
  if (hex.length === 3 || hex.length === 6) {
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
    if ([r, g, b].some((v) => Number.isNaN(v))) return false;
    return isDarkRgb(r, g, b);
  }
  return false;
}

export function syncThemeVars(): void {
  let doc: Document;
  try {
    doc = window.parent.document;
  } catch {
    return;
  }

  const rootStyles = getComputedStyle(doc.documentElement);
  const bodyStyles = doc.body ? getComputedStyle(doc.body) : null;
  const root = document.documentElement;
  let primaryBackground = "";
  for (const name of THEME_VARS) {
    const value =
      rootStyles.getPropertyValue(name).trim() ||
      bodyStyles?.getPropertyValue(name).trim() ||
      "";
    if (!value) continue;
    if (name === "--ls-primary-background-color") primaryBackground = value;
    root.style.setProperty(name, value);
  }
  const dark =
    doc.documentElement.getAttribute("data-theme") === "dark" ||
    isDarkColor(primaryBackground);
  root.style.colorScheme = dark ? "dark" : "light";
}
