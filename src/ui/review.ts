import { columnSlice, hexToRgba, type Span } from "../store/schema";
import type { PageImage } from "../adapters/types";
import { renderMarkdown } from "../notes/render";
import { icon } from "./icons";

// One highlight or occlusion in a section, ready to show. A reveal group is one
// item (its members are `spans`), so a multi-line answer is read once.
export interface ReviewItem {
  // Mark id used to jump to it on the page (the first member of a group).
  id: string;
  kind: "highlight" | "occlusion";
  // Lower-case 6-digit hex.
  color: string;
  page: number;
  spans: Span[];
  // Columns in force where the item sits (see columnSlice); absent = one.
  columns?: number;
  // Reading position inside the section, 0-based.
  order: number;
  note?: string;
}

export interface ReviewSource {
  loadPage(page: number, scale: number): Promise<PageImage | null>;
  // The item was clicked (or stepped to): bring the mark into view. The panel
  // stays open, so the reader can walk the list while the page follows.
  onJump(id: string): void;
  // The panel closed from its own Back button or Escape, so the app can put
  // back whatever the panel was covering.
  onBack?(): void;
  // The color priority changed (most important first), to persist.
  onOrder(order: string[]): void;
  // Vault path of the open document, so a note's [[links]] resolve.
  path?(): string;
}

type KindFilter = "all" | "highlight" | "occlusion";
type SortMode = "priority" | "reading";

const RENDER_SCALE = 2;
// Margin around a mark's box, as fractions of the page, so the crop shows the
// words around the mark and not a bare sliver.
const PAD_X = 0.03;
const PAD_Y = 0.012;
const MIN_CROP_H = 0.04;
// Rasterised pages kept at once. Items of one color jump around the document, so
// a single-page cache would re-render on almost every card.
const PAGE_CACHE = 4;

const COLOR_NAMES: Record<string, string> = {
  "#3b82f6": "blue",
  "#f5c518": "yellow",
  "#22c55e": "green",
  "#f43f5e": "pink",
  "#a78bfa": "purple"
};

// Pink first: the reader's most important color. Anything else follows in the
// order the palette lists it, then any custom color in the order it is met.
export const DEFAULT_COLOR_ORDER = ["#f43f5e", "#f5c518", "#22c55e", "#a78bfa", "#3b82f6"];

export function colorName(hex: string): string {
  return COLOR_NAMES[hex] ?? hex;
}

// Every color present, most important first. `saved` is the reader's order; a
// color it has never ranked sorts after the ranked ones.
export function rankColors(present: string[], saved: string[]): string[] {
  const order = [...saved, ...DEFAULT_COLOR_ORDER.filter((c) => !saved.includes(c))];
  const rank = (c: string): number => {
    const i = order.indexOf(c);
    return i < 0 ? order.length : i;
  };
  return [...new Set(present)].sort((a, b) => rank(a) - rank(b));
}

export class ReviewPanel {
  private readonly root: HTMLElement;
  private readonly source: ReviewSource;
  private items: ReviewItem[] = [];
  private title = "";
  private colorOrder: string[] = [];
  private picked = new Set<string>();
  private kind: KindFilter = "all";
  private sort: SortMode = "priority";
  private open = false;
  private focus = 0;
  private token = 0;
  private observer: IntersectionObserver | null = null;
  private pages = new Map<number, HTMLCanvasElement>();
  private dragColor: string | null = null;
  private chipsEl!: HTMLElement;
  private listEl!: HTMLElement;
  private countEl!: HTMLElement;
  private readonly onKey: (e: KeyboardEvent) => void;

  constructor(root: HTMLElement, source: ReviewSource) {
    this.root = root;
    this.root.className = "review-root hidden";
    this.source = source;
    this.onKey = (e) => this.key(e);
    window.addEventListener("keydown", this.onKey, true);
  }

  isOpen(): boolean {
    return this.open;
  }

  start(title: string, items: ReviewItem[], savedOrder: string[]): void {
    if (!items.length) return;
    this.title = title;
    this.items = items;
    this.colorOrder = rankColors(
      items.map((i) => i.color),
      savedOrder
    );
    this.picked = new Set();
    this.kind = "all";
    this.sort = "priority";
    this.focus = 0;
    this.open = true;
    this.build();
    this.root.classList.remove("hidden");
    this.paintList();
  }

  // Back: close and let the app restore what was underneath.
  back(): void {
    if (!this.open) return;
    this.close();
    this.source.onBack?.();
  }

  // Close without the app's restore, for when the app itself moves on.
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.token++;
    this.observer?.disconnect();
    this.observer = null;
    this.pages.clear();
    this.items = [];
    this.root.classList.add("hidden");
    this.root.innerHTML = "";
  }

  // ---- Chrome ------------------------------------------------------------

  private build(): void {
    this.root.innerHTML = "";
    const panel = document.createElement("div");
    panel.className = "review";
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", "Review section");

    const head = document.createElement("div");
    head.className = "review-head";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "review-back";
    back.title = "Back (Esc)";
    back.setAttribute("aria-label", "Back");
    back.appendChild(icon("chevron-left", 16));
    back.addEventListener("click", () => this.back());
    const title = document.createElement("div");
    title.className = "review-title";
    title.textContent = this.title || "Section";
    this.countEl = document.createElement("div");
    this.countEl.className = "review-count";
    head.append(back, title, this.countEl);

    const bar = document.createElement("div");
    bar.className = "review-bar";
    this.chipsEl = document.createElement("div");
    this.chipsEl.className = "review-chips";
    const controls = document.createElement("div");
    controls.className = "review-controls";
    controls.append(
      this.segmented<KindFilter>(
        [
          ["all", "All"],
          ["highlight", "Highlights"],
          ["occlusion", "Occlusions"]
        ],
        () => this.kind,
        (v) => {
          this.kind = v;
        }
      ),
      this.segmented<SortMode>(
        [
          ["priority", "By color"],
          ["reading", "In order"]
        ],
        () => this.sort,
        (v) => {
          this.sort = v;
        }
      )
    );
    bar.append(this.chipsEl, controls);

    this.listEl = document.createElement("div");
    this.listEl.className = "review-list";

    panel.append(head, bar, this.listEl);
    this.root.append(panel);
  }

  private segmented<T extends string>(
    options: [T, string][],
    get: () => T,
    set: (value: T) => void
  ): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "review-seg";
    const sync = (): void => {
      wrap.querySelectorAll("button").forEach((b, i) => {
        b.classList.toggle("on", options[i][0] === get());
      });
    };
    for (const [value, label] of options) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        set(value);
        sync();
        this.focus = 0;
        this.paintList();
      });
      wrap.appendChild(b);
    }
    sync();
    return wrap;
  }

  // Items that survive the kind filter, which is what the chip counts describe:
  // switching to "Occlusions" must not leave a chip counting highlights.
  private byKind(): ReviewItem[] {
    return this.items.filter((i) => this.kind === "all" || i.kind === this.kind);
  }

  private visible(): ReviewItem[] {
    const rows = this.byKind().filter((i) => !this.picked.size || this.picked.has(i.color));
    if (this.sort === "reading") return rows.slice().sort((a, b) => a.order - b.order);
    const rank = new Map(this.colorOrder.map((c, i) => [c, i]));
    return rows
      .slice()
      .sort((a, b) => (rank.get(a.color) ?? 99) - (rank.get(b.color) ?? 99) || a.order - b.order);
  }

  private paintChips(): void {
    this.chipsEl.innerHTML = "";
    const counts = new Map<string, number>();
    for (const i of this.byKind()) counts.set(i.color, (counts.get(i.color) ?? 0) + 1);

    const all = document.createElement("button");
    all.type = "button";
    all.className = "review-chip" + (this.picked.size ? "" : " on");
    all.textContent = `All ${this.byKind().length}`;
    all.addEventListener("click", () => {
      this.picked.clear();
      this.focus = 0;
      this.paintList();
    });
    this.chipsEl.appendChild(all);

    for (const color of this.colorOrder) {
      const n = counts.get(color) ?? 0;
      if (!n) continue;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "review-chip" + (this.picked.has(color) ? " on" : "");
      chip.draggable = true;
      chip.title = `${colorName(color)} · click to filter, drag to change priority`;
      const dot = document.createElement("span");
      dot.className = "review-dot";
      dot.style.background = color;
      const label = document.createElement("span");
      label.textContent = String(n);
      chip.append(dot, label);
      chip.addEventListener("click", () => {
        if (this.picked.has(color)) this.picked.delete(color);
        else this.picked.add(color);
        this.focus = 0;
        this.paintList();
      });
      chip.addEventListener("dragstart", (e) => {
        this.dragColor = color;
        e.dataTransfer?.setData("text/plain", color);
      });
      chip.addEventListener("dragover", (e) => {
        if (this.dragColor && this.dragColor !== color) e.preventDefault();
      });
      chip.addEventListener("drop", (e) => {
        e.preventDefault();
        this.moveColor(this.dragColor, color);
        this.dragColor = null;
      });
      this.chipsEl.appendChild(chip);
    }
  }

  // Drops `from` into `to`'s slot. Persisted whole, so the choice outlives the
  // popup and applies to every section.
  private moveColor(from: string | null, to: string): void {
    if (!from || from === to) return;
    const next = this.colorOrder.filter((c) => c !== from);
    next.splice(next.indexOf(to), 0, from);
    this.colorOrder = next;
    this.source.onOrder(next);
    this.paintList();
  }

  // ---- List --------------------------------------------------------------

  private paintList(): void {
    this.paintChips();
    const rows = this.visible();
    this.countEl.textContent = `${rows.length} of ${this.items.length}`;
    this.listEl.innerHTML = "";
    this.observer?.disconnect();
    const token = ++this.token;
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target as HTMLElement;
          this.observer?.unobserve(el);
          const idx = Number(el.dataset.index);
          const item = rows[idx];
          if (item) void this.paintCrop(el, item, token);
        }
      },
      { root: this.listEl, rootMargin: "400px 0px" }
    );

    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "review-empty";
      empty.textContent = "Nothing matches this filter.";
      this.listEl.appendChild(empty);
      return;
    }

    let lastColor = "";
    rows.forEach((item, i) => {
      // In priority view each color gets a heading, so the order reads as tiers.
      if (this.sort === "priority" && item.color !== lastColor) {
        lastColor = item.color;
        const tier = document.createElement("div");
        tier.className = "review-tier";
        const dot = document.createElement("span");
        dot.className = "review-dot";
        dot.style.background = item.color;
        const n = rows.filter((r) => r.color === item.color).length;
        tier.append(dot, document.createTextNode(` ${colorName(item.color)} · ${n}`));
        this.listEl.appendChild(tier);
      }
      this.listEl.appendChild(this.card(item, i));
    });
    this.setFocus(Math.min(this.focus, rows.length - 1), false);
  }

  private card(item: ReviewItem, index: number): HTMLElement {
    const el = document.createElement("div");
    el.className = "review-card";
    el.dataset.index = String(index);
    el.style.setProperty("--review-color", item.color);
    el.tabIndex = 0;

    const meta = document.createElement("div");
    meta.className = "review-meta";
    meta.textContent = `${item.kind === "highlight" ? "Highlight" : "Occlusion"} · p. ${item.page + 1}`;
    const go = document.createElement("span");
    go.className = "review-go";
    go.textContent = "Go to page";
    meta.appendChild(go);

    const stage = document.createElement("div");
    stage.className = "review-crop";
    const placeholder = document.createElement("div");
    placeholder.className = "review-loading";
    placeholder.style.aspectRatio = String(this.aspect(item));
    stage.appendChild(placeholder);
    el.append(meta, stage);

    if (item.note?.trim()) {
      const note = document.createElement("div");
      note.className = "review-note md-body";
      note.innerHTML = renderMarkdown(item.note, this.source.path?.() ?? "");
      note.addEventListener("click", (e) => e.stopPropagation());
      el.appendChild(note);
    }

    el.addEventListener("click", () => {
      this.setFocus(index, false);
      this.jump(item);
    });
    el.addEventListener("focus", () => {
      this.focus = index;
    });
    this.observer?.observe(el);
    return el;
  }

  private jump(item: ReviewItem): void {
    this.source.onJump(item.id);
  }

  // The crop rectangle for an item: the union of its members on its page, padded.
  private crop(item: ReviewItem): Span {
    const own = item.spans.filter((s) => s.page === item.page);
    const spans = own.length ? own : item.spans;
    const x0 = Math.min(...spans.map((s) => s.x));
    const y0 = Math.min(...spans.map((s) => s.y));
    const x1 = Math.max(...spans.map((s) => s.x + s.w));
    const y1 = Math.max(...spans.map((s) => s.y + s.h));
    let cy0 = Math.max(0, y0 - PAD_Y);
    let cy1 = Math.min(1, y1 + PAD_Y);
    if (cy1 - cy0 < MIN_CROP_H) {
      const mid = (cy0 + cy1) / 2;
      cy0 = Math.max(0, mid - MIN_CROP_H / 2);
      cy1 = Math.min(1, cy0 + MIN_CROP_H);
    }
    // With columns set, show the whole column the mark sits in, so a crop of a
    // two-column page never drags in the neighbouring column's text.
    const col = item.columns && item.columns > 1 ? columnSlice(spans, item.columns) : null;
    const cx0 = col ? col.x : Math.max(0, x0 - PAD_X);
    const cx1 = col ? col.x + col.w : Math.min(1, x1 + PAD_X);
    return { page: item.page, x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 };
  }

  // A rough height before the page loads, so the list does not jump as crops
  // arrive. Assumes a portrait page; the real aspect replaces it on paint.
  private aspect(item: ReviewItem): number {
    const c = this.crop(item);
    return Math.max(0.5, (c.w * 0.72) / Math.max(c.h, 0.001));
  }

  private async pageCanvas(page: number): Promise<HTMLCanvasElement | null> {
    const hit = this.pages.get(page);
    if (hit) {
      // Re-insert so the Map's order is least-recently-used first.
      this.pages.delete(page);
      this.pages.set(page, hit);
      return hit;
    }
    const image = await this.source.loadPage(page, RENDER_SCALE);
    if (!image) return null;
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    canvas.getContext("2d")?.putImageData(image.image, 0, 0);
    this.pages.set(page, canvas);
    while (this.pages.size > PAGE_CACHE) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      this.pages.delete(oldest);
    }
    return canvas;
  }

  private async paintCrop(card: HTMLElement, item: ReviewItem, token: number): Promise<void> {
    const full = await this.pageCanvas(item.page);
    if (!full || token !== this.token || !card.isConnected) return;
    const c = this.crop(item);
    const sx = Math.round(c.x * full.width);
    const sy = Math.round(c.y * full.height);
    const sw = Math.max(1, Math.round(c.w * full.width));
    const sh = Math.max(1, Math.round(c.h * full.height));
    const canvas = document.createElement("canvas");
    canvas.className = "review-canvas";
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);

    for (const s of item.spans) {
      if (s.page !== item.page) continue;
      const x = ((s.x - c.x) / c.w) * sw;
      const y = ((s.y - c.y) / c.h) * sh;
      const w = (s.w / c.w) * sw;
      const h = (s.h / c.h) * sh;
      if (item.kind === "highlight") {
        // Multiply keeps the printed text legible through the tint.
        ctx.save();
        ctx.globalCompositeOperation = "multiply";
        ctx.fillStyle = hexToRgba(item.color, 0.55);
        ctx.fillRect(x, y, w, h);
        ctx.restore();
      } else {
        // An occlusion is shown uncovered with a dashed frame: this is for
        // re-reading the answer, not for hiding it.
        ctx.save();
        ctx.strokeStyle = item.color;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(x + 1, y + 1, Math.max(1, w - 2), Math.max(1, h - 2));
        ctx.restore();
      }
    }
    const stage = card.querySelector<HTMLElement>(".review-crop");
    if (!stage) return;
    stage.innerHTML = "";
    stage.appendChild(canvas);
  }

  // ---- Keyboard ----------------------------------------------------------

  private setFocus(index: number, scroll: boolean): void {
    const cards = this.listEl.querySelectorAll<HTMLElement>(".review-card");
    if (!cards.length) return;
    this.focus = Math.max(0, Math.min(cards.length - 1, index));
    cards.forEach((c, i) => c.classList.toggle("focused", i === this.focus));
    if (scroll) {
      cards[this.focus].scrollIntoView({ block: "nearest" });
      cards[this.focus].focus({ preventScroll: true });
    }
  }

  // The panel sits beside the page, not over it, so it only takes keys while
  // focus is inside it (a clicked card keeps focus). Elsewhere the arrows and
  // Escape keep their usual meaning on the page.
  private key(e: KeyboardEvent): void {
    if (!this.open || !this.root.contains(document.activeElement)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.back();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const step = e.key === "ArrowDown" || e.key === "j" ? 1 : e.key === "ArrowUp" || e.key === "k" ? -1 : 0;
    if (step) {
      // Stepping moves the page along, so the list can be walked from the keys.
      e.preventDefault();
      e.stopPropagation();
      this.setFocus(this.focus + step, true);
      const item = this.visible()[this.focus];
      if (item) this.jump(item);
    } else if (e.key === "Enter") {
      const item = this.visible()[this.focus];
      if (item) {
        e.preventDefault();
        this.jump(item);
      }
    }
  }
}
