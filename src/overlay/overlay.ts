import {
  DEFAULT_OCCLUSION_COLOR,
  HIGHLIGHT_COLOR,
  INK_COLOR,
  INK_WEIGHT,
  PAGE_OWNER,
  TAGS,
  TEXT_COLOR,
  TEXT_WEIGHT,
  groupMembers,
  imageKey,
  isGrouped,
  isHeading,
  isImage,
  isInk,
  isText,
  markKind,
  newGroupId,
  newMarkId,
  setMarkKind,
  uniqueGroupCards,
  type ImageSource,
  type InkPoint,
  type Mark,
  type MarkKind,
  type NoteAnchor,
  type Span
} from "../store/schema";
import type { Surface } from "../adapters/types";
import { icon } from "../ui/icons";
import { scrollIntoContainer, scrollParent } from "../ui/scroll";

export type OverlayMode = "none" | "occlude" | "highlight" | "line" | "ink" | "text";

// An occlusion that is not (yet) a card is drawn in this neutral grey, so the
// marks still waiting to become cards stand apart from the ones being reviewed.
const UNCARDED_OCCLUSION_COLOR = "#8a8f98";

// A note pinned to a point on a page. The overlay only needs the id and where
// it sits, so notes stay owned by the app (and its Notes panel).
export interface NotePin {
  id: string;
  at: NoteAnchor;
  // A pin that holds an Excalidraw drawing, drawn with its own icon and colour.
  drawing?: boolean;
  // A pin pointing at a remote image: drawn with an image icon.
  image?: boolean;
}

export interface OverlayOptions {
  onChange(marks: Mark[]): void;
  onContext?(id: string, x: number, y: number): void;
  // Alt+click on an occlusion/highlight: reveal it and open the inline rating
  // card at this position. A plain click still reveals. Deleting is the context
  // menu's job; the modifier used to mean "remove", which made an authoring
  // gesture destructive.
  onCardOpen?(id: string, rect: DOMRect): void;
  // Right-click on an uncommitted line draft. The draft is not a mark until
  // the caller picks a kind via commitPending(); choosing any other tool
  // discards it.
  onPendingContext?(x: number, y: number): void;
  // Right-click on the page with the line tool armed but no draft (or beside
  // one). Lets the caller open the line tool's settings, which is the only way
  // back once a default kind makes swipes commit immediately.
  onLineContext?(x: number, y: number): void;
  // A textbox was drawn (its span) and needs content. The caller opens an
  // editor anchored to the box and calls commitText/updateText with the result.
  onTextDraft?(span: Span, x: number, y: number): void;
  // Double-click on a committed textbox, so it can be re-edited in place.
  onTextEdit?(id: string, x: number, y: number): void;
  // Click on a committed textbox: select it so the transform can move/resize it.
  onTextSelect?(id: string): void;
  // Resolves an image placement's source to a URL the overlay can paint. The
  // overlay caches the result per source for the session.
  imageUrl?(source: ImageSource): Promise<string | null>;
  // Click on an image placement: select it so the transform can move/resize it.
  onImageSelect?(id: string): void;
  // Double-click on an image placement (e.g. to edit its drawing).
  onImageOpen?(id: string, x: number, y: number): void;
  // Resolves the owner for a freshly drawn mark. Explicit selection wins;
  // otherwise the caller falls back to containment, then page.
  ownerFor(span: Span): string;
  // Resolves a human label for a mark's owner, used by inspect mode.
  ownerLabel?(owner: string): string;
  // Whether a mark carries a note, so its indicator dot can be drawn.
  hasNote?(id: string): boolean;
  // Opens the note for a mark from its indicator dot.
  onNote?(id: string, x: number, y: number): void;
  // Hovering the indicator dot: preview the note body; on leave, drop it.
  onNoteHover?(id: string, x: number, y: number): void;
  onNoteLeave?(): void;
  // Hovering the mark body: preview its cue. Same dwell/grace handling as the
  // note dot; the corner dot's own hover wins when the pointer is over it.
  onCueHover?(id: string, x: number, y: number): void;
  onCueLeave?(): void;
  // Point-anchored notes, drawn as pins. Read through a getter rather than
  // handed in like marks because the overlay never edits them: they are the
  // app's notes, and a pin drag is reported back as one committed move.
  pins?(): NotePin[];
  onPinOpen?(id: string, x: number, y: number): void;
  onPinHover?(id: string, x: number, y: number): void;
  onPinLeave?(): void;
  onPinContext?(id: string, x: number, y: number): void;
  // Fired once, on drop, with the pin's new point.
  onPinMove?(id: string, at: NoteAnchor): void;
}

export class Overlay {
  private readonly surfaces: Surface[];
  private readonly options: OverlayOptions;
  private readonly layers = new Map<number, HTMLElement>();
  private marks: Mark[];
  // Marks uncovered on screen, by id. View state only: never on the Mark and
  // never persisted, so reading a document cannot rewrite its authored file.
  // An overlay lives for one open document, so each open starts all covered.
  private readonly revealedIds = new Set<string>();
  private mode: OverlayMode = "none";
  private inspect = false;
  // Line tool: instead of dragging a rectangle corner-to-corner, a preview
  // band follows the cursor at a fixed height ('[' / ']' to resize) and a
  // swipe sets its horizontal extent. A swipe produces a *pending* draft, not
  // a mark — it is written only once the user picks a kind from its
  // right-click menu (commitPending); any other tool switch discards it.
  // Fraction of page height, kept sticky across swipes (and pages/zoom,
  // since it's normalized the same way a mark's h is).
  private bandHeight = 0.025;
  // Line tool's default kind. "none" keeps the two-step flow (swipe, then pick
  // from the draft's right-click menu); a kind commits each swipe immediately,
  // which is the whole point of setting a default.
  private lineDefault: "none" | MarkKind = "none";
  private static readonly BAND_MIN = 0.01;
  private static readonly BAND_MAX = 0.3;
  // Browsers refuse cursor images past 128x128 and silently fall back to the
  // keyword, so the band-height I-beam is capped just under that.
  private static readonly CURSOR_MAX = 120;
  // Per '[' / ']' keypress, as a fraction of page height.
  private static readonly BAND_STEP = 0.006;
  private hoverGhost: HTMLElement | null = null;
  private hoverLayer: HTMLElement | null = null;
  // Last pointer position over a layer, so a '[ / ]' resize can redraw the
  // preview band without waiting for the next pointermove.
  private lastHover: { layer: HTMLElement; x: number; y: number } | null = null;
  // The one uncommitted line draft (normalized span) and its live element.
  // Nothing is persisted until commitPending assigns it a kind. `chain` records
  // whether Shift was held when the draft was swiped, so the group link is
  // applied at commit time rather than lost when the kind is picked later.
  private pending: { span: Span; el: HTMLElement; chain: boolean } | null = null;
  // Reveal-group chain state for the line tool: the group the next Shift-swipe
  // joins, and the most recent swipe so a first join can pull it in. Shift on a
  // swipe links it to the previous swipe; a plain swipe starts a fresh chain.
  private chainId: string | null = null;
  private chainMarkId: string | null = null;
  // Pen tool: color and stroke width (normalized to page width). Sticky across
  // strokes and pages, like the line tool's band height.
  private inkColor = INK_COLOR;
  private inkWeight = INK_WEIGHT;
  // Textbox tool: color and font size, same sticky treatment as the pen.
  private textColor = TEXT_COLOR;
  private textWeight = TEXT_WEIGHT;
  // Resolved image sources by imageKey. null means "resolved missing", so a
  // broken path is not retried on every repaint. pending de-dupes requests.
  private imageUrls = new Map<string, string | null>();
  private imagePending = new Set<string>();
  // Line tool's default color per kind, set from its right-click menu and from
  // prefs on load. Kept separate so an occlusion swipe and a highlight swipe
  // each keep their own hue.
  private lineOcclusionColor = DEFAULT_OCCLUSION_COLOR;
  private lineHighlightColor = HIGHLIGHT_COLOR;
  private drawing: {
    surface: number;
    startX: number;
    startY: number;
    // The live preview element: a div for rect/line tools, an SVG path for ink.
    ghost: Element;
    // Set only for a line-tool swipe: height is fixed up front (from
    // bandHeight), so pointerMove only ever adjusts the horizontal extent.
    lineHeight?: number;
    // Set only for a pen stroke: the normalized points collected so far.
    inkPoints?: InkPoint[];
  } | null = null;
  private readonly onPointerDown: (e: PointerEvent) => void;
  private readonly onPointerMove: (e: PointerEvent) => void;
  private readonly onPointerUp: (e: PointerEvent) => void;
  private readonly onPointerCancel: () => void;
  private readonly onPointerLeave: () => void;
  private readonly onWheel: (e: WheelEvent) => void;
  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onPinDragMove: (e: PointerEvent) => void;
  private readonly onPinDragUp: () => void;
  // A pin being dragged. A pin is dropped by right-click, so dragging is how a
  // mis-dropped one is nudged onto the exact spot; the new point is committed
  // once, on drop, rather than on every move.
  private pinDrag: {
    id: string;
    at: NoteAnchor;
    layer: HTMLElement;
    el: HTMLElement;
    // Pointer position in layer pixels when the drag started, and the pin's own
    // position then, so the pin tracks the pointer by delta and never jumps.
    startX: number;
    startY: number;
    anchorX: number;
    anchorY: number;
    moved: boolean;
    live: { x: number; y: number } | null;
  } | null = null;
  // Set when a drag ends, so the click that follows a drop does not also open
  // the note. Cleared by the next press on a pin.
  private pinDragged = false;
  private static readonly PIN_SLOP = 4;

  constructor(surfaces: Surface[], marks: Mark[], options: OverlayOptions) {
    this.surfaces = surfaces;
    this.marks = marks;
    this.options = options;
    this.onPointerDown = (e) => this.pointerDown(e);
    this.onPointerMove = (e) => this.pointerMove(e);
    this.onPointerUp = (e) => this.pointerUp(e);
    this.onPointerCancel = () => this.pointerCancel();
    this.onPointerLeave = () => {
      this.lastHover = null;
      this.clearHoverGhost();
    };
    this.onWheel = () => this.wheel();
    this.onKeyDown = (e) => this.keyDown(e);
    this.onPinDragMove = (e) => this.pinDragMove(e);
    this.onPinDragUp = () => this.pinDragUp();
    window.addEventListener("keydown", this.onKeyDown);
    this.mount();
  }

  private mount(): void {
    for (const s of this.surfaces) {
      const layer = document.createElement("div");
      layer.className = "ihobs-overlay";
      layer.dataset.surface = String(s.index);
      s.el.appendChild(layer);
      this.layers.set(s.index, layer);
      layer.addEventListener("pointerdown", this.onPointerDown);
      layer.addEventListener("pointermove", this.onPointerMove);
      layer.addEventListener("pointerup", this.onPointerUp);
      layer.addEventListener("pointercancel", this.onPointerCancel);
      layer.addEventListener("pointerleave", this.onPointerLeave);
      layer.addEventListener("wheel", this.onWheel, { passive: false });
      // While the line tool is armed, a right-click on the page (not on a
      // draft's own menu) opens the line tool's settings. This is the only way
      // to change the default back once auto-commit makes swipes mark directly.
      layer.addEventListener("contextmenu", (e) => {
        if (this.mode !== "line") return;
        e.preventDefault();
        e.stopPropagation();
        this.options.onLineContext?.(e.clientX, e.clientY);
      });
    }
    this.paint();
  }

  setMode(mode: OverlayMode): void {
    // Any tool change drops an uncommitted line draft: the user moved on
    // without picking a kind, so it simply vanishes (never written).
    if (mode !== "line") this.discardPending();
    this.mode = mode;
    if (mode !== "line") {
      this.lastHover = null;
      this.clearHoverGhost();
    }
    for (const layer of this.layers.values()) {
      layer.classList.toggle("is-drawing", mode !== "none");
      layer.classList.toggle("is-line", mode === "line");
      layer.classList.toggle("is-ink", mode === "ink");
      layer.classList.toggle("is-text", mode === "text");
    }
    this.updateCursor();
  }

  // The line tool's cursor is an I-beam — the same glyph as a text caret — but
  // stretched to the band's height, so the pointer itself shows how tall the
  // highlight will be: the two serifs sit on the band's top and bottom edges and
  // the stem spans it. The hotspot is the stem's centre, so the band centres on
  // the pointer. Built here rather than in CSS because the height changes with
  // '[' / ']'.
  //
  // Browsers ignore cursor images over 128x128 outright (they do not scale them
  // down), so past CURSOR_MAX the I-beam stops growing and `text` — the keyword
  // fallback — is what shows. For those tall bands the hover preview band
  // (hoverMove) is the honest cue, which is why it is kept.
  private updateCursor(): void {
    // A crosshair means "a mark tool is armed". Occlude and highlight draw a
    // free rectangle, so without it the `o` / `h` shortcuts would be invisible
    // until the first drag.
    if (
      this.mode === "ink" ||
      this.mode === "text" ||
      this.mode === "occlude" ||
      this.mode === "highlight"
    ) {
      for (const layer of this.layers.values()) layer.style.cursor = "crosshair";
      return;
    }
    if (this.mode !== "line") {
      for (const layer of this.layers.values()) layer.style.cursor = "";
      return;
    }
    const first = this.surfaces[0];
    const pageH = first ? this.surfaceSize(first.index).h : 800;
    const px = Math.max(16, Math.min(Overlay.CURSOR_MAX, Math.round(this.bandHeight * pageH)));
    const w = 16;
    // Half the 4px stroke, so the serifs' outer edges land on the bitmap's edges
    // and therefore on the band's edges.
    const pad = 2;
    const d =
      `M3 ${pad} H${w - 3} M${w / 2} ${pad} V${px - pad} M3 ${px - pad} H${w - 3}`;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${px}" viewBox="0 0 ${w} ${px}">` +
      `<path d="${d}" fill="none" stroke="white" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="${d}" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</svg>`;
    const cur =
      `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${w / 2} ${Math.round(px / 2)}, text`;
    for (const layer of this.layers.values()) layer.style.cursor = cur;
  }

  // While another tool owns the pointer, the whole overlay becomes transparent
  // to gestures so it cannot intercept a segment draw underneath it.
  setInteractive(interactive: boolean): void {
    for (const layer of this.layers.values()) {
      layer.classList.toggle("click-through", !interactive);
    }
  }

  isDrawing(): boolean {
    return this.mode !== "none";
  }

  // The line tool's default kind, set from its right-click menu. "none" = ask
  // per swipe; otherwise a swipe commits straight to a mark of that kind.
  setLineDefault(kind: "none" | MarkKind): void {
    this.lineDefault = kind;
  }

  // The line tool's default color per kind, set from its right-click menu and
  // restored from prefs on load. Applied to the swipes (and free rects) a tool
  // commits from then on.
  setLineColors(colors: { occlusion?: string; highlight?: string }): void {
    if (colors.occlusion) this.lineOcclusionColor = colors.occlusion;
    if (colors.highlight) this.lineHighlightColor = colors.highlight;
  }

  getLineColors(): { occlusion: string; highlight: string } {
    return { occlusion: this.lineOcclusionColor, highlight: this.lineHighlightColor };
  }

  // Pen color/width, set from the pen's right-click menu. Sticky for future
  // strokes; existing strokes keep the values they were drawn with.
  setInkStyle(color: string, weight?: number): void {
    this.inkColor = color;
    if (weight !== undefined) this.inkWeight = weight;
  }

  getInkStyle(): { color: string; weight: number } {
    return { color: this.inkColor, weight: this.inkWeight };
  }

  // Textbox color/font size, set from the tool's right-click menu. Sticky for
  // future boxes; existing boxes keep the values they were made with.
  setTextStyle(color: string, weight?: number): void {
    this.textColor = color;
    if (weight !== undefined) this.textWeight = weight;
  }

  // Font size of one existing textbox (fraction of page width, like weight).
  setTextWeight(id: string, weight: number, opts?: { silent?: boolean }): void {
    const r = this.marks.find((x) => x.id === id && isText(x));
    if (!r) return;
    r.weight = weight;
    this.paint();
    if (!opts?.silent) this.options.onChange(this.marks);
  }

  getTextStyle(): { color: string; weight: number } {
    return { color: this.textColor, weight: this.textWeight };
  }

  // True while an uncommitted line draft is on the page. The context menu uses
  // this to decide whether to offer "commit as …" entries.
  hasPending(): boolean {
    return this.pending !== null;
  }

  getMarks(): Mark[] {
    return this.marks;
  }

  private layerOf(surface: number): HTMLElement | undefined {
    return this.layers.get(surface);
  }

  private surfaceSize(index: number): { w: number; h: number } {
    const s = this.surfaces.find((x) => x.index === index);
    if (!s) return { w: 1, h: 1 };
    const w = s.el.clientWidth || s.width;
    const h = s.el.clientHeight || s.height;
    return { w: w || 1, h: h || 1 };
  }

  private localPoint(layer: HTMLElement, clientX: number, clientY: number): { x: number; y: number } {
    const rect = layer.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  private clearHoverGhost(): void {
    this.hoverGhost?.remove();
    this.hoverGhost = null;
    this.hoverLayer = null;
  }

  // Drops the uncommitted line draft (visual only; there is no mark yet).
  private discardPending(): void {
    this.pending?.el.remove();
    this.pending = null;
  }

  // Turns the pending draft into a real mark of the given kind. Called from
  // the draft's right-click menu; a no-op if there is no draft.
  commitPending(kind: MarkKind): void {
    const p = this.pending;
    if (!p) return;
    p.el.remove();
    this.pending = null;
    this.commitLine(p.span, kind, p.chain);
  }

  // Builds a line mark from a span and kind. Shared by commitPending (picker
  // flow) and an immediate commit when the line tool has a default kind.
  private commitLine(span: Span, kind: MarkKind, chain = false): void {
    const mark: Mark = {
      kind: "mark",
      id: newMarkId(),
      tags: [kind],
      label: "",
      spans: [span],
      color: kind === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor,
      owner: this.options.ownerFor(span) || PAGE_OWNER,
    };
    this.applyChain(mark, chain);
    this.marks.push(mark);
    uniqueGroupCards(this.marks);
    this.paint();
    this.options.onChange(this.marks);
  }

  // Shift-chained swipes. A plain swipe ends the chain; a Shift-swipe joins the
  // current chain. Resolving the group in order:
  //   1. the chain already in progress (a run of Shift swipes);
  //   2. the previous swipe's own group, if it already has one — so a Shift
  //      swipe onto an already-grouped line extends *that* group;
  //   3. a fresh id that also adopts the previous swipe, which is what makes the
  //      *first* Shift press group two lines rather than merely name a new one.
  // `chainMarkId` tracks the last swipe even when it was a plain one, so a Shift
  // swipe right after it has something to adopt.
  private applyChain(mark: Mark, chain: boolean): void {
    const prev = this.chainMarkId ? this.marks.find((m) => m.id === this.chainMarkId) : undefined;
    if (!chain) {
      this.chainId = null;
      this.chainMarkId = mark.id;
      return;
    }
    this.chainId = this.chainId ?? prev?.groupId ?? newGroupId();
    if (prev && !prev.groupId) prev.groupId = this.chainId;
    mark.groupId = this.chainId;
    this.chainMarkId = mark.id;
  }

  // The id of the last line-tool swipe, whether or not it is already grouped.
  // "Group with last line" uses it so grouping an existing mark onto the most
  // recent swipe works even before a chain has started.
  lastLineId(): string | null {
    const prev = this.chainMarkId ? this.marks.find((m) => m.id === this.chainMarkId) : undefined;
    return prev?.id ?? null;
  }

  // Builds an ink mark from normalized stroke points. `spans[0]` is the stroke's
  // bounding box (with a little padding) so containment/ownership still applies;
  // when the stroke is a single dot the box is a minimal sliver.
  private commitInk(page: number, points: InkPoint[]): void {
    if (points.length < 2) return;
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const pad = this.inkWeight / 2;
    const x0 = Math.max(0, Math.min(...xs) - pad);
    const y0 = Math.max(0, Math.min(...ys) - pad);
    const x1 = Math.min(1, Math.max(...xs) + pad);
    const y1 = Math.min(1, Math.max(...ys) + pad);
    const span: Span = { page, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    const mark: Mark = {
      kind: "mark",
      id: newMarkId(),
      tags: ["ink"],
      label: "",
      spans: [span],
      color: this.inkColor,
      weight: this.inkWeight,
      path: points,
      owner: this.options.ownerFor(span) || PAGE_OWNER,
    };
    this.marks.push(mark);
    this.paint();
    this.options.onChange(this.marks);
  }

  // Creates a textbox mark from a span and its body. An empty body is not an
  // annotation, so nothing is pushed — the same rule notes follow.
  commitText(span: Span, body: string): void {
    const text = body.replace(/\s+$/, "");
    if (!text.trim()) return;
    const mark: Mark = {
      kind: "mark",
      id: newMarkId(),
      tags: ["text"],
      label: "",
      spans: [span],
      text,
      color: this.textColor,
      weight: this.textWeight,
      owner: this.options.ownerFor(span) || PAGE_OWNER,
    };
    this.marks.push(mark);
    this.paint();
    this.options.onChange(this.marks);
  }

  // Rewrites a textbox's body. Clearing it removes the box, so "select all and
  // delete" is a delete rather than an invisible empty mark.
  updateText(id: string, body: string): void {
    const mark = this.marks.find((m) => m.id === id && isText(m));
    if (!mark) return;
    const text = body.replace(/\s+$/, "");
    if (!text.trim()) {
      this.remove(id);
      return;
    }
    mark.text = text;
    this.paint();
    this.options.onChange(this.marks);
  }
  // shows which line height/row you're about to stamp before you commit.
  private hoverMove(layer: HTMLElement, clientX: number, clientY: number): void {
    if (this.mode !== "line") {
      this.clearHoverGhost();
      return;
    }
    this.lastHover = { layer, x: clientX, y: clientY };
    const surface = Number(layer.dataset.surface);
    const { w, h } = this.surfaceSize(surface);
    const { y } = this.localPoint(layer, clientX, clientY);
    if (!this.hoverGhost || this.hoverLayer !== layer) {
      this.clearHoverGhost();
      const ghost = document.createElement("div");
      ghost.className = `ihobs-region ghost hover-line ${this.mode}`;
      layer.appendChild(ghost);
      this.hoverGhost = ghost;
      this.hoverLayer = layer;
    }
    const bandH = this.bandHeight * h;
    this.hoverGhost.style.left = "0px";
    this.hoverGhost.style.width = `${w}px`;
    this.hoverGhost.style.top = `${y - bandH / 2}px`;
    this.hoverGhost.style.height = `${bandH}px`;
  }

  // The wheel is owned by zoom (ctrl/cmd) and page scroll, so the line band
  // is resized with '[' / ']' while the tool is armed. Plain scroll still
  // moves the page; the preview band is dropped on scroll so it cannot linger
  // over the wrong row, and the next pointermove brings it back.
  private wheel(): void {
    if (this.mode !== "line" || this.drawing) return;
    this.clearHoverGhost();
  }

  private keyDown(e: KeyboardEvent): void {
    if (this.mode !== "line") return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    let step = 0;
    if (e.key === "[") step = -Overlay.BAND_STEP;
    else if (e.key === "]") step = Overlay.BAND_STEP;
    else return;
    e.preventDefault();
    this.bandHeight = Math.min(Overlay.BAND_MAX, Math.max(Overlay.BAND_MIN, this.bandHeight + step));
    this.updateCursor();
    if (this.lastHover) this.hoverMove(this.lastHover.layer, this.lastHover.x, this.lastHover.y);
  }

  private pointerDown(e: PointerEvent): void {
    if (this.mode === "none") return;
    if (e.button !== 0) return;
    const layer = e.currentTarget as HTMLElement;
    const surface = Number(layer.dataset.surface);
    const { x, y } = this.localPoint(layer, e.clientX, e.clientY);
    // A fresh swipe replaces any earlier uncommitted draft.
    if (this.mode === "line") this.discardPending();
    this.clearHoverGhost();
    if (this.mode === "ink") {
      const { w, h } = this.surfaceSize(surface);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("class", "ihobs-ink-live");
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", this.inkColor);
      path.setAttribute("stroke-width", String(Math.max(1, this.inkWeight * w)));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      const svg = this.inkSvg(layer);
      svg.appendChild(path);
      this.drawing = {
        surface,
        startX: x,
        startY: y,
        ghost: path,
        inkPoints: [this.clampPoint(x / w, y / h)]
      };
      layer.setPointerCapture(e.pointerId);
      return;
    }
    const ghost = document.createElement("div");
    ghost.className = `ihobs-region ghost ${this.mode}`;
    layer.appendChild(ghost);
    if (this.mode === "line") {
      const { h } = this.surfaceSize(surface);
      const lineHeight = this.bandHeight * h;
      const top = y - lineHeight / 2;
      ghost.style.top = `${top}px`;
      ghost.style.height = `${lineHeight}px`;
      this.drawing = { surface, startX: x, startY: top, ghost, lineHeight };
    } else {
      this.drawing = { surface, startX: x, startY: y, ghost };
    }
    layer.setPointerCapture(e.pointerId);
  }

  private pointerMove(e: PointerEvent): void {
    const layer = e.currentTarget as HTMLElement;
    if (!this.drawing) {
      this.hoverMove(layer, e.clientX, e.clientY);
      return;
    }
    const { x, y } = this.localPoint(layer, e.clientX, e.clientY);
    const d = this.drawing;
    if (d.inkPoints) {
      // Freehand: append the point and redraw the live path. Points are
      // normalized here so the preview and the committed stroke agree.
      const { w, h } = this.surfaceSize(d.surface);
      d.inkPoints.push(this.clampPoint(x / w, y / h));
      const path = d.ghost as SVGPathElement;
      path.setAttribute("d", this.inkPathD(d.inkPoints, w, h));
    } else if (d.lineHeight !== undefined) {
      // Height is fixed from pointerdown; only the horizontal swipe extent moves.
      const el = d.ghost as HTMLElement;
      el.style.left = `${Math.min(d.startX, x)}px`;
      el.style.width = `${Math.abs(x - d.startX)}px`;
    } else {
      const el = d.ghost as HTMLElement;
      const top = Math.min(d.startY, y);
      el.style.left = `${Math.min(d.startX, x)}px`;
      el.style.top = `${top}px`;
      el.style.width = `${Math.abs(x - d.startX)}px`;
      el.style.height = `${Math.abs(y - d.startY)}px`;
    }
  }

  // Points are captured by pointer capture, which keeps reporting even when the
  // cursor leaves the page; clamp so a stroke never runs off the surface.
  private clampPoint(x: number, y: number): InkPoint {
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  }

  // A fixed SVG for live ink, one per layer, layered above the mark divs.
  private inkSvg(layer: HTMLElement): SVGSVGElement {
    let svg = layer.querySelector<SVGSVGElement>(":scope > .ihobs-ink-layer");
    if (!svg) {
      svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "ihobs-ink-layer");
      svg.setAttribute("width", "100%");
      svg.setAttribute("height", "100%");
      layer.appendChild(svg);
    }
    return svg;
  }

  // Builds an SVG path `d` from normalized points for a given pixel size. A
  // midpoint quadratic keeps the line smooth without storing extra geometry.
  private inkPathD(points: InkPoint[], w: number, h: number): string {
    if (points.length === 0) return "";
    const px = (p: InkPoint): [number, number] => [p.x * w, p.y * h];
    if (points.length === 1) {
      const [x, y] = px(points[0]);
      return `M ${x} ${y} L ${x + 0.01} ${y}`;
    }
    const [sx, sy] = px(points[0]);
    let d = `M ${sx} ${sy}`;
    for (let i = 1; i < points.length - 1; i++) {
      const [cx, cy] = px(points[i]);
      const [nx, ny] = px(points[i + 1]);
      d += ` Q ${cx} ${cy} ${(cx + nx) / 2} ${(cy + ny) / 2}`;
    }
    const [lx, ly] = px(points[points.length - 1]);
    return `${d} L ${lx} ${ly}`;
  }

  private pointerUp(e: PointerEvent): void {
    if (!this.drawing) return;
    const layer = e.currentTarget as HTMLElement;
    const d = this.drawing;
    this.drawing = null;
    layer.releasePointerCapture(e.pointerId);
    d.ghost.remove();

    const { w, h } = this.surfaceSize(d.surface);
    const { x, y } = this.localPoint(layer, e.clientX, e.clientY);

    if (d.inkPoints) {
      // The final cursor position may not have been reported as a move.
      d.inkPoints.push(this.clampPoint(x / w, y / h));
      this.commitInk(d.surface, d.inkPoints);
      return;
    }

    let left: number;
    let top: number;
    let width: number;
    let height: number;
    if (d.lineHeight !== undefined) {
      left = Math.min(d.startX, x);
      top = d.startY;
      width = Math.abs(x - d.startX);
      height = d.lineHeight;
    } else {
      left = Math.min(d.startX, x);
      top = Math.min(d.startY, y);
      width = Math.abs(x - d.startX);
      height = Math.abs(y - d.startY);
    }

    // A textbox needs content before it exists, so the drag only measures it.
    // A bare click (no meaningful drag) gets a readable default box instead of
    // being swallowed by the 4px guard below.
    if (this.mode === "text") {
      const span: Span =
        width < 8 || height < 8
          ? {
              page: d.surface,
              x: Math.min(1 - 0.32, Math.max(0, x / w)),
              y: Math.min(1 - 0.06, Math.max(0, y / h)),
              w: 0.32,
              h: 0.06
            }
          : { page: d.surface, x: left / w, y: top / h, w: width / w, h: height / h };
      this.options.onTextDraft?.(span, e.clientX, e.clientY);
      return;
    }

    if (width < 4 || height < 4) {
      if (this.mode === "line") this.hoverMove(layer, e.clientX, e.clientY);
      return;
    }
    if (this.mode === "none") return;

    const nx = left / w;
    const ny = top / h;
    const nw = width / w;
    const nh = height / h;
    const span: Span = { page: d.surface, x: nx, y: ny, w: nw, h: nh };

    if (this.mode === "line") {
      // With a default kind set, a swipe is committed immediately; otherwise it
      // stays a neutral draft (no tags, no color, not persisted) and the user
      // picks occlusion vs highlight from its right-click menu. Shift is read
      // here, at the end of the swipe, and carried on the draft so the link
      // survives until a kind is chosen.
      const chain = e.shiftKey;
      if (this.lineDefault !== "none") {
        this.commitLine(span, this.lineDefault, chain);
        this.hoverMove(layer, e.clientX, e.clientY);
        return;
      }
      const el = document.createElement("div");
      el.className = "ihobs-region pending-line";
      el.style.left = `${nx * w}px`;
      el.style.top = `${ny * h}px`;
      el.style.width = `${nw * w}px`;
      el.style.height = `${nh * h}px`;
      el.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      el.addEventListener("click", (ev) => ev.stopPropagation());
      el.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.options.onPendingContext?.(ev.clientX, ev.clientY);
      });
      layer.appendChild(el);
      this.pending = { span, el, chain };
      this.hoverMove(layer, e.clientX, e.clientY);
      return;
    }

    const mark: Mark = {
      kind: "mark",
      id: newMarkId(),
      tags: [this.mode === "highlight" ? "highlight" : "occlusion"],
      label: "",
      spans: [span],
      color: this.mode === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor,
      owner: this.options.ownerFor(span) || PAGE_OWNER,
    };
    this.marks.push(mark);
    this.paint();
    this.options.onChange(this.marks);
  }

  // The browser sends pointercancel instead of pointerup when it takes the
  // gesture over — a touch that turns into a scroll, a pinch, an OS edge swipe.
  // No mark is committed (the gesture was abandoned, not finished), but the
  // draft must be dropped: leaving `drawing` set would strand the ghost on the
  // page and, because pointerMove only previews while `drawing` is null, would
  // deaden every later gesture on this layer.
  private pointerCancel(): void {
    const d = this.drawing;
    if (!d) return;
    this.drawing = null;
    d.ghost.remove();
    this.clearHoverGhost();
    this.lastHover = null;
  }

  // A mark with a groupId (line-tool swipes chained with Shift) reveals and
  // hides together with the rest of its group, as one logical answer.
  // Reveal never calls onChange: it is not an edit, so nothing is persisted.
  reveal(id: string, revealed = true): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    const targets = r.groupId ? this.marks.filter((x) => x.groupId === r.groupId) : [r];
    for (const t of targets) {
      if (revealed) this.revealedIds.add(t.id);
      else this.revealedIds.delete(t.id);
    }
    this.paint();
  }

  revealAll(revealed: boolean): void {
    this.revealedIds.clear();
    if (revealed) for (const r of this.marks) this.revealedIds.add(r.id);
    this.paint();
  }

  isRevealed(id: string): boolean {
    return this.revealedIds.has(id);
  }

  // The toolbar's page-scoped toggle: if any mark is hidden, show them all;
  // otherwise hide them all back.
  toggleReveal(): void {
    const anyHidden = this.marks.some((r) => !this.revealedIds.has(r.id));
    this.revealAll(anyHidden);
  }

  // Detach marks whose owner box no longer exists, so free marks survive
  // but orphaned attachments fall back to the page.
  reassignOwners(validIds: Set<string>): void {
    for (const r of this.marks) {
      if (r.owner !== PAGE_OWNER && !validIds.has(r.owner)) r.owner = PAGE_OWNER;
    }
    this.paint();
  }

  // Flips a mark between occlusion and highlight in place, so a mis-toggled
  // mark can be fixed without deleting and redrawing it. The color is reset to
  // that kind's default, so a converted mark never keeps the other kind's hue.
  // A grouped mark converts its whole group: the group is one logical answer, so
  // converting one line of it and not the others would split its appearance.
  setKind(id: string, kind: MarkKind): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    for (const m of groupMembers(this.marks, r)) {
      setMarkKind(m, kind);
      m.color = kind === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor;
    }
    this.paint();
    this.options.onChange(this.marks);
  }

  // silent: true skips onChange (persist) so a live color-picker drag doesn't
  // trigger a sidecar write on every intermediate value. A grouped mark recolors
  // the whole group.
  setColor(id: string, color: string, opts?: { silent?: boolean }): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    for (const m of groupMembers(this.marks, r)) m.color = color;
    this.paint();
    if (!opts?.silent) this.options.onChange(this.marks);
  }

  // Promotes a highlight to an outline entry (`label` is its title) or, with
  // null, takes it back out. The label survives demotion on purpose: promoting
  // the same highlight again restores the name the user typed.
  setHeading(id: string, label: string | null): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    if (label === null) {
      r.tags = r.tags.filter((t) => t !== TAGS.heading);
    } else {
      if (!r.tags.includes(TAGS.heading)) r.tags = [...r.tags, TAGS.heading];
      r.label = label;
    }
    this.paint();
    this.options.onChange(this.marks);
  }

  // Renames a mark's label (its outline title when it is a heading).
  setLabel(id: string, label: string): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    r.label = label;
    this.options.onChange(this.marks);
  }

  // Scrolls the page so the mark is in view, for outline clicks.
  scrollToMark(id: string): void {
    for (const layer of this.layers.values()) {
      const el = layer.querySelector<HTMLElement>(`[data-id="${id}"]`);
      if (!el) continue;
      const container = layer.closest<HTMLElement>(".viewer") ?? scrollParent(layer);
      if (container) scrollIntoContainer(container, el, "center");
      return;
    }
  }

  setOwner(id: string, owner: string): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    r.owner = owner;
    this.paint();
    this.options.onChange(this.marks);
  }

  remove(id: string): void {
    const r = this.marks.find((x) => x.id === id);
    // Removing one line of a group must not silently drop the group's card. If
    // the removed mark carried it, another member inherits it; if none remains,
    // the group is gone anyway.
    if (r?.card && r.groupId) {
      const heir = this.marks.find((x) => x.id !== id && x.groupId === r.groupId);
      if (heir && !heir.card) heir.card = { ...r.card };
    }
    this.marks = this.marks.filter((x) => x.id !== id);
    uniqueGroupCards(this.marks);
    this.paint();
    this.options.onChange(this.marks);
  }

  // Removes every mark sharing the id's reveal group — the "one logical answer"
  // the group represents, so deleting one line of it deletes the answer.
  removeGroup(id: string): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r) return;
    const ids = new Set((r.groupId ? groupMembers(this.marks, r) : [r]).map((m) => m.id));
    this.marks = this.marks.filter((m) => !ids.has(m.id));
    if (r.groupId === this.chainId) {
      this.chainId = null;
      this.chainMarkId = null;
    }
    this.paint();
    this.options.onChange(this.marks);
  }

  // Breaks a reveal group: every member keeps its geometry but loses the shared
  // id, so the lines become independent again.
  ungroup(id: string): void {
    const r = this.marks.find((x) => x.id === id);
    if (!r?.groupId) return;
    for (const m of groupMembers(this.marks, r)) delete m.groupId;
    if (r.groupId === this.chainId) {
      this.chainId = null;
      this.chainMarkId = null;
    }
    this.paint();
    this.options.onChange(this.marks);
  }

  // Merges two marks into one reveal group. If either already has a group, the
  // other joins it; otherwise a fresh id is minted. Used by "Add to group" from a
  // mark menu, so groups can be built from existing marks as well as by swipe.
  groupWith(id: string, otherId: string): void {
    const r = this.marks.find((x) => x.id === id);
    const other = this.marks.find((x) => x.id === otherId);
    if (!r || !other) return;
    const group = r.groupId ?? other.groupId ?? newGroupId();
    for (const m of [r, ...groupMembers(this.marks, r), other, ...groupMembers(this.marks, other)]) {
      m.groupId = group;
    }
    uniqueGroupCards(this.marks);
    this.paint();
    this.options.onChange(this.marks);
  }

  setMarks(marks: Mark[]): void {
    this.marks = marks;
    this.paint();
  }

  setInspect(inspect: boolean): void {
    this.inspect = inspect;
    this.paint();
  }

  repaint(): void {
    this.paint();
  }

  // Drops cached image URLs and repaints. Called after a drawing's SVG is
  // rewritten, so an image placement picks up the new render.
  invalidateImages(): void {
    this.imageUrls.clear();
    this.imagePending.clear();
    this.paint();
  }

  private paint(): void {
    for (const layer of this.layers.values()) {
      // The pending line draft is a region too; it is not a mark, so leave it.
      layer.querySelectorAll(".ihobs-region:not(.ghost):not(.pending-line)").forEach((n) => n.remove());
      layer.querySelectorAll(".ihobs-note-pin").forEach((n) => n.remove());
      // Live ink is re-drawn too, so remove committed stroke paths as well.
      layer.querySelectorAll(".ihobs-ink-layer > path:not(.ihobs-ink-live)").forEach((n) => n.remove());
      // Textboxes are re-drawn from the mark list on every paint.
      layer.querySelectorAll(".ihobs-text").forEach((n) => n.remove());
      // Image placements are re-drawn too, first, so marks stay on top.
      layer.querySelectorAll(".ihobs-image").forEach((n) => n.remove());
    }
    // Group sizes once, so every member's tooltip can name the same group size
    // without an O(n²) scan per mark.
    const groupSizes = new Map<string, number>();
    for (const m of this.marks) {
      if (m.groupId) groupSizes.set(m.groupId, (groupSizes.get(m.groupId) ?? 0) + 1);
    }
    // Images first: they are page content that covers and ink must sit above.
    for (const r of this.marks) {
      const span = r.spans[0];
      if (!span || !isImage(r)) continue;
      const layer = this.layerOf(span.page);
      if (layer) this.paintImage(layer, r);
    }
    for (const r of this.marks) {
      const span = r.spans[0];
      if (!span) continue;
      const layer = this.layerOf(span.page);
      if (!layer) continue;
      if (isImage(r)) continue;
      if (isInk(r)) {
        this.paintInk(layer, r);
        continue;
      }
      if (isText(r)) {
        this.paintText(layer, r);
        continue;
      }
      const { w, h } = this.surfaceSize(span.page);
      const inflated = `ihobs-region ${markKind(r)}`;
      const attached = r.owner && r.owner !== PAGE_OWNER;
      const grouped = isGrouped(this.marks, r);
      const el = document.createElement("div");
      el.className = `${inflated}${this.revealedIds.has(r.id) ? " revealed" : ""}${
        attached ? " attached" : ""
      }${this.inspect ? " inspect" : ""}`;
      el.dataset.owner = r.owner;
      el.dataset.id = r.id;
      el.style.left = `${span.x * w}px`;
      el.style.top = `${span.y * h}px`;
      el.style.width = `${span.w * w}px`;
      el.style.height = `${span.h * h}px`;
      if (isHeading(r)) el.classList.add("heading");
      if (markKind(r) === "occlusion") {
        // A group is one card held by one member, so any carded member counts.
        const carded = !!r.card || (!!r.groupId && groupMembers(this.marks, r).some((m) => m.card));
        el.style.background = carded ? (r.color ?? DEFAULT_OCCLUSION_COLOR) : UNCARDED_OCCLUSION_COLOR;
      } else {
        // Highlights expose their color as a var so each theme can compose it
        // as a translucent tint (multiply in light, screen in dark).
        el.style.setProperty("--ih-color", r.color ?? HIGHLIGHT_COLOR);
      }
      el.title = grouped
        ? `group ×${groupSizes.get(r.groupId as string) ?? 2} — click reveals the whole group · right-click for options`
        : "click to reveal · right-click for options";
      // The group cue is a child element, not a background or box-shadow: those
      // are owned by the reveal rules, and a revealed mark is exactly the state
      // where the cue has to survive. It carries no text, so it never sits on
      // the very lines the mark exists to hide and reveal.
      if (grouped) {
        const bar = document.createElement("span");
        bar.className = "ihobs-region-group";
        el.appendChild(bar);
      }
      if (this.inspect) {
        const badge = document.createElement("span");
        badge.className = "ihobs-region-owner";
        badge.textContent = this.options.ownerLabel?.(r.owner) ?? r.owner;
        el.appendChild(badge);
      }
      // A small corner dot signals an attached note without covering the mark.
      if (this.options.hasNote?.(r.id)) {
        const dot = document.createElement("span");
        dot.className = "ihobs-region-note";
        dot.title = "note or cue — click to open";
        dot.appendChild(icon("pencil", 8));
        dot.addEventListener("pointerdown", (e) => e.stopPropagation());
        dot.addEventListener("click", (e) => {
          e.stopPropagation();
          this.options.onNote?.(r.id, e.clientX, e.clientY);
        });
        dot.addEventListener("pointerenter", (e) => {
          this.options.onNoteHover?.(r.id, e.clientX, e.clientY);
        });
        dot.addEventListener("pointerleave", () => this.options.onNoteLeave?.());
        el.appendChild(dot);
      }
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
      el.addEventListener("click", (e) => {
        if (e.altKey) {
          this.options.onCardOpen?.(r.id, el.getBoundingClientRect());
        } else {
          this.reveal(r.id, !this.revealedIds.has(r.id));
        }
      });
      // A cue lives on the mark body (not a badge), so hovering the mark is what
      // previews it. `pointerover` (which bubbles, unlike pointerenter) lets us
      // ignore the corner dot: only a target that is the mark itself counts, so
      // the dot's own note hover is never clobbered by the cue.
      if (r.cue) {
        el.addEventListener("pointerover", (e) => {
          if (e.target !== el) return;
          this.options.onCueHover?.(r.id, e.clientX, e.clientY);
        });
        el.addEventListener("pointerout", (e) => {
          if (e.target !== el) return;
          if (el.contains(e.relatedTarget as Node)) return;
          this.options.onCueLeave?.();
        });
      }
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.options.onContext?.(r.id, e.clientX, e.clientY);
      });
      layer.appendChild(el);
    }
    this.paintPins();
  }

  // Pinned notes, last so they sit above the marks they annotate. A pin is
  // chrome for a spot on the page, which is why it is drawn from its own getter
  // instead of being pushed into the mark list.
  private paintPins(): void {
    for (const pin of this.options.pins?.() ?? []) {
      const layer = this.layerOf(pin.at.page);
      if (!layer) continue;
      const { w, h } = this.surfaceSize(pin.at.page);
      const el = document.createElement("div");
      const kind = pin.drawing ? "drawing" : pin.image ? "image" : "";
      el.className = kind ? `ihobs-note-pin ${kind}` : "ihobs-note-pin";
      el.dataset.id = pin.id;
      el.title = pin.drawing
        ? "pinned drawing — click to open · drag to move"
        : pin.image
          ? "pinned image — hover to preview · click to open · drag to move"
          : "pinned note — click to open · drag to move";
      el.appendChild(icon(pin.drawing ? "pen" : pin.image ? "image" : "pin", 11));
      el.style.left = `${pin.at.x * w}px`;
      el.style.top = `${pin.at.y * h}px`;
      el.addEventListener("pointerdown", (e) => this.pinPointerDown(e, pin, el, layer));
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        // A drop is a move, not an open; consume the click it leaves behind.
        if (this.pinDragged) {
          this.pinDragged = false;
          return;
        }
        this.options.onPinOpen?.(pin.id, e.clientX, e.clientY);
      });
      el.addEventListener("pointerenter", (e) =>
        this.options.onPinHover?.(pin.id, e.clientX, e.clientY)
      );
      el.addEventListener("pointerleave", () => this.options.onPinLeave?.());
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.options.onPinContext?.(pin.id, e.clientX, e.clientY);
      });
      layer.appendChild(el);
    }
  }

  // Pressing a pin starts a drag on a 4px slop, so a plain click still opens the
  // note. Listeners go on the window because the pointer routinely leaves the
  // pin — and the page — mid-drag.
  private pinPointerDown(e: PointerEvent, pin: NotePin, el: HTMLElement, layer: HTMLElement): void {
    if (e.button !== 0) return;
    // The pin owns this press, not the mark tools underneath it.
    e.stopPropagation();
    this.pinDragged = false;
    const { w, h } = this.surfaceSize(pin.at.page);
    const { x, y } = this.localPoint(layer, e.clientX, e.clientY);
    this.pinDrag = {
      id: pin.id,
      at: pin.at,
      layer,
      el,
      startX: x,
      startY: y,
      anchorX: pin.at.x * w,
      anchorY: pin.at.y * h,
      moved: false,
      live: null
    };
    window.addEventListener("pointermove", this.onPinDragMove);
    window.addEventListener("pointerup", this.onPinDragUp);
    window.addEventListener("pointercancel", this.onPinDragUp);
  }

  private pinDragMove(e: PointerEvent): void {
    const d = this.pinDrag;
    if (!d) return;
    const { x, y } = this.localPoint(d.layer, e.clientX, e.clientY);
    if (!d.moved) {
      if (Math.abs(x - d.startX) + Math.abs(y - d.startY) < Overlay.PIN_SLOP) return;
      d.moved = true;
    }
    const { w, h } = this.surfaceSize(d.at.page);
    const px = Math.min(w, Math.max(0, d.anchorX + (x - d.startX)));
    const py = Math.min(h, Math.max(0, d.anchorY + (y - d.startY)));
    d.el.style.left = `${px}px`;
    d.el.style.top = `${py}px`;
    d.live = { x: px / w, y: py / h };
  }

  private pinDragUp(): void {
    const d = this.pinDrag;
    this.clearPinDrag();
    if (!d || !d.moved || !d.live) return;
    this.pinDragged = true;
    this.options.onPinMove?.(d.id, { page: d.at.page, x: d.live.x, y: d.live.y });
  }

  private clearPinDrag(): void {
    this.pinDrag = null;
    window.removeEventListener("pointermove", this.onPinDragMove);
    window.removeEventListener("pointerup", this.onPinDragUp);
    window.removeEventListener("pointercancel", this.onPinDragUp);
  }

  // Committed ink is one SVG path per stroke, drawn above the mark divs. A wide
  // transparent hit path sits under it so thin strokes are still easy to click.
  private paintInk(layer: HTMLElement, r: Mark): void {
    const span = r.spans[0];
    if (!span || !r.path?.length) return;
    const { w, h } = this.surfaceSize(span.page);
    const svg = this.inkSvg(layer);
    const d = this.inkPathD(r.path, w, h);
    const width = Math.max(1, (r.weight ?? INK_WEIGHT) * w);

    const hit = document.createElementNS("http://www.w3.org/2000/svg", "path");
    hit.setAttribute("class", "ihobs-ink-hit");
    hit.setAttribute("d", d);
    hit.setAttribute("fill", "none");
    hit.setAttribute("stroke", "transparent");
    hit.setAttribute("stroke-width", String(Math.max(12, width + 8)));
    hit.setAttribute("stroke-linecap", "round");
    hit.setAttribute("stroke-linejoin", "round");
    hit.setAttribute("pointer-events", "stroke");

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "ihobs-ink");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", r.color ?? INK_COLOR);
    path.setAttribute("stroke-width", String(width));
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("pointer-events", "none");

    hit.addEventListener("pointerdown", (e) => e.stopPropagation());
    hit.addEventListener("click", (e) => {
      if (e.altKey) this.remove(r.id);
      else this.reveal(r.id, !this.revealedIds.has(r.id));
    });
    if (r.cue) {
      hit.addEventListener("pointerenter", (e) =>
        this.options.onCueHover?.(r.id, e.clientX, e.clientY)
      );
      hit.addEventListener("pointerleave", () => this.options.onCueLeave?.());
    }
    for (const el of [hit, path]) {
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.options.onContext?.(r.id, e.clientX, e.clientY);
      });
      svg.appendChild(el);
    }
  }

  // A committed textbox: a plain div with the body as text, sized and coloured
  // from the mark. Font size follows the page width like ink's stroke width, so
  // it scales with zoom exactly as a stroke does. The box clips overflow rather
  // than growing, so the stored span stays the truth.
  private paintText(layer: HTMLElement, r: Mark): void {
    const span = r.spans[0];
    if (!span || !r.text) return;
    const { w, h } = this.surfaceSize(span.page);
    const el = document.createElement("div");
    el.className = `ihobs-text${r.owner !== PAGE_OWNER ? " attached" : ""}${
      this.inspect ? " inspect" : ""
    }`;
    el.dataset.owner = r.owner;
    el.textContent = r.text;
    el.style.left = `${span.x * w}px`;
    el.style.top = `${span.y * h}px`;
    el.style.width = `${span.w * w}px`;
    el.style.height = `${span.h * h}px`;
    el.style.color = r.color ?? TEXT_COLOR;
    el.style.fontSize = `${Math.max(6, (r.weight ?? TEXT_WEIGHT) * w)}px`;
    el.title = r.text;
    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      this.options.onTextSelect?.(r.id);
    });
    el.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      this.options.onTextEdit?.(r.id, e.clientX, e.clientY);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.options.onContext?.(r.id, e.clientX, e.clientY);
    });
    layer.appendChild(el);
  }

  // An image placement: a clipped box containing the resolved source. The SVG
  // or file is drawn with object-fit: contain, so its aspect is preserved and
  // the stored span stays the truth. Resolution is async; the first paint shows
  // an empty box and a later repaint fills it in.
  private paintImage(layer: HTMLElement, r: Mark): void {
    const span = r.spans[0];
    const ref = r.image;
    if (!span || !ref) return;
    const { w, h } = this.surfaceSize(span.page);
    const el = document.createElement("div");
    el.className = `ihobs-image${r.owner !== PAGE_OWNER ? " attached" : ""}${
      this.inspect ? " inspect" : ""
    }`;
    el.dataset.owner = r.owner;
    el.style.left = `${span.x * w}px`;
    el.style.top = `${span.y * h}px`;
    el.style.width = `${span.w * w}px`;
    el.style.height = `${span.h * h}px`;
    el.title =
      ref.source.kind === "drawing"
        ? "drawing on page — click to select · double-click to edit · right-click for options"
        : ref.source.kind === "url"
          ? `image from ${ref.source.url} — click to select · right-click for options`
          : "image on page — click to select · right-click for options";

    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    const key = imageKey(ref.source);
    const url = this.imageUrls.get(key);
    if (url) {
      img.src = url;
      if (ref.source.kind === "url") {
        // A dead link, blocked host or non-image: show the same missing state.
        const link = ref.source.url;
        img.addEventListener("error", () => {
          el.classList.add("missing");
          el.title = `image failed to load: ${link}`;
          img.remove();
        });
      }
    } else if (url === null) {
      el.classList.add("missing");
      el.title =
        ref.source.kind === "vault"
          ? `missing image: ${ref.source.path}`
          : ref.source.kind === "url"
            ? `invalid image link: ${ref.source.url}`
            : "missing drawing";
    } else if (!this.imagePending.has(key)) {
      this.imagePending.add(key);
      const pending = this.options.imageUrl?.(ref.source);
      if (pending) {
        void pending.then((resolved) => {
          this.imageUrls.set(key, resolved);
          this.imagePending.delete(key);
          // Repaint even on failure, so the missing state is visible.
          this.paint();
        });
      }
    }
    el.appendChild(img);

    // An image can carry a note like any other mark; the corner dot opens it.
    if (this.options.hasNote?.(r.id)) {
      const dot = document.createElement("span");
      dot.className = "ihobs-region-note";
      dot.title = "note or cue — click to open";
      dot.appendChild(icon("pencil", 8));
      dot.addEventListener("pointerdown", (e) => e.stopPropagation());
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        this.options.onNote?.(r.id, e.clientX, e.clientY);
      });
      dot.addEventListener("pointerenter", (e) =>
        this.options.onNoteHover?.(r.id, e.clientX, e.clientY)
      );
      dot.addEventListener("pointerleave", () => this.options.onNoteLeave?.());
      el.appendChild(dot);
    }

    el.addEventListener("pointerdown", (e) => e.stopPropagation());
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      this.options.onImageSelect?.(r.id);
    });
    el.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      this.options.onImageOpen?.(r.id, e.clientX, e.clientY);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.options.onContext?.(r.id, e.clientX, e.clientY);
    });
    layer.appendChild(el);
  }

  destroy(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    // A drag in flight holds window listeners; drop them without committing.
    this.clearPinDrag();
    for (const layer of this.layers.values()) {
      layer.removeEventListener("pointerdown", this.onPointerDown);
      layer.removeEventListener("pointermove", this.onPointerMove);
      layer.removeEventListener("pointerup", this.onPointerUp);
      layer.removeEventListener("pointercancel", this.onPointerCancel);
      layer.removeEventListener("pointerleave", this.onPointerLeave);
      layer.removeEventListener("wheel", this.onWheel);
      layer.remove();
    }
    this.layers.clear();
  }
}
