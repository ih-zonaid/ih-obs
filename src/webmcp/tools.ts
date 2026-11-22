// WebMCP phase 1: read-only tools over the open vault.
//
// These never touch the DOM or the stores directly. The app hands in a small
// `WebMcpHost` facade, so the tools stay testable and can't mutate anything.
// Page numbers at this boundary are 1-based (what the UI shows as "p3");
// the sidecar stores them 0-based, so we convert at the edge.

import { flattenFiles, type FsNode } from "../vault/types";
import {
  buildOutlineTree,
  type Note,
  type OutlineNode,
  type Sidecar
} from "../store/schema";

export interface WebMcpHost {
  vaultName(): string | null;
  tree(): Promise<FsNode | null>;
  openTabs(): { paths: string[]; active: string | null };
  // Reads (and caches) the sidecar for a vault path; null if the path is not a
  // supported document.
  sidecar(path: string): Promise<Sidecar | null>;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  // Handy default args for the test panel.
  example?: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<ToolResult>;
}

const MAX_NOTES = 50;
const MAX_BODY = 4000;

function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

function str(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  return typeof v === "string" && v.trim() ? v : null;
}

// Document paths must exist in the vault tree; this is the only thing that
// stops an agent from probing arbitrary strings.
async function resolveDoc(host: WebMcpHost, path: string): Promise<string | null> {
  const tree = await host.tree();
  if (!tree) return null;
  return flattenFiles(tree).some((f) => f.path === path) ? path : null;
}

function slimOutline(nodes: OutlineNode[]): unknown[] {
  return nodes.map((n) => ({
    id: n.id,
    label: n.text || n.label,
    level: n.level,
    page: n.page + 1,
    kind: n.kind,
    tags: n.tags,
    children: slimOutline(n.children)
  }));
}

function countNodes(nodes: OutlineNode[]): number {
  return nodes.reduce((sum, n) => sum + 1 + countNodes(n.children), 0);
}

function notePage(n: Note): number | null {
  const p = n.at?.page ?? n.page;
  return typeof p === "number" ? p + 1 : null;
}

export function createTools(host: WebMcpHost): WebMcpTool[] {
  const listDocuments: WebMcpTool = {
    name: "list_documents",
    description:
      "List the documents in the open vault (PDF, image, markdown, JSON) and which are open in tabs. " +
      "Use the returned `path` values as the `doc` argument of the other tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    example: {},
    async execute() {
      const tree = await host.tree();
      if (!tree) return fail("No vault is open. Ask the user to open a vault first.");
      const tabs = host.openTabs();
      return ok({
        vault: host.vaultName(),
        activeDocument: tabs.active,
        openTabs: tabs.paths,
        documents: flattenFiles(tree).map((f) => ({ path: f.path, type: f.ext?.slice(1) ?? "" }))
      });
    }
  };

  const getDocumentOutline: WebMcpTool = {
    name: "get_document_outline",
    description:
      "Outline of a document from its annotation sidecar: boxes, anchors and highlights marked as " +
      "outline entries, as a nested tree in reading order (heading level, page, tags). Pages are " +
      "1-based. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Vault-relative path from list_documents." }
      },
      required: ["doc"],
      additionalProperties: false
    },
    example: { doc: "" },
    async execute(args) {
      const requested = str(args, "doc");
      if (!requested) return fail("`doc` is required.");
      const doc = await resolveDoc(host, requested);
      if (!doc) return fail(`Unknown document: ${requested}`);
      const sc = await host.sidecar(doc);
      if (!sc) return fail(`Unsupported document: ${doc}`);
      const tree = buildOutlineTree(sc.entities);
      return ok({ doc, kind: sc.kind, count: countNodes(tree), outline: slimOutline(tree) });
    }
  };

  const getPageNotes: WebMcpTool = {
    name: "get_page_notes",
    description:
      "Markdown notes on one page of a document (box, mark, group, page-wide and pinned notes). " +
      "Page is 1-based. Capped at " + MAX_NOTES + " notes and long bodies are truncated.",
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Vault-relative path from list_documents." },
        page: { type: "integer", minimum: 1, description: "1-based page number." }
      },
      required: ["doc", "page"],
      additionalProperties: false
    },
    example: { doc: "", page: 1 },
    async execute(args) {
      const requested = str(args, "doc");
      const page = args.page;
      if (!requested) return fail("`doc` is required.");
      if (typeof page !== "number" || !Number.isInteger(page) || page < 1) {
        return fail("`page` must be an integer >= 1.");
      }
      const doc = await resolveDoc(host, requested);
      if (!doc) return fail(`Unknown document: ${requested}`);
      const sc = await host.sidecar(doc);
      if (!sc) return fail(`Unsupported document: ${doc}`);
      const onPage = sc.notes.filter((n) => notePage(n) === page && n.body.trim());
      const shown = onPage.slice(0, MAX_NOTES).map((n) => ({
        id: n.id,
        on: n.targetKind,
        body: n.body.length > MAX_BODY ? n.body.slice(0, MAX_BODY) + "…" : n.body,
        quote: n.quote,
        at: n.at ? { x: n.at.x, y: n.at.y } : undefined,
        updatedAt: new Date(n.updatedAt).toISOString()
      }));
      return ok({ doc, page, total: onPage.length, truncated: onPage.length > shown.length, notes: shown });
    }
  };

  return [listDocuments, getDocumentOutline, getPageNotes];
}
