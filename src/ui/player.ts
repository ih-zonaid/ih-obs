import {
  hexToRgba,
  INK_COLOR,
  INK_WEIGHT,
  TEXT_COLOR,
  TEXT_WEIGHT,
  isImage,
  isInk,
  isText,
  type Corners,
  type Mark,
  type Span
} from "../store/schema";
import type { PageImage } from "../adapters/types";
import type { ReviewGrade } from "../srs";
import { renderMarkdown } from "../notes/render";
import { icon, setIcon } from "./icons";

export interface PlayerItem {
  id: string;
  label: string;
  span: Span | null;
  // Crop rectangle for the card's question side. Defaults to the span when a
  // caller does not supply a derived crop (questions, frame-scoped cards).
  crop?: Span | null;
  // The frame a card crop is clipped by. The up/down context controls expand
  // the crop within it, so revealing extra lines never leaks the other column.
  bounds?: Span | null;
  // A skewed frame's quad (TL, TR, BR, BL, page-normalized). When set the crop
  // canvas is clipped to it, so the card shows exactly what the quad outlines.
  clip?: Corners | null;
  // The mark's recall cue, shown as markdown above the crop while unrevealed.
  cue?: string;
}

// What the note strip shows for the current item. Kept to the body alone: play
// mode renders the note in place rather than naming it, and the item already
// carries its own label in the head.
export interface PlayerNote {
  body: string;
  drawing?: string;
}

export interface PlayerSource {
  loadPage(page: number, scale: number): Promise<PageImage | null>;
  marksFor(boxId: string): Mark[];
  // Neighbouring marks visible in a card's crop, drawn in a neutral grey behind
  // the focused card so they stay occluded without competing with the answer.
  // Card play supplies these; question play leaves it undefined.
  contextMarks?(id: string, crop: Span): Mark[];
  // What each grade would schedule for this card, already formatted for the
  // button (e.g. "3d"). Returns null when the item is not a schedulable card,
  // which hides the grade row.
  preview?(id: string): Record<ReviewGrade, string> | null;
  // Whether an item is currently a flashcard, so the un-card control can hide
  // on question play and on the Alt+click modal before it is graded.
  isCard?(id: string): boolean;
  // Marks that reveal together with this card, dropped from the sitting when it
  // is answered so one logical answer is not asked several times in a row.
  siblingIds?(id: string): string[];
  // Session order for a set of ids, consulted when the shuffle toggle changes.
  // Priority (a card's due date) lives in the deck layer, which the player never
  // sees, so ordering is delegated back rather than guessed here. Omitted = keep
  // the caller's order.
  reorder?(ids: string[], random: boolean): string[];
  // Vault path of the open document, so a cue's [[wikilinks]] resolve relative
  // to the same place they would in a note.
  path?(): string;
  // The note attached to this item, also written from the strip under the crop.
  // Null when there is none. Read before the reveal only to reserve the strip's
  // height; its contents still wait for the reveal, because a note usually
  // restates the answer.
  note?(id: string): PlayerNote | null;
  // Thumbnail (data URL) for a note's drawing, shown in the note strip.
  drawingThumb?(drawingId: string): Promise<string | null>;
}

export interface PlayerHandlers {
  onClose(): void;
  // A grade was chosen. Queue maintenance (advancing, burying siblings) is the
  // player's job; the caller only records the review.
  onGrade?(grade: ReviewGrade, id: string): void;
  // The current card should stop being a card. The mark itself stays; the
  // caller clears `card` and its schedule row. Queue maintenance is the
  // player's job, exactly as with a grade.
  onRemoveCard?(id: string): void;
  // A note was written during play. The caller resolves the item id to a note
  // target (a mark, its reveal group, or a box) and persists it. An empty body
  // removes the note, matching the note editor's clear-to-remove.
  onSaveNote?(id: string, body: string): void;
}

// Hardest first, so the row reads as a scale. Colour is applied in CSS.
const GRADES: { grade: ReviewGrade; label: string }[] = [
  { grade: "again", label: "Again" },
  { grade: "hard", label: "Hard" },
  { grade: "good", label: "Good" },
  { grade: "easy", label: "Easy" }
];

const RENDER_SCALE = 2;
// How much page height one press of the context up/down button reveals, and the
// cap on each side so a card can never grow into the whole page.
const CONTEXT_STEP = 0.02;
const CONTEXT_MAX = 0.5;
// Neighbouring marks in the crop are painted this flat grey so they stay
// occluded but do not compete with the focused answer's own colour.
const CONTEXT_COLOR = "#9ca3af";
// How forgiving a click on a grey context occlusion is, in canvas pixels — a
// one-line occlusion is thin, so an exact hit rectangle is fiddly to tap.
const CONTEXT_HIT_SLOP = 4;

// Mirrors the coarse-pointer block in styles.css that collapses the note strip
// to one line. Kept as one string on both sides: the CSS decides the layout, and
// this only decides whether tapping a note is a no-op.
const COARSE_POINTER = "(pointer: coarse)";

export class Player {
  private readonly root: HTMLElement;
  private readonly source: PlayerSource;
  private readonly handlers: PlayerHandlers;
  private items: PlayerItem[] = [];
  private index = 0;
  private revealed = false;
  // Grey context occlusions the user has peeked at for the current card, by mark
  // id. Session-only and independent of `revealed`: a peek is a reading action,
  // not an edit, and it works whether the answer is hidden or showing.
  private contextRevealed = new Set<string>();
  private open = false;
  private renderToken = 0;
  // Extra context revealed above/below a card's base crop, as page-normalized
  // fractions. Reset on every navigation; expanded by the up/down controls.
  private padUp = 0;
  private padDown = 0;
  // True while the note strip holds a textarea. The strip is left alone by
  // repaints during an edit so the caret is never dropped mid-sentence.
  private editingNote = false;
  // Whether the note strip has been tapped open. Only meaningful under the
  // coarse-pointer rules, where the strip starts as a single line; on a pointer
  // device the class it drives matches no rule and this stays inert.
  private noteExpanded = false;
  // Detached by finishNoteEdit; non-null only while the editor is open.
  private noteViewportOff: (() => void) | null = null;
  // Every item the session started with, keyed by id. A relearn card leaves the
  // working order but has to come back with its crop, cue and span intact, so its
  // presentation payload is kept here rather than rebuilt on re-entry.
  private byId = new Map<string, PlayerItem>();
  // Cards graded onto a sub-day step (an FSRS learning step). They leave the
  // order but re-enter it once their due time arrives — lazily, on the next
  // navigation or grade, so nothing runs while the player sits idle.
  private pending: { id: string; due: number }[] = [];
  // Whether same-priority cards are shuffled for this sitting. Off by default and
  // never persisted: a fresh session always starts in deck order.
  private random = false;
  // The cropped page image without marks. Every paint starts from this so
  // hiding an occlusion truly erases it instead of drawing over the last frame.
  private baseCanvas: HTMLCanvasElement | null = null;
  // Full rasterized page for the current item, cached for the context controls.
  private fullCanvas: HTMLCanvasElement | null = null;
  private fullPage = -1;
  // CSS filter applied to the page crop at paint time (page-tone setting). Set
  // before drawing the base so the marks drawn afterwards keep their colours.
  private pageFilter = "none";
  private readonly onKey: (e: KeyboardEvent) => void;

  constructor(root: HTMLElement, source: PlayerSource, handlers: PlayerHandlers) {
    this.root = root;
    this.root.className = "player-root hidden";
    this.source = source;
    this.handlers = handlers;
    this.onKey = (e) => this.key(e);
    window.addEventListener("keydown", this.onKey);
  }

  isOpen(): boolean {
    return this.open;
  }

  // Play mode composites the page and the marks on one canvas, so the page
  // tone cannot be a CSS rule here — it is applied to the base crop at paint
  // time, leaving the marks above it at their true colours.
  setPageFilter(filter: string): void {
    this.pageFilter = filter;
    if (this.open) this.paintOverlayOnly();
  }

  start(items: PlayerItem[]): void {
    if (!items.length) return;
    this.items = items;
    this.byId = new Map(items.map((item) => [item.id, item]));
    this.pending = [];
    this.random = false;
    this.index = 0;
    this.revealed = false;
    this.editingNote = false;
    this.noteExpanded = false;
    this.resetContext();
    this.baseCanvas = null;
    this.open = true;
    this.root.classList.remove("hidden");
    this.build();
    void this.paint();
  }

  close(): void {
    this.open = false;
    this.editingNote = false;
    this.detachNoteViewport();
    this.noteExpanded = false;
    this.pending = [];
    this.byId.clear();
    this.contextRevealed.clear();
    this.baseCanvas = null;
    this.fullCanvas = null;
    this.fullPage = -1;
    this.root.classList.add("hidden");
    this.root.innerHTML = "";
    this.handlers.onClose();
  }

  private build(): void {
    this.root.innerHTML = "";

    const backdrop = document.createElement("div");
    backdrop.className = "player-backdrop";
    backdrop.addEventListener("click", () => this.close());

    const box = document.createElement("div");
    box.className = "player";
    box.addEventListener("click", (e) => e.stopPropagation());

    const head = document.createElement("div");
    head.className = "player-head";
    const title = document.createElement("span");
    title.className = "player-title";
    title.id = "player-title";
    const close = document.createElement("button");
    close.className = "tb-btn player-close";
    close.appendChild(icon("x", 16));
    close.title = "close (Esc)";
    close.setAttribute("aria-label", "close");
    close.addEventListener("click", () => this.close());

    // Session-only shuffle. Sits in the head beside close rather than in the foot,
    // which is already full on a phone; a stray tap here cannot cost an answer.
    const shuffle = document.createElement("button");
    shuffle.className = "tb-btn player-shuffle";
    shuffle.id = "player-shuffle";
    shuffle.appendChild(icon("shuffle", 15));
    shuffle.addEventListener("click", () => this.toggleRandom());

    // Copies the crop on screen to the clipboard as a PNG, so a card can be
    // pasted into a chat, note or issue. Beside shuffle rather than in the foot,
    // and for the same reason: it is a read-only action, so a stray tap cannot
    // cost an answer.
    const copy = document.createElement("button");
    copy.className = "tb-btn player-copy";
    copy.id = "player-copy";
    copy.title = "copy crop image";
    copy.setAttribute("aria-label", "copy crop image");
    copy.appendChild(icon("copy", 15));
    copy.addEventListener("click", () => void this.copyCrop());

    head.append(title, shuffle, copy, close);

    const stage = document.createElement("div");
    stage.className = "player-stage";
    const cue = document.createElement("div");
    cue.className = "player-cue md-body";
    cue.id = "player-cue";
    const canvas = document.createElement("canvas");
    canvas.className = "player-canvas";
    canvas.id = "player-canvas";
    // The crop is one canvas, so a peek at a grey context occlusion goes through
    // a hit test rather than a per-mark element.
    canvas.addEventListener("click", (e) => this.contextClick(e));
    canvas.addEventListener("pointermove", (e) => this.contextHover(e));
    // The note strip is its own row between the stage and the nav row, not part
    // of the scrolling stage: its reserved height is what keeps the crop still
    // when the answer is revealed.
    const note = document.createElement("div");
    note.className = "player-note";
    note.id = "player-note";
    note.hidden = true;
    stage.append(cue, canvas);

    const foot = document.createElement("div");
    foot.className = "player-foot";
    const prev = document.createElement("button");
    prev.className = "tb-btn player-nav";
    prev.appendChild(icon("chevron-left", 16));
    prev.title = "previous (←)";
    prev.setAttribute("aria-label", "previous");
    prev.addEventListener("click", () => this.step(-1));

    const up = document.createElement("button");
    up.className = "tb-btn player-context";
    up.id = "player-context-up";
    up.title = "reveal line above (↑)";
    up.setAttribute("aria-label", "reveal context above");
    up.appendChild(icon("arrow-up", 15));
    up.addEventListener("click", () => this.growContext("up"));

    const reveal = document.createElement("button");
    reveal.className = "tb-btn player-reveal";
    reveal.id = "player-reveal";
    reveal.title = "show/hide answer (space)";
    reveal.appendChild(icon("eye", 15));
    const revealLabel = document.createElement("span");
    revealLabel.id = "player-reveal-label";
    revealLabel.textContent = "show answer";
    reveal.appendChild(revealLabel);
    reveal.addEventListener("click", () => this.toggleReveal());

    const down = document.createElement("button");
    down.className = "tb-btn player-context";
    down.id = "player-context-down";
    down.title = "reveal line below (↓)";
    down.setAttribute("aria-label", "reveal context below");
    down.appendChild(icon("arrow-down", 15));
    down.addEventListener("click", () => this.growContext("down"));

    const next = document.createElement("button");
    next.className = "tb-btn player-nav";
    next.appendChild(icon("chevron-right", 16));
    next.title = "next (→)";
    next.setAttribute("aria-label", "next");
    next.addEventListener("click", () => this.step(1));

    // Un-card the item on screen. It sits after next, separated from it, because
    // removing also advances the sitting but must never be hit by a stray tap on
    // the most-used control. Hidden unless the item is a card (see syncUncard).
    const uncard = document.createElement("button");
    uncard.className = "tb-btn player-uncard";
    uncard.id = "player-uncard";
    uncard.hidden = true;
    uncard.appendChild(icon("card-minus", 15));
    uncard.title = "remove card — keeps the mark";
    uncard.setAttribute("aria-label", "remove card");
    uncard.addEventListener("click", () => this.removeCurrent());

    foot.append(prev, up, reveal, down, next, uncard);

    // Grade buttons live under the nav row. They are built before the reveal and
    // hidden (see syncGrades), so the row's height never appears mid-session; a
    // question is still never graded sight-unseen because the hidden controls
    // are unfocusable and unreachable.
    const grades = document.createElement("div");
    grades.className = "player-grades";
    grades.id = "player-grades";

    box.append(head, stage, note, foot, grades);
    this.root.append(backdrop, box);
    this.syncShuffleButton();
  }

  // The un-card control is per-item, so it is synced on every paint rather than
  // built once: question play and an uncarded Alt+click modal show nothing.
  private syncUncard(): void {
    const button = this.root.querySelector<HTMLElement>("#player-uncard");
    if (!button) return;
    const item = this.current();
    button.hidden = !item || !(this.source.isCard?.(item.id) ?? false);
  }

  // Removes the current card without grading it: the mark stays, only `card`
  // and its schedule row go. The sitting advances exactly like a graded card.
  private removeCurrent(): void {
    const item = this.current();
    if (!item) return;
    if (!(this.source.isCard?.(item.id) ?? false)) return;
    this.handlers.onRemoveCard?.(item.id);

    const remaining = this.items.filter((card) => card.id !== item.id);
    const at = Math.min(this.index, remaining.length);
    this.items = remaining;
    this.promote(at);

    if (this.items.length === 0) {
      this.close();
      return;
    }
    this.index = Math.min(this.index, this.items.length - 1);
    this.revealed = false;
    this.editingNote = false;
    this.noteExpanded = false;
    this.resetContext();
    void this.paint();
  }

  private grade(g: ReviewGrade): void {
    const item = this.current();
    if (!item) return;
    this.handlers.onGrade?.(g, item.id);

    // Siblings of the answered card leave with it: a reveal group is one logical
    // answer, so asking the rest in the same sitting is asking it again.
    const gone = new Set<string>([item.id, ...(this.source.siblingIds?.(item.id) ?? [])]);
    const remaining = this.items.filter((card) => !gone.has(card.id));
    // A relearn card whose step has elapsed takes the answered card's place, so
    // it is seen next instead of the sitting moving on without it.
    const at = Math.min(this.index, remaining.length);
    this.items = remaining;
    this.promote(at);

    if (this.items.length === 0) {
      this.close();
      return;
    }
    // The answered card is gone, so whatever now sits at its index is next.
    this.index = Math.min(this.index, this.items.length - 1);
    this.revealed = false;
    this.editingNote = false;
    this.noteExpanded = false;
    this.resetContext();
    void this.paint();
  }

  private step(delta: number): void {
    // Bring in any relearn card whose step has elapsed, just after the current
    // one, so a forward step lands on it; a backward step simply leaves it behind.
    this.promote(this.index + 1);
    const next = this.index + delta;
    if (next < 0 || next >= this.items.length) return;
    this.index = next;
    // Navigating always hides the answer again, so each question starts covered.
    this.revealed = false;
    this.editingNote = false;
    this.noteExpanded = false;
    this.resetContext();
    void this.paint();
  }

  // Flips shuffle for the sitting. Only the cards still ahead are re-ordered; the
  // one on screen stays put, so toggling never moves the card from under the user.
  private toggleRandom(): void {
    this.random = !this.random;
    this.reorderAhead();
    this.syncShuffleButton();
    void this.paint();
  }

  private reorderAhead(): void {
    const reorder = this.source.reorder;
    if (!reorder) return;
    const ahead = this.items.slice(this.index + 1);
    if (ahead.length < 2) return;
    const order = reorder(ahead.map((item) => item.id), this.random);
    const rebuilt = order
      .map((id) => this.byId.get(id))
      .filter((item): item is PlayerItem => !!item);
    // Ordering is the deck layer's call; if it changed the set unexpectedly, keep
    // the current order rather than risk dropping a card.
    if (rebuilt.length !== ahead.length) return;
    this.items = [...this.items.slice(0, this.index + 1), ...rebuilt];
  }

  private syncShuffleButton(): void {
    const button = this.root.querySelector<HTMLElement>("#player-shuffle");
    if (!button) return;
    button.classList.toggle("on", this.random);
    button.title = this.random ? "shuffle: on (r)" : "shuffle: off (r)";
    button.setAttribute("aria-label", this.random ? "shuffle on" : "shuffle off");
    button.setAttribute("aria-pressed", String(this.random));
  }

  // Copies the crop to the clipboard as a PNG. The page raster arrives as an
  // ImageData rather than a cross-origin <img>, so the canvas is not tainted and
  // toBlob() succeeds; RENDER_SCALE makes the paste crisp.
  //
  // Composites to a throwaway canvas rather than exporting the one on screen:
  // the export drops the occlusions (mode `plain`), because a still image cannot
  // be revealed on click — a cover pasted into a chat would just be an opaque box
  // with the answer hidden behind it. Highlights and ink are kept: neither hides
  // text, and both are part of what was marked.
  private async copyCrop(): Promise<void> {
    const live = this.root.querySelector<HTMLCanvasElement>("#player-canvas");
    const item = this.current();
    // A card with no span is a 1x1 placeholder; there is nothing to copy.
    if (!live || !item || !item.span || live.width <= 1 || live.height <= 1) return;
    const span = this.effectiveCrop(item) ?? item.span;
    const canvas = document.createElement("canvas");
    canvas.width = live.width;
    canvas.height = live.height;
    if (!this.paintMarks(canvas, item, span, "plain")) return;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) return;
    // ClipboardItem is the only image path; Firefox lacks it, so fall back to a
    // download rather than losing the capture entirely.
    const copied = await this.writeImageToClipboard(blob);
    if (!copied) this.downloadBlob(blob);
    this.flashCopyButton();
  }

  private async writeImageToClipboard(blob: Blob): Promise<boolean> {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    } catch {
      return false;
    }
  }

  private downloadBlob(blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `card-${this.index + 1}.png`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Confirms the copy with a tick rather than a toast; the player has no toast
  // surface and the button is where the eye already is.
  private flashCopyButton(): void {
    const button = this.root.querySelector<HTMLElement>("#player-copy");
    if (!button) return;
    setIcon(button, "check", 15);
    window.setTimeout(() => {
      const el = this.root.querySelector<HTMLElement>("#player-copy");
      if (el) setIcon(el, "copy", 15);
    }, 900);
  }

  /**
   * Hands a graded card back for the sitting. The caller calls this once the
   * schedule is written: a card left on a sub-day step (an FSRS learning step) is
   * not finished, so it is held until its due time and then shown again. Longer
   * intervals are progress and stay out until a later session finds them due.
   */
  enqueueRelearn(id: string, due: number): void {
    if (!this.open || !this.byId.has(id)) return;
    if (this.items.some((item) => item.id === id)) return;
    if (this.pending.some((entry) => entry.id === id)) return;
    this.pending.push({ id, due });
  }

  // Moves relearn cards whose step has elapsed back into the order at `at`.
  private promote(at: number): void {
    if (!this.pending.length) return;
    const now = Date.now();
    const ready = this.pending.filter((entry) => entry.due <= now);
    if (!ready.length) return;
    this.pending = this.pending.filter((entry) => entry.due > now);
    ready.sort((a, b) => a.due - b.due);
    const cards = ready
      .map((entry) => this.byId.get(entry.id))
      .filter((item): item is PlayerItem => !!item);
    if (!cards.length) return;
    this.items.splice(Math.min(at, this.items.length), 0, ...cards);
  }

  private resetContext(): void {
    this.padUp = 0;
    this.padDown = 0;
    this.contextRevealed.clear();
  }

  private toggleReveal(): void {
    this.revealed = !this.revealed;
    // The scroll offset is part of "same place": a tall crop must not jump
    // because a repaint reset the stage's scroll.
    const stage = this.root.querySelector<HTMLElement>(".player-stage");
    const scroll = stage?.scrollTop ?? 0;
    this.paintOverlayOnly();
    if (stage) stage.scrollTop = scroll;
  }

  // Grows the crop on one side by one step, clamped by the card's frame (when it
  // has one) so context reveal can never spill into the neighbouring column.
  private growContext(side: "up" | "down"): void {
    const item = this.current();
    if (!item) return;
    const base = item.crop ?? item.span;
    if (!base) return;
    const bounds = item.bounds ?? null;
    if (side === "up") {
      const limit = bounds ? base.y - bounds.y : base.y;
      this.padUp = Math.min(CONTEXT_MAX, this.padUp + CONTEXT_STEP, Math.max(0, limit));
    } else {
      const limit = bounds ? bounds.y + bounds.h - (base.y + base.h) : 1 - (base.y + base.h);
      this.padDown = Math.min(CONTEXT_MAX, this.padDown + CONTEXT_STEP, Math.max(0, limit));
    }
    void this.paint();
  }

  // The crop actually shown: the card's base crop expanded by the context pads,
  // clipped to the page and (when the card has one) to its frame.
  private effectiveCrop(item: PlayerItem): Span | null {
    const base = item.crop ?? item.span;
    if (!base) return null;
    if (!this.padUp && !this.padDown) return base;
    const bounds = item.bounds;
    const minY = bounds ? bounds.y : 0;
    const maxY = bounds ? bounds.y + bounds.h : 1;
    const y0 = Math.max(minY, base.y - this.padUp);
    const y1 = Math.min(maxY, base.y + base.h + this.padDown);
    return { ...base, y: y0, h: y1 - y0 };
  }

  private key(e: KeyboardEvent): void {
    if (!this.open) return;
    // Never act on a key that belongs to a text field. The note textarea stops
    // propagation itself; this is the backstop that keeps a stray focus from
    // revealing, navigating or grading out from under the caret.
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      this.close();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      this.step(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      this.step(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.growContext("up");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      this.growContext("down");
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      this.toggleReveal();
    } else if (this.revealed && (e.key === "1" || e.key === "2" || e.key === "3" || e.key === "4")) {
      // Digits grade once the answer is showing, matching the button order.
      const grade = (["again", "hard", "good", "easy"] as ReviewGrade[])[Number(e.key) - 1];
      e.preventDefault();
      this.grade(grade);
    } else if ((e.key === "n" || e.key === "N") && this.revealed && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Note, like grading, is a revealed-answer action.
      e.preventDefault();
      this.startNoteEdit();
    } else if ((e.key === "r" || e.key === "R") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // Shuffle is a session setting, so it works whether or not the answer shows.
      e.preventDefault();
      this.toggleRandom();
    }
  }

  private current(): PlayerItem | undefined {
    return this.items[this.index];
  }

  private syncRevealButton(): void {
    const reveal = this.root.querySelector<HTMLElement>("#player-reveal");
    if (reveal) {
      reveal.classList.toggle("on", this.revealed);
      // Swap the glyph and the label together; the button (and its handler)
      // persists, only its contents are rebuilt.
      reveal.textContent = "";
      reveal.appendChild(icon(this.revealed ? "eye-off" : "eye", 15));
      const label = document.createElement("span");
      label.id = "player-reveal-label";
      label.textContent = this.revealed ? "hide answer" : "show answer";
      reveal.appendChild(label);
    }
  }

  private paintOverlayOnly(): void {
    this.syncRevealButton();
    this.syncGrades();
    this.syncNote();
    this.drawMarks();
  }

  // Builds the grade row for the current card. Rebuilt each paint so previews
  // always reflect the card under the cursor and the workload the caller built
  // the session with.
  //
  // The row is built even while the answer is covered and merely made invisible:
  // adding it on reveal would shrink the stage, and because the stage centers
  // its content, the crop would jump. Grading sight-unseen stays impossible
  // because `visibility: hidden` also removes the buttons from focus.
  private syncGrades(): void {
    const host = this.root.querySelector<HTMLElement>("#player-grades");
    if (!host) return;
    host.innerHTML = "";

    const item = this.current();
    const previews = item ? this.source.preview?.(item.id) ?? null : null;
    host.hidden = !previews;
    host.classList.toggle("revealed", this.revealed);
    host.setAttribute("aria-hidden", String(!this.revealed));
    if (!previews) return;

    for (const { grade, label } of GRADES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `player-grade grade-${grade}`;
      const name = document.createElement("span");
      name.className = "player-grade-label";
      name.textContent = label;
      const span = document.createElement("span");
      span.className = "player-grade-interval";
      span.textContent = previews[grade];
      b.append(name, span);
      b.addEventListener("click", () => this.grade(grade));
      host.appendChild(b);
    }
  }

  // The note strip under the crop. Gated on reveal like the grade row: a note
  // usually restates the answer, so offering it while the card is still covered
  // would give the card away. Writes are gated with it, which also keeps the
  // recall loop to one affordance at a time.
  private syncNote(): void {
    const host = this.root.querySelector<HTMLElement>("#player-note");
    if (!host) return;
    // An open editor owns the strip; rebuilding it here would drop the caret.
    if (this.editingNote) return;

    const item = this.current();
    // Read the note before the reveal too: the strip's height is part of the
    // layout from the start, so showing the answer cannot move the crop. Only
    // the contents wait for the reveal — a note usually restates the answer.
    const note = item ? this.source.note?.(item.id) : null;
    const body = note?.body.trim() ?? "";
    host.innerHTML = "";
    host.hidden = !item;
    host.classList.remove("editing");
    host.classList.toggle("has-note", !!body || !!note?.drawing);
    host.classList.toggle("expanded", this.noteExpanded);
    if (!item || !this.revealed) return;

    if (body) {
      // The same note twice: rendered markdown for the expanded strip, and a
      // flattened plain-text line for the collapsed one. A CSS ellipsis needs a
      // single text node to work on, and markdown arrives as block elements, so
      // the collapsed line cannot just be the rendered body clipped.
      const preview = document.createElement("div");
      preview.className = "player-note-preview";
      preview.textContent = body.replace(/\s+/g, " ");
      preview.addEventListener("click", () => this.toggleNoteExpanded());

      const md = document.createElement("div");
      md.className = "player-note-body md-body";
      md.innerHTML = renderMarkdown(body, this.source.path?.() ?? "");
      md.addEventListener("click", () => this.toggleNoteExpanded());
      host.append(preview, md);
    }

    if (note?.drawing && this.source.drawingThumb) {
      const img = document.createElement("img");
      img.className = "player-note-drawing";
      img.alt = "drawing";
      void this.source.drawingThumb(note.drawing).then((url) => {
        if (url) img.src = url;
        else img.remove();
      });
      host.appendChild(img);
    }

    // One button covers both cases; only the glyph and wording change, so the
    // strip never claims a card has no note when it has one.
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "player-note-edit tb-btn";
    edit.appendChild(icon(body ? "pencil" : "plus", 12));
    const label = document.createElement("span");
    label.textContent = body ? "note" : "add note";
    edit.appendChild(label);
    edit.title = body ? "edit note (n)" : "add note (n)";
    edit.addEventListener("click", () => this.startNoteEdit());
    host.appendChild(edit);
  }

  // On a touch screen the strip starts as one line; tapping it opens the whole
  // note. Under a pointer device the CSS shows the body regardless, so this is
  // guarded rather than merely inert — a click on a note should not look like it
  // did something when nothing can change.
  private toggleNoteExpanded(): void {
    if (!window.matchMedia(COARSE_POINTER).matches) return;
    this.noteExpanded = !this.noteExpanded;
    this.syncNote();
  }

  // Swaps the strip for a textarea in place rather than opening the floating
  // note editor, so the answer being written about stays visible. Blur or
  // ⌘/Ctrl+Enter commits, Escape cancels.
  private startNoteEdit(): void {
    const host = this.root.querySelector<HTMLElement>("#player-note");
    const item = this.current();
    if (!host || !item || !this.revealed || this.editingNote) return;

    const initial = this.source.note?.(item.id)?.body ?? "";
    this.editingNote = true;
    host.hidden = false;
    host.classList.add("editing");
    host.innerHTML = "";

    const input = document.createElement("textarea");
    input.id = "player-note-input";
    input.className = "player-note-input md-body";
    input.value = initial;
    input.placeholder = "note…  **bold**, *italic*, `code`, - list, [[link]]";
    input.spellcheck = false;
    input.rows = 3;
    // The player owns Space, the arrows, 1–4 and Escape at the window, so every
    // key typed here is stopped before it can navigate, reveal or grade the card
    // out from under the caret — a space hiding the answer would take this very
    // strip down with it.
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        this.finishNoteEdit(false);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        this.finishNoteEdit(true);
      }
    });
    // Clicking anything else — a nav button, the grade row — commits rather than
    // discards, so a note is never lost by clicking away, which is the reflex
    // action while reviewing.
    input.addEventListener("blur", () => this.finishNoteEdit(true));
    host.appendChild(input);
    // The soft keyboard is the one thing here a viewport unit cannot see: iOS
    // does not shrink dvh for it, only visualViewport, so the player box stays
    // its full height while the bottom of the screen is covered — and the strip
    // being typed into is at the bottom. Nudge it back into the visible area
    // whenever the visual viewport changes.
    const viewport = window.visualViewport;
    if (viewport) {
      const reveal = (): void => input.scrollIntoView({ block: "nearest" });
      viewport.addEventListener("resize", reveal);
      viewport.addEventListener("scroll", reveal);
      this.noteViewportOff = () => {
        viewport.removeEventListener("resize", reveal);
        viewport.removeEventListener("scroll", reveal);
      };
    }
    requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  private finishNoteEdit(commit: boolean): void {
    if (!this.editingNote) return;
    const input = this.root.querySelector<HTMLTextAreaElement>("#player-note-input");
    const item = this.current();
    this.editingNote = false;
    this.detachNoteViewport();
    // Back to the resting state after an edit: the collapsed strip is the one
    // that leaves the crop its room, and expanding it is one tap away.
    this.noteExpanded = false;
    if (item) {
      const text = (input?.value ?? "").trim();
      // Save only on a real change, so opening and dismissing the editor is not
      // itself a write. An empty body removes the note, matching the note editor.
      if (commit && text !== (this.source.note?.(item.id)?.body.trim() ?? "")) {
        this.handlers.onSaveNote?.(item.id, text);
      }
    }
    this.syncNote();
  }

  // The visual-viewport listeners live only as long as the textarea. Closing the
  // player tears the textarea out of the DOM without a blur reaching
  // finishNoteEdit, so the teardown is reachable from there too.
  private detachNoteViewport(): void {
    this.noteViewportOff?.();
    this.noteViewportOff = null;
  }

  private async paint(): Promise<void> {
    const item = this.current();
    const canvas = this.root.querySelector<HTMLCanvasElement>("#player-canvas");
    const title = this.root.querySelector<HTMLElement>("#player-title");
    if (!canvas) return;
    if (title) title.textContent = `${item?.label || "question"} · ${this.index + 1}/${this.items.length}`;
    // The cue (mark's question side) sits above the crop. Rebuilt each paint so
    // a card without one collapses the element instead of leaving a gap.
    const cueEl = this.root.querySelector<HTMLElement>("#player-cue");
    if (cueEl) {
      const cue = item?.cue?.trim();
      cueEl.hidden = !cue;
      cueEl.innerHTML = cue ? renderMarkdown(cue, this.source.path?.() ?? "") : "";
    }
    // Update the controls now; marks are drawn after the fresh crop lands so we
    // never paint the new question's marks over the previous question's image.
    this.syncRevealButton();
    this.syncUncard();
    this.syncGrades();
    this.syncNote();
    if (!item) {
      return;
    }
    if (!item.span) {
      canvas.width = 1;
      canvas.height = 1;
      return;
    }

    const span = this.effectiveCrop(item) ?? item.span;
    const token = ++this.renderToken;
    this.baseCanvas = null;
    const full = await this.fullPageCanvas(span.page);
    if (token !== this.renderToken || !this.open) return;
    if (!full) {
      canvas.width = 1;
      canvas.height = 1;
      return;
    }

    const sx = Math.round(span.x * full.width);
    const sy = Math.round(span.y * full.height);
    const sw = Math.max(1, Math.round(span.w * full.width));
    const sh = Math.max(1, Math.round(span.h * full.height));

    const base = document.createElement("canvas");
    base.width = sw;
    base.height = sh;
    base.getContext("2d")?.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
    this.baseCanvas = base;

    canvas.width = sw;
    canvas.height = sh;
    this.drawMarks();
  }

  // The full rasterized page, cached so the up/down context controls only
  // re-slice instead of re-rasterizing on every press.
  private async fullPageCanvas(page: number): Promise<HTMLCanvasElement | null> {
    if (this.fullCanvas && this.fullPage === page) return this.fullCanvas;
    const image = await this.source.loadPage(page, RENDER_SCALE);
    if (!image) return null;
    const full = document.createElement("canvas");
    full.width = image.width;
    full.height = image.height;
    full.getContext("2d")?.putImageData(image.image, 0, 0);
    this.fullCanvas = full;
    this.fullPage = page;
    return full;
  }

  // Paints a mark's span into the crop's canvas space.
  private markRect(span: Span, s: Span, canvas: HTMLCanvasElement): [number, number, number, number] {
    return [
      ((s.x - span.x) / span.w) * canvas.width,
      ((s.y - span.y) / span.h) * canvas.height,
      (s.w / span.w) * canvas.width,
      (s.h / span.h) * canvas.height
    ];
  }

  private drawMarks(): void {
    const item = this.current();
    const canvas = this.root.querySelector<HTMLCanvasElement>("#player-canvas");
    if (!item || !item.span || !canvas) return;
    const span = this.effectiveCrop(item) ?? item.span;
    this.paintMarks(canvas, item, span, this.revealed ? "revealed" : "covered");
  }

  // Which grey context occlusion is under a pointer, if any. The crop is one
  // canvas, so a peek needs a hit test; the smallest match wins on overlap and a
  // small slop keeps a thin one-line occlusion easy to tap.
  private contextMarkAt(clientX: number, clientY: number): string | null {
    const item = this.current();
    const canvas = this.root.querySelector<HTMLCanvasElement>("#player-canvas");
    if (!item || !item.span || !canvas || !canvas.width || !canvas.height) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const span = this.effectiveCrop(item) ?? item.span;
    // Map client pixels through the crop, accounting for any CSS downscale of
    // the canvas (`.player-canvas` only shrinks it).
    const cx = (clientX - rect.left) * (canvas.width / rect.width);
    const cy = (clientY - rect.top) * (canvas.height / rect.height);
    const px = span.x + (cx / canvas.width) * span.w;
    const py = span.y + (cy / canvas.height) * span.h;
    const slopX = (CONTEXT_HIT_SLOP / canvas.width) * span.w;
    const slopY = (CONTEXT_HIT_SLOP / canvas.height) * span.h;
    let best: { id: string; area: number } | null = null;
    for (const m of this.source.contextMarks?.(item.id, span) ?? []) {
      const s = m.spans[0];
      if (!s || s.page !== span.page) continue;
      if (px < s.x - slopX || px > s.x + s.w + slopX) continue;
      if (py < s.y - slopY || py > s.y + s.h + slopY) continue;
      const area = s.w * s.h;
      if (!best || area <= best.area) best = { id: m.id, area };
    }
    return best?.id ?? null;
  }

  // A click peeks at one grey occlusion, or re-covers it. Session-only state,
  // cleared on navigation, and independent of the focused card's reveal — so it
  // works whether the answer is hidden or showing.
  private contextClick(e: MouseEvent): void {
    const id = this.contextMarkAt(e.clientX, e.clientY);
    if (!id) return;
    if (this.contextRevealed.has(id)) this.contextRevealed.delete(id);
    else this.contextRevealed.add(id);
    this.drawMarks();
  }

  private contextHover(e: PointerEvent): void {
    const canvas = e.currentTarget as HTMLCanvasElement;
    canvas.style.cursor = this.contextMarkAt(e.clientX, e.clientY) ? "pointer" : "";
  }

  // How the occlusions are treated when a crop is composited.
  //  - `covered`  : solid fills, the question side (on-screen, unrevealed)
  //  - `revealed` : dashed skeleton, so the answer's spot stays visible
  //  - `plain`    : no occlusion at all. Used for the clipboard export: an image
  //                 cannot be revealed on click the way the screen can, so a
  //                 cover there would just hide the answer behind an opaque box.
  private paintMarks(
    canvas: HTMLCanvasElement,
    item: PlayerItem,
    span: Span,
    mode: "covered" | "revealed" | "plain"
  ): boolean {
    const base = this.baseCanvas;
    const ctx = canvas.getContext("2d");
    if (!ctx || !base) return false;

    // Start from the clean crop so toggling reveal can erase occlusions. The
    // page tone filter is scoped to this drawImage and reset before the marks,
    // so occlusions/highlights are never tinted.
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // A skewed frame clips the crop to its quad; the canvas outside stays
    // transparent. Applied to the page and the marks alike, since the marks lie
    // within the column the quad outlines.
    if (item.clip) {
      ctx.save();
      this.traceClip(ctx, item.clip, span, canvas);
      ctx.clip();
    }
    ctx.filter = this.pageFilter;
    ctx.drawImage(base, 0, 0);
    ctx.filter = "none";

    // Neighbouring marks that share the crop are drawn first, flat grey, so the
    // page reads as context without a second answer competing for attention.
    // They are not this card's answer, so they stay covered unless the user
    // peeks at one (a click, `contextRevealed`). The export skips them with
    // everything else — they are other cards' covers, and a cover in a still
    // image only ever hides text.
    if (mode !== "plain") {
      for (const m of this.source.contextMarks?.(item.id, span) ?? []) {
        const s = m.spans[0];
        if (!s || s.page !== span.page) continue;
        const [mx, my, mw, mh] = this.markRect(span, s, canvas);
        if (this.contextRevealed.has(m.id)) {
          // Peeked: drop the cover so the page text shows, leaving a faint dashed
          // outline where the occlusion sits.
          const lw = 1.5;
          ctx.save();
          ctx.strokeStyle = "rgba(156, 163, 175, 0.9)";
          ctx.lineWidth = lw;
          ctx.setLineDash([4, 4]);
          ctx.strokeRect(mx + lw / 2, my + lw / 2, Math.max(1, mw - lw), Math.max(1, mh - lw));
          ctx.restore();
        } else {
          ctx.fillStyle = CONTEXT_COLOR;
          ctx.fillRect(mx, my, mw, mh);
        }
      }
    }

    // In play mode the player drives reveal, ignoring per-mark revealed state.
    const marks = this.source.marksFor(item.id).filter((m) => m.spans[0]?.page === span.page);
    for (const m of marks) {
      const s = m.spans[0];
      if (!s) continue;
      const [mx, my, mw, mh] = this.markRect(span, s, canvas);
      if (isInk(m)) {
        // Ink is page-normalized; map each point through the same crop transform
        // as the bounding box, so handwriting lands where it does on the page.
        const pts = m.path ?? [];
        if (pts.length < 2) continue;
        ctx.save();
        ctx.strokeStyle = m.color ?? INK_COLOR;
        ctx.lineWidth = Math.max(1, ((m.weight ?? INK_WEIGHT) / span.w) * canvas.width);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const px = ((pts[i].x - span.x) / span.w) * canvas.width;
          const py = ((pts[i].y - span.y) / span.h) * canvas.height;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      } else if (isText(m)) {
        // A textbox is always visible (it hides nothing), and its font size is
        // page-width normalized like an ink stroke, so it maps through the same
        // crop transform. Lines are wrapped by hand: measureText is the only
        // wrap the canvas gives us, and the box must clip rather than grow.
        const size = Math.max(1, ((m.weight ?? TEXT_WEIGHT) / span.w) * canvas.width);
        ctx.save();
        ctx.beginPath();
        ctx.rect(mx, my, mw, mh);
        ctx.clip();
        ctx.fillStyle = m.color ?? TEXT_COLOR;
        ctx.font = `${size}px sans-serif`;
        ctx.textBaseline = "top";
        const lineH = size * 1.25;
        let ly = my;
        for (const para of (m.text ?? "").split("\n")) {
          let line = "";
          for (const word of para.split(/\s+/).filter(Boolean)) {
            const next = line ? `${line} ${word}` : word;
            if (line && ctx.measureText(next).width > mw) {
              if (ly + lineH > my + mh) break;
              ctx.fillText(line, mx, ly);
              ly += lineH;
              line = word;
            } else {
              line = next;
            }
          }
          if (ly + lineH > my + mh) break;
          ctx.fillText(line, mx, ly);
          ly += lineH;
        }
        ctx.restore();
      } else if (isImage(m)) {
        // Image placements are page content, not covers. Play mode does not
        // rasterize them yet, so skip rather than paint an occlusion block.
      } else if (m.tags.includes("highlight")) {
        ctx.fillStyle = hexToRgba(m.color ?? "#f5c518", 0.3);
        ctx.fillRect(mx, my, mw, mh);
      } else if (mode === "revealed") {
        // A revealed occlusion leaves a dashed skeleton rather than vanishing,
        // matching the document overlay so the answer's spot stays visible.
        const lw = 1.5;
        ctx.save();
        ctx.strokeStyle = "rgba(122, 162, 247, 0.9)";
        ctx.lineWidth = lw;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(mx + lw / 2, my + lw / 2, Math.max(1, mw - lw), Math.max(1, mh - lw));
        ctx.restore();
      } else if (mode === "covered") {
        // Occlusions cover the answer and clear once revealed.
        ctx.fillStyle = m.color || "#1f2430";
        ctx.fillRect(mx, my, mw, mh);
      }
      // `plain`: the occlusion is simply not drawn, so the page shows through.
    }
    if (item.clip) ctx.restore();
    return true;
  }

  // Traces a frame quad as a crop-canvas path, mapped from page space through the
  // same transform a mark's rect uses, so the clip lines up with the marks.
  private traceClip(
    ctx: CanvasRenderingContext2D,
    corners: Corners,
    span: Span,
    canvas: HTMLCanvasElement
  ): void {
    ctx.beginPath();
    corners.forEach((c, i) => {
      const px = ((c.x - span.x) / span.w) * canvas.width;
      const py = ((c.y - span.y) / span.h) * canvas.height;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
  }

  destroy(): void {
    window.removeEventListener("keydown", this.onKey);
    this.detachNoteViewport();
    this.root.innerHTML = "";
  }
}
