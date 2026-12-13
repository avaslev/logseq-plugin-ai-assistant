import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { RichText } from "../src/ui/RichText";

describe("RichText", () => {
  it("renders inline markdown", () => {
    const html = renderToStaticMarkup(
      <RichText text={"**bold** and `code` and [link](https://example.com)"} />
    );
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code");
    expect(html).toContain('href="https://example.com"');
  });

  it("keeps unsafe links as plain text", () => {
    const html = renderToStaticMarkup(
      <RichText text={"[click](javascript:alert(1))"} />
    );
    expect(html).not.toContain("href=\"javascript");
    expect(html).toContain("javascript:alert(1)");
  });

  it("renders fenced code without executing markup", () => {
    const html = renderToStaticMarkup(
      <RichText text={"```\n<script>alert(1)</script>\n```"} />
    );
    expect(html).toContain("<pre");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  it("renders bullet lists", () => {
    const html = renderToStaticMarkup(<RichText text={"• one\n• two"} />);
    expect(html).toContain("<ul");
    expect(html.match(/<li/g)?.length).toBe(2);
  });

  it("escapes raw HTML in paragraphs", () => {
    const html = renderToStaticMarkup(
      <RichText text={"hello <img src=x onerror=alert(1)>"} />
    );
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  it("renders a GFM table with header and body cells", () => {
    const html = renderToStaticMarkup(
      <RichText
        text={
          "| Name | Value |\n| --- | --- |\n| alpha | **1** |\n| beta | `2` |"
        }
      />
    );
    expect(html).toContain("<table");
    expect(html).toContain("<thead>");
    expect(html).toContain("<tbody>");
    expect(html.match(/<th[ >]/g)?.length).toBe(2);
    expect(html.match(/<td/g)?.length).toBe(4);
    expect(html).toContain("<strong>1</strong>");
    expect(html).toContain("<code");
  });

  it("applies column alignment from the delimiter row", () => {
    const html = renderToStaticMarkup(
      <RichText text={"| L | C | R |\n| :-- | :-: | --: |\n| a | b | c |"} />
    );
    expect(html).toContain("text-align:left");
    expect(html).toContain("text-align:center");
    expect(html).toContain("text-align:right");
  });

  it("keeps pipe text as a paragraph without a delimiter row", () => {
    const html = renderToStaticMarkup(<RichText text={"a | b\nc | d"} />);
    expect(html).not.toContain("<table");
    expect(html).toContain("a | b");
  });

  it("renders a table that follows a paragraph", () => {
    const html = renderToStaticMarkup(
      <RichText text={"Intro\n| a | b |\n| - | - |\n| 1 | 2 |"} />
    );
    expect(html).toContain("<table");
    expect(html).toContain("Intro");
  });

  it("renders wiki links as clickable page links", () => {
    const html = renderToStaticMarkup(
      <RichText text={"See [[Project Ideas]] for details."} />
    );
    expect(html).toContain('class="ai-assistant-logseq-link"');
    expect(html).toContain(">Project Ideas</a>");
    expect(html).not.toContain("[[");
  });

  it("shows the alias of a wiki link instead of the page name", () => {
    const html = renderToStaticMarkup(
      <RichText text={"[[Very Long Page Name|short alias]]"} />
    );
    expect(html).toContain('class="ai-assistant-logseq-link"');
    expect(html).toContain(">short alias</a>");
    expect(html).not.toContain("Very Long Page Name");
  });

  it("keeps wiki-link-like text as plain text when malformed", () => {
    const html = renderToStaticMarkup(<RichText text={"[[unclosed link"} />);
    expect(html).not.toContain('class="ai-assistant-logseq-link"');
    expect(html).toContain("[[unclosed link");
  });

  it("renders a wiki link wrapped in bold", () => {
    const html = renderToStaticMarkup(
      <RichText text={"Я изучил **[[project/p2611 деперсонализация]]**."} />
    );
    expect(html).toContain("<strong>");
    expect(html).toContain('class="ai-assistant-logseq-link"');
    expect(html).toContain(">project/p2611 деперсонализация</a>");
    expect(html).not.toContain("[[");
  });

  it("renders a wiki link wrapped in italic and strikethrough", () => {
    const italic = renderToStaticMarkup(
      <RichText text={"*[[ИИ и образование]]*"} />
    );
    expect(italic).toContain("<em>");
    expect(italic).toContain('class="ai-assistant-logseq-link"');
    expect(italic).not.toContain("[[");
    const struck = renderToStaticMarkup(
      <RichText text={"~~[[Устаревшая страница]]~~"} />
    );
    expect(struck).toContain("<del>");
    expect(struck).toContain('class="ai-assistant-logseq-link"');
    expect(struck).not.toContain("[[");
  });

  it("renders aliases inside emphasis", () => {
    const html = renderToStaticMarkup(
      <RichText text={"**[[Very Long Page Name|short alias]]** и *[[Другая]]*"} />
    );
    expect(html).toContain(">short alias</a>");
    expect(html).toContain(">Другая</a>");
    expect(html).not.toContain("Very Long Page Name");
    expect(html.match(/ai-assistant-logseq-link/g)?.length).toBe(2);
  });

  it("renders a wiki link inside a table cell", () => {
    const html = renderToStaticMarkup(
      <RichText text={"| Page |\n| --- |\n| **[[ОФЗ]]** |"} />
    );
    expect(html).toContain("<table");
    expect(html).toContain('class="ai-assistant-logseq-link"');
    expect(html).not.toContain("[[");
  });
});
