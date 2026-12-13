import React from "react";
import { MermaidDiagram } from "./MermaidDiagram";

// Small, dependency-free renderer for the subset of Markdown that the agent
// produces. It builds React nodes directly, so no raw HTML is ever injected.

function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url, "https://local.invalid");
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    ) {
      return url;
    }
  } catch {
    // fall through
  }
  return null;
}

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|_[^_\n]+_|\[\[[^\]\n]+\]\]|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>()]+)/g;

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;

  // Each call gets its own regex: rendering emphasis recurses into
  // renderInline, and a shared `lastIndex` would make the outer loop restart.
  const pattern = new RegExp(INLINE_PATTERN.source, INLINE_PATTERN.flags);
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index++}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded px-1 py-0.5 text-[0.9em]"
          style={{
            backgroundColor: "var(--ls-secondary-background-color, #27272a)",
          }}
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      // Recurse: a wiki link wrapped in bold (`**[[Page]]**`) must still
      // become a link instead of plain text.
      nodes.push(
        <strong key={key}>
          {renderInline(token.slice(2, -2), `${key}-b`)}
        </strong>
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key}>{renderInline(token.slice(2, -2), `${key}-s`)}</del>
      );
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      nodes.push(
        <em key={key}>{renderInline(token.slice(1, -1), `${key}-i`)}</em>
      );
    } else if (token.startsWith("[[")) {
      // Logseq wiki link: [[Page Name]] or [[Page Name|alias]]. Clicking it
      // opens the page in Logseq's main view, like a regular [[link]] does.
      const link = /^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/.exec(token);
      if (link) {
        const pageName = link[1].trim();
        const label = (link[2] ?? "").trim() || pageName;
        nodes.push(
          <a
            key={key}
            href="#"
            onClick={(event) => {
              event.preventDefault();
              try {
                window.logseq.App.pushState("page", { name: pageName });
              } catch (err) {
                console.warn("[ai-assistant] failed to open page:", err);
              }
            }}
            className="ai-assistant-logseq-link"
            style={{
              color: "var(--ls-primary-accent-color, #6366f1)",
              textDecoration: "underline",
              textDecorationStyle: "dotted",
            }}
          >
            {label}
          </a>
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const href = link ? safeHref(link[2]) : null;
      if (link && href) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--ls-primary-accent-color, #6366f1)" }}
          >
            {link[1]}
          </a>
        );
      } else {
        nodes.push(token);
      }
    } else {
      const href = safeHref(token);
      if (href) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--ls-primary-accent-color, #6366f1)" }}
          >
            {token}
          </a>
        );
      } else {
        nodes.push(token);
      }
    }
    last = match.index + token.length;
  }

  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)/;
const LIST_ITEM = /^(\s*)[•*-]\s+(.*)$/;

type TableAlign = "left" | "center" | "right";

const TABLE_DELIMITER_CELL = /^:?-+:?$/;

// Split a GFM table row into trimmed cells. Leading/trailing pipes are
// optional, and `\|` escapes a literal pipe inside a cell.
function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\" && value[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(line: string): (TableAlign | null)[] | null {
  if (!line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: (TableAlign | null)[] = [];
  for (const cell of cells) {
    if (!TABLE_DELIMITER_CELL.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(
      left && right ? "center" : right ? "right" : left ? "left" : null
    );
  }
  return alignments;
}

// A table starts when a header row containing pipes is followed by a
// delimiter row with the same number of cells.
function parseTableHeader(
  line: string,
  next: string | undefined
): { header: string[]; alignments: (TableAlign | null)[] } | null {
  if (next === undefined || !line.includes("|")) return null;
  const alignments = parseTableAlignments(next);
  if (!alignments) return null;
  const header = splitTableRow(line);
  if (header.length !== alignments.length) return null;
  return { header, alignments };
}

function tableCellStyle(
  align: TableAlign | null,
  header = false
): React.CSSProperties {
  return {
    border: "1px solid var(--ls-border-color, #374151)",
    padding: "4px 8px",
    verticalAlign: "top",
    textAlign: align ?? undefined,
    backgroundColor: header
      ? "var(--ls-secondary-background-color, #27272a)"
      : undefined,
  };
}

export function RichText({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const nodes: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const size = fence[1].length;
      const language = (fence[2] ?? "").toLowerCase();
      const code: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const close = FENCE.exec(lines[i]);
        if (close && close[1][0] === marker && close[1].length >= size) {
          i += 1;
          closed = true;
          break;
        }
        code.push(lines[i]);
        i += 1;
      }
      if (language === "mermaid") {
        nodes.push(
          <MermaidDiagram
            key={`mermaid-${key++}`}
            code={code.join("\n")}
            partial={!closed}
          />
        );
        continue;
      }
      nodes.push(
        <pre
          key={`code-${key++}`}
          className="my-1 overflow-x-auto rounded p-2 text-[0.85em]"
          style={{
            backgroundColor: "var(--ls-secondary-background-color, #27272a)",
          }}
        >
          <code>{code.join("\n")}</code>
        </pre>
      );
      continue;
    }

    const table = parseTableHeader(line, lines[i + 1]);
    if (table) {
      const { header, alignments } = table;
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const row = lines[i];
        if (!row.trim() || FENCE.test(row) || LIST_ITEM.test(row)) break;
        if (!row.includes("|") && header.length > 1) break;
        const cells = splitTableRow(row).slice(0, header.length);
        while (cells.length < header.length) cells.push("");
        rows.push(cells);
        i += 1;
      }
      nodes.push(
        <div key={`table-${key++}`} className="my-1 overflow-x-auto">
          <table className="w-full border-collapse text-[0.85em]">
            <thead>
              <tr>
                {header.map((cell, column) => (
                  <th
                    key={`th-${column}`}
                    className="font-semibold"
                    style={tableCellStyle(alignments[column] ?? null, true)}
                  >
                    {renderInline(cell, `th-${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`tr-${rowIndex}`}>
                  {row.map((cell, column) => (
                    <td
                      key={`td-${rowIndex}-${column}`}
                      style={tableCellStyle(alignments[column] ?? null)}
                    >
                      {renderInline(cell, `td-${rowIndex}-${column}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length) {
        const item = LIST_ITEM.exec(lines[i]);
        if (!item) break;
        const indent = Math.min(Math.floor(item[1].length / 2), 3);
        items.push(
          <li
            key={`li-${key++}`}
            className="pl-1"
            style={{ marginLeft: `${indent * 12}px` }}
          >
            {renderInline(item[2], `li-${key}`)}
          </li>
        );
        i += 1;
      }
      nodes.push(
        <ul key={`ul-${key++}`} className="my-1 list-disc space-y-0.5 pl-4">
          {items}
        </ul>
      );
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const paragraph: string[] = [];
    while (i < lines.length) {
      const current = lines[i];
      if (
        !current.trim() ||
        FENCE.test(current) ||
        LIST_ITEM.test(current) ||
        parseTableHeader(current, lines[i + 1])
      ) {
        break;
      }
      paragraph.push(current);
      i += 1;
    }
    nodes.push(
      <p key={`p-${key++}`} className="whitespace-pre-wrap">
        {renderInline(paragraph.join("\n"), `p-${key}`)}
      </p>
    );
  }

  return (
    <div className={`ai-assistant-richtext space-y-1 ${className}`}>
      {nodes}
    </div>
  );
}
