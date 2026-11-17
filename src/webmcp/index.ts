// WebMCP wiring + a tiny in-page test panel.
//
// The registry is our own, so the panel and `window.webmcp` work in any browser.
// When the browser also ships `navigator.modelContext` (early Chrome preview),
// the same tools are registered there for real agents. Feature-detected; absent
// means the tools are still callable from the panel/console.

import { createTools, type WebMcpHost, type WebMcpTool, type ToolResult } from "./tools";

interface ModelContextLike {
  registerTool?(tool: unknown): unknown;
  provideContext?(ctx: { tools: unknown[] }): unknown;
}

export interface WebMcp {
  tools: WebMcpTool[];
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  native: "registerTool" | "provideContext" | "none";
  togglePanel(): void;
}

export function installWebMcp(host: WebMcpHost): WebMcp {
  const tools = createTools(host);

  const api: WebMcp = {
    tools,
    native: "none",
    async call(name, args = {}) {
      const t = tools.find((x) => x.name === name);
      if (!t) return { content: [{ type: "text", text: `{"error":"No such tool: ${name}"}` }], isError: true };
      try {
        return await t.execute(args);
      } catch (err) {
        return { content: [{ type: "text", text: JSON.stringify({ error: String(err) }) }], isError: true };
      }
    },
    togglePanel() {
      panel ? closePanel() : openPanel();
    }
  };

  // ---- native registration (progressive enhancement) ----
  const mc = (navigator as unknown as { modelContext?: ModelContextLike }).modelContext;
  const nativeTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { readOnlyHint: true },
    execute: (args: Record<string, unknown>) => api.call(t.name, args)
  }));
  try {
    if (mc?.registerTool) {
      nativeTools.forEach((t) => mc.registerTool!(t));
      api.native = "registerTool";
    } else if (mc?.provideContext) {
      mc.provideContext({ tools: nativeTools });
      api.native = "provideContext";
    }
  } catch (err) {
    console.warn("[webmcp] native registration failed", err);
  }

  // ---- test panel ----
  let panel: HTMLElement | null = null;

  function closePanel(): void {
    panel?.remove();
    panel = null;
  }

  function openPanel(): void {
    const el = document.createElement("div");
    el.style.cssText =
      "position:fixed;right:12px;bottom:12px;width:min(440px,calc(100vw - 24px));max-height:80vh;" +
      "overflow:auto;z-index:99999;background:#1b1e25;color:#e6e8ee;border:1px solid #3a3f4b;" +
      "border-radius:10px;padding:12px;font:12px/1.4 ui-monospace,Menlo,monospace;" +
      "box-shadow:0 8px 30px rgba(0,0,0,.5)";
    const field = "width:100%;box-sizing:border-box;background:#101216;color:inherit;" +
      "border:1px solid #3a3f4b;border-radius:6px;padding:6px;font:inherit;";
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <b>WebMCP tester</b><button data-x style="all:unset;cursor:pointer;padding:0 6px">✕</button>
      </div>
      <div data-status style="opacity:.75;margin-bottom:8px"></div>
      <select data-tool style="${field}"></select>
      <div data-desc style="opacity:.75;margin:6px 0"></div>
      <textarea data-args rows="4" spellcheck="false" style="${field}"></textarea>
      <div style="display:flex;gap:6px;margin:6px 0">
        <button data-run style="cursor:pointer;padding:4px 10px">Run</button>
        <button data-schema style="cursor:pointer;padding:4px 10px">Show schema</button>
        <button data-pick style="cursor:pointer;padding:4px 10px">Pick doc</button>
      </div>
      <pre data-out style="${field}white-space:pre-wrap;max-height:40vh;overflow:auto;margin:0"></pre>`;
    const q = <T extends HTMLElement>(s: string) => el.querySelector(s) as T;
    const sel = q<HTMLSelectElement>("[data-tool]");
    const args = q<HTMLTextAreaElement>("[data-args]");
    const out = q<HTMLPreElement>("[data-out]");
    const desc = q<HTMLElement>("[data-desc]");

    q("[data-status]").textContent =
      `${tools.length} tools · navigator.modelContext: ${api.native === "none" ? "not available (panel only)" : api.native}`;
    for (const t of tools) sel.add(new Option(t.name, t.name));

    const current = () => tools.find((t) => t.name === sel.value)!;
    const sync = () => {
      desc.textContent = current().description;
      args.value = JSON.stringify(current().example ?? {}, null, 2);
    };
    sel.onchange = sync;
    sync();

    q("[data-x]").onclick = closePanel;
    q("[data-schema]").onclick = () => {
      out.textContent = JSON.stringify(current().inputSchema, null, 2);
    };
    // Fills `doc` with the active tab so a call works without typing a path.
    q("[data-pick]").onclick = () => {
      const active = host.openTabs().active;
      try {
        const a = JSON.parse(args.value || "{}");
        if (active) a.doc = active;
        args.value = JSON.stringify(a, null, 2);
      } catch {
        out.textContent = "Arguments are not valid JSON.";
      }
    };
    q("[data-run]").onclick = async () => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(args.value || "{}");
      } catch {
        out.textContent = "Arguments are not valid JSON.";
        return;
      }
      out.textContent = "running…";
      const t0 = performance.now();
      const res = await api.call(current().name, parsed);
      const ms = Math.round(performance.now() - t0);
      out.textContent = `${res.isError ? "ERROR" : "OK"} · ${ms}ms\n` + res.content.map((c) => c.text).join("\n");
    };

    document.body.append(el);
    panel = el;
  }

  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      api.togglePanel();
    }
  });
  if (new URLSearchParams(location.search).has("webmcp")) openPanel();

  (window as unknown as { webmcp: WebMcp }).webmcp = api;
  return api;
}
