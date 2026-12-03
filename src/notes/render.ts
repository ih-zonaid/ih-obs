import DOMPurify from "dompurify";
import { marked } from "marked";

// Markdown can come from anyone (a shared vault, downloaded notes), and the
// page holds a sync token and handles to the user's folders, so its HTML goes
// through a real sanitizer: no scripts, handlers, or javascript: URLs survive
// in any spelling. Classes and data-* attributes (wiki links) are kept.
export function safe(html: string): string {
  return DOMPurify.sanitize(html);
}

// Turns [[target]] / [[target|alias]] into anchors. Relative targets get the
// note's own directory as base so a bare name resolves beside it.
export function resolveWikilinks(html: string, path: string): string {
  const base = path.slice(0, path.lastIndexOf("/") + 1);
  return html.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, alias?: string) => {
    const label = (alias ?? target).trim();
    const rel = target.trim();
    const resolved = rel.includes(".") ? `${base}${rel}` : `${base}${rel}.md`;
    return `<a class="wiki-link" data-target="${resolved}">${label}</a>`;
  });
}

// The single entry point for rendering any user markdown in the app, so notes
// and markdown documents cannot drift apart in what they allow or linkify.
export function renderMarkdown(raw: string, path = ""): string {
  const html = marked.parse(raw, { async: false }) as string;
  const linked = path ? resolveWikilinks(html, path) : html;
  return safe(linked);
}
