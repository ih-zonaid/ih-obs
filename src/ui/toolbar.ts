import type { OverlayMode } from "../overlay/overlay";
import type { PageMode } from "../store/prefs";
import { icon, setIcon, type IconName } from "./icons";

export interface ToolbarHandlers {
  onOpenHub(): void;
  onOpenPalette(): void;
  onMode(mode: OverlayMode): void;
  onRevealAll(revealed: boolean): void;
  onToggleReveal(): void;
  onSave(): void;
  onHome(): void;
  onToggleTheme(): void;
  onCyclePageMode(): void;
  onZoomIn(): void;
  onZoomOut(): void;
  onZoomReset(): void;
  onGoToPage(page: number): void;
  onToggleInspect(): void;
  onToggleTextDebug(): void;
  onToggleShareContext(): void;
  onToggleExplorer(): void;
  onToggleOutline(): void;
  onToggleNotes(): void;
  // One button that opens the right panel to its last-used tab, or closes it.
  onToggleRail(): void;
  // The account control (sign in, or the signed-in account's menu). Only shown
  // when the build has a sync server.
  onAccount?(): void;
  // Right-click on a tool button opens that tool's options at the pointer. The
  // toolbar passes the button's data-action so the app can route it; tools with
  // no options simply never register a context handler and never emit this.
  onToolMenu?(action: string, x: number, y: number): void;
}

// PDF text-layer debug levels: 0 off, 1 outline glyph boxes, 2 also show glyphs.
export type TextDebugLevel = 0 | 1 | 2;

// A toolbar control plus whether it may be demoted into the "more" menu when
// the row runs out of width. Core navigation/document controls are fixed; the
// drawing, view and debug controls are movable, in priority order (later items
// are demoted first).
interface ToolbarItem {
  el: HTMLElement;
  movable: boolean;
  // The parent the control returns to when the overflow popover closes. Most
  // live directly in the toolbar; the action tools live in `.tb-dock`, which is
  // inline on desktop and a fixed bottom bar on mobile.
  home: HTMLElement;
  // Lives in the "more" menu at every width, never inline in the row.
  tucked?: boolean;
}

export class Toolbar {
  private readonly root: HTMLElement;
  private readonly h: ToolbarHandlers;
  private mode: OverlayMode = "none";
  private inspect = false;
  private textDebug: TextDebugLevel = 0;
  private outlineOn = false;
  private notesOn = false;
  private explorerOn = false;
  private shareContextOn = false;

  // Overflow: the row is measured after every layout-affecting change; when the
  // controls no longer fit, the least important ones move into a popover instead
  // of being clipped. The same DOM nodes migrate (no clones), so their handlers
  // and active state survive. In the popover each control also reveals the name
  // it keeps hidden inline (see data-label in styles.css).
  private items: ToolbarItem[] = [];
  private overflowBtn!: HTMLButtonElement;
  private overflowMenu!: HTMLElement;
  private sheetScrim!: HTMLElement;
  private dock!: HTMLElement;
  private toolsBtn!: HTMLButtonElement;
  private menuOpen = false;
  private raf = 0;
  private mobile = false;

  private readonly onWinResize = (): void => this.scheduleRelayout();
  private readonly onDocPointerDown = (e: PointerEvent): void => {
    const t = e.target as Node;
    if (this.overflowMenu.contains(t)) return;
    if (!this.mobile && this.overflowBtn.contains(t)) return;
    if (this.mobile && this.toolsBtn.contains(t)) return;
    this.closeMenu();
  };
  private readonly onMenuKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape") this.closeMenu();
  };

  constructor(root: HTMLElement, h: ToolbarHandlers) {
    this.root = root;
    this.root.className = "toolbar";
    this.h = h;
    this.build();
  }

  private build(): void {
    this.root.innerHTML = "";
    this.items = [];
    this.menuOpen = false;

    const home = this.iconCtrl("home", "go home", { action: "go-home" }, () => this.h.onHome());
    const files = this.iconCtrl(
      "panel-left",
      "toggle the file panel",
      { extra: "tb-explorer-toggle" },
      () => this.toggleExplorer()
    );

    const search = this.iconCtrl(
      "search",
      "go to file (⌘/Ctrl+P)",
      { action: "open-palette", label: "go to file" },
      () => this.h.onOpenPalette()
    );

    // The vault chip keeps its name visible — which vault you are in matters
    // more than the space it costs.
    const vault = document.createElement("button");
    vault.className = "tb-btn vault-chip";
    vault.dataset.action = "open-hub";
    vault.id = "tb-vault";
    vault.title = "switch vault";
    vault.setAttribute("aria-label", "switch vault");
    const vaultLabel = document.createElement("span");
    vaultLabel.id = "tb-vault-label";
    vaultLabel.className = "tb-vault-label";
    vaultLabel.textContent = "vaults";
    vault.append(icon("database", 14), vaultLabel);
    vault.addEventListener("click", () => this.h.onOpenHub());

    const title = document.createElement("span");
    title.className = "tb-title";
    title.id = "tb-title";
    title.textContent = "no document";

    const page = document.createElement("span");
    page.className = "tb-page hidden";
    page.id = "tb-page";
    page.appendChild(this.pageInput());
    const total = document.createElement("span");
    total.className = "tb-page-total";
    total.id = "tb-page-total";
    page.appendChild(total);

    const zoomBox = document.createElement("div");
    zoomBox.className = "tb-zoombox hidden";
    zoomBox.id = "tb-zoombox";
    const zOut = this.iconCtrl("minus", "zoom out", {}, () => this.h.onZoomOut());
    const zVal = document.createElement("button");
    zVal.className = "tb-zoom tb-zoom-btn";
    zVal.id = "tb-zoom";
    zVal.title = "reset to 100%";
    zVal.textContent = "100%";
    zVal.addEventListener("click", () => this.h.onZoomReset());
    const zIn = this.iconCtrl("plus", "zoom in", {}, () => this.h.onZoomIn());
    zoomBox.append(zOut, zVal, zIn);

    const spacer = document.createElement("div");
    spacer.className = "tb-spacer";

    const occlude = this.iconCtrl(
      "square-filled",
      "occlude: draw a solid cover over the answer",
      { action: "occlude", label: "occlude" },
      () => this.setMode("occlude")
    );
    const highlight = this.iconCtrl(
      "highlighter",
      "highlight: draw a translucent wash",
      { action: "highlight", label: "highlight" },
      () => this.setMode("highlight")
    );
    const line = this.iconCtrl(
      "line-band",
      "line tool (l; h = highlight, o / g = occlusion): swipe sideways to mark a line — [ / ] resizes the band; hold Shift on a swipe to group lines as one answer; right-click for options",
      { action: "line", label: "line tool", options: true },
      () => this.setMode("line")
    );
    const pen = this.iconCtrl(
      "pen",
      "pen: draw freehand ink on the page — right-click for color and size",
      { action: "ink", label: "pen", options: true },
      () => this.setMode("ink")
    );
    const textBox = this.iconCtrl(
      "text-box",
      "text: drag a box and type — double-click a box to edit; right-click for color and size",
      { action: "text", label: "text", options: true },
      () => this.setMode("text")
    );
    const inspect = this.iconCtrl(
      "target",
      "inspect: show each mark's resolved owner",
      { action: "inspect", label: "inspect" },
      () => this.toggleInspect()
    );
    const reveal = this.iconCtrl(
      "eye",
      "reveal or hide all marks",
      { label: "reveal / hide all" },
      () => this.h.onToggleReveal()
    );
    const textDebug = this.iconCtrl(
      "type",
      "debug: show the PDF text layer (off → boxes → text)",
      { extra: "tb-text-debug", label: "text debug" },
      () => this.cycleTextDebug()
    );
    const shareContext = this.iconCtrl(
      "image",
      "AI context: expose the current page as a fetchable image for the browser's AI sidebar",
      { extra: "tb-share-context hidden", label: "AI context" },
      () => this.toggleShareContext()
    );
    const save = this.iconCtrl("save", "save now", { label: "save" }, () => this.h.onSave());
    // One button that opens the right panel (outline or notes) to its last tab,
    // or closes it. Primarily a phone affordance so the rail is reachable from
    // the always-visible header without opening the all-tools sheet; hidden on
    // desktop where the two labelled toggles already live inline.
    const railBtn = this.iconCtrl(
      "panel-right",
      "open right sidebar",
      { extra: "tb-rail-toggle", label: "right sidebar" },
      () => this.h.onToggleRail()
    );
    const theme = this.iconCtrl(
      "sun",
      "switch theme",
      { action: "toggle-theme", label: "theme" },
      () => this.h.onToggleTheme()
    );
    const account = this.iconCtrl(
      "user",
      "sign in to sync study progress",
      { extra: "tb-account hidden", action: "account", label: "sign in" },
      () => this.h.onAccount?.()
    );
    const pageMode = this.iconCtrl(
      "contrast",
      "page tone: normal → invert → warm dim (darken a scanned book)",
      { extra: "tb-page-mode hidden", action: "toggle-page-mode", label: "page tone" },
      () => this.h.onCyclePageMode()
    );

    // Fixed (identity/document) controls first, then the movable tool/view/debug
    // controls in demotion order.
    this.addItem(home, false);
    this.addItem(files, false);
    this.addItem(search, true);
    this.addItem(title, false);
    this.addItem(page, false);
    this.addItem(zoomBox, false);
    this.addItem(spacer, false);
    // After the spacer so it sits at the right edge of the identity row.
    this.addItem(railBtn, false);

    // The dock holds the drawing/annotation tools plus the tools-sheet button.
    // On desktop it is a transparent group that flows inline with the rest of
    // the row (here, right after the flexible spacer); on mobile it is the fixed
    // bottom action bar (see styles.css). Created after the spacer so it starts
    // in its final desktop position and never flashes across the row on load.
    this.dock = document.createElement("div");
    this.dock.className = "tb-dock hidden";
    this.root.appendChild(this.dock);

    // Docked action tools: they stay visible on desktop too and never demote
    // (the mobile bottom bar needs its primary actions pinned).
    this.addDockItem(occlude);
    this.addDockItem(highlight);
    this.addDockItem(line);
    this.addDockItem(pen);
    this.addDockItem(textBox);
    this.addDockItem(reveal);
    // Inspect is a debugging aid, not a primary action: keep it demotable so it
    // lands in the "more" popover / all-tools sheet instead of the bottom bar.
    // Everything below is occasional: tucked into the "more" menu at all widths.
    this.addTucked(pageMode);
    this.addTucked(theme);
    this.addTucked(inspect);
    this.addTucked(textDebug);
    this.addTucked(shareContext);
    this.addTucked(save);
    this.addTucked(vault);
    this.addTucked(account);

    this.overflowBtn = this.iconCtrl(
      "ellipsis",
      "more actions",
      { extra: "tb-overflow-btn hidden" },
      () => this.toggleMenu()
    );
    this.addItem(this.overflowBtn, false);

    // Mobile-only: opens the toolbar overflow as a bottom "all tools" sheet.
    this.toolsBtn = this.iconCtrl(
      "grid",
      "all tools",
      { extra: "tb-tools-btn" },
      () => this.toggleMenu()
    );
    this.addDockItem(this.toolsBtn);

    this.overflowMenu = document.createElement("div");
    this.overflowMenu.className = "tb-overflow";
    this.overflowMenu.id = "tb-overflow";
    this.root.appendChild(this.overflowMenu);
    // Any click bubbling out of a menu item means the user acted; dismiss.
    this.overflowMenu.addEventListener("click", () => this.closeMenu());

    // Dim backdrop for the mobile bottom sheet only; tapping it closes the
    // sheet. Left hidden on desktop so the popover keeps its lightweight feel.
    this.sheetScrim = document.createElement("div");
    this.sheetScrim.className = "tb-sheet-scrim hidden";
    this.sheetScrim.addEventListener("click", () => this.closeMenu());
    this.root.appendChild(this.sheetScrim);

    this.applyState();
    this.observeSize();
    this.scheduleRelayout();
  }

  // A control that always lives in the "more" menu: reachable, never in the row.
  private addTucked(el: HTMLElement): void {
    this.items.push({ el, movable: true, home: this.root, tucked: true });
    this.root.appendChild(el);
  }

  private addItem(el: HTMLElement, movable: boolean): void {
    this.items.push({ el, movable, home: this.root });
    this.root.appendChild(el);
  }

  // A control pinned into the dock. It is not part of the desktop demotion scan
  // (which only ever moves controls parented to the row), so the drawing tools
  // stay reachable; in mobile mode every dock control stays too.
  private addDockItem(el: HTMLElement): void {
    this.items.push({ el, movable: false, home: this.dock });
    this.dock.appendChild(el);
  }

  // Builds an icon control and wires the small amount of metadata the rest of
  // the toolbar depends on (data-action for state sync, data-label for the
  // overflow popover, extra classes for visibility hooks). `meta.options`
  // marks the control as having right-click options, which routes a
  // contextmenu gesture to the app's onToolMenu handler.
  private iconCtrl(
    name: IconName,
    title: string,
    meta: { action?: string; extra?: string; label?: string; options?: boolean },
    onClick: () => void
  ): HTMLButtonElement {
    const b = document.createElement("button");
    b.className = "tb-btn" + (meta.extra ? ` ${meta.extra}` : "");
    if (meta.action) b.dataset.action = meta.action;
    if (meta.label) b.dataset.label = meta.label;
    b.title = title;
    b.setAttribute("aria-label", title);
    b.appendChild(icon(name));
    b.addEventListener("click", onClick);
    // A right-click on a tool with options opens its menu instead of the
    // browser's; left-click still toggles the tool. Only controls flagged
    // `options` suppress the native menu, so unrelated icons keep it.
    if (meta.options) {
      b.addEventListener("contextmenu", (e) => {
        if (!meta.action) return;
        e.preventDefault();
        e.stopPropagation();
        this.h.onToolMenu?.(meta.action, e.clientX, e.clientY);
      });
    }
    return b;
  }

  // Re-applies control state after a rebuild so the (possibly relocated) nodes
  // still reflect the active tool/panel/debug selection.
  private applyState(): void {
    this.syncMode();
    this.setTextDebug(this.textDebug);
    this.setInspect(this.inspect);
    this.setOutline(this.outlineOn);
    this.setNotes(this.notesOn);
    this.setExplorer(this.explorerOn);
    this.setShareContext(this.shareContextOn);
  }

  private observeSize(): void {
    // An unobstructed ResizeObserver stays alive while it has a live target, so
    // there is no need to keep a reference to it.
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => this.scheduleRelayout()).observe(this.root);
    }
    window.addEventListener("resize", this.onWinResize);
    // Re-evaluate the desktop/mobile toolbar shape when crossing the breakpoint.
    const mq = window.matchMedia("(max-width: 900px)");
    mq.addEventListener("change", () => this.setMobile(mq.matches));
    this.setMobile(mq.matches);
    // Web-font metrics can change widths after first paint; re-measure then.
    document.fonts?.ready.then(() => this.scheduleRelayout()).catch(() => {});
  }

  private setMobile(mobile: boolean): void {
    this.mobile = mobile;
    this.scheduleRelayout();
  }

  // The bottom action bar (mobile) / inline tool group (desktop) and the header
  // rail toggle are document controls: on the home and hub screens there is
  // nothing to act on, so the app hides them (and the space they reserve).
  setDockVisible(visible: boolean): void {
    this.dock.classList.toggle("hidden", !visible);
    this.root.querySelector(".tb-rail-toggle")?.classList.toggle("tb-doc-hidden", !visible);
    this.scheduleRelayout();
  }

  private scheduleRelayout(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.relayout();
    });
  }

  // Reset every control to its home, then either build the fixed mobile layout
  // or demote the least important movable controls until the desktop row fits.
  private relayout(): void {
    if (this.root.clientWidth <= 0) return;
    this.closeMenu();
    for (const it of this.items) it.home.appendChild(it.el);
    this.overflowBtn.classList.add("hidden");

    if (this.mobile) {
      this.layoutMobile();
      return;
    }

    // Tucked controls go straight into the menu; the button stays visible as
    // long as any of them is shown (some start hidden until a document needs them).
    for (const it of this.items) if (it.tucked) this.overflowMenu.appendChild(it.el);
    this.overflowBtn.classList.remove("hidden");

    // Desktop: the dock floats back to its place on the right, just after the
    // flexible spacer, so the drawing tools group with the other view actions.
    this.root.querySelector(".tb-spacer")?.after(this.dock);

    const fits = (): boolean => this.root.scrollWidth <= this.root.clientWidth + 1;
    if (!fits()) {
      this.overflowBtn.classList.remove("hidden");
      while (!fits()) {
        const last = this.lastMovableInline();
        if (!last) break;
        this.overflowMenu.prepend(last);
      }
      if (!this.overflowMenu.children.length) this.overflowBtn.classList.add("hidden");
    }
  }

  // Mobile: the top row keeps only the identity controls plus page/zoom (so
  // they are always reachable without the tools sheet), and every other control
  // moves into the bottom "all tools" sheet.
  private layoutMobile(): void {
    for (const it of this.items) {
      if (it.home !== this.root) continue;
      const el = it.el;
      const keepInline =
        el === this.overflowBtn ||
        el.dataset.action === "go-home" ||
        el.id === "tb-title" ||
        el.id === "tb-page" ||
        el.id === "tb-zoombox" ||
        el.classList.contains("tb-rail-toggle") ||
        el.classList.contains("tb-spacer") ||
        el.classList.contains("tb-explorer-toggle");
      if (keepInline) this.root.appendChild(el);
      else this.overflowMenu.appendChild(el);
    }
    // The sheet is opened from the dock's grid button, not the ellipsis.
    this.overflowBtn.classList.add("hidden");
  }

  private lastMovableInline(): HTMLElement | null {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.movable && it.el.parentElement === this.root) return it.el;
    }
    return null;
  }

  private toggleMenu(): void {
    if (this.menuOpen) {
      this.closeMenu();
      return;
    }
    if (!this.overflowMenu.children.length) return;
    this.overflowMenu.classList.add("open");
    this.menuOpen = true;

    if (this.mobile) {
      // Bottom sheet: CSS pins it to the viewport bottom.
      this.overflowMenu.classList.add("sheet");
      this.sheetScrim.classList.remove("hidden");
      this.toolsBtn.classList.add("active");
    } else {
      this.overflowMenu.classList.remove("sheet");
      this.overflowBtn.classList.add("active");
      // Right-align the popover under the button, clamped to the viewport.
      const r = this.overflowBtn.getBoundingClientRect();
      const m = this.overflowMenu.getBoundingClientRect();
      const left = Math.max(8, Math.min(r.right - m.width, window.innerWidth - m.width - 8));
      const top = Math.min(r.bottom + 6, window.innerHeight - m.height - 8);
      this.overflowMenu.style.left = `${left}px`;
      this.overflowMenu.style.top = `${Math.max(8, top)}px`;
    }

    window.addEventListener("pointerdown", this.onDocPointerDown, true);
    window.addEventListener("keydown", this.onMenuKey, true);
  }

  private closeMenu(): void {
    if (!this.menuOpen) return;
    this.menuOpen = false;
    this.overflowMenu.classList.remove("open", "sheet");
    this.overflowBtn.classList.remove("active");
    this.toolsBtn.classList.remove("active");
    this.sheetScrim.classList.add("hidden");
    window.removeEventListener("pointerdown", this.onDocPointerDown, true);
    window.removeEventListener("keydown", this.onMenuKey, true);
  }

  cycleTextDebug(): void {
    this.textDebug = (((this.textDebug + 1) % 3) as TextDebugLevel);
    this.setTextDebug(this.textDebug);
    this.h.onToggleTextDebug();
  }

  setTextDebug(level: TextDebugLevel): void {
    this.textDebug = level;
    const btn = this.root.querySelector<HTMLElement>(".tb-text-debug");
    if (btn) {
      btn.classList.toggle("active", level > 0);
      btn.dataset.level = String(level);
      const name = level === 0 ? "text layer: off" : level === 1 ? "text layer: glyph boxes" : "text layer: glyphs shown";
      btn.title = `debug: ${name} (click to cycle)`;
      btn.setAttribute("aria-label", btn.title);
      btn.dataset.label = name;
    }
  }

  getTextDebug(): TextDebugLevel {
    return this.textDebug;
  }

  setTextDebugVisible(visible: boolean): void {
    this.root.querySelector(".tb-text-debug")?.classList.toggle("hidden", !visible);
    if (!visible) this.setTextDebug(0);
  }

  toggleShareContext(): void {
    this.shareContextOn = !this.shareContextOn;
    this.setShareContext(this.shareContextOn);
    this.h.onToggleShareContext();
  }

  setShareContext(on: boolean): void {
    this.shareContextOn = on;
    const btn = this.root.querySelector<HTMLElement>(".tb-share-context");
    btn?.classList.toggle("active", on);
  }

  setShareContextVisible(visible: boolean): void {
    this.root.querySelector(".tb-share-context")?.classList.toggle("hidden", !visible);
    if (!visible) this.setShareContext(false);
    this.scheduleRelayout();
  }

  toggleInspect(): void {
    this.inspect = !this.inspect;
    const btn = this.root.querySelector<HTMLElement>('[data-action="inspect"]');
    btn?.classList.toggle("active", this.inspect);
    this.h.onToggleInspect();
  }

  setInspect(on: boolean): void {
    this.inspect = on;
    this.root.querySelector<HTMLElement>('[data-action="inspect"]')?.classList.toggle("active", on);
  }

  toggleOutline(): void {
    this.outlineOn = !this.outlineOn;
    this.root.querySelector(".tb-outline-toggle")?.classList.toggle("active", this.outlineOn);
    this.h.onToggleOutline();
  }

  setOutline(on: boolean): void {
    this.outlineOn = on;
    this.root.querySelector(".tb-outline-toggle")?.classList.toggle("active", on);
  }

  toggleNotes(): void {
    this.notesOn = !this.notesOn;
    this.root.querySelector(".tb-notes-toggle")?.classList.toggle("active", this.notesOn);
    this.h.onToggleNotes();
  }

  setNotes(on: boolean): void {
    this.notesOn = on;
    this.root.querySelector(".tb-notes-toggle")?.classList.toggle("active", on);
  }

  // The combined panel button lights while the rail (either tab) is open.
  setRailActive(on: boolean): void {
    const btn = this.root.querySelector<HTMLElement>(".tb-rail-toggle");
    if (!btn) return;
    btn.classList.toggle("active", on);
    const title = on ? "close right sidebar" : "open right sidebar";
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.dataset.label = title;
  }

  toggleExplorer(): void {
    this.explorerOn = !this.explorerOn;
    this.root.querySelector(".tb-explorer-toggle")?.classList.toggle("active", this.explorerOn);
    this.h.onToggleExplorer();
  }

  setExplorer(on: boolean): void {
    this.explorerOn = on;
    this.root.querySelector(".tb-explorer-toggle")?.classList.toggle("active", on);
  }

  private pageInput(): HTMLInputElement {
    const input = document.createElement("input");
    input.className = "tb-page-input";
    input.id = "tb-page-input";
    input.type = "text";
    input.inputMode = "numeric";
    input.value = "1";
    input.title = "current page — type and press Enter to jump";
    input.setAttribute("aria-label", "current page");
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const total = Number(input.max) || 1;
        let n = parseInt(input.value, 10);
        if (!Number.isFinite(n)) n = Number(input.dataset.value) || 1;
        n = Math.max(1, Math.min(total, n));
        input.value = String(n);
        input.dataset.value = String(n);
        this.h.onGoToPage(n);
        input.blur();
      }
    });
    input.addEventListener("blur", () => this.clearPageEdit());
    input.addEventListener("focus", () => input.select());
    return input;
  }

  private clearPageEdit(): void {
    const input = this.root.querySelector<HTMLInputElement>("#tb-page-input");
    if (input) input.value = input.dataset.value ?? input.value;
  }

  setMode(mode: OverlayMode): void {
    this.mode = mode === this.mode ? "none" : mode;
    this.syncMode();
    this.h.onMode(this.mode);
  }

  clearMode(): void {
    if (this.mode === "none") return;
    this.mode = "none";
    this.syncMode();
  }

  private syncMode(): void {
    this.root.querySelectorAll(".tb-btn").forEach((el) => {
      const btn = el as HTMLButtonElement;
      const action = btn.dataset.action;
      if (
        action === "occlude" ||
        action === "highlight" ||
        action === "line" ||
        action === "ink" ||
        action === "text"
      ) {
        btn.classList.toggle("active", action === this.mode);
      }
    });
  }

  setTitle(text: string): void {
    const el = this.root.querySelector("#tb-title");
    if (el) el.textContent = text;
    // A longer title can push controls past the row; re-check the fit.
    this.scheduleRelayout();
  }

  setVaultLabel(label: string | null): void {
    const el = this.root.querySelector("#tb-vault-label");
    if (el) el.textContent = label ?? "vaults";
    const chip = this.root.querySelector<HTMLElement>("#tb-vault");
    if (chip) {
      chip.classList.toggle("bound", !!label);
      chip.title = label ? `switch vault (${label})` : "switch vault";
    }
    this.scheduleRelayout();
  }

  setZoom(zoom: number): void {
    const el = this.root.querySelector("#tb-zoom");
    if (el) el.textContent = `${Math.round(zoom * 100)}%`;
    this.scheduleRelayout();
  }

  setZoomVisible(visible: boolean): void {
    this.root.querySelector("#tb-zoombox")?.classList.toggle("hidden", !visible);
    this.scheduleRelayout();
  }

  setPage(current: number, total: number): void {
    const box = this.root.querySelector("#tb-page");
    const input = this.root.querySelector<HTMLInputElement>("#tb-page-input");
    const totalEl = this.root.querySelector("#tb-page-total");
    box?.classList.toggle("hidden", total <= 1);
    if (input && document.activeElement !== input) {
      input.value = String(current);
      input.dataset.value = String(current);
    }
    if (input) input.max = String(total);
    if (totalEl) totalEl.textContent = ` / ${total}`;
    this.scheduleRelayout();
  }

  setThemeIcon(theme: "dark" | "light"): void {
    const el = this.root.querySelector<HTMLElement>('[data-action="toggle-theme"]');
    if (!el) return;
    // Show the theme you would switch *to*: sun while dark, moon while light.
    const next = theme === "dark" ? "light" : "dark";
    setIcon(el, theme === "dark" ? "sun" : "moon");
    const title = `switch to ${next} theme`;
    el.title = title;
    el.setAttribute("aria-label", title);
    el.dataset.label = `${next} theme`;
  }

  setPageMode(mode: PageMode): void {
    const el = this.root.querySelector<HTMLElement>('[data-action="toggle-page-mode"]');
    if (!el) return;
    el.classList.toggle("active", mode !== "off");
    const name = mode === "off" ? "normal" : mode === "invert" ? "inverted" : "warm dim";
    const title = `page tone: ${name} — click to cycle (normal → invert → warm)`;
    el.title = title;
    el.setAttribute("aria-label", title);
    el.dataset.label = `page tone: ${name}`;
  }

  /** `null` hides the control (no sync server); otherwise its menu label. */
  setAccount(label: string | null, title?: string): void {
    const el = this.root.querySelector<HTMLElement>('[data-action="account"]');
    if (!el) return;
    el.classList.toggle("hidden", label === null);
    if (label !== null) {
      el.dataset.label = label;
      const t = title ?? label;
      el.title = t;
      el.setAttribute("aria-label", t);
    }
    this.scheduleRelayout();
  }

  setPageModeVisible(visible: boolean): void {
    this.root.querySelector('[data-action="toggle-page-mode"]')?.classList.toggle("hidden", !visible);
    this.scheduleRelayout();
  }
}
