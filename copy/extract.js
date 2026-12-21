// Turns a page into { text, links } for the copy checks.
// In CI the browser version runs inside Playwright. The markdown version is for tests and
// for local runs from saved page text (no browser needed).

// Runs in the page (page.evaluate). All copy on the page, including step 2 of a two-step
// checkout that is hidden until Continue (the buyer still reads it), with a line break at each
// block element. Skips scripts, styles and dropdown options (the 240-country phone list).
function extractInBrowser() {
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SELECT", "OPTION", "DATALIST", "SVG", "IFRAME"]);
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|BUTTON|DD|DETAILS|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LABEL|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TD|TH|TR|UL)$/;
  const out = [];
  (function walk(node) {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { out.push(c.nodeValue); continue; }
      if (c.nodeType !== 1 || SKIP.has(c.tagName.toUpperCase())) continue;
      const block = BLOCK.test(c.tagName.toUpperCase());
      if (block) out.push("\n");
      walk(c);
      if (block) out.push("\n");
    }
  })(document.body);
  const text = out.join("");
  const links = [...document.querySelectorAll("a[href]")].map((a) => a.href);
  // Section titles, so a copy change can say where on the page it is.
  const headings = [...document.querySelectorAll("h1, h2, h3")].map((h) => h.innerText || h.textContent || "").filter((t) => t.trim());
  return { text, links, headings };
}

// Saved markdown (e.g. a Firecrawl scrape) -> { text, links }.
function fromMarkdown(md) {
  const links = [];
  const headings = (md.match(/^#{1,3}\s+.+$/gm) || []).map((h) => h.replace(/^#{1,3}\s+/, ""));
  let text = md.replace(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g, "");                        // images
  text = text.replace(/\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, t, u) => { links.push(u); return t; });
  text = text
    .replace(/\\([|*_~\[\]()#])/g, "$1")
    .replace(/~~/g, " ").replace(/\*\*/g, "").replace(/(^|\s)_([^_]+)_/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "").replace(/^\s*[-*]\s+/gm, "");
  return { text, links, headings };
}

module.exports = { extractInBrowser, fromMarkdown };
