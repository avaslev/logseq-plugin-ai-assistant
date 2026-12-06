import React, { useEffect, useId, useState } from "react";

// Mermaid is large, so it is loaded on demand the first time a diagram
// appears. Rendering is serialized: mermaid keeps shared state, and parallel
// render() calls for several diagrams are not safe.
let mermaidPromise: Promise<typeof import("mermaid").default> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();

function loadMermaid(): Promise<typeof import("mermaid").default> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((mod) => mod.default);
  }
  return mermaidPromise;
}

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task, task);
  renderQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

const RENDER_DEBOUNCE_MS = 150;

function currentTheme(): "dark" | "default" {
  try {
    return document.documentElement.style.colorScheme === "dark"
      ? "dark"
      : "default";
  } catch {
    return "default";
  }
}

function errorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0].slice(0, 180);
}

export function MermaidDiagram({
  code,
  partial = false,
}: {
  code: string;
  partial?: boolean;
}) {
  const reactId = useId();
  const domId = `ai-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<"dark" | "default">(currentTheme);

  // syncThemeVars() updates colorScheme on the iframe root, which does not
  // re-render React. Watch it so diagrams follow Logseq's light/dark mode.
  useEffect(() => {
    try {
      const root = document.documentElement;
      const update = () => setThemeMode(currentTheme());
      update();
      const observer = new MutationObserver(update);
      observer.observe(root, {
        attributes: true,
        attributeFilter: ["style"],
      });
      return () => observer.disconnect();
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    const text = code.trim();
    if (!text) {
      setSvg(null);
      setError(null);
      return undefined;
    }

    let cancelled = false;
    const renderId = `${domId}-${Date.now().toString(36)}`;
    const cleanup = () => {
      // mermaid works in a temporary element; remove it if an error left it
      // behind (suppressErrorRendering only disables the fallback drawing).
      try {
        document.getElementById(renderId)?.remove();
        document.getElementById(`d${renderId}`)?.remove();
      } catch {
        // DOM cleanup is best-effort
      }
    };

    // Debounce while a reply is still streaming: the fence is re-rendered on
    // every chunk, so only the settled version is worth drawing.
    const timer = window.setTimeout(() => {
      enqueueRender(async () => {
        const mermaid = await loadMermaid();
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme: themeMode,
        });
        return mermaid.render(renderId, text);
      })
        .then((result) => {
          if (cancelled) return;
          setSvg(result.svg);
          setError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setSvg(null);
          setError(errorLine(err));
        })
        .finally(cleanup);
    }, RENDER_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, domId, themeMode]);

  if (svg) {
    return (
      <div
        className="ai-assistant-mermaid my-1 overflow-x-auto"
        // Mermaid SVG is generated locally with securityLevel: "strict".
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  }

  return (
    <div className="ai-assistant-mermaid my-1">
      <pre
        className="overflow-x-auto rounded p-2 text-[0.85em]"
        style={{
          backgroundColor: "var(--ls-secondary-background-color, #27272a)",
        }}
      >
        <code>{code}</code>
      </pre>
      {error && !partial ? (
        <div
          className="mt-1 text-[10px]"
          style={{ color: "var(--ls-error-color, #ef4444)" }}
        >
          Mermaid error: {error}
        </div>
      ) : null}
    </div>
  );
}
