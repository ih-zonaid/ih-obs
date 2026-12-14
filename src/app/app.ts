import { pickAdapter, type DocView, type PageImage } from "../adapters";
import {
  clearLegacyRoot,
  deleteVault,
  getCurrentVaultId,
  getLegacyRoot,
  listVaults,
  newId,
  pickDirectory,
  pickFile,
  pickFolderFor,
  putVault,
  queryPermission,
  requestReadWrite,
  setCurrentVaultId,
  type VaultRecord
} from "../host/idb";
import { Overlay, type NotePin, type OverlayMode } from "../overlay/overlay";
import { readLegacyReview } from "../store/review";
import { resolveIdentity, sourceOf } from "../learner/identity";
import { AccountController } from "../sync/account";
import { openSignIn } from "../ui/signIn";
import { LearnerStore } from "../learner/store";
import { MirrorWriter, moveBesideMirrors, readMirror, type MirrorTarget } from "../learner/mirror";
import { fileExists } from "../vault/fs";
import type { ReviewRow } from "../srs/row";
import { SidecarStore } from "../store/sidecar";
import { migrateDataDir } from "../store/dataDir";
import { installWebMcp } from "../webmcp";
import { DrawingStore } from "../store/drawings";
import { closeDrawingEditor, isDrawingEditorOpen, openDrawingEditor } from "../ui/drawingEditor";
import {
  loadPageMode,
  loadTheme,
  nextPageMode,
  PAGE_FILTERS,
  PrefsStore,
  savePageMode,
  saveTheme,
  type LeftTab,
  type LineDefault,
  type PageMode,
  type RailTab
} from "../store/prefs";
import { kvGet, kvRemove, kvSet } from "../store/kv";
import {
  anchorOf,
  anchorPage,
  applyQuad,
  assignOwners,
  buildOutlineTree,
  compareReading,
  readingOrder,
  type ReadingPos,
  cardCrop,
  COLUMNS_BOOK,
  pageColumnKey,
  resolveColumns,
  type ColumnMap,
  DEFAULT_OCCLUSION_COLOR,
  DEFAULT_RULES,
  HIGHLIGHT_COLOR,
  INK_COLOR,
  TEXT_COLOR,
  TEXT_WEIGHT,
  containsMark,
  containsSpan,
  frames,
  groupMembers,
  imageKey,
  normalizeImageUrl,
  intersect,
  isAnchor,
  isBox,
  isCard,
  isContainer,
  isFrame,
  isHeading,
  isHighlight,
  isOcclusion,
  isGrouped,
  isImage,
  isInk,
  isText,
  isMark,
  markKind,
  moveQuadEdge,
  newMarkId,
  newBoxId,
  newNoteId,
  MARK_PALETTE,
  PAGE_OWNER,
  parseLabel,
  quadCorners,
  roleOf,
  setQuadCorner,
  smallestContainingSpan,
  TAGS,
  translateQuad,
  uniqueGroupCards,
  type Box,
  type BoxTag,
  type Card,
  type CornerIndex,
  type Corners,
  type Edge,
  type Entity,
  type ImageRef,
  type ImageSource,
  type Mark,
  type Note,
  type NoteAnchor,
  type NoteTargetKind,
  type OutlineNode,
  type Point,
  type MarkKind,
  type Span
} from "../store/schema";
import { detectInSpan } from "../segment/detect";
import { toBitmap } from "../segment/layout";
import { captureSelection, type CapturedSelection } from "../selection/textSelection";
import { extOf, isImage as isVaultImage, isPdf, listTree } from "../vault/tree";
import { splitPath, type FsNode } from "../vault/types";
import { openContextMenu, type ContextMenuEntry } from "../ui/contextMenu";
import { Explorer } from "../ui/explorer";
import { Home } from "../ui/home";
import { icon } from "../ui/icons";
import { Outline, looseDeckId, looseNodeId } from "../ui/outline";
import { openRatingPopover, isRatingPopoverOpen } from "../ui/ratingPopover";
import { NotesPanel, type NoteRow } from "../ui/notesPanel";
import { hideNotePreview, isNoteEditorOpen, openNoteEditor, showNotePreview } from "../ui/notePopover";
import { Palette } from "../ui/palette";
import { Player, type PlayerItem, type PlayerNote } from "../ui/player";
import { ReviewPanel, type ReviewItem } from "../ui/review";
import { SegmentDrawer, type DrawTool } from "../ui/segmentDraw";
import { SegmentLayer } from "../ui/segmentLayer";
import { scrollIntoContainer } from "../ui/scroll";
import { Transform, type TransformTarget } from "../ui/transform";
import { TabStrip } from "../ui/tabstrip";
import { Toolbar } from "../ui/toolbar";
import { VaultHub } from "../ui/vaultHub";
import { ZoomController } from "../ui/zoom";
import {
  buildQueue,
  countDeck,
  DAY_MS,
  formatPreviews,
  previewIntervals,
  shuffleWithinTiers,
  workloadFrom,
  type DeckCounts,
  type ReviewGrade,
} from "../srs";
import "../ui/styles.css";

const SCROLL_PREFIX = "ihobs:scroll:";
// Textbox font-size presets (fraction of page width), shared by the text tool
// menu (defaults for new boxes) and a box's own menu.
const TEXT_SIZES: [string, number][] = [
  ["Small", 0.014],
  ["Medium", 0.022],
  ["Large", 0.036]
];
// Note hover preview: wait this long on an indicator before showing the card,
// then this long after leaving before hiding it (so the pointer can reach the
// card's Edit button).
const NOTE_DWELL_MS = 220;
const NOTE_GRACE_MS = 180;

// What the shared hover-preview controller should show after the dwell. A note
// previews a Note row and edits via openNoteTarget; a cue previews a mark's cue
// and edits via openCueEditor.
type PreviewRequest =
  | { kind: "note"; targetKind: NoteTargetKind; id: string; x: number; y: number }
  | { kind: "cue"; markId: string; x: number; y: number };

function findNode(nodes: OutlineNode[], id: string): OutlineNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const hit = findNode(n.children, id);
    if (hit) return hit;
  }
  return null;
}

// "a", "a and b", "a, b and c" — for prose lists in prompts and menus.
function joinPhrase(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// The explorer/palette tree for a single-file entry: one leaf, no folder walk.
// The explorer, quick-open and the bookmark filter all render off this tree, so
// giving them the document keeps those surfaces working without special cases.
function singleFileTree(name: string): FsNode {
  const children: FsNode[] = name
    ? [{ name, path: name, kind: "file", ext: extOf(name) }]
    : [];
  return { name: "", path: "", kind: "directory", children };
}

interface Shell {
  root: HTMLElement;
  activity: HTMLElement;
  leftRail: HTMLElement;
  explorer: HTMLElement;
  docPane: HTMLElement;
  tabstrip: HTMLElement;
  viewer: HTMLElement;
  rail: HTMLElement;
  railTabs: HTMLElement;
  outline: HTMLElement;
  notes: HTMLElement;
  palette: HTMLElement;
  player: HTMLElement;
  scrim: HTMLElement;
}

function buildShell(mount: HTMLElement): Shell {
  mount.innerHTML = "";
  const shell = document.createElement("div");
  shell.className = "shell vault-collapsed";

  const toolbar = document.createElement("div");
  toolbar.className = "toolbar";

  const workspace = document.createElement("div");
  workspace.className = "workspace";

  // Left side: a narrow activity bar (the durable sidebar spine, always
  // visible) plus the collapsible sidebar body it switches. The activity bar
  // stays put while the body collapses, so the view can always be reopened.
  const leftRail = document.createElement("div");
  leftRail.className = "left-rail";

  const activity = document.createElement("div");
  activity.className = "activity-bar";

  const explorer = document.createElement("div");
  explorer.className = "explorer";

  leftRail.append(activity, explorer);

  // The document area is a column: the tab strip, then the scrollable viewer.
  // Keeping the strip inside this grid cell leaves the toolbar and the sidebar
  // rows untouched.
  const docPane = document.createElement("div");
  docPane.className = "doc-pane";

  const tabstrip = document.createElement("div");
  tabstrip.className = "tabstrip hidden";

  const viewer = document.createElement("div");
  viewer.className = "viewer empty";
  viewer.textContent = "no vault";

  docPane.append(tabstrip, viewer);

  const rail = document.createElement("div");
  rail.className = "rail hidden";

  const railTabs = document.createElement("div");
  railTabs.className = "rail-tabs";

  const outline = document.createElement("div");
  outline.className = "outline hidden";

  const notes = document.createElement("div");
  notes.className = "notes hidden";

  rail.append(railTabs, outline, notes);

  const palette = document.createElement("div");
  palette.className = "palette-root hidden";

  const player = document.createElement("div");
  player.className = "player-root hidden";

  // Backdrop for the mobile drawers. Tapping it closes whichever is open.
  const scrim = document.createElement("div");
  scrim.className = "scrim";

  workspace.append(leftRail, docPane, rail);
  shell.append(toolbar, workspace, palette, player, scrim);
  mount.appendChild(shell);

  return {
    root: shell,
    activity,
    leftRail,
    explorer,
    docPane,
    tabstrip,
    viewer,
    rail,
    railTabs,
    outline,
    notes,
    palette,
    player,
    scrim
  };
}

// One open document tab. Only the path and the view's zoom are tab-local: the
// annotation model, review rows and scroll offset are all already keyed by path
// in their own stores, and switching re-loads the document.
interface DocTab {
  path: string;
  zoom: number | null;
}

export class App {
  private shell: Shell;
  private toolbar!: Toolbar;
  private tabStrip!: TabStrip;
  private explorer!: Explorer;
  private home!: Home;
  private hub!: VaultHub;
  private palette!: Palette;
  private outline!: Outline;
  private notesPanel!: NotesPanel;
  private player!: Player;
  private reviewPanel!: ReviewPanel;
  // Column layout the reader has set for the open document; empty = none.
  private columns: ColumnMap = {};

  private vaults: VaultRecord[] = [];
  private vault: VaultRecord | null = null;
  private store: SidecarStore | null = null;
  // Study progress for the active profile (signed out: "anon"). Not tied to a
  // vault: it is keyed by deck id, so it follows documents across vaults.
  private learner: LearnerStore | null = null;
  // Sign-in and sync. Decides which profile `learner` is for; inert (always the
  // signed-out profile) in a build with no sync server.
  private readonly account = new AccountController({
    useLearner: (store) => this.useLearner(store),
    confirmMerge: async (count, email) =>
      window.confirm(
        `This device has ${count} review${count === 1 ? "" : "s"} recorded while signed out.\n\n` +
          `Add them to ${email}? (Cancel keeps them on this device, signed out.)`
      ),
    confirmDiscard: async (count) =>
      window.confirm(
        `${count} review${count === 1 ? " hasn't" : "s haven't"} reached the sync server yet ` +
          `(offline, or the server could not be reached). Removing progress from this device now could lose ` +
          `${count === 1 ? "it" : "them"}.\n\nRemove anyway? (Cancel stays signed in; they upload once the server is reachable.)`
      ),
    onAccountChange: () => this.renderAccount()
  });
  // Deck id of the open document, once its identity has been resolved.
  private currentDeck: string | null = null;
  // Writes progress into the vault too, so clearing browser data loses nothing.
  private readonly mirror = new MirrorWriter();
  private drawings: DrawingStore | null = null;
  // Drawing ids the open document's notes referenced at the last save, so a note
  // that disappears by any route (box delete, group merge, panel delete) takes
  // its drawing file with it instead of every site remembering to.
  private knownDrawings = new Set<string>();
  private thumbCache = new Map<string, string | null>();
  // Image sources resolved to data/object URLs for the current document.
  private imageSourceCache = new Map<string, string | null>();
  private prefs = new PrefsStore();

  private view: DocView | null = null;
  private overlay: Overlay | null = null;
  // Note hover-preview: a dwell timer before showing (so sweeping the pointer
  // across indicators doesn't flash cards) and a short grace before hiding (so
  // the pointer can travel onto the card to reach its Edit button). One
  // controller serves both note previews and mark-cue previews.
  private notePreviewTimer: number | null = null;
  private previewReq: PreviewRequest | null = null;
  private notePreviewOver = false;
  private segLayer: SegmentLayer | null = null;
  private segDrawer: SegmentDrawer | null = null;
  private transform: Transform | null = null;
  private entities: Entity[] = [];
  private notes: Note[] = [];
  private activeId: string | null = null;
  private activeKind: "box" | "mark" = "box";
  // The active frame's corners captured when a corner drag starts, so Escape /
  // pointercancel can restore the pre-drag shape (a corner drag mutates the quad
  // live, unlike a move/resize which is recomputed from `origin`).
  private quadDragOrigin: Corners | null = null;
  private drawTool: DrawTool | null = null;
  private zoomCtl: ZoomController | null = null;
  private mode: OverlayMode = "none";
  private inspect = false;
  private railOpen = false;
  private railTab: RailTab = "outline";
  private leftCollapsed = false;
  // What the review sheet covered when it opened, put back by its Back button.
  // Null while no review is open, or once the reader has moved on (picked a
  // tab, collapsed the sidebar), so Back never undoes their own choice.
  private reviewReturn: { railOpen: boolean } | null = null;
  private leftTab: LeftTab = "files";
  // Remembered sidebar widths in px (0 = CSS default). Loaded per vault and
  // written back on drag end, so a chosen layout survives a restart.
  private leftWidth = 0;
  private rightWidth = 0;
  private pendingSelection: CapturedSelection | null = null;
  private currentPath: string | null = null;
  // Document tabs. `view`, `overlay`, `entities` etc. above always describe the
  // active tab; `tabIndex` points into this list.
  private tabs: DocTab[] = [];
  private tabIndex = -1;
  private scrollMemo = new Map<string, number>();
  private pageMode: PageMode = "off";
  private lineDefault: LineDefault = "none";
  // Default colors for the line/free tools, one per kind, restored from prefs.
  private lineOcclusionColor = DEFAULT_OCCLUSION_COLOR;
  private lineHighlightColor = HIGHLIGHT_COLOR;
  // When set, a floating, real <img> publishes the current page so a
  // page-context AI sidebar can fetch it (canvas pixels are invisible to those
  // readers). Held so page changes can refresh it and teardown can remove it.
  private aiContextWrap: HTMLElement | null = null;
  private aiContextImg: HTMLImageElement | null = null;
  private aiContextToken = 0;
  private readonly onScroll: () => void;
  private scrollTimer: number | null = null;
  private loadSeq = 0;
  private loadAbort: AbortController | null = null;
  // True while a document load is swapping the viewer's contents; scroll events
  // fired by that swap must not overwrite the target tab's remembered offset.
  private loading = false;

  constructor(mount: HTMLElement) {
    this.shell = buildShell(mount);
    this.onScroll = () => {
      this.memoScroll();
      // The preview card is position:fixed, so it would detach from its note
      // as the page scrolls under it; drop it instead of letting it drift.
      this.cancelNoteHover();
    };
    this.shell.viewer.addEventListener("scroll", this.onScroll, { passive: true });
    this.shell.viewer.addEventListener("contextmenu", (e) => this.viewerContext(e));
    // Right-click's mousedown can collapse the selection before contextmenu
    // fires, so the resolved frame is stashed here and reused by viewerContext.
    this.shell.viewer.addEventListener(
      "mousedown",
      (e) => {
        if (e.button !== 2) return;
        this.pendingSelection =
          this.view && this.view.kind !== "json"
            ? captureSelection(this.shell.viewer, this.view.surfaces)
            : null;
      },
      true
    );
    void this.boot();
    this.installWebMcp();
  }

  // Read-only WebMCP tools (src/webmcp). The host is a thin facade over live
  // app state, so tools always see the current vault and tabs.
  private installWebMcp(): void {
    installWebMcp({
      vaultName: () => this.vault?.label ?? null,
      tree: async () => (this.vault ? this.treeForVault() : null),
      openTabs: () => ({ paths: this.tabs.map((t) => t.path), active: this.currentPath }),
      sidecar: async (path) => {
        const adapter = pickAdapter(path);
        if (!adapter || !this.store) return null;
        return this.store.load(path, adapter.kind);
      }
    });
  }

  // ---- Entity accessors --------------------------------------------------

  private boxes(): Box[] {
    return this.entities.filter(isBox);
  }

  private marks(): Mark[] {
    return this.entities.filter(isMark);
  }

  private boxById(id: string): Box | undefined {
    return this.entities.find((e) => e.id === id && isBox(e)) as Box | undefined;
  }

  private markById(id: string): Mark | undefined {
    return this.entities.find((e) => e.id === id && isMark(e)) as Mark | undefined;
  }

  // Right-clicking the page itself (marks/boxes stopPropagation) offers a
  // selection menu when text is selected, otherwise a note pinned to the spot
  // that was clicked, plus the page-scoped note the whole page carries.
  // Suppressed while a mark or box tool owns the pointer.
  private viewerContext(e: MouseEvent): void {
    if (!this.view || this.view.kind === "json") return;
    if (this.mode !== "none" || this.drawTool) return;
    const captured =
      this.pendingSelection ?? captureSelection(this.shell.viewer, this.view.surfaces);
    this.pendingSelection = null;
    if (captured) {
      e.preventDefault();
      this.selectionMenu(captured, e.clientX, e.clientY);
      return;
    }
    e.preventDefault();
    // No surface under the pointer (the margin around a page) means there is no
    // point to pin to, so only the page note is offered.
    const at = this.pointAt(e.clientX, e.clientY);
    const items: ContextMenuEntry[] = [];
    if (at) {
      items.push(
        {
          label: "Pin note here…",
          hint: "note at this spot",
          onSelect: () => this.openPointNote(at, e.clientX, e.clientY)
        },
        {
          label: "Pin drawing here…",
          hint: "excalidraw",
          onSelect: () => void this.openDrawingTarget("point", newNoteId(), at)
        },
        {
          label: "Place image from URL…",
          hint: "https link",
          onSelect: () => this.placeUrlImage(at)
        },
        "separator"
      );
    }
    items.push(...this.noteMenuItems("page", PAGE_OWNER, e.clientX, e.clientY, "whole page"));
    if (at && this.canSetColumns()) {
      const section = this.sectionLocator()({ page: at.page, x: at.x, y: at.y, w: 0, h: 0 })?.id ?? null;
      const inherited = this.columnsText(resolveColumns(this.columns, -1, section));
      items.push("separator", ...this.columnMenuItems(pageColumnKey(at.page), inherited));
    }
    openContextMenu({ title: "Page", items }, e.clientX, e.clientY);
  }

  // The surface and normalized point under a viewport position, or null when the
  // press landed outside every surface (e.g. the margin beside a page). This is
  // what a pin's stored (page, x, y) means.
  private pointAt(clientX: number, clientY: number): NoteAnchor | null {
    for (const s of this.view?.surfaces ?? []) {
      const rect = s.el.getBoundingClientRect();
      if (clientX < rect.left || clientX > rect.right) continue;
      if (clientY < rect.top || clientY > rect.bottom) continue;
      return {
        page: s.index,
        x: (clientX - rect.left) / Math.max(1, rect.width),
        y: (clientY - rect.top) / Math.max(1, rect.height)
      };
    }
    return null;
  }

  private async boot(): Promise<void> {
    const theme = await loadTheme();
    this.applyTheme(theme);
    this.pageMode = await loadPageMode();
    this.wire();
    this.toolbar.setThemeIcon(theme);
    this.toolbar.setPageMode(this.pageMode);
    this.applyPageMode();
    this.applyDebugParam();

    await this.migrateLegacy();
    await this.account.start();
    this.vaults = await listVaults();

    if (!this.vaults.length) {
      this.showHub();
      return;
    }

    const currentId = await getCurrentVaultId();
    const target = this.vaults.find((v) => v.id === currentId) ?? this.vaults[0];
    const perm = await queryPermission(target.handle);
    if (perm === "granted") {
      await this.activate(target, true);
    } else {
      this.showHub();
    }
  }

  private async migrateLegacy(): Promise<void> {
    const existing = await listVaults();
    if (existing.length) return;
    const legacy = await getLegacyRoot();
    if (!legacy) return;
    const rec: VaultRecord = {
      id: newId(),
      label: legacy.name || "vault",
      handle: legacy,
      addedAt: Date.now(),
      lastOpenedAt: Date.now()
    };
    await putVault(rec);
    await setCurrentVaultId(rec.id);
    await clearLegacyRoot();
  }

  private wire(): void {
    this.explorer = new Explorer(this.shell.explorer, {
      onOpen: (path, newTab) => void this.openPath(path, newTab),
      onTogglePin: (path) => void this.togglePin(path),
      onExpandedChange: (expanded) => void this.prefs.setExpanded(expanded),
      onContextMenu: (path, x, y) => this.fileMenu(path, x, y)
    });

    this.home = new Home(this.shell.viewer, {
      onOpen: (path) => void this.openPath(path),
      onTogglePin: (path) => void this.togglePin(path)
    });

    this.hub = new VaultHub(this.shell.viewer, {
      onOpen: (id) => void this.openVault(id),
      onAdd: () => void this.addVault(),
      onAddFile: () => void this.openFile(),
      onRename: (id) => void this.renameVault(id),
      onForget: (id) => void this.forgetVault(id)
    });

    this.palette = new Palette(this.shell.palette, {
      onOpen: (path, newTab) => void this.openPath(path, newTab)
    });

    this.tabStrip = new TabStrip(this.shell.tabstrip, {
      onActivate: (index) => void this.activateTab(index),
      onClose: (index) => void this.closeTab(index),
      onContext: (index, x, y) => this.tabMenu(index, x, y),
      onNew: () => this.palette.show({ newTab: true })
    });

    this.outline = new Outline(this.shell.outline, {
      onSelect: (id, kind) => this.selectEntry(id, kind),
      onLabel: (id, label) => void this.setLabel(id, label),
      // Each row kind gets its own outline menu: section actions, never the
      // page-editing menu of the mark or box behind it.
      onContext: (id, x, y) => this.openOutlineRowMenu(id, x, y),
      onTool: (tool) => this.setDrawTool(tool),
      onAutoSegment: () => void this.runSegmentation(),
      onSplitApply: () => void this.applySplit(),
      onSplitCancel: () => this.setDrawTool(null),
      onPlay: (id, scope) =>
        scope === "deck" ? this.playDeck(id) : void this.openPlayer(id),
      onClear: () => void this.clearAll(),
      decks: () => this.deckCounts(),
      onBrowseDeck: (id) => this.browseDeck(id),
      docPath: () => this.currentPath ?? "",
      onNote: (id, kind, x, y) => this.activateNote(kind, id, x, y),
      hasNote: (id) => this.hasNote(id),
      onNoteHover: (id, kind, x, y) => this.hoverNote(kind, id, x, y),
      onNoteLeave: () => this.leaveNote(),
      onOutlineContext: (x, y) => this.openOutlineMenu(x, y)
    });

    this.player = new Player(
      this.shell.player,
      {
        loadPage: (page, scale) => this.loadPageImage(page, scale),
        // A play item id is a box id for question play and a mark id for card
        // play; resolve whichever it is.
        marksFor: (id) => this.marksForPlayerItem(id),
        contextMarks: (id, crop) => this.contextMarksForCard(id, crop),
        preview: (id) => this.cardPreviews(id),
        isCard: (id) => {
          const mark = this.markById(id);
          return !!mark && isCard(mark);
        },
        siblingIds: (id) => this.siblingCardIds(id),
        reorder: (ids, random) => this.reorderCards(ids, random),
        path: () => this.currentPath ?? "",
        note: (id) => this.noteForPlayerItem(id),
        drawingThumb: (id) => this.drawingThumb(id)
      },
      {
        onClose: () => undefined,
        onGrade: (grade, id) => void this.gradeCard(grade, id),
        onRemoveCard: (id) => this.removeCardFromPlayer(id),
        onSaveNote: (id, body) => this.saveNoteForPlayerItem(id, body)
      }
    );

    // Section review is a sheet over the right sidebar: it covers the outline
    // or notes (which keep their state underneath) and Back uncovers them.
    const reviewRoot = document.createElement("div");
    this.shell.rail.appendChild(reviewRoot);
    this.reviewPanel = new ReviewPanel(reviewRoot, {
      loadPage: (page, scale) => this.loadPageImage(page, scale),
      onJump: (id) => this.reviewJump(id),
      onBack: () => this.restoreFromReview(),
      onOrder: (order) => void this.prefs.update({ reviewColorOrder: order }),
      path: () => this.currentPath ?? ""
    });

    this.notesPanel = new NotesPanel(this.shell.notes, {
      onFocus: (id) => this.focusNote(id),
      onEdit: (id, anchor) => this.editNote(id, anchor),
      onDelete: (id) => void this.deleteNote(id),
      thumb: (id) => this.drawingThumb(id)
    });

    this.toolbar = new Toolbar(this.shell.root.querySelector(".toolbar") as HTMLElement, {
      onOpenHub: () => this.showHub(),
      onOpenPalette: () => this.palette.toggle(),
      onHome: () => this.showHome(),
      onToggleTheme: () => void this.toggleTheme(),
      onCyclePageMode: () => void this.cyclePageMode(),
      onMode: (mode) => {
        this.mode = mode;
        this.overlay?.setMode(mode);
        if (mode !== "none" && this.drawTool) this.setDrawTool(null);
        this.syncInteractivity();
      },
      onRevealAll: (revealed) => {
        this.overlay?.revealAll(revealed);
        void this.persist();
      },
      onToggleReveal: () => {
        this.overlay?.toggleReveal();
        void this.persist();
      },
      onSave: () => void this.persist(),
      onZoomIn: () => this.nudgeZoom(1.15),
      onZoomOut: () => this.nudgeZoom(1 / 1.15),
      onZoomReset: () => this.setZoom(1),
      onGoToPage: (page) => this.view?.goToPage?.(page),
      onToggleInspect: () => this.toggleInspect(),
      onToggleTextDebug: () => this.applyTextDebug(),
      onToggleShareContext: () => void this.toggleAiContext(),
      onToggleExplorer: () => this.toggleExplorer(),
      onToggleOutline: () => this.toggleRail("outline"),
      onToggleNotes: () => this.toggleRail("notes"),
      onToggleRail: () => this.toggleRailPanel(),
      onToolMenu: (action, x, y) => this.openToolMenu(action, x, y),
      onAccount: () => this.openAccount()
    });

    this.buildActivityBar();
    this.wireResizeHandles();
    this.shell.scrim.addEventListener("click", () => this.closeDrawers());

    // Escape closes an open mobile drawer (or clears the palette overlay first,
    // which owns Escape while it is up). An armed mark tool is cleared before
    // both, so Escape always means "back to normal selection" when drawing.
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (this.clearTool()) return;
      if (this.palette.isOpen()) return;
      this.closeDrawers();
    });

    // Line-tool shortcuts (h / o / g / l). Capture phase, like the tab keys, so no
    // tool-specific handler claims the letter first.
    window.addEventListener("keydown", (e) => this.toolKey(e), true);

    // Tab shortcuts. Capture phase so the player's plain 1–4 handler never sees
    // Alt+digit, and so nothing else can claim these combos first.
    window.addEventListener("keydown", (e) => this.tabKey(e), true);

    // Coming back to the app: another browser, or another machine through a
    // synced folder, may have written to the open deck's vault copy of
    // progress meanwhile. One small file read picks that up, signed in or not.
    window.addEventListener("focus", () => {
      const learner = this.learner;
      const deck = this.currentDeck;
      const path = this.currentPath;
      if (!learner || !deck || !path || !this.vault) return;
      void this.mergeVaultCopy(path, deck, learner).catch((err) =>
        console.warn("Could not re-read the vault copy of progress", err)
      );
    });

    // Crossing the drawer breakpoint toggles the mobile mode: entering it tucks
    // any open drawers away; leaving it restores the desktop persistent panels.
    const mq = window.matchMedia("(max-width: 900px)");
    mq.addEventListener("change", () => this.syncLayoutMode());
    this.syncLayoutMode();
  }

  // ---- Left activity bar -------------------------------------------------

  // The activity bar is the always-visible left spine. Files and Bookmarks are
  // real sidebar views; Search is an action that opens the quick-open palette.
  private buildActivityBar(): void {
    const items: Array<{
      id: LeftTab | "search";
      iconName: "layers" | "search" | "star";
      title: string;
      action?: boolean;
    }> = [
      { id: "files", iconName: "layers", title: "files" },
      { id: "search", iconName: "search", title: "go to file", action: true },
      { id: "bookmarks", iconName: "star", title: "bookmarks" }
    ];
    this.shell.activity.innerHTML = "";
    for (const item of items) {
      const b = document.createElement("button");
      b.className = "activity-btn";
      b.dataset.tab = item.id;
      b.appendChild(icon(item.iconName, 18));
      b.title = item.title;
      b.setAttribute("aria-label", item.title);
      b.addEventListener("click", () => {
        if (item.action) {
          this.palette.toggle();
          return;
        }
        this.selectLeftTab(item.id as LeftTab);
      });
      this.shell.activity.appendChild(b);
    }
    this.syncActivityBar();
  }

  private syncActivityBar(): void {
    this.shell.activity.querySelectorAll<HTMLElement>(".activity-btn").forEach((b) => {
      const active = b.dataset.tab === this.leftTab && !this.leftCollapsed;
      b.classList.toggle("active", active);
    });
  }

  private selectLeftTab(tab: LeftTab): void {
    this.leftTab = tab;
    // Files shows the whole vault; Bookmarks shows only pinned files.
    this.explorer.showPinnedOnly(tab === "bookmarks");
    this.explorer.rerender();
    if (this.leftCollapsed) {
      this.leftCollapsed = false;
      this.applyLeftCollapsed();
      this.toolbar.setExplorer(true);
      // Persist the desktop choice only; on mobile this just opens the drawer.
      if (!this.shell.root.classList.contains("is-mobile")) {
        void this.prefs.update({ leftCollapsed: false });
      }
    } else {
      this.syncActivityBar();
    }
  }

  // ---- Resizable sidebars ------------------------------------------------

  // Two thin drag handles, one on the inside edge of each sidebar. Pointer
  // capture keeps the drag alive across the iframe/scroll surface; widths are
  // clamped to the same range the CSS enforces and persisted on release. A
  // double-click restores the CSS default.
  private wireResizeHandles(): void {
    const left = document.createElement("div");
    left.className = "resize-handle resize-left";
    left.title = "drag to resize · double-click to reset";
    this.shell.docPane.before(left);
    left.addEventListener("pointerdown", (e) => this.startResize(e, "left", left));
    left.addEventListener("dblclick", () => this.resetWidth("left"));

    const right = document.createElement("div");
    right.className = "resize-handle resize-right";
    right.title = "drag to resize · double-click to reset";
    // Sits on the document area's right edge, i.e. just before the rail.
    this.shell.docPane.after(right);
    right.addEventListener("pointerdown", (e) => this.startResize(e, "right", right));
    right.addEventListener("dblclick", () => this.resetWidth("right"));
  }

  private startResize(e: PointerEvent, side: "left" | "right", handle: HTMLElement): void {
    // The handles only make sense on the desktop grid; on mobile the sidebars
    // are drawers and resizing is disabled.
    if (window.matchMedia("(max-width: 900px)").matches) return;
    if (side === "left" && (this.leftCollapsed || !this.vault)) return;
    if (side === "right" && (!this.railOpen || !this.view)) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");

    const startX = e.clientX;
    const startW = side === "left" ? this.shell.leftRail.getBoundingClientRect().width : this.shell.rail.getBoundingClientRect().width;
    const bounds = side === "left" ? { min: 180, max: 520 } : { min: 220, max: 620 };

    const move = (ev: PointerEvent): void => {
      const delta = ev.clientX - startX;
      const raw = side === "left" ? startW + delta : startW - delta;
      const w = Math.max(bounds.min, Math.min(bounds.max, Math.round(raw)));
      if (side === "left") {
        this.leftWidth = w;
        this.applySidebarWidths();
      } else {
        this.rightWidth = w;
        this.applySidebarWidths();
      }
    };
    const up = (): void => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
      void this.prefs.update({ leftWidth: this.leftWidth, rightWidth: this.rightWidth });
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  private resetWidth(side: "left" | "right"): void {
    if (side === "left") this.leftWidth = 0;
    else this.rightWidth = 0;
    this.applySidebarWidths();
    void this.prefs.update({ leftWidth: this.leftWidth, rightWidth: this.rightWidth });
  }

  // Sidebar widths live as CSS custom properties on the shell so both the grid
  // columns and the drag handles can read them. 0 means "fall back to the
  // stylesheet default", which is what the var() fallbacks encode.
  private applySidebarWidths(): void {
    const root = this.shell.root;
    if (this.leftWidth > 0) root.style.setProperty("--left-w", `${this.leftWidth}px`);
    else root.style.removeProperty("--left-w");
    if (this.rightWidth > 0) root.style.setProperty("--right-w", `${this.rightWidth}px`);
    else root.style.removeProperty("--right-w");
  }

  // Tracks the desktop ↔ mobile (drawer) split: the grid becomes drawers and a
  // scrim, and open panels are tucked away on entry so the page is unobstructed.
  private syncLayoutMode(): void {
    const mobile = window.matchMedia("(max-width: 900px)").matches;
    this.shell.root.classList.toggle("is-mobile", mobile);
    if (mobile) {
      this.leftCollapsed = true;
      this.railOpen = false;
      this.applyLeftCollapsed();
      this.toolbar.setExplorer(false);
      this.applyDrawers();
      return;
    }
    // Back on the desktop grid: restore the stored layout, since the drawers
    // forced both panels closed while we were in mobile mode. Before a vault is
    // open there is no layout to restore, so just clear the drawer state.
    if (!this.vault) {
      this.applyDrawers();
      return;
    }
    const p = this.prefs.get();
    this.leftCollapsed = p.leftCollapsed;
    this.railOpen = p.railOpen;
    this.applyLeftCollapsed();
    this.toolbar.setExplorer(!this.leftCollapsed);
    // Only re-render the rail when a document is open; otherwise keep the stored
    // railOpen intent so the next open still restores the outline.
    if (this.view) this.updateRailVisibility();
    else this.applyDrawers();
  }

  // Which drawers are open on mobile, plus the scrim and toolbar active state.
  // On desktop these classes are cleared: the sidebars are persistent grid
  // columns there, not drawers, and the scrim must never appear.
  private applyDrawers(): void {
    const root = this.shell.root;
    const mobile = root.classList.contains("is-mobile");
    const leftOpen = mobile && !!this.vault && !this.leftCollapsed;
    const rightOpen = mobile && this.railOpen && !!this.view;
    root.classList.toggle("drawer-left-open", leftOpen);
    root.classList.toggle("drawer-right-open", rightOpen);
    root.classList.toggle("drawer-open", leftOpen || rightOpen);
  }

  private closeDrawers(): void {
    if (!this.shell.root.classList.contains("is-mobile")) return;
    if (this.leftCollapsed && !this.railOpen) return;
    this.leftCollapsed = true;
    this.railOpen = false;
    this.applyLeftCollapsed();
    this.toolbar.setExplorer(false);
    this.toolbar.setOutline(false);
    this.toolbar.setNotes(false);
    this.updateRailVisibility();
  }

  // Applies the PDF text-layer debug level to the current view (no-op otherwise).
  private applyTextDebug(): void {
    const level = this.toolbar.getTextDebug();
    this.view?.setTextDebug?.(level);
  }

  // Publishes the current page as a real, on-screen <img src="data:…">. A
  // page-context AI sidebar only ingests image *resources* (like a Facebook
  // post photo), so the raster must be an <img> URL in the DOM — canvas pixels
  // are invisible to it and ihobs has no server URL to offer. One image only,
  // refreshed per page, so the data URL stays a single page not a whole doc.
  private toggleAiContext(): void {
    if (this.aiContextWrap) {
      this.unmountAiContext();
      this.toolbar.setShareContext(false);
      return;
    }
    if (!this.view?.getPageImageUrl) return;
    const wrap = document.createElement("div");
    wrap.className = "ai-context";
    const img = document.createElement("img");
    img.className = "ai-context-img";
    img.alt = `Current page of ${this.currentPath ?? "document"}`;
    wrap.append(img);
    this.shell.viewer.appendChild(wrap);
    this.aiContextWrap = wrap;
    this.aiContextImg = img;
    this.toolbar.setShareContext(true);
    void this.refreshAiContext();
  }

  private unmountAiContext(): void {
    this.aiContextToken++;
    this.aiContextWrap?.remove();
    this.aiContextWrap = null;
    this.aiContextImg = null;
  }

  // Renders the visible page to a data URL and swaps it into the published
  // <img>. A token guards against an older render landing after a page flip;
  // only the newest result is applied.
  private async refreshAiContext(): Promise<void> {
    if (!this.aiContextWrap || !this.aiContextImg || !this.view?.getPageImageUrl) return;
    const page = this.view.currentPage?.() ?? 1;
    const token = ++this.aiContextToken;
    // Match the on-screen scale so the shared bitmap is as sharp as the page.
    const scale = 1.6 * (this.view.getZoom?.() ?? 1);
    const url = await this.view.getPageImageUrl(page, scale);
    if (token !== this.aiContextToken || !this.aiContextWrap || !this.aiContextImg) return;
    if (url) this.aiContextImg.src = url;
  }

  // ?debug=text shows glyph boxes; ?debug=text-full also paints the glyphs.
  private applyDebugParam(): void {
    const mode = new URLSearchParams(window.location.search).get("debug");
    if (mode === "text") this.toolbar.setTextDebug(1);
    else if (mode === "text-full") this.toolbar.setTextDebug(2);
  }

  private nudgeZoom(factor: number): void {
    this.setZoom((this.view?.getZoom?.() ?? 1) * factor);
  }

  private setZoom(zoom: number): void {
    if (!this.view?.setZoom) return;
    const applied = this.view.setZoom(zoom);
    this.toolbar.setZoom(applied);
    this.overlay?.repaint();
    this.segLayer?.repaint();
  }

  private applyTheme(theme: "dark" | "light"): void {
    this.shell.root.dataset.theme = theme;
    document.documentElement.dataset.theme = theme;
    // The page tone is only meaningful on a dark app theme; mirror that onto
    // the shell so the CSS page-tint rules can key off it.
    this.shell.root.dataset.pageTheme = theme;
    // An installed window's chrome follows the app theme, not the OS setting:
    // the toggle is explicit and stored, so prefers-color-scheme would be wrong
    // for anyone who picked the other one.
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "dark" ? "#16181d" : "#ffffff");
  }

  private async toggleTheme(): Promise<void> {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    await saveTheme(next);
    this.applyTheme(next);
    this.toolbar.setThemeIcon(next);
    // The effective page tone depends on the app theme (see applyPageMode).
    this.applyPageMode();
  }

  // Cycles the raster page's tone independently of the app theme: normal →
  // inverted → warm dim. Persisted like the theme.
  private async cyclePageMode(): Promise<void> {
    const next = nextPageMode(this.pageMode);
    this.pageMode = next;
    await savePageMode(next);
    this.applyPageMode();
    this.toolbar.setPageMode(next);
  }

  private applyPageMode(): void {
    const tint = this.pageMode === "invert" ? "on" : this.pageMode;
    this.shell.root.dataset.pageTint = tint;
    // Mirrors the CSS: the tone only applies on a dark app theme, and play mode
    // composites the raster itself so it needs the filter passed down.
    const dark = document.documentElement.dataset.theme !== "light";
    this.player?.setPageFilter(dark ? PAGE_FILTERS[this.pageMode] : "none");
  }

  private async showHub(): Promise<void> {
    this.teardown();
    this.clearTabs();
    this.currentPath = null;
    this.currentDeck = null;
    this.toolbar.setTitle("no document");
    this.toolbar.setZoom(1);
    this.toolbar.setVaultLabel(null);
    this.shell.root.classList.add("vault-collapsed");
    this.syncActivityBar();
    this.applyDrawers();
    this.explorer.render({ name: "", path: "", kind: "directory", children: [] });
    this.palette.setTree({ name: "", path: "", kind: "directory", children: [] });
    this.vaults = await listVaults();
    const status = new Map<string, boolean>();
    for (const v of this.vaults) {
      status.set(v.id, (await queryPermission(v.handle)) === "granted");
    }
    const currentId = this.vault?.id ?? null;
    this.hub.show(this.vaults, currentId, status);
  }

  private async openVault(id: string): Promise<void> {
    const rec = this.vaults.find((v) => v.id === id);
    if (!rec) return;
    const ok = await requestReadWrite(rec.handle);
    if (!ok) {
      window.alert("Access denied. Grant permission to open this vault.");
      return;
    }
    await this.activate(rec, true);
  }

  private async addVault(): Promise<void> {
    try {
      const handle = await pickDirectory();
      const ok = await requestReadWrite(handle);
      if (!ok) return;
      const rec: VaultRecord = {
        id: newId(),
        label: handle.name || "vault",
        handle,
        addedAt: Date.now(),
        lastOpenedAt: Date.now()
      };
      await putVault(rec);
      this.vaults = await listVaults();
      await this.activate(rec, false);
    } catch {
      /* cancelled */
    }
  }

  // Open a single document directly (not a folder). A picked file handle cannot
  // create a sibling, so a second, one-time dialog grants the file's own folder;
  // that folder handle is what lets the sidecar live beside the file as
  // `<name>.json`, and it is remembered like a vault so reopening is one pick.
  private async openFile(): Promise<void> {
    let file: FileSystemFileHandle;
    try {
      file = await pickFile();
    } catch {
      return; // cancelled
    }
    if (!pickAdapter(file.name)) {
      window.alert(`ihobs can't open "${file.name}" yet.`);
      return;
    }
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await pickFolderFor(file);
    } catch {
      return; // cancelled
    }
    const ok = await requestReadWrite(dir);
    if (!ok) {
      window.alert("Access denied. Grant permission to open this file.");
      return;
    }

    // Reuse the row if this exact file was opened before, so a document never
    // accumulates duplicate entries in the hub.
    let rec: VaultRecord | undefined;
    for (const v of this.vaults) {
      if (v.single !== file.name) continue;
      try {
        if (await v.handle.isSameEntry(dir)) {
          rec = v;
          break;
        }
      } catch {
        /* not comparable; treat as a new entry */
      }
    }
    if (!rec) {
      rec = {
        id: newId(),
        label: file.name,
        handle: dir,
        single: file.name,
        addedAt: Date.now(),
        lastOpenedAt: Date.now()
      };
    }
    await putVault(rec);
    this.vaults = await listVaults();
    await this.activate(rec, false);
  }

  private async renameVault(id: string): Promise<void> {
    const rec = this.vaults.find((v) => v.id === id);
    if (!rec) return;
    const next = window.prompt("Vault name", rec.label);
    if (!next || next === rec.label) return;
    await putVault({ ...rec, label: next });
    this.vaults = await listVaults();
    if (this.vault?.id === id) {
      this.vault = { ...rec, label: next };
      this.toolbar.setVaultLabel(next);
    }
    await this.showHub();
  }

  private async forgetVault(id: string): Promise<void> {
    const rec = this.vaults.find((v) => v.id === id);
    if (!rec) return;
    if (!window.confirm(`Forget "${rec.label}"? Your files and annotation sidecars stay untouched.`)) return;
    this.prefs = new PrefsStore().withVault(id);
    await this.prefs.clearVaultData();
    await kvRemove(this.scrollKey(id));
    await deleteVault(id);
    if (this.vault?.id === id) {
      this.vault = null;
      await setCurrentVaultId(null);
    }
    await this.showHub();
  }

  private async activate(rec: VaultRecord, reopenLast: boolean): Promise<void> {
    this.teardown();
    this.clearTabs();
    this.vault = rec;
    // Data used to live in `.ihobs/`; copy it to `ihobs/` once, before any
    // store reads from the vault.
    await migrateDataDir(rec.id, rec.handle);
    // A single-file entry stores sidecars beside its one document; a vault keeps
    // them in `ihobs/`.
    const beside = !!rec.single;
    this.store = new SidecarStore(rec.handle, { beside });
    this.drawings = new DrawingStore(rec.handle);
    this.prefs = new PrefsStore().withVault(rec.id);
    const prefs = await this.prefs.load();
    this.toolbar.setVaultLabel(rec.label);
    this.explorer.setState(prefs.expanded, prefs.pinned);
    this.shell.root.classList.remove("vault-collapsed");
    this.leftCollapsed = prefs.leftCollapsed;
    this.railOpen = prefs.railOpen;
    this.railTab = prefs.railTab;
    this.lineDefault = prefs.lineDefault ?? "none";
    this.lineOcclusionColor = prefs.lineOcclusionColor ?? DEFAULT_OCCLUSION_COLOR;
    this.lineHighlightColor = prefs.lineHighlightColor ?? HIGHLIGHT_COLOR;
    this.leftWidth = prefs.leftWidth > 0 ? prefs.leftWidth : 0;
    this.rightWidth = prefs.rightWidth > 0 ? prefs.rightWidth : 0;
    this.leftTab = "files";
    this.explorer.showPinnedOnly(false);
    this.applySidebarWidths();
    this.applyLeftCollapsed();
    this.toolbar.setExplorer(!this.leftCollapsed);
    // On a phone the panels are drawers and must start closed, regardless of
    // the desktop layout that was stored.
    this.syncLayoutMode();

    await setCurrentVaultId(rec.id);
    await putVault({ ...rec, lastOpenedAt: Date.now() });
    this.vaults = await listVaults();

    await this.loadScroll(rec.id);
    await this.refreshTree();

    // A single-file entry always opens its one document; there is no folder home
    // to fall back to and no "last opened" sibling worth remembering.
    if (rec.single) {
      await this.openPath(rec.single);
      return;
    }

    // Restore the previous tab session. Paths are revalidated first, so a file
    // moved or deleted outside the app does not leave a dead tab behind.
    const restored: string[] = [];
    for (const path of prefs.openTabs) {
      if (!pickAdapter(path)) continue;
      if (await this.nodeHandle(path)) restored.push(path);
    }
    if (restored.length) {
      this.tabs = restored.map((path) => ({ path, zoom: null }));
      this.tabIndex = Math.max(0, restored.indexOf(prefs.activeTab ?? ""));
      this.renderTabs();
      await this.showTab(this.tabIndex);
      return;
    }

    if (reopenLast && prefs.lastOpened) {
      const ok = await this.nodeHandle(prefs.lastOpened);
      if (ok) {
        await this.openPath(prefs.lastOpened);
        return;
      }
    }
    this.showHome();
  }

  private showHome(): void {
    if (!this.vault) {
      void this.showHub();
      return;
    }
    this.teardown();
    this.clearTabs();
    this.currentPath = null;
    this.currentDeck = null;
    this.toolbar.setTitle("no document");
    this.toolbar.setZoom(1);
    this.explorer.setActive(null);
    this.home.show(this.prefs.get());
  }

  private async refreshTree(): Promise<void> {
    if (!this.vault) return;
    const tree = await this.treeForVault();
    const prefs = this.prefs.get();
    this.explorer.setState(prefs.expanded, prefs.pinned);
    this.explorer.render(tree);
    this.palette.setTree(tree);
  }

  // A vault walks the folder; a single-file entry exposes only its one document.
  private async treeForVault(): Promise<FsNode> {
    if (!this.vault) return singleFileTree("");
    if (this.vault.single) return singleFileTree(this.vault.single);
    return listTree(this.vault.handle);
  }

  private async togglePin(path: string): Promise<void> {
    await this.prefs.togglePin(path);
    const prefs = this.prefs.get();
    this.explorer.setState(prefs.expanded, prefs.pinned);
    if (this.vault) {
      const tree = await this.treeForVault();
      this.explorer.render(tree);
      this.explorer.setActive(this.currentPath);
    }
    if (!this.currentPath) this.home.show(prefs);
  }

  private async nodeHandle(path: string): Promise<FileSystemFileHandle | null> {
    if (!this.vault) return null;
    let dir: FileSystemDirectoryHandle = this.vault.handle;
    const segs = splitPath(path);
    for (let i = 0; i < segs.length - 1; i++) {
      try {
        dir = await dir.getDirectoryHandle(segs[i]);
      } catch {
        return null;
      }
    }
    try {
      return await dir.getFileHandle(segs[segs.length - 1]);
    } catch {
      return null;
    }
  }

  // Right-click on an explorer row: PDFs open in Chrome, images can be placed
  // on the current page as a vault-linked image mark.
  private fileMenu(path: string, x: number, y: number): void {
    const items: ContextMenuEntry[] = [
      { label: "Open in new tab", onSelect: () => void this.openPath(path, true) }
    ];
    if (isPdf(path)) {
      items.push({ label: "Open in new tab in Chrome", onSelect: () => void this.openInChrome(path) });
    }
    if (isVaultImage(path) && this.view) {
      items.push({
        label: "Place on current page",
        hint: "image overlay",
        onSelect: () => this.placeImageOnPage(path)
      });
    }
    if (!items.length) return;
    openContextMenu({ title: path, items }, x, y);
  }

  // Hand the file's own bytes to the browser as a blob so Chrome's built-in
  // PDF viewer renders it. A file handle can't be turned into a URL, and this
  // app has no server, so the blob is the only way in.
  private async openInChrome(path: string): Promise<void> {
    const handle = await this.nodeHandle(path);
    if (!handle) return;
    const url = URL.createObjectURL(await handle.getFile());
    window.open(url, "_blank", "noopener");
    // The blob must outlive the new tab's fetch of it; this page's own lifetime
    // is the shortest bound that is always safe.
    window.addEventListener("pagehide", () => URL.revokeObjectURL(url), { once: true });
  }

  async openPath(path: string, newTab = false): Promise<void> {
    if (!this.vault) return;
    const adapter = pickAdapter(path);
    if (!adapter) return;
    const handle = await this.nodeHandle(path);
    if (!handle) return;

    // Already open: focus that tab instead of duplicating the document.
    const existing = this.tabs.findIndex((t) => t.path === path);
    if (existing !== -1) {
      if (existing !== this.tabIndex) await this.activateTab(existing);
      return;
    }

    if (!this.tabs.length) {
      this.tabs = [{ path, zoom: null }];
      this.tabIndex = 0;
    } else if (newTab) {
      this.tabs.splice(this.tabIndex + 1, 0, { path, zoom: null });
      this.tabIndex += 1;
    } else {
      this.tabs[this.tabIndex] = { path, zoom: null };
    }
    const tab = this.tabs[this.tabIndex];
    this.renderTabs();
    await this.loadTab(tab, handle);
  }

  // Loads one tab's document into the viewer. Everything below the tab model is
  // the original single-document pipeline: teardown, adapter load, zoom, overlay.
  private async loadTab(tab: DocTab, handle: FileSystemFileHandle): Promise<void> {
    if (!this.vault) return;
    const path = tab.path;
    const adapter = pickAdapter(path);
    if (!adapter) return;
    this.teardown();

    const seq = this.loadSeq;
    this.loading = true;
    const abort = new AbortController();
    this.loadAbort = abort;

    this.shell.viewer.classList.remove("empty");
    this.shell.viewer.innerHTML = "";
    this.showLoading();
    this.toolbar.setTitle(path);
    this.explorer.setActive(path);
    this.explorer.revealActive();
    this.currentPath = path;
    this.currentDeck = null;
    // On narrow screens the explorer is an overlay drawer; opening a document
    // should reveal it, so tuck the drawer away.
    if (window.matchMedia("(max-width: 900px)").matches && !this.leftCollapsed) {
      this.leftCollapsed = true;
      this.applyLeftCollapsed();
      this.toolbar.setExplorer(false);
    }

    let view: DocView;
    try {
      view = await adapter.load({
        vault: this.vault.handle,
        path,
        handle,
        container: this.shell.viewer,
        signal: abort.signal
      });
    } catch (err) {
      if (seq !== this.loadSeq || (err as { name?: string }).name === "AbortError") return;
      this.loading = false;
      this.hideLoading();
      this.shell.viewer.textContent = "Failed to open document.";
      console.error(`Failed to open ${path}`, err);
      return;
    }

    // A newer load already superseded this one; discard the now-unwanted view
    // instead of mounting it over whatever loaded after it.
    if (seq !== this.loadSeq) {
      view.destroy();
      return;
    }
    this.loading = false;
    this.hideLoading();
    this.view = view;
    this.setDockVisible(true);

    this.setupZoom(view);
    // Switching back to a tab restores the zoom it was left at.
    if (tab.zoom && view.setZoom) {
      this.toolbar.setZoom(view.setZoom(tab.zoom));
      this.overlay?.repaint();
      this.segLayer?.repaint();
    }
    // Only raster documents (PDF pages, images) have a page tone to set.
    this.toolbar.setPageModeVisible(view.kind === "pdf" || view.kind === "image");
    this.applyTextDebug();
    this.openRailFor(view);
    // A document moved or renamed outside the app has lost its sidecar's
    // path-derived name; find it by hash and re-file it before loading.
    await this.relinkSidecar(path, view.kind, handle);
    if (seq !== this.loadSeq) return;
    await this.attachOverlay(view, path, seq);
    // A tab switch during the sidecar read supersedes this load; the newer load
    // owns the viewer now, so leave its state alone.
    if (seq !== this.loadSeq) return;
    // Progress is keyed by deck id, which needs the file's hash; resolve it and
    // load progress before the first outline render so deck badges are correct
    // on open rather than after the first interaction.
    await this.attachDeck(path, view.kind, handle, seq);
    if (seq !== this.loadSeq) return;
    this.refreshOutline();
    await this.restoreScroll(path);
    await this.prefs.pushRecent(path);
    this.renderTabs();
    void this.persistTabs();
  }

  private activeTab(): DocTab | null {
    return this.tabs[this.tabIndex] ?? null;
  }

  // The zoom a tab should come back to. Read before teardown destroys the view.
  private saveZoom(): void {
    const tab = this.activeTab();
    if (tab && this.view?.getZoom) tab.zoom = this.view.getZoom();
  }

  private async activateTab(index: number): Promise<void> {
    if (index === this.tabIndex || index < 0 || index >= this.tabs.length) return;
    this.saveZoom();
    this.tabIndex = index;
    this.renderTabs();
    await this.showTab(index);
  }

  // Loads whatever tab is at `index` without touching the index. Separate from
  // activateTab so closing the active tab (which already moved the index) can
  // load its neighbour.
  private async showTab(index: number): Promise<void> {
    const tab = this.tabs[index];
    if (!tab) return;
    const handle = await this.nodeHandle(tab.path);
    if (!handle) {
      // The file moved or was deleted; drop the tab rather than show a dead one.
      await this.closeTab(index);
      return;
    }
    await this.loadTab(tab, handle);
  }

  private async closeTab(index: number): Promise<void> {
    if (index < 0 || index >= this.tabs.length) return;
    const closingActive = index === this.tabIndex;
    if (closingActive) this.saveZoom();
    this.tabs.splice(index, 1);
    if (!this.tabs.length) {
      // Persist the empty list before showHome clears the in-memory state.
      this.clearTabs(true);
      this.showHome();
      return;
    }
    if (index < this.tabIndex) this.tabIndex -= 1;
    else if (closingActive) this.tabIndex = Math.min(index, this.tabs.length - 1);
    this.renderTabs();
    void this.persistTabs();
    if (closingActive) await this.showTab(this.tabIndex);
  }

  private async closeOtherTabs(index: number): Promise<void> {
    const keep = this.tabs[index];
    if (!keep) return;
    const wasActive = index === this.tabIndex;
    this.tabs = [keep];
    this.tabIndex = 0;
    this.renderTabs();
    await this.persistTabs();
    if (!wasActive) await this.showTab(0);
  }

  private cycleTab(delta: number): void {
    if (this.tabs.length < 2) return;
    const next = (this.tabIndex + delta + this.tabs.length) % this.tabs.length;
    void this.activateTab(next);
  }

  // 1-based; 9 is a "last tab" shortcut, matching Obsidian.
  private jumpTab(n: number): void {
    const index = n === 9 ? this.tabs.length - 1 : n - 1;
    void this.activateTab(index);
  }

  private clearTabs(persist = false): void {
    this.tabs = [];
    this.tabIndex = -1;
    this.renderTabs();
    if (persist) void this.persistTabs();
  }

  private renderTabs(): void {
    if (!this.tabStrip) return;
    // A single-file vault has exactly one document, so a tab strip is noise.
    const show = this.tabs.length > 0 && !this.vault?.single;
    this.shell.tabstrip.classList.toggle("hidden", !show);
    this.tabStrip.render(
      this.tabs.map((t) => ({ path: t.path, label: t.path.split("/").pop() || t.path })),
      this.tabIndex
    );
  }

  private persistTabs(): Promise<void> {
    return this.prefs.update({
      openTabs: this.tabs.map((t) => t.path),
      activeTab: this.activeTab()?.path ?? null
    });
  }

  // Line-tool shortcuts. h arms the line tool with highlight as its swipe
  // kind, o / g with occlusion; they only ever arm, never disarm. l alone
  // toggles the line tool, keeping whichever kind is set. The kind goes through setLineDefault, the same setting
  // as the line tool's right-click menu, so the menu and a later l agree.
  // The mode goes through the toolbar, so the button's active state, the
  // overlay mode and interactivity change through their one write path.
  // Never steal the letter from a text field, a modal, or the player.
  private toolKey(e: KeyboardEvent): void {
    if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return;
    const key = e.key.toLowerCase();
    const kind: MarkKind | null =
      key === "o" || key === "g" ? "occlusion" : key === "h" ? "highlight" : null;
    if (!kind && key !== "l") return;
    if (!this.overlay || this.player?.isOpen() || this.palette.isOpen()) return;
    if (isDrawingEditorOpen() || isNoteEditorOpen() || isRatingPopoverOpen()) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!kind) {
      this.toolbar.setMode("line");
      return;
    }
    if (this.lineDefault !== kind) void this.setLineDefault(kind, false);
    if (this.mode !== "line") this.toolbar.setMode("line");
  }

  // Escape's meaning while drawing: drop an armed mark tool. Returns whether it
  // did, so the same key still closes drawers when nothing was armed.
  private clearTool(): boolean {
    const drawing = this.mode !== "none" || !!this.drawTool;
    if (!drawing) return false;
    if (this.drawTool) this.setDrawTool(null);
    this.toolbar.setMode("none");
    return true;
  }

  // Alt-based so the browser never reserves the combo (Ctrl+Tab and Cmd+W do).
  private tabKey(e: KeyboardEvent): void {
    if (!e.altKey) return;
    const mod = e.metaKey || e.ctrlKey;
    let run: (() => void) | null = null;
    if (mod && e.code === "KeyT") run = () => this.palette.show({ newTab: true });
    else if (mod && e.code === "KeyW") run = () => void this.closeTab(this.tabIndex);
    else if (e.code === "BracketRight") run = () => this.cycleTab(1);
    else if (e.code === "BracketLeft") run = () => this.cycleTab(-1);
    else if (/^Digit[1-9]$/.test(e.code)) {
      const n = Number(e.code.slice(5));
      run = () => this.jumpTab(n);
    }
    if (!run) return;
    // Never steal keys from a text field or the drawing canvas.
    const target = e.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    if (isDrawingEditorOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    run();
  }

  private tabMenu(index: number, x: number, y: number): void {
    const tab = this.tabs[index];
    if (!tab) return;
    const items: ContextMenuEntry[] = [
      { label: "Close", onSelect: () => void this.closeTab(index) },
      {
        label: "Close other tabs",
        disabled: this.tabs.length < 2,
        onSelect: () => void this.closeOtherTabs(index)
      },
      {
        label: "Close all tabs",
        danger: true,
        onSelect: () => {
          this.clearTabs(true);
          this.showHome();
        }
      },
      "separator",
      {
        label: "Reveal in explorer",
        onSelect: () => {
          this.explorer.setActive(tab.path);
          this.explorer.revealActive();
        }
      }
    ];
    openContextMenu({ title: tab.path, items }, x, y);
  }

  private showLoading(): void {
    const el = document.createElement("div");
    el.className = "viewer-loading";
    el.textContent = "Loading…";
    this.shell.viewer.appendChild(el);
  }

  private hideLoading(): void {
    this.shell.viewer.querySelector(".viewer-loading")?.remove();
  }

  private setupZoom(view: DocView): void {
    this.zoomCtl?.destroy();
    this.zoomCtl = null;
    this.toolbar.setZoomVisible(!!view.setZoom);
    this.toolbar.setTextDebugVisible(!!view.setTextDebug);
    this.toolbar.setShareContextVisible(!!view.getPageImageUrl);
    if (!view.setZoom) return;
    this.zoomCtl = new ZoomController({
      viewer: this.shell.viewer,
      getZoom: () => view.getZoom?.() ?? 1,
      onChange: (z) => {
        const applied = view.setZoom?.(z) ?? z;
        this.toolbar.setZoom(applied);
      },
      onRepaint: () => {
        this.overlay?.repaint();
        this.segLayer?.repaint();
        this.transform?.repaint();
      }
    });
    this.toolbar.setZoom(view.getZoom?.() ?? 1);

    if (view.pageCount && view.onPageChange) {
      view.onPageChange((page) => {
        this.toolbar.setPage(page, view.pageCount?.() ?? 1);
        void this.refreshAiContext();
      });
      this.toolbar.setPage(view.currentPage?.() ?? 1, view.pageCount());
    } else {
      this.toolbar.setPage(1, 1);
    }
  }

  private scrollKey(vaultId: string): string {
    return `${SCROLL_PREFIX}${vaultId}`;
  }

  private async loadScroll(vaultId: string): Promise<void> {
    this.scrollMemo.clear();
    const map = (await kvGet<Record<string, number>>(this.scrollKey(vaultId))) ?? {};
    for (const [k, v] of Object.entries(map)) this.scrollMemo.set(k, v);
  }

  private memoScroll(): void {
    if (this.loading) return;
    if (!this.currentPath || !this.vault) return;
    if (this.scrollTimer !== null) window.clearTimeout(this.scrollTimer);
    // Capture the offset now: by the time the debounce fires the tab may have
    // switched, and the viewer would already hold a different document.
    const path = this.currentPath;
    const key = this.scrollKey(this.vault.id);
    const top = this.shell.viewer.scrollTop;
    this.scrollTimer = window.setTimeout(() => {
      this.scrollMemo.set(path, top);
      void kvSet(key, Object.fromEntries(this.scrollMemo));
    }, 150);
  }

  private async restoreScroll(path: string): Promise<void> {
    const stored = this.scrollMemo.get(path);
    if (stored === undefined) return;
    requestAnimationFrame(() => {
      this.shell.viewer.scrollTop = stored;
    });
  }

  private async attachOverlay(view: DocView, path: string, seq: number): Promise<void> {
    if (!this.store) return;
    if (view.kind === "json") return;
    this.clearImageCache();
    const model = await this.store.load(path, view.kind);
    // The sidecar read yielded; a newer load may already own the viewer.
    if (seq !== this.loadSeq) return;
    const marks = model.entities.filter(isMark);
    const boxes = model.entities.filter(isBox);
    assignOwners(marks, boxes);
    // A group is one answer, hence one card; enforce it on load so a sidecar
    // written before this rule (or by hand) cannot leave siblings as cards too.
    uniqueGroupCards(marks);
    // Both fields land before the overlay exists: it paints at construction, and
    // its pins are read back out of `notes` (notePins) rather than handed in.
    this.entities = model.entities;
    this.notes = model.notes;
    this.columns = { ...(model.columns ?? {}) };
    this.knownDrawings = this.liveDrawingIds();
    const overlay = new Overlay(view.surfaces, marks, {
      onChange: () => {
        void this.persist();
        this.syncOutlineHeadings();
      },
      onContext: (id, x, y) => this.openMarkMenu(id, x, y),
      onCardOpen: (id, rect) => this.openInlineRating(id, rect),
      onPendingContext: (x, y) => this.openPendingLineMenu(x, y),
      onLineContext: (x, y) => this.openLineSettings(x, y),
      onTextDraft: (span, x, y) => this.openTextEditor(null, span, x, y),
      onTextEdit: (id, x, y) => this.openTextEditor(id, null, x, y),
      imageUrl: (source) => this.imageUrl(source),
      onImageSelect: (id) => this.selectEntry(id, "mark"),
      onTextSelect: (id) => this.selectEntry(id, "mark"),
      onImageOpen: (id) => this.openImageMark(id),
      ownerFor: (geom) => this.resolveOwner(geom),
      ownerLabel: (owner) => this.ownerLabel(owner),
      hasNote: (id) => this.hasNote(id),
      onNote: (id, x, y) => this.openMarkAttachment(id, x, y),
      onNoteHover: (id, x, y) => this.hoverMarkAttachment(id, x, y),
      onNoteLeave: () => this.leaveNote(),
      onCueHover: (id, x, y) => this.hoverCue(id, x, y),
      onCueLeave: () => this.leaveNote(),
      pins: () => this.notePins(),
      onPinOpen: (id, x, y) => {
        // A drawing-only pin has no text to edit, so a click goes to the canvas.
        this.activateNote("point", id, x, y);
      },
      onPinHover: (id, x, y) => this.hoverNote("point", id, x, y),
      onPinLeave: () => this.leaveNote(),
      onPinContext: (id, x, y) => this.openPinMenu(id, x, y),
      onPinMove: (id, at) => void this.movePin(id, at)
    });
    overlay.setMode(this.mode);
    overlay.setInspect(this.inspect);
    overlay.setLineDefault(this.lineDefault);
    overlay.setLineColors({ occlusion: this.lineOcclusionColor, highlight: this.lineHighlightColor });
    this.overlay = overlay;

    this.activeId = null;
    this.activeKind = "box";
    this.drawTool = null;
    this.segLayer = new SegmentLayer(view.surfaces, {
      onSelect: (id, kind) => this.selectEntry(id, kind),
      onContext: (id, kind, x, y) => this.openEntryMenu(id, kind, x, y),
      getActive: () => this.activeId,
      hasNote: (id) => this.hasNote(id),
      onNoteBadge: (id, kind, x, y) => this.activateNote(kind, id, x, y),
      onNoteHover: (id, kind, x, y) => this.hoverNote(kind, id, x, y),
      onNoteLeave: () => this.leaveNote()
    });
    this.segLayer.setData(this.entities);
    this.segLayer.setVisible(this.boxes().length > 0);
    this.segDrawer = new SegmentDrawer(view.surfaces, {
      onBox: (span) => void this.addBoxFromDraw(span),
      onAnchor: (page, x, y) => void this.addAnchor(page, x, y)
    });
    this.transform = new Transform(view.surfaces, {
      getTarget: () => this.transformTarget(),
      onPreview: (span, origin) => this.transformSpan(this.activeId, span, origin),
      onCommit: (span, origin) => {
        this.transformSpan(this.activeId, span, origin);
        void this.persistEntities();
      },
      onCancel: (origin) => {
        const base = this.textScaleBase;
        if (base && base.id === this.activeId && base.origin === origin) {
          this.overlay?.setTextWeight(base.id, base.weight, { silent: true });
        }
        this.textScaleBase = null;
        this.transformSpan(this.activeId, origin, origin);
      },
      onCornerPreview: (index, point) => this.previewQuadCorner(index, point),
      onCornerCommit: (index, point) => {
        this.previewQuadCorner(index, point);
        this.quadDragOrigin = null;
        void this.persistEntities();
      },
      onEdgePreview: (edge, dx, dy) => this.previewQuadEdge(edge, dx, dy),
      onEdgeCommit: (edge, dx, dy) => {
        this.previewQuadEdge(edge, dx, dy);
        this.quadDragOrigin = null;
        void this.persistEntities();
      },
      onQuadCancel: () => this.cancelQuadDrag(),
      onClick: (x, y) => this.clickActiveMark(x, y),
      onContext: (x, y) => {
        if (!this.activeId) return;
        if (this.activeKind === "mark") this.openMarkMenu(this.activeId, x, y);
        else this.openEntryMenu(this.activeId, "box", x, y);
      },
      onDeselect: () => this.clearSelection()
    });
    this.syncInteractivity();
    this.refreshOutline();
    this.refreshNotes();
    this.updateRailVisibility();
  }

  // The entity the transform frame should frame. Only the active entity is
  // ever framed — nothing appears on its own. Anchors are move-only (their
  // width is fixed full-page by construction); a frame gets all eight handles —
  // corners skew it, sides move a whole side in parallel — and every other
  // entity gets the standard eight-handle resize.
  private transformTarget(): TransformTarget | null {
    if (!this.activeId) return null;
    const span =
      this.activeKind === "box" ? this.boxById(this.activeId)?.spans[0] : this.markById(this.activeId)?.spans[0];
    if (!span) return null;
    if (this.activeKind === "box") {
      const box = this.boxById(this.activeId);
      if (box && isAnchor(box)) return { span, handles: [], axis: "y" };
      if (box && isFrame(box)) {
        return {
          span,
          handles: ["nw", "n", "ne", "e", "se", "s", "sw", "w"],
          corners: quadCorners(box),
          skew: !!box.quad
        };
      }
    } else {
      // Ink moves as a whole; resizing a stroke would have to scale its path,
      // which the minimal pen does not support yet. A textbox is just a box, so
      // it resizes normally and only the font keeps its own size.
      const mark = this.markById(this.activeId);
      if (mark && isInk(mark)) return { span, handles: [], axis: "both" };
    }
    return { span, handles: ["nw", "n", "ne", "e", "se", "s", "sw", "w"] };
  }

  // Live corner pull on the active frame. The pre-drag corners are snapshotted on
  // the first preview so a cancel can restore them; the bounding span is kept in
  // sync by setQuadCorner.
  private previewQuadCorner(index: CornerIndex, point: Point): void {
    if (this.activeKind !== "box" || !this.activeId) return;
    const box = this.boxById(this.activeId);
    if (!box || !isFrame(box)) return;
    if (!this.quadDragOrigin) this.quadDragOrigin = quadCorners(box).map((c) => ({ ...c })) as Corners;
    setQuadCorner(box, index, point.x, point.y);
    this.segLayer?.setData(this.entities);
    this.transform?.repaint();
  }

  // Live side pull on the active frame: both corners of the side move by the
  // delta, so the side travels parallel to itself. Applied from the pre-drag
  // snapshot each time, so the drag never compounds.
  private previewQuadEdge(edge: Edge, dx: number, dy: number): void {
    if (this.activeKind !== "box" || !this.activeId) return;
    const box = this.boxById(this.activeId);
    if (!box || !isFrame(box)) return;
    if (!this.quadDragOrigin) this.quadDragOrigin = quadCorners(box).map((c) => ({ ...c })) as Corners;
    applyQuad(box, this.quadDragOrigin);
    moveQuadEdge(box, edge, dx, dy);
    this.segLayer?.setData(this.entities);
    this.transform?.repaint();
  }

  private cancelQuadDrag(): void {
    const box = this.activeId ? this.boxById(this.activeId) : undefined;
    const origin = this.quadDragOrigin;
    this.quadDragOrigin = null;
    if (!box || !origin) return;
    applyQuad(box, origin);
    this.segLayer?.setData(this.entities);
    this.transform?.repaint();
  }

  // Applies a transform result to the active entity. A multi-span entity is
  // moved by the same delta; resize only ever targets the framed first span.
  // The font size a textbox had when the current resize began; see transformSpan.
  private textScaleBase: { id: string; origin: Span; weight: number } | null = null;

  private transformSpan(id: string | null, span: Span, origin: Span): void {
    const entity = this.entities.find((e) => e.id === id);
    if (!entity || !entity.spans[0]) return;
    const dx = span.x - origin.x;
    const dy = span.y - origin.y;
    if (dx === 0 && dy === 0 && span.w === origin.w && span.h === origin.h) return;
    const resized = span.w !== origin.w || span.h !== origin.h;
    // A quad frame moves as a whole: its corners (not the bounding span) are the
    // source of truth, so translate them and let them re-derive the span.
    if (isBox(entity) && entity.quad) {
      if (!resized) translateQuad(entity, dx, dy);
      this.segLayer?.setData(this.entities);
      this.overlay?.repaint();
      return;
    }
    // A textbox resized from a corner (both sides change) scales its font with
    // the box; a side handle only re-wraps. The font is scaled from its
    // pre-drag size so live previews don't compound.
    if (isMark(entity) && isText(entity)) {
      if (this.textScaleBase?.id !== entity.id || this.textScaleBase.origin !== origin) {
        this.textScaleBase = { id: entity.id, origin, weight: entity.weight ?? TEXT_WEIGHT };
      }
      const base = this.textScaleBase.weight;
      const corner = span.w !== origin.w && span.h !== origin.h;
      const k = corner ? Math.min(span.w / origin.w, span.h / origin.h) : 1;
      entity.weight = Math.max(0.004, base * k);
    }
    entity.spans[0] = { ...entity.spans[0], ...span };
    // A moved stroke's points must follow its bounding box.
    if (!resized && isMark(entity) && isInk(entity) && entity.path) {
      entity.path = entity.path.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    }
    // Sibling spans follow a move; a resize (first span only) leaves them put.
    for (let i = 1; !resized && i < entity.spans.length; i++) {
      entity.spans[i] = {
        ...entity.spans[i],
        x: Math.min(1 - entity.spans[i].w, Math.max(0, entity.spans[i].x + dx)),
        y: Math.min(1 - entity.spans[i].h, Math.max(0, entity.spans[i].y + dy))
      };
    }
    this.segLayer?.setData(this.entities);
    this.overlay?.repaint();
  }

  // Clicking the selected mark's frame body reveals it, matching a plain mark
  // click (reveal is the common action; the frame exists for geometry edits).
  // A selected textbox has nothing to reveal: clicking it again edits it, the
  // usual click-to-select, click-again-to-type split.
  private clickActiveMark(x: number, y: number): void {
    if (this.activeKind !== "mark" || !this.activeId) return;
    const mark = this.markById(this.activeId);
    if (!mark) return;
    if (isText(mark)) {
      this.openTextEditor(mark.id, null, x, y);
      return;
    }
    // View state only: reveal() does not persist.
    this.overlay?.reveal(mark.id, !this.overlay.isRevealed(mark.id));
  }

  // Explicit selection wins; otherwise the smallest containing box owns the
  // mark; otherwise it is a free page-level mark.
  private resolveOwner(geom: Span): string {
    if (this.activeKind === "box" && this.activeId) {
      const box = this.boxById(this.activeId);
      if (box && !isAnchor(box)) return box.id;
    }
    const contained = smallestContainingSpan(geom, this.boxes());
    return contained ? contained.id : PAGE_OWNER;
  }

  // Tool-owns-pointer: while a mark tool is active boxes go click-through;
  // while a box tool is active the mark overlay goes click-through.
  private syncInteractivity(): void {
    const markTool = this.mode !== "none";
    const boxTool = !!this.drawTool;
    this.overlay?.setInteractive(!boxTool);
    this.segLayer?.setInteractive(!markTool);
    // The transform frame is chrome for the selected entity, so it hides
    // whenever a tool is drawing or placing marks rather than editing.
    this.transform?.setVisible(!markTool && !boxTool);
  }

  private refreshOutline(): void {
    this.updateRailVisibility();
    // Counts must be set before render so the badges are drawn in one pass.
    this.outline.setInspect(this.inspect, this.inspect ? this.inspectCounts() : new Map());
    // The overlay owns the live marks, so heading highlights come from there,
    // not from this.entities (which only catches up on persist).
    const entities = this.allEntities();
    this.headingSig = this.headingSignature(entities);
    this.outline.render(entities);
    this.outline.setActive(this.activeId);
  }

  // What the outline shows of the marks: which are headings, their titles and
  // where they sit. Mark edits (drag, recolor, remove) fire often and almost
  // never touch this, so the outline is rebuilt only when it changes.
  private headingSig = "";

  private headingSignature(entities: Entity[]): string {
    return entities
      .filter(isHeading)
      .map((m) => {
        const s = m.spans[0];
        return `${m.id}|${m.label}|${s?.page}|${s?.x}|${s?.y}|${s?.w}|${s?.h}`;
      })
      .join(";");
  }

  private syncOutlineHeadings(): void {
    if (this.headingSignature(this.allEntities()) !== this.headingSig) this.refreshOutline();
  }

  // Per-box count of marks the player would resolve to it, so inspect mode
  // reveals questions whose occlusions are owned by a container or the page.
  private inspectCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const box of this.boxes()) {
      if (roleOf(box) !== "question") continue;
      counts.set(box.id, this.marksForBox(box.id).length);
    }
    return counts;
  }

  // The right rail hosts the outline and notes panels on tabs. The outline only
  // makes sense for paged surfaces; notes work for any document kind.
  private updateRailVisibility(): void {
    const outlineSupported = this.view?.kind === "pdf" || this.view?.kind === "image";
    if (!outlineSupported && this.railTab === "outline") this.railTab = "notes";
    // Never show the rail with nothing in it: without a document the outline is
    // meaningless and the notes pages are all empty.
    if (!this.view) this.railOpen = false;

    const ws = this.shell.root.querySelector(".workspace");
    const showRail = this.railOpen && !!this.view;
    this.shell.rail.classList.toggle("hidden", !showRail);
    ws?.classList.toggle("has-rail", showRail);
    this.renderRailTabs(outlineSupported);
    this.shell.outline.classList.toggle("hidden", this.railTab !== "outline");
    this.shell.notes.classList.toggle("hidden", this.railTab !== "notes");
    this.toolbar.setOutline(this.railOpen && outlineSupported && this.railTab === "outline");
    this.toolbar.setNotes(this.railOpen && this.railTab === "notes");
    this.toolbar.setRailActive(this.railOpen && !!this.view);
    if (this.shell.root.classList.contains("is-mobile")) this.applyDrawers();
  }

  // Opening a paged document shows the outline by default until the user has
  // made a rail choice; afterwards their last choice is respected. On mobile the
  // outline is a drawer, so it must not spring open over the document.
  private openRailFor(view: DocView): void {
    if (this.prefs.get().railConfigured) return;
    if (this.shell.root.classList.contains("is-mobile")) return;
    if (view.kind === "pdf" || view.kind === "image") {
      this.railOpen = true;
      this.railTab = "outline";
    }
  }

  private renderRailTabs(outlineSupported: boolean): void {
    this.shell.railTabs.innerHTML = "";
    const tab = (kind: "outline" | "notes", label: string, iconName: "list" | "note"): HTMLButtonElement => {
      const b = document.createElement("button");
      b.className = "rail-tab" + (this.railTab === kind ? " active" : "");
      b.appendChild(icon(iconName, 13));
      const text = document.createElement("span");
      text.textContent = label;
      b.appendChild(text);
      b.title = `show the ${label.toLowerCase()} panel`;
      b.setAttribute("aria-label", b.title);
      b.addEventListener("click", () => {
        this.dismissReview();
        this.railTab = kind;
        this.railOpen = true;
        this.updateRailVisibility();
        void this.prefs.update({ railOpen: true, railTab: kind, railConfigured: true });
      });
      return b;
    };
    if (outlineSupported) this.shell.railTabs.appendChild(tab("outline", "Outline", "list"));
    this.shell.railTabs.appendChild(tab("notes", "Notes", "note"));

    // Collapse the whole rail without hunting for the toolbar button.
    const close = document.createElement("button");
    close.className = "rail-close";
    close.appendChild(icon("x", 15));
    close.title = "collapse panel";
    close.setAttribute("aria-label", "collapse panel");
    close.addEventListener("click", () => {
      this.dismissReview();
      this.railOpen = false;
      this.updateRailVisibility();
      void this.prefs.update({ railOpen: false, railConfigured: true });
    });
    this.shell.railTabs.appendChild(close);
  }

  private toggleRail(kind: "outline" | "notes"): void {
    if (!this.view) return;
    // Asking for a tab by name means leaving the review.
    this.dismissReview();
    if (this.railOpen && this.railTab === kind) {
      this.railOpen = false;
    } else {
      this.railOpen = true;
      this.railTab = kind;
    }
    this.updateRailVisibility();
    void this.prefs.update({ railOpen: this.railOpen, railTab: this.railTab, railConfigured: true });
  }

  private setDockVisible(visible: boolean): void {
    this.toolbar.setDockVisible(visible);
    this.shell.root.classList.toggle("no-dock", !visible);
  }

  // One-button rail toggle for the header: open to the last-used tab (or the
  // default), close if already open. Keeps the rail reachable on mobile without
  // the all-tools sheet.
  private toggleRailPanel(): void {
    if (!this.view) return;
    const outlineSupported = this.view.kind === "pdf" || this.view.kind === "image";
    // Closing the sidebar on desktop ends the review. On mobile the drawer only
    // slides away (as after a jump), so reopening it finds the review again.
    if (this.railOpen && !this.isMobile()) this.dismissReview();
    if (this.railOpen) {
      this.railOpen = false;
    } else {
      this.railOpen = true;
      if (this.railTab === "outline" && !outlineSupported) this.railTab = "notes";
    }
    this.updateRailVisibility();
    void this.prefs.update({ railOpen: this.railOpen, railTab: this.railTab, railConfigured: true });
  }

  private toggleExplorer(): void {
    if (!this.vault) return;
    this.leftCollapsed = !this.leftCollapsed;
    this.applyLeftCollapsed();
    this.toolbar.setExplorer(!this.leftCollapsed);
    // Persist only the desktop collapse state; on mobile the drawer opens
    // transiently and must not rewrite the wide-screen layout choice.
    if (!this.shell.root.classList.contains("is-mobile")) {
      void this.prefs.update({ leftCollapsed: this.leftCollapsed });
    }
  }

  private applyLeftCollapsed(): void {
    this.shell.root.classList.toggle("left-collapsed", this.leftCollapsed);
    this.syncActivityBar();
    if (this.shell.root.classList.contains("is-mobile")) this.applyDrawers();
  }

  private selectEntry(id: string, kind: "box" | "mark"): void {
    this.activeId = id;
    this.activeKind = kind;
    if (kind === "box") this.segLayer?.setVisible(true);
    // Update classes in place; a full re-render here would destroy the row that
    // the user just clicked and swallow the double-click.
    this.outline.setActive(id);
    if (kind === "mark") this.overlay?.scrollToMark(id);
    else this.segLayer?.scrollTo(id);
    this.transform?.repaint();
    if (this.drawTool === "split") {
      const container = this.selectedContainer();
      if (container) this.armSplit(container);
      else this.segDrawer?.resetSplit();
    }
  }

  private clearSelection(): void {
    this.activeId = null;
    this.outline.setActive(null);
    this.transform?.repaint();
  }

  // Right-click menus are spec-driven: add future actions as new entries here.
  private openEntryMenu(id: string, kind: "box" | "mark", clientX: number, clientY: number): void {
    const entry = kind === "mark" ? this.markById(id) : this.boxById(id);
    if (!entry) return;
    this.selectEntry(id, kind);

    const items: ContextMenuEntry[] = [this.reviewMenuItem(id), ...this.sectionColumnItems(id), "separator"];
    if (kind === "box") {
      const box = entry as Box;
      if (isFrame(box)) {
        const inside = this.frameCandidateMarks(box);
        items.push({
          label: "Make cards from marks inside",
          hint: `${inside.length} mark${inside.length === 1 ? "" : "s"}`,
          disabled: inside.length === 0,
          onSelect: () => this.cardsFromFrame(box.id)
        });
        items.push({
          label: "Play cards in frame",
          hint: "flashcards",
          onSelect: () => this.openPlayer(box.id)
        });
      }
      if (roleOf(box) === "questions") {
        items.push({
          label: "Auto-segment inside",
          hint: "find questions",
          onSelect: () => void this.runSegmentation()
        });
      }
      items.push({ label: "Rename label", onSelect: () => this.outline.beginEditActive() });
    } else {
      items.push({ label: "Rename label", onSelect: () => this.outline.beginEditActive() });
    }
    items.push(...this.noteMenuItems(kind, id, clientX, clientY));
    items.push("separator");
    items.push({
      label: kind === "mark" ? "Delete mark" : isFrame(entry as Box) ? "Delete frame" : "Delete box",
      danger: true,
      onSelect: () => void this.deleteEntry(id)
    });

    openContextMenu({ title: this.entryTitle(kind, entry), items }, clientX, clientY);
  }

  // ---- Column layout ------------------------------------------------------

  // The columns that apply at a span: page, then its section, then the book.
  // Built once per batch. With nothing set it never touches the outline, so a
  // document nobody configured pays nothing.
  private columnResolver(): (span: Span | undefined) => number {
    if (!Object.keys(this.columns).length) return () => 1;
    const needsSection = Object.keys(this.columns).some((k) => k !== COLUMNS_BOOK && !k.startsWith("p:"));
    const locate = needsSection ? this.sectionLocator() : null;
    return (span) => {
      if (!span) return 1;
      const section = locate?.(span)?.id ?? null;
      return resolveColumns(this.columns, span.page, section) ?? 1;
    };
  }

  // `value` null clears the entry (inherit). Written straight to the sidecar,
  // so the choice survives without waiting for another edit.
  private setColumns(key: string, value: number | null): void {
    const next = { ...this.columns };
    if (value === null) delete next[key];
    else next[key] = value;
    this.columns = next;
    if (this.store && this.view && this.currentPath) {
      void this.store.saveColumns(this.currentPath, this.view.kind, next);
    }
  }

  // Three radio-style entries for one scope. `inherited` names what "inherit"
  // would resolve to, so the reader can see what clearing the entry does.
  private columnMenuItems(key: string, inherited: string): ContextMenuEntry[] {
    const current = this.columns[key];
    return [
      {
        label: "Columns: inherit",
        hint: inherited,
        checked: current === undefined,
        onSelect: () => this.setColumns(key, null)
      },
      { label: "Columns: single", checked: current === 1, onSelect: () => this.setColumns(key, 1) },
      { label: "Columns: two", checked: current === 2, onSelect: () => this.setColumns(key, 2) }
    ];
  }

  // The section's own entry, with what it would inherit from the book.
  private sectionColumnItems(nodeId: string): ContextMenuEntry[] {
    if (!this.canSetColumns()) return [];
    return ["separator", ...this.columnMenuItems(nodeId, this.columnsText(this.columns[COLUMNS_BOOK]))];
  }

  private columnsText(n: number | undefined): string {
    return n === undefined ? "full width" : n === 1 ? "single" : `${n} columns`;
  }

  // Only a paged document has columns to speak of.
  private canSetColumns(): boolean {
    return !!this.view?.getPageImages;
  }

  // ---- Section review ---------------------------------------------------

  private reviewMenuItem(nodeId: string): ContextMenuEntry {
    const n = this.reviewItems(nodeId).length;
    return {
      label: "Review highlights",
      hint: n ? String(n) : "none yet",
      disabled: n === 0,
      onSelect: () => this.openReview(nodeId)
    };
  }

  // Right-click on an outline row. A heading row is a highlight underneath,
  // but its page menu (reveal, recolor, convert, make card, delete) is about
  // the mark, not the section, so it gets a section menu with one way back to
  // the full page menu.
  private openOutlineRowMenu(id: string, x: number, y: number): void {
    if (looseNodeId(id) !== null) {
      this.openLooseRowMenu(id, x, y);
      return;
    }
    const mark = this.markById(id);
    if (mark) this.openHeadingMenu(mark, x, y);
    else this.openEntryMenu(id, "box", x, y);
  }

  private openHeadingMenu(mark: Mark, x: number, y: number): void {
    const id = mark.id;
    this.selectEntry(id, "mark");
    const items: ContextMenuEntry[] = [
      this.reviewMenuItem(id),
      this.studyMenuItem(id),
      ...this.sectionColumnItems(id),
      "separator",
      { label: "Rename", hint: "# for level", onSelect: () => this.editHeadingTitle(id) },
      ...this.noteMenuItems("mark", id, x, y),
      "separator",
      {
        label: "Edit highlight on page…",
        hint: "full menu",
        onSelect: () => this.openMarkMenu(id, x, y)
      },
      { label: "Remove from outline", onSelect: () => this.overlay?.setHeading(id, null) }
    ];
    const title = mark.label.replace(/^#+\s*/, "").trim() || "heading";
    const page = mark.spans[0]?.page ?? 0;
    openContextMenu({ title: `${title} · p${page + 1}`, items }, x, y);
  }

  // The "Ungrouped" row under a section: loose cards, nothing to edit.
  private openLooseRowMenu(id: string, x: number, y: number): void {
    openContextMenu({ title: "Ungrouped cards", items: [this.studyMenuItem(id)] }, x, y);
  }

  private studyMenuItem(id: string): ContextMenuEntry {
    const n = this.deckCards(id).length;
    return {
      label: "Study cards",
      hint: n ? String(n) : "none yet",
      disabled: n === 0,
      onSelect: () => this.playDeck(id)
    };
  }

  // Right-click on the outline's header or empty space.
  private openOutlineMenu(x: number, y: number): void {
    openContextMenu(
      {
        title: "Outline",
        items: [
          { label: "Expand all", onSelect: () => this.outline.expandAll() },
          { label: "Collapse all", onSelect: () => this.outline.collapseAll() },
          ...(this.canSetColumns()
            ? [
                "separator" as const,
                ...this.columnMenuItems(COLUMNS_BOOK, "full width")
              ]
            : []),
          "separator",
          { label: "Auto-segment", hint: "find questions", onSelect: () => void this.runSegmentation() }
        ]
      },
      x,
      y
    );
  }

  // Every highlight and occlusion in an outline section, in reading order. The
  // section is the band from the node's start to the next outline entry that is
  // not inside it, so sub-headings are included and marks owned by no box still
  // count. A reveal group is one item.
  private reviewItems(nodeId: string): ReviewItem[] {
    const entities = this.allEntities();
    const tree = buildOutlineTree(entities);
    const node = findNode(tree, nodeId);
    if (!node) return [];

    const flat: OutlineNode[] = [];
    const walk = (nodes: OutlineNode[]): void => {
      for (const n of nodes) {
        flat.push(n);
        walk(n.children);
      }
    };
    walk(tree);
    const inside = new Set<string>();
    const mark = (n: OutlineNode): void => {
      inside.add(n.id);
      n.children.forEach(mark);
    };
    mark(node);

    const readAt = readingOrder(entities);
    const spanOf = new Map(entities.map((e) => [e.id, e.spans[0]] as const));
    const posOfNode = (n: OutlineNode): ReadingPos | null => {
      const span = spanOf.get(n.id);
      return span ? readAt(span) : null;
    };
    const FIRST: ReadingPos = { page: -1, slot: -1, col: -1, y: -1 };
    const start = tree[0]?.id === node.id ? FIRST : posOfNode(node);
    if (!start) return [];
    const after = flat.find((n, i) => i > flat.indexOf(node) && !inside.has(n.id));
    const end = after ? posOfNode(after) : null;

    const picked = this.marks()
      .filter((m) => (isHighlight(m) || isOcclusion(m)) && !isInk(m) && m.spans[0])
      .map((m) => ({ m, pos: readAt(m.spans[0]) }))
      .filter(({ pos }) => compareReading(pos, start) >= 0 && (!end || compareReading(pos, end) < 0))
      .sort((a, b) => compareReading(a.pos, b.pos));

    const columnsOf = this.columnResolver();
    const out: ReviewItem[] = [];
    const doneGroups = new Set<string>();
    for (const { m } of picked) {
      if (m.groupId) {
        if (doneGroups.has(m.groupId)) continue;
        doneGroups.add(m.groupId);
      }
      const members = m.groupId ? groupMembers(this.marks(), m) : [m];
      const kind = isHighlight(m) ? "highlight" : "occlusion";
      const color = (m.color ?? (kind === "highlight" ? HIGHLIGHT_COLOR : DEFAULT_OCCLUSION_COLOR)).toLowerCase();
      const note = this.notes.find((n) => n.target === m.id || (m.groupId && n.target === m.groupId));
      out.push({
        id: m.id,
        kind,
        color,
        page: m.spans[0].page,
        spans: members.flatMap((g) => g.spans),
        columns: columnsOf(m.spans[0]),
        order: out.length,
        note: note?.body.trim() || undefined
      });
    }
    return out;
  }

  private openReview(nodeId: string): void {
    if (!this.view?.getPageImages) {
      window.alert("Section review supports PDFs.");
      return;
    }
    const items = this.reviewItems(nodeId);
    if (!items.length) {
      window.alert("No highlights or occlusions in this section yet.");
      return;
    }
    const node = findNode(buildOutlineTree(this.allEntities()), nodeId);
    const title = node ? parseLabel(node.label).text || "Section" : "Section";
    // Opening a second review swaps the content; the first opening's return
    // state is kept, so one Back still gets all the way out.
    if (!this.reviewPanel.isOpen() || !this.reviewReturn) {
      this.reviewReturn = { railOpen: this.railOpen };
    }
    this.reviewPanel.start(title, items, this.prefs.get().reviewColorOrder ?? []);
    // Not persisted: Back closes the sidebar again if it was closed.
    if (!this.railOpen) {
      this.railOpen = true;
      this.updateRailVisibility();
    }
  }

  // A review card was clicked or stepped to. On mobile the drawer would hide
  // the page, so it slides away; the review is still there when it reopens.
  private reviewJump(id: string): void {
    this.selectEntry(id, "mark");
    if (this.isMobile() && this.railOpen) {
      this.railOpen = false;
      this.updateRailVisibility();
    }
  }

  private restoreFromReview(): void {
    const back = this.reviewReturn;
    this.reviewReturn = null;
    if (!back || back.railOpen === this.railOpen) return;
    this.railOpen = back.railOpen;
    this.updateRailVisibility();
  }

  private isMobile(): boolean {
    return this.shell.root.classList.contains("is-mobile");
  }

  // The reader moved on from the review themselves (picked a rail tab, closed
  // the sidebar): close it and keep their choice instead of restoring.
  private dismissReview(): void {
    if (!this.reviewPanel?.isOpen()) return;
    this.reviewReturn = null;
    this.reviewPanel.close();
  }

  // Makes a highlight an outline entry. A highlight made from selected text is
  // named by that text at creation; any other has no text to borrow, so the
  // title is typed straight into its new outline row.
  private promoteHighlight(id: string): void {
    const mark = this.markById(id);
    if (!mark || !this.overlay) return;
    this.selectEntry(id, "mark");
    this.overlay.setHeading(id, mark.label);
    if (!mark.label.trim()) this.editHeadingTitle(id);
  }

  private editHeadingTitle(id: string): void {
    // The title is typed in the outline row, which the review would cover.
    this.dismissReview();
    this.selectEntry(id, "mark");
    if (!this.railOpen || this.railTab !== "outline") {
      this.railOpen = true;
      this.railTab = "outline";
      this.updateRailVisibility();
    }
    this.refreshOutline();
    this.outline.beginEditActive();
  }

  private openMarkMenu(id: string, clientX: number, clientY: number): void {
    const mark = this.markById(id);
    if (!mark) return;
    const ink = isInk(mark);
    const text = isText(mark);
    const image = isImage(mark);
    const kindLabel = ink
      ? "Ink"
      : text
        ? "Text"
        : image
          ? "Image"
          : markKind(mark) === "highlight"
            ? "Highlight"
            : "Occlusion";
    const ownerBox = mark.owner !== PAGE_OWNER ? this.boxById(mark.owner) : undefined;
    const ownerName = ownerBox ? this.boxText(ownerBox) : "page";
    const grouped = isGrouped(this.marks(), mark);
    const groupCount = mark.groupId ? groupMembers(this.marks(), mark).length : 1;
    const groupHint = grouped ? `reveals with ${groupCount - 1} other${groupCount - 1 === 1 ? "" : "s"}` : "treat as one";
    const items: ContextMenuEntry[] = [
      {
        label: "Select / transform",
        hint: ink ? "move" : "move · resize",
        onSelect: () => this.selectEntry(id, "mark")
      },
    ];
    // A heading highlight stands in the outline, so it can be reviewed like a box.
    if (isHeading(mark)) items.unshift(this.reviewMenuItem(id), ...this.sectionColumnItems(id), "separator");
    // A textbox and an image are content, not covers: they never hide anything,
    // so Reveal is meaningless and editing replaces the source instead.
    if (text) {
      items.push({
        label: "Edit text…",
        onSelect: () => this.openTextEditor(id, null, clientX, clientY)
      });
      const current = mark.weight ?? TEXT_WEIGHT;
      const step = (k: number) => () => {
        this.overlay?.setTextWeight(id, Math.max(0.004, current * k));
      };
      items.push({ label: "Bigger text", hint: "+20%", onSelect: step(1.2) });
      items.push({ label: "Smaller text", hint: "−20%", onSelect: step(1 / 1.2) });
      for (const [label, weight] of TEXT_SIZES) {
        items.push({
          label: `Size: ${label}`,
          checked: Math.abs(current - weight) < 1e-6,
          onSelect: () => this.overlay?.setTextWeight(id, weight)
        });
      }
    } else if (image) {
      const source = mark.image?.source;
      const note = source?.kind === "drawing" ? this.notes.find((n) => n.drawing === source.id) : undefined;
      if (source?.kind === "drawing" && note) {
        items.push({
          label: "Edit drawing…",
          hint: "excalidraw",
          onSelect: () => void this.openDrawingTarget(note.targetKind, note.target)
        });
      }
    } else {
      const shown = this.overlay?.isRevealed(id) ?? false;
      items.push({
        label: shown ? "Hide" : "Reveal",
        onSelect: () => this.overlay?.reveal(id, !shown)
      });
    }
    items.push(...this.noteMenuItems("mark", id, clientX, clientY));
    if (!image) {
      items.push({
        label: mark.cue ? "Edit cue…" : "Add cue…",
        hint: "card question side",
        onSelect: () => this.openCueEditor(id, { x: clientX, y: clientY })
      });
    }
    // Grouping: a plain mark can join the last swipe's group (the fast path) or
    // merge with the currently selected mark; a grouped mark can leave or be
    // dissolved. These are what make a mis-grouped line fixable. Images are
    // standalone content, so they never join.
    if (image) {
      // no grouping controls
    } else if (grouped) {
      items.push({
        label: "Remove whole group",
        hint: `${groupCount} lines`,
        danger: true,
        onSelect: () => void this.removeMarkGroup(id)
      });
      items.push({
        label: "Ungroup these lines",
        hint: groupHint,
        onSelect: () => void this.ungroupMark(id)
      });
    } else {
      const selected = this.activeKind === "mark" && this.activeId && this.activeId !== id ? this.markById(this.activeId) : undefined;
      if (selected) {
        items.push({
          label: `Group with selected ${this.markKindWord(selected)}`,
          hint: "one answer",
          onSelect: () => void this.groupMarks(id, selected.id)
        });
      }
      const last = this.overlay?.lastLineId();
      items.push({
        label: "Group with last line",
        hint: "same as shift-swipe",
        disabled: !last || last === id,
        onSelect: () => {
          if (last) void this.groupMarks(id, last);
        }
      });
    }
    // Ink is a stroke, not a cover; it cannot be flipped to occlusion/highlight.
    // Text and image placements are content the same way.
    if (!ink && !text && !image) {
      items.push({
        label: markKind(mark) === "occlusion" ? "Convert to highlight" : "Convert to occlusion",
        hint: grouped ? "whole group" : undefined,
        onSelect: () => {
          this.overlay?.setKind(id, markKind(mark) === "occlusion" ? "highlight" : "occlusion");
          void this.persist();
        }
      });
    }
    if (!image) {
      items.push("separator");
      const names = ["Blue", "Yellow", "Green", "Pink", "Purple"];
      MARK_PALETTE.forEach((color, i) => {
        items.push({
          label: names[i] ?? color,
          swatch: color,
          onSelect: () => {
            this.overlay?.setColor(id, color);
            void this.persist();
          }
        });
      });
      items.push({
        label: "Custom color…",
        onSelect: () =>
          this.pickMarkColor(
            id,
            mark.color ??
              (ink
                ? INK_COLOR
                : markKind(mark) === "highlight"
                  ? HIGHLIGHT_COLOR
                  : DEFAULT_OCCLUSION_COLOR)
          )
      });
    }
    // Attach to the selected box, or detach back to page scope.
    if (ownerBox) {
      items.push({
        label: `Detach from ${this.ownerLabel(mark.owner)}`,
        onSelect: () => {
          this.overlay?.setOwner(id, PAGE_OWNER);
          void this.persist();
          this.refreshOutline();
        }
      });
    } else if (this.activeKind === "box" && this.activeId) {
      const target = this.boxById(this.activeId);
      if (target) {
        items.push({
          label: `Attach to "${this.boxText(target)}"`,
          onSelect: () => {
            this.overlay?.setOwner(id, target.id);
            void this.persist();
            this.refreshOutline();
          }
        });
      }
    }
    // Snap to the smallest containing box, fixing container/page owners.
    const span = mark.spans[0];
    const container = span ? smallestContainingSpan(span, this.boxes()) : null;
    if (container && container.id !== mark.owner) {
      items.push({
        label: `Snap to containing ${this.ownerLabel(container.id)}`,
        hint: "fix attachment",
        onSelect: () => {
          this.overlay?.setOwner(id, container.id);
          void this.persist();
          this.refreshOutline();
        }
      });
    }
    // Any highlight can stand in the outline. Occlusions are excluded: the title
    // would spell out the answer the mark exists to hide.
    if (!ink && !text && !image && markKind(mark) === "highlight") {
      items.push("separator");
      if (isHeading(mark)) {
        items.push({
          label: "Rename outline entry",
          hint: "# for level",
          onSelect: () => this.editHeadingTitle(id)
        });
        items.push({
          label: "Remove from outline",
          onSelect: () => this.overlay?.setHeading(id, null)
        });
      } else {
        items.push({
          label: "Add to outline",
          hint: "reading order",
          onSelect: () => this.promoteHighlight(id)
        });
      }
    }
    // Ink, text and images are not answer surfaces, so they cannot become cards.
    if (!ink && !text && !image)
      items.push("separator", ...this.cardMenuItems(mark, clientX, clientY));
    items.push({
      label: grouped ? "Remove this line only" : "Remove",
      danger: true,
      onSelect: () => {
        this.overlay?.remove(id);
        void this.persist();
        void this.dropReviewRows([id]);
      }
    });
    openContextMenu({ title: `${kindLabel} · ${ownerName}`, items }, clientX, clientY);
  }

  // ---- Cards ------------------------------------------------------------

  // A short noun for a mark's kind, for menu labels ("Group with selected
  // highlight"). Ink is included for completeness though card grouping never
  // reaches it.
  private markKindWord(mark: Mark): string {
    if (isInk(mark)) return "ink";
    if (isText(mark)) return "text";
    if (isImage(mark)) return "image";
    return markKind(mark) === "highlight" ? "highlight" : "occlusion";
  }

  // A mark becomes a flashcard only when the user says so; there is no
  // automatic promotion. The `card` object holds explicit box ids: a context
  // (question side) and a frame (crop clip).
  private cardMenuItems(mark: Mark, clientX: number, clientY: number): ContextMenuEntry[] {
    const items: ContextMenuEntry[] = [];
    // A group holds one card, on its lead member. The menu is opened from any
    // member, so it reads and edits the group's card, not just this mark's.
    const grouped = isGrouped(this.marks(), mark);
    const cardHolder = grouped ? (groupMembers(this.marks(), mark).find(isCard) ?? mark) : mark;
    if (!cardHolder.card) {
      items.push({
        label: grouped ? "Make this group a card" : "Make card",
        hint: "flashcard",
        onSelect: () => {
          this.setCard(cardHolder.id, {});
          this.refreshOutline();
        }
      });
      return items;
    }

    const contextName = cardHolder.card.context ? this.ownerLabel(cardHolder.card.context) : "band (default)";
    const frameName = cardHolder.card.frame ? this.ownerLabel(cardHolder.card.frame) : "none";
    items.push({ label: `Card context: ${contextName}`, disabled: true, onSelect: () => undefined });
    items.push({
      label: "Clear context",
      disabled: !cardHolder.card.context,
      onSelect: () => this.setCardContext(cardHolder.id, null)
    });
    const selected = this.selectedBox();
    if (selected) {
      items.push({
        label: `Use selected "${this.boxText(selected)}" as context`,
        onSelect: () => this.setCardContext(cardHolder.id, selected.id)
      });
    }

    const choices = this.cardFrameChoices(cardHolder);
    items.push({ label: `Card frame: ${frameName}`, disabled: true, onSelect: () => undefined });
    if (cardHolder.card.frame) {
      items.push({
        label: "Clear frame",
        onSelect: () => this.setCardContext(cardHolder.id, undefined, null)
      });
    }
    if (choices.length) {
      items.push({
        label: "Choose frame…",
        hint: `${choices.length} on this page`,
        onSelect: () => this.openCardFrameMenu(cardHolder.id, mark.id, clientX, clientY)
      });
    }

    items.push("separator");
    items.push({
      label: "Open in play…",
      hint: "this card",
      onSelect: () => this.playCards([cardHolder])
    });
    items.push({
      label: "Remove card",
      danger: true,
      onSelect: () => this.setCard(cardHolder.id, null)
    });
    return items;
  }

  // Frames a card can be clipped by: the ones on the card's own page, the most
  // likely pick first. `cardCrop` intersects the frame's raw x/y/w/h and
  // `intersect` ignores the page, so a frame from another page would silently
  // clip to that frame's coordinates here — a crop of unrelated geometry.
  // Restricting the list to the card's page keeps every offered choice real.
  private cardFrameChoices(cardHolder: Mark): Box[] {
    const pages = new Set(
      groupMembers(this.marks(), cardHolder).flatMap((m) => m.spans.map((s) => s.page))
    );
    return frames(this.boxes())
      .filter((f) => f.spans.some((s) => pages.has(s.page)))
      .filter((f) => f.id !== cardHolder.card?.frame)
      .sort(
        (a, b) =>
          Number(!this.frameHoldsCard(a, cardHolder)) -
            Number(!this.frameHoldsCard(b, cardHolder)) ||
          (a.spans[0]?.y ?? 0) - (b.spans[0]?.y ?? 0)
      );
  }

  // A grouped card is several marks, so a frame counts as holding it when it
  // holds any member — the same rule `frameCandidateMarks` uses.
  private frameHoldsCard(frame: Box, cardHolder: Mark): boolean {
    return groupMembers(this.marks(), cardHolder).some((m) => containsMark(frame, m));
  }

  // The frame picker, opened in place over the mark menu (no submenu primitive;
  // `openLineColorMenu` follows the same pattern). Kept separate so a page with
  // many frames cannot push the rest of the mark menu — Remove in particular —
  // off the screen.
  private openCardFrameMenu(
    cardHolderId: string,
    reopenId: string,
    clientX: number,
    clientY: number
  ): void {
    const cardHolder = this.markById(cardHolderId);
    if (!cardHolder) return;
    const items: ContextMenuEntry[] = this.cardFrameChoices(cardHolder).map((f) => ({
      label: this.boxText(f),
      hint: this.frameHoldsCard(f, cardHolder) ? "contains" : undefined,
      onSelect: () => {
        this.setCardContext(cardHolderId, undefined, f.id);
        this.openMarkMenu(reopenId, clientX, clientY);
      }
    }));
    items.push("separator");
    items.push({
      label: "Back",
      hint: "card menu",
      onSelect: () => this.openMarkMenu(reopenId, clientX, clientY)
    });
    openContextMenu({ title: "Clip this card to frame", items }, clientX, clientY);
  }

  // The box currently selected in the outline/page, when it is a real
  // container (never an anchor or a frame).
  private selectedBox(): Box | null {
    if (this.activeKind !== "box" || !this.activeId) return null;
    const box = this.boxById(this.activeId);
    if (!box || isAnchor(box) || isFrame(box)) return null;
    return box;
  }

  // `undefined` leaves a field alone; `null` clears it. Clearing needs its own
  // case because a setter that only ever assigned would make "Clear frame" a
  // no-op — it would rewrite the card exactly as it already was.
  private setCardContext(
    markId: string,
    context: string | null | undefined,
    frame?: string | null
  ): void {
    const mark = this.markById(markId);
    if (!mark) return;
    const card: Card = { ...(mark.card ?? {}) };
    if (context === null) delete card.context;
    else if (context !== undefined) card.context = context;
    if (frame === null) delete card.frame;
    else if (frame !== undefined) card.frame = frame;
    mark.card = card;
    this.overlay?.repaint();
    void this.persist();
    this.refreshOutline();
  }

  private setCard(markId: string, card: Card | null): void {
    const mark = this.markById(markId);
    if (!mark) return;
    if (card) mark.card = card;
    else delete mark.card;
    // A group is one answer, so it is one card. `uniqueGroupCards` keeps the
    // first member's card, so when the user makes a *different* member a card
    // the explicit choice has to win: clear the siblings first, then let the
    // backstop below catch any leftover.
    if (card && mark.groupId) {
      for (const m of groupMembers(this.marks(), mark)) {
        if (m.id !== markId) delete m.card;
      }
    }
    uniqueGroupCards(this.marks());
    this.overlay?.repaint();
    void this.persist();
    // A mark that is no longer a card has no schedule to keep. The mark itself
    // stays; only its review row goes.
    if (!card) void this.dropReviewRows([markId]);
    this.refreshOutline();
  }

  // The frame a card is really clipped by, or null when it is not clipped at all.
  // A card stores the frame's *id*, so deleting that frame leaves the id behind.
  // Such a card would otherwise be invisible to every frame's deck (they match on
  // exact id) and skipped by the bulk action below — while `cardCrop` already
  // ignores a frame it cannot resolve. Treating an unresolvable id as no clip
  // makes deck membership and adoption agree with what the crop already does.
  private liveFrameIdOf(mark: Mark): string | null {
    const id = mark.card?.frame;
    if (!id) return null;
    const box = this.boxById(id);
    return box && isFrame(box) ? id : null;
  }

  // Marks a bulk "make cards" over a frame would adopt: everything geometrically
  // inside it that no frame already clips. A mark already framed by another frame
  // keeps its clip — the same non-destructive rule ownership follows — so nesting
  // one frame inside another never steals the inner frame's cards.
  private frameCandidateMarks(frame: Box): Mark[] {
    return this.allEntities()
      .filter(isMark)
      .filter((m) => this.liveFrameIdOf(m) === null && containsMark(frame, m));
  }

  // Bulk authoring: every mark inside a frame becomes a card clipped by it. The
  // question side is left to the default band; clipped to the frame that band is
  // exactly the frame's slice at the mark's height, which is what occluding one
  // line of a scanned column wants — no per-card context to assign by hand.
  private cardsFromFrame(frameId: string): void {
    const frame = this.boxById(frameId);
    if (!frame) return;
    for (const mark of this.frameCandidateMarks(frame)) {
      mark.card = { ...(mark.card ?? {}), frame: frame.id };
    }
    this.overlay?.repaint();
    void this.persist();
    this.refreshOutline();
  }

  // Plays an explicit list of card marks, cropping each by its derived card
  // crop. Order is document position (page, then y).
  private playCards(marks: Mark[]): void {
    if (!this.view?.getPageImages) {
      window.alert("Play mode supports PDFs.");
      return;
    }
    const cards = marks.filter(isCard);
    if (!cards.length) {
      window.alert("No cards in this scope. Make a mark a card first.");
      return;
    }
    cards.sort((a, b) => {
      const pa = a.spans[0]?.page ?? 0;
      const pb = b.spans[0]?.page ?? 0;
      return pa - pb || (a.spans[0]?.y ?? 0) - (b.spans[0]?.y ?? 0);
    });
    const entities = this.allEntities();
    const columnsOf = this.columnResolver();
    const items = cards.map((m) => {
      const frameId = this.liveFrameIdOf(m);
      const frame = frameId ? this.boxById(frameId) : undefined;
      return {
        id: m.id,
        label: m.label.replace(/^#+\s*/, "") || "card",
        span: m.spans[0] ?? null,
        crop: cardCrop(m, entities, columnsOf(m.spans[0])),
        // The frame bounds the up/down context reveal, so it cannot grow into
        // the neighbouring column. Frame-less cards are unbounded (page edge).
        bounds: frame?.spans[0] ?? null,
        // A skewed (quad) frame clips the crop to its true outline; a rectangular
        // frame needs no clip, since `bounds` already is the rectangle.
        clip: frame?.quad ?? null,
        cue: m.cue
      };
    });
    this.player.start(this.reviewOrder(items));
  }

  // Alt+click: reveal the mark in place and offer its ratings as a small
  // popover. Grading there creates the card (see gradeCard); dismissing leaves
  // the mark untouched. A grouped mark uses the group's existing card, so the
  // same answer is never authored twice.
  private openInlineRating(id: string, rect: DOMRect): void {
    const mark = this.markById(id);
    if (!mark || isInk(mark) || isText(mark) || isImage(mark)) return;
    const holder = groupMembers(this.marks(), mark).find(isCard) ?? mark;
    this.overlay?.reveal(holder.id, true);
    const previews = this.cardPreviews(holder.id);
    if (!previews) return;
    openRatingPopover({
      anchor: { x: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom },
      previews,
      onGrade: (grade) => void this.gradeCard(grade, holder.id)
    });
  }

  // The modal's un-card control: the mark stays on the page, only `card` and its
  // schedule row go, so it drops out of every deck and sitting.
  private removeCardFromPlayer(id: string): void {
    this.setCard(id, null);
  }

  /**
   * Reorders a card list into a study session: overdue first, then new, with
   * not-yet-due cards dropped. Falls back to the caller's order when this is not
   * a paged document or the review store has not loaded.
   *
   * This is the deck seam: because it takes ids rather than a box, the outline
   * can later pass any branch's cards through the same function.
   */
  private reviewOrder(items: PlayerItem[]): PlayerItem[] {
    if (!this.currentDeck) return items;
    const rows = this.reviewRows();
    const order = buildQueue(
      items.map((item) => item.id),
      rows,
      Date.now()
    );
    if (order.length === 0) return items;
    const byId = new Map(items.map((item) => [item.id, item]));
    const ordered = order
      .map((card) => byId.get(card.markId))
      .filter((item): item is PlayerItem => !!item);
    // A scope where nothing is due yet still plays, in document order: an
    // explicit play is a request to see these cards, not only the due ones.
    return ordered.length ? ordered : items;
  }

  /**
   * Session order for a set of card ids, so the player's shuffle toggle can be
   * answered without the player knowing anything about due dates. "Same priority"
   * means the same tier — every overdue card, or every new one — and only cards
   * within a tier are shuffled, so a new card never overtakes an overdue one.
   */
  private reorderCards(ids: string[], random: boolean): string[] {
    if (!this.currentDeck) return ids;
    const rows = this.reviewRows();
    const deck = buildQueue(ids, rows, Date.now());
    // buildQueue drops cards that are not ready, and a session only ever holds
    // ready ones; a short result means something unexpected, so keep the caller's
    // order rather than risk losing a card.
    if (deck.length !== ids.length) return ids;
    const ordered = random ? shuffleWithinTiers(deck, Math.random) : deck;
    return ordered.map((card) => card.markId);
  }

  /**
   * The workload histogram a grading session balances against: every row the
   * document has, not just the cards on screen, so long intervals spread across
   * the whole document rather than piling onto the day after this session.
   */
  private sessionWorkload(): ReturnType<typeof workloadFrom> | undefined {
    if (!this.currentDeck) return undefined;
    const rows = this.reviewRows();
    return workloadFrom(Object.keys(rows), rows, Date.now());
  }

  /** Grade-button labels for a card, or null when it is not a mark. */
  private cardPreviews(id: string): Record<ReviewGrade, string> | null {
    const mark = this.markById(id);
    if (!mark) return null;
    const rows = this.reviewRows();
    const previews = previewIntervals({
      row: rows[id] ?? null,
      now: Date.now(),
      workload: this.sessionWorkload()
    });
    return formatPreviews(previews);
  }

  /** Marks that reveal together with this card, for bury-siblings. */
  private siblingCardIds(id: string): string[] {
    const mark = this.markById(id);
    if (!mark?.groupId) return [];
    // Every other member of the group, regardless of which one holds the card:
    // the group is the answer, so none of its lines should be asked separately.
    return groupMembers(this.marks(), mark)
      .filter((m) => m.id !== id)
      .map((m) => m.id);
  }

  /** Records a grade. The player has already advanced past the card. */
  private async gradeCard(grade: ReviewGrade, id: string): Promise<void> {
    if (!this.learner || !this.currentDeck) return;
    const mark = this.markById(id);
    if (!mark) return;
    // Grading an uncarded mark is the inline rating path: the rating is the
    // commitment, so the card is created only now. Dismissing the popover
    // leaves the mark untouched.
    if (!isCard(mark)) this.setCard(id, {});
    const now = Date.now();
    const row = await this.learner.grade({
      deck: this.currentDeck,
      markId: id,
      grade,
      workload: this.sessionWorkload(),
      now
    });
    // A sub-day step is a learning step, not a finished card: hand it back so the
    // sitting can show it again once its due time arrives (see Player.promote).
    // Anything longer is progress and stays out until a later session finds it due.
    if (row.due - now < DAY_MS) this.player.enqueueRelearn(id, row.due);
    // Counts (and the grade previews for the rest of the session) shifted.
    this.refreshOutline();
  }

  private renderAccount(): void {
    if (!this.account.enabled) {
      this.toolbar.setAccount(null);
      return;
    }
    const user = this.account.user;
    if (!user) {
      this.toolbar.setAccount("sign in", "sign in to sync study progress");
      return;
    }
    this.toolbar.setAccount(user.email, `${user.email}: ${this.syncLabel()}`);
  }

  private syncLabel(): string {
    const s = this.account.status;
    if (!s) return "not syncing";
    if (s.state === "syncing") return "syncing…";
    if (s.state === "offline") return "offline, will sync when back";
    if (s.state === "error") return `sync error: ${s.message}`;
    return `synced ${new Date(s.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  }

  private openAccount(): void {
    const user = this.account.user;
    if (!user) {
      void openSignIn((mode, email, password) => this.account.signIn(mode, email, password));
      return;
    }
    // The control usually sits in the overflow menu, which has closed by now;
    // anchor the menu under the toolbar's right edge.
    const bar = this.shell.root.querySelector(".toolbar")?.getBoundingClientRect();
    const x = (bar?.right ?? window.innerWidth) - 8;
    const y = (bar?.bottom ?? 44) + 4;
    openContextMenu(
      {
        title: user.email,
        items: [
          { label: this.syncLabel(), onSelect: () => {}, disabled: true },
          { label: "Sync now", onSelect: () => this.account.syncNow() },
          { label: "Sign out", onSelect: () => void this.account.signOut(false) },
          {
            label: "Sign out and remove progress from this device",
            danger: true,
            onSelect: () => {
              if (window.confirm("Remove this account's study progress from this device? It stays in your account.")) {
                void this.account.signOut(true);
              }
            }
          }
        ]
      },
      x,
      y
    );
  }

  /**
   * Switches study progress to another profile's store (signed out, or a
   * signed-in account). The open document's deck is reloaded from it.
   */
  private useLearner(next: LearnerStore): void {
    this.learner?.close();
    this.learner = next;
    // Remote events (another device, another tab) can land at any time; redraw
    // the counts when they touch the open deck.
    next.onChange((decks) => {
      if (!this.currentDeck || !decks.has(this.currentDeck)) return;
      this.refreshOutline();
      this.scheduleMirror();
    });
    const deck = this.currentDeck;
    const path = this.currentPath;
    if (deck && path) {
      void (async () => {
        await next.load(deck);
        await this.mergeVaultCopy(path, deck, next);
        if (this.currentDeck === deck) this.refreshOutline();
      })();
    }
  }

  /**
   * Resolves the open document's deck id and loads its progress. Also carries
   * over a pre-sync review file the first time this profile sees the deck.
   */
  private async attachDeck(
    path: string,
    kind: DocView["kind"],
    handle: FileSystemFileHandle,
    seq: number
  ): Promise<void> {
    if (!this.store || !this.learner || !this.vault || kind === "json") return;
    let deck: string;
    try {
      const [model, source] = await Promise.all([
        this.store.load(path, kind),
        handle.getFile().then((file) => sourceOf(`${this.vault!.id}|${path}`, file))
      ]);
      const identity = resolveIdentity(model, source);
      // Annotations without a recorded hash cannot be found after a move, so
      // record it now rather than waiting for the next edit. Only for real
      // annotations: opening a bare PDF must not create a sidecar for it.
      if (identity.filled && (model.entities.length || model.notes.length)) {
        await this.store.persist(path);
      }
      if (identity.mismatch) {
        console.warn(`${path}: annotations were authored against a different version of this file`);
      }
      deck = identity.deckId;
    } catch (err) {
      console.error(`Could not identify ${path}; progress is unavailable`, err);
      return;
    }
    if (seq !== this.loadSeq) return;
    const learner = this.learner;
    await learner.load(deck);
    await this.mergeVaultCopy(path, deck, learner);
    const flag = `legacy-imported:${deck}`;
    if (!(await learner.db.getMeta<boolean>(flag))) {
      const rows = await readLegacyReview(this.vault.handle, path, { beside: !!this.vault.single });
      if (rows) await learner.importRows(deck, rows);
      await learner.db.setMeta(flag, true);
    }
    // Legacy rows just imported belong in the vault copy too.
    this.queueMirror(path, deck, learner);
    if (seq !== this.loadSeq || learner !== this.learner) return;
    this.currentDeck = deck;
  }

  /**
   * Re-files the sidecar of a document that was moved, renamed or copied
   * outside the app (see SidecarStore.relink). Cheap when nothing moved: one
   * name lookup; the hash (cached) and the index scan run only on a miss.
   */
  private async relinkSidecar(path: string, kind: DocView["kind"], handle: FileSystemFileHandle): Promise<void> {
    const store = this.store;
    const vault = this.vault;
    if (!store || !vault || kind === "json") return;
    try {
      if (await store.exists(path)) return;
      const source = await sourceOf(`${vault.id}|${path}`, await handle.getFile());
      const result = await store.relink(path, kind, source.sha256, vault.id, (p) => fileExists(vault.handle, p));
      if (!result) return;
      console.info(`${path}: annotations ${result.moved ? "moved" : "copied"} from ${result.from}`);
      if (result.moved && vault.single) await moveBesideMirrors(vault.handle, result.from, path);
    } catch (err) {
      console.error(`${path}: could not look for moved annotations`, err);
    }
  }

  /**
   * Merges the vault copy of a deck's progress with the browser's, both ways:
   * events only the file has (the browser lost them: cleared site data, a
   * different browser) are adopted, then the file is rewritten from the result
   * if it lacks anything. The deck must already be loaded in `learner`.
   */
  private async mergeVaultCopy(docPath: string, deck: string, learner: LearnerStore): Promise<void> {
    if (!this.vault) return;
    const disk = await readMirror(this.mirrorTarget(docPath, deck, learner));
    if (disk.events.length) await learner.adopt(disk.events);
    this.queueMirror(docPath, deck, learner);
  }

  // Queues a vault write of one deck's progress (read-merge-write: see
  // MirrorWriter). Everything is captured now, so a document or account switch
  // before it fires cannot redirect it.
  private queueMirror(docPath: string, deck: string, learner: LearnerStore): void {
    this.mirror.schedule(
      this.mirrorTarget(docPath, deck, learner),
      () => learner.snapshot(deck),
      (events) => learner.adopt(events)
    );
  }

  private mirrorTarget(docPath: string, deck: string, learner: LearnerStore): MirrorTarget {
    return {
      vault: this.vault!.handle,
      beside: !!this.vault!.single,
      docPath,
      deck,
      profile: learner.profile
    };
  }

  // Queues a vault write of the open deck's progress.
  private scheduleMirror(): void {
    const learner = this.learner;
    const deck = this.currentDeck;
    if (!learner || !deck || !this.vault || !this.currentPath) return;
    this.queueMirror(this.currentPath, deck, learner);
  }

  /**
   * The open deck's schedule rows, restricted to marks that still exist. Rows
   * for marks an authored revision removed stay in the log (a later revision
   * may bring the mark back) but must not count toward due totals or workload.
   */
  private reviewRows(): Record<string, ReviewRow> {
    if (!this.learner || !this.currentDeck) return {};
    const all = this.learner.rows(this.currentDeck);
    const live = new Set(this.marks().map((m) => m.id));
    const out: Record<string, ReviewRow> = {};
    for (const id in all) if (live.has(id)) out[id] = all[id];
    return out;
  }

  /**
   * Forgets schedule state for marks that were removed or stopped being cards.
   * Recorded as `forget` events, so the clearing reaches other devices too.
   */
  private async dropReviewRows(markIds: string[]): Promise<void> {
    if (!this.learner || !this.currentDeck) return;
    await this.learner.forget(this.currentDeck, markIds);
  }

  // ---- Decks ------------------------------------------------------------
  //
  // A deck is the set of card marks reachable from one outline node: the cards
  // the node's own box resolves to, plus everything its descendants resolve to.
  // A card can be reachable from more than one box (its owner, and any context
  // or frame box it names), so every level is a *set union* — a card is counted
  // once per deck no matter how many ways in, and a parent's total is never more
  // than the number of distinct cards beneath it.

  /** Every card mark the app can currently see, including unsynced overlay ones. */
  private cards(): Mark[] {
    return this.allEntities().filter(isCard) as Mark[];
  }

  // The cards one box resolves to, mirroring what play mode already does:
  //   - a frame plays the cards inside its span, or explicitly framed by it;
  //   - anything else uses `marksForBox` (owned marks plus marks geometrically
  //     inside that no other question owns).
  private deckCardsForBox(box: Box): Mark[] {
    if (isFrame(box)) {
      const span = box.spans[0];
      return this.cards().filter((m) => {
        if (m.card?.frame) return m.card.frame === box.id;
        return span ? this.cardSpans(m).some((s) => containsSpan(box, s)) : false;
      });
    }
    // A grouped card counts wherever any of its lines is, not only where the
    // card-holding member is: the group is one answer, and its lines can straddle
    // a question boundary.
    const ids = new Set(this.marksForBox(box.id).map((m) => m.id));
    return this.cards().filter((m) => groupMembers(this.marks(), m).some((g) => ids.has(g.id)));
  }

  // Cards reachable from no box at all, partitioned by the section (outline
  // node) whose span holds them. Section bands run from a node's start to the
  // next sibling's start and tile the document, so each loose card belongs to
  // exactly one section — the deepest one that contains it.
  private sectionLoose(): Map<string, Mark[]> {
    const out = new Map<string, Mark[]>();
    const covered = new Set<string>();
    for (const box of this.boxes()) {
      for (const m of this.deckCardsForBox(box)) covered.add(m.id);
    }
    const loose = this.cards().filter((m) => !covered.has(m.id));
    if (!loose.length) return out;
    const locate = this.sectionLocator();
    for (const mark of loose) {
      const span = mark.spans[0];
      const node = span ? locate(span) : null;
      if (!node) continue;
      const list = out.get(node.id);
      if (list) list.push(mark);
      else out.set(node.id, [mark]);
    }
    return out;
  }

  // Which outline section holds a span. Section bands run from a node's start to
  // the next sibling's start and tile the document, so every span belongs to
  // exactly one section — the deepest one that contains it.
  //
  // Positions are reading order (page, column, y), the same order the outline
  // is built in. Comparing raw page/y here would put a section's boundary in
  // a different place than the outline's, on any two-column page.
  private sectionLocator(): (span: Span) => OutlineNode | null {
    const entities = this.allEntities();
    const tree = buildOutlineTree(entities);
    if (!tree.length) return () => null;
    const readAt = readingOrder(entities);
    const spanById = new Map<string, Span | undefined>();
    for (const e of entities) spanById.set(e.id, e.spans[0]);
    const startOf = (node: OutlineNode): ReadingPos | null => {
      const span = spanById.get(node.id);
      return span ? readAt(span) : null;
    };
    const FIRST: ReadingPos = { page: -1, slot: -1, col: -1, y: -1 };
    // [start, stop) in reading order. The first root reaches back to the
    // document start and the last runs to the end, so nothing above or below
    // the outlined boxes is orphaned.
    const deepest = (
      nodes: OutlineNode[],
      stop: ReadingPos | null,
      p: ReadingPos
    ): OutlineNode | null => {
      for (let i = 0; i < nodes.length; i++) {
        const raw = startOf(nodes[i]);
        if (!raw) continue;
        const start = stop === null && i === 0 ? FIRST : raw;
        const next = i + 1 < nodes.length ? startOf(nodes[i + 1]) : null;
        const end = next ?? stop;
        const after = compareReading(p, start) >= 0;
        const before = !end || compareReading(p, end) < 0;
        if (!after || !before) continue;
        return deepest(nodes[i].children, end, p) ?? nodes[i];
      }
      return null;
    };
    return (span) => deepest(tree, null, readAt(span));
  }

  private deckCards(id: string): Mark[] {
    const looseNode = looseNodeId(id);
    if (looseNode !== null) return this.sectionLoose().get(looseNode) ?? [];
    const tree = buildOutlineTree(this.allEntities());
    const node = findNode(tree, id);
    const seen = new Map<string, Mark>();
    const gather = (n: OutlineNode): void => {
      const box = this.boxById(n.id);
      if (box) for (const m of this.deckCardsForBox(box)) seen.set(m.id, m);
      for (const child of n.children) gather(child);
    };
    if (node) gather(node);
    else {
      const box = this.boxById(id);
      if (box) for (const m of this.deckCardsForBox(box)) seen.set(m.id, m);
    }
    return [...seen.values()];
  }

  // Per-scope deck counts for the outline badges, keyed by box id plus one
  // `loose:` key per section. A post-order union means each ancestor's count is
  // the distinct cards beneath it, with no double counting through shared
  // handles.
  private deckCounts(): Map<string, DeckCounts> {
    const out = new Map<string, DeckCounts>();
    if (!this.currentDeck) return out;
    const rows = this.reviewRows();
    const now = Date.now();

    const visit = (node: OutlineNode): Set<string> => {
      const ids = new Set<string>();
      const box = this.boxById(node.id);
      if (box) for (const m of this.deckCardsForBox(box)) ids.add(m.id);
      for (const child of node.children) {
        for (const id of visit(child)) ids.add(id);
      }
      out.set(node.id, countDeck([...ids], rows, now));
      return ids;
    };
    for (const root of buildOutlineTree(this.allEntities())) visit(root);

    for (const [nodeId, marks] of this.sectionLoose()) {
      out.set(looseDeckId(nodeId), countDeck(marks.map((m) => m.id), rows, now));
    }
    return out;
  }

  // Plays a deck when its outline row is clicked. Falls through to document
  // order when nothing is due (an explicit play should still show the cards).
  private playDeck(id: string): void {
    if (!this.view?.getPageImages) {
      window.alert("Play mode supports PDFs.");
      return;
    }
    const cards = this.deckCards(id);
    if (!cards.length) {
      window.alert("No cards in this scope. Make a mark a card first.");
      return;
    }
    this.playCards(cards);
  }

  // Clicking an ungrouped/other deck row with no play selects its first card and
  // scrolls to it, so the row is a navigator as well as a launch button.
  private browseDeck(id: string): void {
    const cards = this.deckCards(id).sort(
      (a, b) =>
        (a.spans[0]?.page ?? 0) - (b.spans[0]?.page ?? 0) ||
        (a.spans[0]?.y ?? 0) - (b.spans[0]?.y ?? 0)
    );
    const first = cards[0];
    if (!first) return;
    this.selectEntry(first.id, "mark");
    const page = first.spans[0]?.page;
    if (page !== undefined) {
      const surface = this.view?.surfaces.find((s) => s.index === page);
      if (surface) scrollIntoContainer(this.shell.viewer, surface.el, "center");
    }
  }

  // The full entity list as the app currently sees it, including any marks the
  // overlay has mutated but not yet synced back into `this.entities`.
  private allEntities(): Entity[] {
    if (!this.overlay) return this.entities;
    return [...this.entities.filter(isBox), ...this.overlay.getMarks()];
  }

  // Native color picker: live-previews on every drag tick, persists once the
  // user commits so dragging the wheel doesn't spam sidecar writes.
  private pickMarkColor(id: string, current: string): void {
    const input = document.createElement("input");
    input.type = "color";
    input.value = /^#[0-9a-fA-F]{6}$/.test(current) ? current : DEFAULT_OCCLUSION_COLOR;
    input.style.position = "fixed";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
    document.body.appendChild(input);
    input.addEventListener("input", () => this.overlay?.setColor(id, input.value, { silent: true }));
    input.addEventListener("change", () => this.overlay?.setColor(id, input.value));
    input.addEventListener("blur", () => window.setTimeout(() => input.remove(), 0));
    input.click();
  }

  // ---- Notes ------------------------------------------------------------

  // A selection becomes one mark per surface, each a single union box hugging
  // the selected words. With a word-level OCR text layer this is exactly the
  // phrase box; no grouping is needed.
  private buildSelectionMarks(captured: CapturedSelection, kind: MarkKind): Mark[] {
    const color = kind === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor;
    return captured.hulls.map((h) => ({
      kind: "mark",
      id: newMarkId(),
      tags: [kind],
      label: "",
      spans: [{ page: h.surface, x: h.x, y: h.y, w: h.w, h: h.h }],
      color,
      owner: this.resolveOwner({ page: h.surface, x: h.x, y: h.y, w: h.w, h: h.h }),
    }));
  }

  // Adds a mark (and optionally a note carrying the quoted text) for the current
  // selection, then clears the selection so the new mark is what you see.
  private markFromSelection(
    captured: CapturedSelection,
    kind: MarkKind,
    withNote: boolean,
    anchor?: { x: number; y: number },
    asHeading = false
  ): void {
    const overlay = this.overlay;
    if (!overlay || !this.view) return;
    const marks = this.buildSelectionMarks(captured, kind);
    // A selection spans one mark per line; only the first stands in the outline,
    // titled by the whole quote, so a wrapped heading is one row, not one per line.
    if (asHeading && marks[0]) {
      marks[0].tags = [...marks[0].tags, TAGS.heading];
      marks[0].label = captured.quote;
    }
    for (const m of marks) this.entities.push(m);
    overlay.setMarks(this.marks());
    document.getSelection()?.removeAllRanges();
    void this.persist();
    if (asHeading) this.refreshOutline();

    if (withNote && marks[0]) {
      this.openNoteForMark(marks[0], captured.quote, anchor ?? this.hullAnchor(captured));
    }
  }

  // Center of the first selection hull, in viewport coords, used to place the
  // note editor next to the words just marked.
  private hullAnchor(captured: CapturedSelection): { x: number; y: number } {
    const hull = captured.hulls[0];
    const surface = this.view?.surfaces.find((s) => s.index === hull.surface);
    if (!surface) return { x: window.innerWidth / 2, y: 120 };
    const rect = surface.el.getBoundingClientRect();
    return { x: rect.left + (hull.x + hull.w / 2) * rect.width, y: rect.top + (hull.y + hull.h) * rect.height + 6 };
  }

  // Opens the note editor for a freshly made mark, prefilling the quote so the
  // mark and its note are created together.
  private openNoteForMark(mark: Mark, quote: string, anchor: { x: number; y: number }): void {
    const anchorInfo = this.noteAnchor("mark", mark.id);
    const existing = this.notes.find((n) => n.target === anchorInfo.target);
    const label = this.noteLabel(anchorInfo.kind, anchorInfo.target);
    const page = this.notePage(anchorInfo.kind, anchorInfo.target);
    openNoteEditor({
      title: `Note · ${label}${page !== undefined ? ` · p${page + 1}` : ""}`,
      quote: existing?.quote ?? quote,
      initial: existing?.body ?? "",
      path: this.currentPath ?? "",
      anchor,
      onSave: (body) => void this.saveNote(anchorInfo.kind, anchorInfo.target, body, existing, quote),
      onDelete: existing ? () => void this.deleteNote(existing.id) : undefined
    });
  }

  // Right-click menu for a text selection, offered before the page menu.
  private selectionMenu(captured: CapturedSelection, x: number, y: number): void {
    const items: ContextMenuEntry[] = [
      { label: "Highlight selection", onSelect: () => this.markFromSelection(captured, "highlight", false) },
      {
        label: "Highlight as outline entry",
        hint: "title = the text",
        onSelect: () => this.markFromSelection(captured, "highlight", false, undefined, true)
      },
      {
        label: "Highlight + note…",
        hint: "markdown",
        onSelect: () => this.markFromSelection(captured, "highlight", true, { x, y })
      },
      "separator",
      { label: "Occlude selection", onSelect: () => this.markFromSelection(captured, "occlusion", false) },
      {
        label: "Occlude + note…",
        hint: "cloze answer",
        onSelect: () => this.markFromSelection(captured, "occlusion", true, { x, y })
      },
      "separator",
      {
        label: "Note on selection…",
        hint: "no mark",
        onSelect: () => this.noteOnSelection(captured, x, y)
      },
      "separator",
      { label: "Copy", onSelect: () => void navigator.clipboard.writeText(captured.quote) }
    ];
    openContextMenu({ title: "Selection", items }, x, y);
  }

  // A note with no mark: it hangs off the page carrying the quoted text only.
  private noteOnSelection(captured: CapturedSelection, x: number, y: number): void {
    document.getSelection()?.removeAllRanges();
    const target = `${PAGE_OWNER}:${captured.surface}`;
    const existing = this.notes.find((n) => n.target === target);
    openNoteEditor({
      title: `Note · Page ${captured.surface + 1}`,
      quote: existing?.quote ?? captured.quote,
      initial: existing?.body ?? "",
      path: this.currentPath ?? "",
      anchor: { x, y },
      onSave: (body) => void this.saveNote("page", target, body, existing, captured.quote),
      onDelete: existing ? () => void this.deleteNote(existing.id) : undefined
    });
  }

  // A mark that belongs to a reveal group carries one note for the whole
  // group, so a multi-line swipe is annotated once rather than per box.
  // A point note is self-anchored (its target is its own id), so it passes
  // through untouched — there is nothing to resolve it against.
  private noteAnchor(targetKind: NoteTargetKind, id: string): { target: string; kind: NoteTargetKind } {
    if (targetKind === "mark") {
      const mark = this.markById(id);
      if (mark?.groupId) return { target: mark.groupId, kind: "group" };
    }
    // A page note is scoped to the page you clicked, not the whole document.
    if (targetKind === "page") return { target: `${PAGE_OWNER}:${this.pageIndex()}`, kind: "page" };
    return { target: id, kind: targetKind };
  }

  private pageIndex(): number {
    return Math.max(0, (this.view?.currentPage?.() ?? 1) - 1);
  }

  private hasNote(id: string): boolean {
    const mark = this.markById(id);
    // A cue (card question side) also shows the corner dot, so a cue-only mark
    // still advertises that something is attached to it.
    if (mark?.cue?.trim()) return true;
    if (mark?.groupId && this.notes.some((n) => n.target === mark.groupId)) return true;
    return this.notes.some((n) => n.target === id);
  }

  private notePage(kind: NoteTargetKind, target: string): number | undefined {
    if (kind === "mark" || kind === "group") {
      const marks = this.marks();
      const m =
        kind === "mark" ? marks.find((x) => x.id === target) : marks.find((x) => x.groupId === target);
      return m?.spans[0]?.page;
    }
    if (kind === "box") return this.boxById(target)?.spans[0]?.page;
    if (kind === "point") return this.notes.find((n) => n.id === target)?.page;
    if (kind === "page") {
      const n = Number(target.split(":")[1]);
      return Number.isFinite(n) ? n : 0;
    }
    return undefined;
  }

  private noteLabel(kind: NoteTargetKind, target: string): string {
    if (kind === "mark") {
      const m = this.markById(target);
      if (!m) return "Mark";
      if (isInk(m)) return "Ink";
      if (isText(m)) return "Text";
      if (isImage(m)) return "Image";
      return markKind(m) === "highlight" ? "Highlight" : "Occlusion";
    }
    if (kind === "group") return "Mark group";
    if (kind === "page") return "Page";
    if (kind === "point") return "Pin";
    const box = this.boxById(target);
    if (!box) return "Box";
    if (isAnchor(box)) return box.label.replace(/^#+\s*/, "").trim() || "Anchor";
    return `${this.boxText(box)} (${roleOf(box)})`;
  }

  // Opens the editor for an anchor, creating the note on first save. Existing
  // notes open prefilled; an editor on a blank note deletes it when cleared.
  // `at` is the point for a pin being created — an existing pin already carries
  // its own, and opening one leaves it where it is.
  // What clicking a note indicator does: a drawing-only note has no text to
  // edit, so it opens the canvas; anything with text opens the text editor. The
  // menu's explicit "Edit note…" still always opens the text editor.
  private activateNote(kind: NoteTargetKind, id: string, x: number, y: number): void {
    const anchor = this.noteAnchor(kind, id);
    const note = this.notes.find((n) => n.target === anchor.target);
    if (note?.drawing && !note.body.trim()) void this.openDrawingTarget(kind, id);
    else this.openNoteTarget(kind, id, x, y);
  }

  private openNoteTarget(
    kind: NoteTargetKind,
    id: string,
    x: number,
    y: number,
    at?: NoteAnchor
  ): void {
    this.cancelNoteHover();
    const anchor = this.noteAnchor(kind, id);
    const existing = this.notes.find((n) => n.target === anchor.target);
    const label = this.noteLabel(anchor.kind, anchor.target);
    const page = at?.page ?? this.notePage(anchor.kind, anchor.target);
    openNoteEditor({
      title: `Note · ${label}${page !== undefined ? ` · p${page + 1}` : ""}`,
      quote: existing?.quote,
      initial: existing?.body ?? "",
      path: this.currentPath ?? "",
      anchor: { x, y },
      onSave: (body) => void this.saveNote(anchor.kind, anchor.target, body, existing, undefined, at),
      // Clearing the text of a note that also holds a drawing must not throw the
      // drawing away; the panel's delete button removes the whole note.
      onDelete: existing
        ? () =>
            existing.drawing || existing.imageUrl
              ? void this.saveNote(anchor.kind, anchor.target, "", existing)
              : void this.deleteNote(existing.id)
        : undefined
    });
  }

  // Opens Excalidraw for an anchor, creating a drawing-only note on first save.
  private async openDrawingTarget(kind: NoteTargetKind, id: string, at?: NoteAnchor): Promise<void> {
    const store = this.drawings;
    if (!store) return;
    this.cancelNoteHover();
    const anchor = this.noteAnchor(kind, id);
    const existing = this.notes.find((n) => n.target === anchor.target);
    const drawingId = existing?.drawing ?? `d_${newNoteId()}`;
    const initial = existing?.drawing ? await store.read(drawingId) : null;
    const label = this.noteLabel(anchor.kind, anchor.target);
    await openDrawingEditor({
      key: drawingId,
      title: `Drawing · ${label}`,
      initial,
      // Autosaves repeat, so the note is looked up afresh each time: the first
      // save creates it, later ones only touch it. The note is created before
      // the first await so closing the panel mid-teardown still lands it on
      // this document.
      onSave: (json) => {
        const note = this.notes.find((n) => n.target === anchor.target);
        let persisted: Promise<void>;
        if (note) {
          note.drawing ??= drawingId;
          note.updatedAt = Date.now();
          persisted = this.persistNotes();
        } else {
          void this.saveNote(anchor.kind, anchor.target, "", undefined, undefined, at);
          const created = this.notes.find((n) => n.target === anchor.target);
          if (created) created.drawing = drawingId;
          persisted = this.persistNotes();
        }
        return Promise.all([store.write(drawingId, json), persisted]).then(() => undefined);
      },
      onThumb: async (svg) => {
        await store.writeSvg(drawingId, svg);
        this.thumbCache.delete(drawingId);
        this.imageSourceCache.delete(imageKey({ kind: "drawing", id: drawingId }));
        this.overlay?.invalidateImages();
        this.refreshNotes();
      }
    });
  }

  // ---- Image placements ---------------------------------------------------
  //
  // An image placement is a Mark tagged "image" whose span is its bbox. The
  // source is either an Excalidraw SVG the app owns or a vault-relative image
  // path. Hover previews on note pins are unchanged; a placement is the
  // always-visible variant.

  private drawingPlacementItem(drawingId: string, at?: NoteAnchor): ContextMenuEntry {
    const placed = this.hasDrawingPlacement(drawingId);
    return {
      label: placed ? "Hide drawing from page" : "Show drawing on page",
      hint: "always visible",
      onSelect: () =>
        placed ? this.removeDrawingFromPage(drawingId) : this.placeDrawingOnPage(drawingId, at)
    };
  }

  private hasDrawingPlacement(drawingId: string): boolean {
    return this.marks().some(
      (m) => isImage(m) && m.image?.source.kind === "drawing" && m.image.source.id === drawingId
    );
  }

  private placeDrawingOnPage(drawingId: string, at?: NoteAnchor): void {
    const existing = this.marks().find(
      (m) => isImage(m) && m.image?.source.kind === "drawing" && m.image.source.id === drawingId
    );
    if (existing) {
      this.selectEntry(existing.id, "mark");
      return;
    }
    const note = this.notes.find((n) => n.drawing === drawingId);
    const anchor = at ?? note?.at;
    const page = anchor?.page ?? note?.page ?? this.view?.currentPage?.() ?? 0;
    const span: Span = anchor
      ? {
          page,
          x: Math.min(1 - 0.36, Math.max(0, anchor.x - 0.18)),
          y: Math.min(1 - 0.28, Math.max(0, anchor.y - 0.14)),
          w: 0.36,
          h: 0.28
        }
      : { page, x: 0.32, y: 0.32, w: 0.36, h: 0.28 };
    this.addImageMark({ source: { kind: "drawing", id: drawingId } }, span);
  }

  private removeDrawingFromPage(drawingId: string): void {
    const ids = this.marks()
      .filter((m) => isImage(m) && m.image?.source.kind === "drawing" && m.image.source.id === drawingId)
      .map((m) => m.id);
    for (const id of ids) this.overlay?.remove(id);
    if (ids.length) void this.persist();
  }

  // Explorer "Place on current page": the vault path is stored as-is, so the
  // image stays where the user keeps it and follows edits to that file.
  private placeImageOnPage(path: string): void {
    const page = this.view?.currentPage?.() ?? this.view?.surfaces[0]?.index ?? 0;
    this.addImageMark(
      { source: { kind: "vault", path } },
      { page, x: 0.32, y: 0.32, w: 0.36, h: 0.28 }
    );
  }

  // Context menu "Place image from URL…": drops a pin that points at a public
  // https image. Nothing is downloaded; the pin shows an image icon and the
  // hover card loads the picture. The pin is a note, so it can also carry text.
  private placeUrlImage(at: NoteAnchor): void {
    const url = this.askImageUrl();
    if (!url) return;
    const now = Date.now();
    const id = newNoteId();
    this.notes.push({
      id,
      target: id,
      targetKind: "point",
      body: "",
      at,
      page: at.page,
      imageUrl: url,
      createdAt: now,
      updatedAt: now
    });
    void this.afterNotesChanged();
  }

  // Prompts for an https image link; null when cancelled or rejected.
  private askImageUrl(current = ""): string | null {
    const raw = window.prompt("Public image URL (https://…)", current);
    if (raw === null || !raw.trim()) return null;
    const url = normalizeImageUrl(raw);
    if (!url) window.alert("Only https:// image links are supported.");
    return url;
  }

  private async afterNotesChanged(): Promise<void> {
    this.refreshNotes();
    this.overlay?.repaint();
    this.segLayer?.setData(this.entities);
    await this.persistNotes();
  }

  private addImageMark(ref: ImageRef, span: Span): void {
    const overlay = this.overlay;
    if (!overlay) return;
    const mark: Mark = {
      kind: "mark",
      id: newMarkId(),
      tags: ["image"],
      label: "",
      spans: [span],
      image: ref,
      owner: PAGE_OWNER,
    };
    this.entities.push(mark);
    overlay.setMarks(this.marks());
    this.selectEntry(mark.id, "mark");
    void this.persist();
  }

  // Double-clicking a drawing placement reopens its canvas when the drawing is
  // attached to a note. A standalone vault image has nothing to open in-app.
  private openImageMark(id: string): void {
    const source = this.markById(id)?.image?.source;
    if (!source || source.kind !== "drawing") return;
    const note = this.notes.find((n) => n.drawing === source.id);
    if (note) void this.openDrawingTarget(note.targetKind, note.target);
  }

  // Resolves a placement's source to something an <img> can load. Drawings use
  // the rendered SVG as a data URL; vault images become object URLs (revoked
  // when the document changes). Missing files resolve to null, not an error.
  private async imageUrl(source: ImageSource): Promise<string | null> {
    const key = imageKey(source);
    if (this.imageSourceCache.has(key)) return this.imageSourceCache.get(key) ?? null;
    let url: string | null = null;
    if (source.kind === "drawing") {
      const svg = await this.drawings?.readSvg(source.id);
      url = svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
    } else if (source.kind === "url") {
      // Loaded straight by the <img>; a dead link surfaces via its error event.
      url = normalizeImageUrl(source.url);
    } else {
      url = await this.readVaultImageUrl(source.path);
    }
    this.imageSourceCache.set(key, url);
    return url;
  }

  private async readVaultImageUrl(path: string): Promise<string | null> {
    const root = this.vault?.handle;
    if (!root) return null;
    const segments = path.split("/").filter(Boolean);
    const name = segments.pop();
    if (!name || segments.some((s) => s === "." || s === "..")) return null;
    try {
      let dir = root;
      for (const seg of segments) dir = await dir.getDirectoryHandle(seg);
      const file = await dir.getFileHandle(name);
      return URL.createObjectURL(await file.getFile());
    } catch {
      return null;
    }
  }

  private clearImageCache(): void {
    for (const url of this.imageSourceCache.values()) {
      if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
    }
    this.imageSourceCache.clear();
  }

  // A pin: a note with nothing under it, so it carries its own point. The id is
  // minted up front because a point note is self-anchored — its target is its
  // own id — which keeps the editor's save and delete paths identical to every
  // other note's.
  private openPointNote(at: NoteAnchor, x: number, y: number): void {
    this.openNoteTarget("point", newNoteId(), x, y, at);
  }

  // Pins to draw, in the shape the overlay wants. A point note with no point is
  // not drawable, so it is simply left off the page (it still lists in the panel).
  private notePins(): NotePin[] {
    const pins: NotePin[] = [];
    for (const n of this.notes) {
      if (n.targetKind === "point" && n.at) pins.push({ id: n.id, at: n.at, drawing: !!n.drawing, image: !!n.imageUrl && !n.drawing });
    }
    return pins;
  }

  private openPinMenu(id: string, x: number, y: number): void {
    const note = this.notes.find((n) => n.id === id && n.targetKind === "point");
    if (!note) return;
    const items: ContextMenuEntry[] = [
      {
        label: "Edit note…",
        hint: "markdown",
        onSelect: () => this.openNoteTarget("point", id, x, y)
      },
      {
        label: note.drawing ? "Edit drawing…" : "Add drawing…",
        hint: "excalidraw",
        onSelect: () => void this.openDrawingTarget("point", id)
      },
      ...(note.drawing ? [this.drawingPlacementItem(note.drawing, note.at)] : []),
      {
        label: note.imageUrl ? "Change image URL…" : "Add image URL…",
        hint: "https link",
        onSelect: () => {
          const url = this.askImageUrl(note.imageUrl ?? "");
          if (!url) return;
          note.imageUrl = url;
          note.updatedAt = Date.now();
          void this.afterNotesChanged();
        }
      },
      ...(note.imageUrl
        ? [
            {
              label: "Remove image",
              onSelect: () => {
                note.imageUrl = undefined;
                note.updatedAt = Date.now();
                // A note left with nothing at all is noise; drop it.
                if (!note.body.trim() && !note.drawing) void this.deleteNote(note.id);
                else void this.afterNotesChanged();
              }
            } as ContextMenuEntry
          ]
        : []),
      "separator",
      { label: "Delete note", danger: true, onSelect: () => void this.deleteNote(id) }
    ];
    openContextMenu({ title: `Pin · p${(note.page ?? 0) + 1}`, items }, x, y);
  }

  // A pin drag lands on drop, as one move. The note keeps its id, so the panel
  // row and any open editor stay pointed at the same note.
  private async movePin(id: string, at: NoteAnchor): Promise<void> {
    const note = this.notes.find((n) => n.id === id && n.targetKind === "point");
    if (!note) return;
    note.at = at;
    note.page = at.page;
    note.updatedAt = Date.now();
    this.overlay?.repaint();
    await this.persistNotes();
  }

  // The corner dot is shared by notes and cues. Clicking it opens whichever the
  // mark actually has, preferring the note (the richer attachment); hovering it
  // previews the same thing.
  private openMarkAttachment(id: string, x: number, y: number): void {
    if (this.notes.some((n) => n.target === this.noteAnchor("mark", id).target)) {
      this.activateNote("mark", id, x, y);
    } else {
      this.openCueEditor(id, { x, y });
    }
  }

  private hoverMarkAttachment(id: string, x: number, y: number): void {
    if (this.notes.some((n) => n.target === this.noteAnchor("mark", id).target)) {
      this.hoverNote("mark", id, x, y);
    } else {
      this.hoverCue(id, x, y);
    }
  }

  // The card cue editor. Reuses the note editor (Write/Preview, markdown,
  // preview-first) but stores the body on the mark, not in the notes list. A
  // cleared body removes the cue; there is no Delete button since clearing is
  // the removal.
  private openCueEditor(markId: string, anchor: { x: number; y: number }): void {
    this.cancelNoteHover();
    const mark = this.markById(markId);
    if (!mark) return;
    const label = this.noteLabel("mark", markId);
    const page = mark.spans[0]?.page;
    openNoteEditor({
      title: `Cue · ${label}${page !== undefined ? ` · p${page + 1}` : ""}`,
      initial: mark.cue ?? "",
      path: this.currentPath ?? "",
      anchor,
      placeholder: "card cue…  shown as the question side (markdown, [[link]])",
      onSave: (body) => {
        const m = this.markById(markId);
        if (!m) return;
        const text = body.trim();
        if (text) m.cue = text;
        else delete m.cue;
        void this.persist();
        this.overlay?.repaint();
      }
    });
  }

  // The textbox editor. Reuses the note popover for its textarea/keyboard
  // handling, but the body lands on the mark (`text`), not in the notes list.
  // A new box is committed on save; an existing one is rewritten, and clearing
  // it removes the box.
  private openTextEditor(id: string | null, span: Span | null, x: number, y: number): void {
    const existing = id ? this.markById(id) : undefined;
    openNoteEditor({
      title: existing ? "Text" : "New text",
      initial: existing?.text ?? "",
      path: this.currentPath ?? "",
      anchor: { x, y },
      placeholder: "type…  ⌘/Ctrl+Enter to save",
      onSave: (body) => {
        // Both paths fire the overlay's onChange, which persists.
        if (existing) this.overlay?.updateText(existing.id, body);
        else if (span) this.overlay?.commitText(span, body);
      },
      // Clearing an existing box's body removes it, matching the "clear to
      // remove" rule notes use. A new box with no body is simply never made.
      onDelete: existing
        ? () => {
            this.overlay?.remove(existing.id);
            void this.dropReviewRows([existing.id]);
          }
        : undefined
    });
  }

  private editNote(noteId: string, anchor: { x: number; y: number }): void {
    this.cancelNoteHover();
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    const label = this.noteLabel(note.targetKind, note.target);
    openNoteEditor({
      title: `Note · ${label}${note.page !== undefined ? ` · p${note.page + 1}` : ""}`,
      quote: note.quote,
      initial: note.body,
      path: this.currentPath ?? "",
      anchor,
      onSave: (body) => void this.saveNote(note.targetKind, note.target, body, note),
      onDelete: () => void this.deleteNote(note.id)
    });
  }

  // Hover preview: after a short dwell on an indicator, show the note body
  // read-only. A dwell (rather than immediate) avoids flashing cards while the
  // pointer sweeps across marked notes.
  private hoverNote(kind: NoteTargetKind, id: string, x: number, y: number): void {
    const anchor = this.noteAnchor(kind, id);
    const note = this.notes.find((n) => n.target === anchor.target);
    if (!note?.body.trim() && !note?.drawing && !note?.imageUrl) return;
    this.clearNotePreviewTimer();
    this.requestPreview({ kind: "note", targetKind: kind, id, x, y });
  }

  // Hover preview for a mark's cue. Shares the dwell/grace machinery with the
  // note preview so the two never fight over the one card.
  private hoverCue(markId: string, x: number, y: number): void {
    const mark = this.markById(markId);
    if (!mark?.cue?.trim()) return;
    this.clearNotePreviewTimer();
    this.requestPreview({ kind: "cue", markId, x, y });
  }

  private requestPreview(req: PreviewRequest): void {
    this.previewReq = req;
    this.notePreviewOver = false;
    this.notePreviewTimer = window.setTimeout(() => {
      this.notePreviewTimer = null;
      this.showPreviewCard();
    }, NOTE_DWELL_MS);
  }

  private showPreviewCard(): void {
    const req = this.previewReq;
    if (!req) return;
    if (req.kind === "note") {
      const anchor = this.noteAnchor(req.targetKind, req.id);
      const note = this.notes.find((n) => n.target === anchor.target);
      if (!note?.body.trim() && !note?.drawing && !note?.imageUrl) return;
      const label = this.noteLabel(anchor.kind, anchor.target);
      const page = this.notePage(anchor.kind, anchor.target);
      showNotePreview({
        title: `Note · ${label}${page !== undefined ? ` · p${page + 1}` : ""}`,
        quote: note.quote,
        body: note.body,
        drawing: note.drawing ? this.drawingThumb(note.drawing) : undefined,
        imageUrl: note.imageUrl,
        path: this.currentPath ?? "",
        anchor: { x: req.x, y: req.y + 6 },
        onHoverChange: (over) => this.previewHover(over),
        onEdit: () =>
          note.drawing && !note.body.trim()
            ? void this.openDrawingTarget(req.targetKind, req.id)
            : this.openNoteTarget(req.targetKind, req.id, req.x, req.y)
      });
      return;
    }
    const mark = this.markById(req.markId);
    if (!mark?.cue?.trim()) return;
    const label = this.noteLabel("mark", req.markId);
    const page = mark.spans[0]?.page;
    showNotePreview({
      title: `Cue · ${label}${page !== undefined ? ` · p${page + 1}` : ""}`,
      body: mark.cue,
      path: this.currentPath ?? "",
      anchor: { x: req.x, y: req.y + 6 },
      onHoverChange: (over) => this.previewHover(over),
      onEdit: () => this.openCueEditor(req.markId, { x: req.x, y: req.y })
    });
  }

  private previewHover(over: boolean): void {
    this.notePreviewOver = over;
    if (over) this.clearNotePreviewTimer();
    else this.scheduleHideNotePreview();
  }

  // Pointer left the indicator: defer hiding so the user can travel onto the
  // card (its Edit button is the one interactive part). Cancelled on re-enter.
  private leaveNote(): void {
    this.scheduleHideNotePreview();
  }

  private scheduleHideNotePreview(): void {
    if (this.notePreviewOver) return;
    this.clearNotePreviewTimer();
    this.notePreviewTimer = window.setTimeout(() => {
      this.notePreviewTimer = null;
      this.cancelNoteHover();
    }, NOTE_GRACE_MS);
  }

  private cancelNoteHover(): void {
    this.clearNotePreviewTimer();
    this.previewReq = null;
    this.notePreviewOver = false;
    hideNotePreview();
  }

  private clearNotePreviewTimer(): void {
    if (this.notePreviewTimer !== null) {
      window.clearTimeout(this.notePreviewTimer);
      this.notePreviewTimer = null;
    }
  }

  private async saveNote(
    kind: NoteTargetKind,
    target: string,
    body: string,
    existing: Note | undefined,
    quote?: string,
    at?: NoteAnchor
  ): Promise<void> {
    const now = Date.now();
    const page = at?.page ?? this.notePage(kind, target);
    if (existing) {
      existing.body = body;
      existing.updatedAt = now;
      existing.page ??= page;
      if (at) existing.at = at;
      if (!existing.quote && quote) existing.quote = quote;
    } else {
      this.notes.push({
        // A point note is anchored to itself, so its target is its own id.
        id: at ? target : newNoteId(),
        target,
        targetKind: kind,
        body,
        at,
        quote: quote?.trim() ? quote.trim() : undefined,
        page,
        createdAt: now,
        updatedAt: now
      });
    }
    this.refreshNotes();
    this.overlay?.repaint();
    this.segLayer?.setData(this.entities);
    await this.persistNotes();
  }

  private async deleteNote(noteId: string): Promise<void> {
    this.notes = this.notes.filter((n) => n.id !== noteId);
    this.refreshNotes();
    this.overlay?.repaint();
    this.segLayer?.setData(this.entities);
    await this.persistNotes();
  }

  // Brings a note's anchor into view and selects it where applicable.
  private focusNote(noteId: string): void {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    if (note.targetKind === "box") {
      this.selectEntry(note.target, "box");
      this.segLayer?.scrollTo(note.target);
      return;
    }
    if (note.targetKind === "page") {
      this.view?.goToPage?.((note.page ?? 0) + 1);
      return;
    }
    // point / mark / group: scroll the surface the note sits on to the viewer
    // center, which is where its pin or mark is.
    const page = note.targetKind === "point" ? note.at?.page : this.notePage(note.targetKind, note.target);
    if (page === undefined) return;
    const surface = this.view?.surfaces.find((s) => s.index === page);
    if (surface) scrollIntoContainer(this.shell.viewer, surface.el, "center");
  }

  private refreshNotes(): void {
    const rows: NoteRow[] = this.notes
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((n) => ({
        id: n.id,
        body: n.body,
        drawing: n.drawing,
        imageUrl: n.imageUrl,
        quote: n.quote,
        target: n.target,
        targetKind: n.targetKind,
        label: this.noteLabel(n.targetKind, n.target),
        page: n.page ?? this.notePage(n.targetKind, n.target) ?? null
      }));
    this.notesPanel.setRows(rows);
  }

  private async persistNotes(): Promise<void> {
    if (!this.store || !this.view || !this.currentPath) return;
    await this.store.saveNotes(this.currentPath, this.view.kind, this.notes);
    this.pruneDrawings();
  }

  // Drawing files are app-owned, so they are removed when the last reference
  // goes away. A drawing can be referenced by a note (hover preview) and/or an
  // image placement (always visible), so both are scanned.
  private liveDrawingIds(): Set<string> {
    const live = new Set<string>();
    for (const n of this.notes) if (n.drawing) live.add(n.drawing);
    for (const m of this.marks()) {
      const source = m.image?.source;
      if (source?.kind === "drawing") live.add(source.id);
    }
    return live;
  }

  private pruneDrawings(): void {
    const live = this.liveDrawingIds();
    for (const id of this.knownDrawings) {
      if (!live.has(id)) {
        void this.drawings?.remove(id);
        this.thumbCache.delete(id);
        this.imageSourceCache.delete(imageKey({ kind: "drawing", id }));
      }
    }
    this.knownDrawings = live;
  }

  // Thumbnail SVG as a data URL, cached per drawing for the session.
  private async drawingThumb(id: string): Promise<string | null> {
    if (this.thumbCache.has(id)) return this.thumbCache.get(id) ?? null;
    const svg = await this.drawings?.readSvg(id);
    const url = svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
    this.thumbCache.set(id, url);
    return url;
  }

  // The hint names the kind of note on offer, so the page menu can tell a
  // page-wide note apart from a pin at the spot that was clicked.
  private noteMenuItems(
    kind: NoteTargetKind,
    id: string,
    x: number,
    y: number,
    hint = "markdown"
  ): ContextMenuEntry[] {
    const anchor = this.noteAnchor(kind, id);
    const note = this.notes.find((n) => n.target === anchor.target);
    const items: ContextMenuEntry[] = [
      {
        label: note ? "Edit note…" : "Add note…",
        hint,
        onSelect: () => this.openNoteTarget(kind, id, x, y)
      },
      {
        label: note?.drawing ? "Edit drawing…" : "Add drawing…",
        hint: "excalidraw",
        onSelect: () => void this.openDrawingTarget(kind, id)
      }
    ];
    if (note?.drawing) items.push(this.drawingPlacementItem(note.drawing, note.at));
    return items;
  }

  // Human-readable box text, used for titles and labels.
  private boxText(box: Box): string {
    return box.label.replace(/^#+\s*/, "").trim() || roleOf(box);
  }

  private entryTitle(kind: "box" | "mark", entry: Box | Mark): string {
    const label = entry.label.trim() || (kind === "mark" ? "mark" : "box");
    const page = entry.spans[0]?.page ?? 0;
    return `${label} · p${page + 1}`;
  }

  private setDrawTool(tool: DrawTool | null): void {
    const container = tool === "split" ? this.selectedContainer() : null;
    if (tool === "split" && !container) {
      window.alert("Select a 'questions' container first, then split it.");
      tool = null;
    }
    this.drawTool = tool;
    this.segDrawer?.setTool(tool);
    if (tool === "split" && container) this.armSplit(container);
    else this.segDrawer?.resetSplit();
    if (tool && this.mode !== "none") {
      this.mode = "none";
      this.overlay?.setMode("none");
      this.toolbar.clearMode();
    }
    // setTool updates internal state; refresh so the split action bar appears
    // or disappears with the tool.
    this.outline.setTool(tool);
    this.syncInteractivity();
    this.refreshOutline();
  }

  private selectedContainer(): Box | null {
    if (this.activeKind !== "box" || !this.activeId) return null;
    const box = this.boxById(this.activeId);
    return box && isContainer(box) && roleOf(box) === "questions" ? box : null;
  }

  private armSplit(container: Box): void {
    const span = container.spans[0];
    if (!span) return;
    this.segDrawer?.startSplit(span.page, { x: span.x, y: span.y, w: span.w, h: span.h });
  }

  // Slices the selected questions container at the user's cut lines into child
  // 'question' boxes, one per band, right after the container in the outline.
  private async applySplit(): Promise<void> {
    const container = this.selectedContainer();
    const cuts = this.segDrawer?.getCuts() ?? [];
    if (!container) {
      window.alert("Select a 'questions' container first.");
      return;
    }
    if (!cuts.length) {
      window.alert("Click at least one boundary line on the page.");
      return;
    }
    const span = container.spans[0];
    if (!span) return;

    const pageCuts = cuts.filter((c) => c.page === span.page).map((c) => c.y).sort((a, b) => a - b);
    const bounds = [span.y, ...pageCuts, span.y + span.h];
    const baseText = parseLabel(container.label).text || "Q";
    const children: Box[] = [];
    for (let i = 0; i < bounds.length - 1; i++) {
      const top = bounds[i];
      const bottom = bounds[i + 1];
      if (bottom - top < 0.004) continue;
      children.push({
        kind: "box",
        id: newBoxId(),
        tags: ["question"],
        label: `${baseText} ${i + 1}`,
        spans: [{ page: span.page, x: span.x, y: top, w: span.w, h: bottom - top }]
      });
    }
    if (!children.length) {
      window.alert("Cuts produced no sections.");
      return;
    }

    const at = this.entities.indexOf(container);
    this.entities.splice(at + 1, 0, ...children);
    this.setDrawTool(null);
    // Re-home marks now that finer-grained questions exist to contain them.
    this.reassignMarkOwners();
    this.segLayer?.setData(this.entities);
    this.segLayer?.setVisible(true);
    this.selectEntry(children[0].id, "box");
    await this.persistEntities();
  }

  private defaultLabel(role: BoxTag): string {
    const n = this.boxes().filter((b) => roleOf(b) === role).length + 1;
    if (role === "concept") return `Concept ${n}`;
    if (role === "questions") return `Questions ${n}`;
    if (role === "question") return `Q${n}`;
    if (role === "frame") return `Frame ${n}`;
    return `Item ${n}`;
  }

  private async addBoxFromDraw(span: Span): Promise<void> {
    const role: BoxTag =
      this.drawTool === "concept" ||
      this.drawTool === "questions" ||
      this.drawTool === "question" ||
      this.drawTool === "frame"
        ? this.drawTool
        : "concept";
    const box: Box = {
      kind: "box",
      id: newBoxId(),
      tags: [role],
      label: this.defaultLabel(role),
      spans: [span]
    };
    this.entities.push(box);
    this.segLayer?.setData(this.entities);
    this.segLayer?.setVisible(true);
    this.selectEntry(box.id, "box");
    this.outline.beginEditActive();
    await this.persistEntities();
  }

  private async addAnchor(page: number, x: number, y: number): Promise<void> {
    const n = this.boxes().filter(isAnchor).filter((b) => anchorPage(b) === page).length + 1;
    // Inside a frame (one column of the page), the marker spans that column
    // only, so reading order knows which column it belongs to. The smallest
    // frame wins when frames overlap; outside every frame it stays full width.
    const column = frames(this.boxes())
      .map((f) => f.spans[0])
      .filter(
        (s): s is Span =>
          !!s && s.page === page && x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h
      )
      .sort((a, b) => a.w * a.h - b.w * b.h)[0];
    const box = anchorOf(page, y, `Anchor ${n}`, column ? { x: column.x, w: column.w } : undefined);
    this.entities.push(box);
    this.segLayer?.setData(this.entities);
    this.segLayer?.setVisible(true);
    this.selectEntry(box.id, "box");
    this.outline.beginEditActive();
    await this.persistEntities();
  }

  private async setLabel(id: string, label: string): Promise<void> {
    // A heading highlight's title lives on the mark, which the overlay owns.
    if (this.overlay?.getMarks().some((m) => m.id === id)) {
      this.overlay.setLabel(id, label);
      this.refreshOutline();
      return;
    }
    const entity = this.entities.find((e) => e.id === id);
    if (!entity) return;
    entity.label = label;
    this.segLayer?.setData(this.entities);
    this.refreshOutline();
    await this.persistEntities();
  }

  // Boxes nested beneath this one in the outline tree, whole subtree. Nesting is
  // derived from geometry or heading level, not stored, so deleting a parent
  // leaves these alive but re-nested: content the user still wants to hear about.
  private nestedBoxCount(id: string): number {
    const node = findNode(buildOutlineTree(this.entities), id);
    if (!node) return 0;
    const size = (n: OutlineNode): number => 1 + n.children.reduce((total, c) => total + size(c), 0);
    return size(node) - 1;
  }

  // What a delete would cost, phrased as the question to put to the user. `null`
  // means the entry holds nothing, so it can go without asking.
  //
  // Only two things are truly lost: the entry's own notes, and any card that
  // named a box as its context/frame — those references are never re-pointed, so
  // the card silently falls back to a full-width band. The marks beneath a box
  // survive as page-scoped cards, and nested boxes survive re-nested, so the
  // prompt says so rather than implying they go too.
  private deleteWarning(id: string): string | null {
    const box = this.boxById(id);
    if (box) {
      const marks = this.marksForBox(id).length;
      const nested = this.nestedBoxCount(id);
      const notes = this.notes.filter((n) => n.target === id).length;
      const used = this.marks().filter((m) => m.card?.context === id || m.card?.frame === id).length;
      if (!marks && !nested && !notes && !used) return null;
      const parts: string[] = [];
      if (marks) {
        parts.push(
          `${marks} mark${marks === 1 ? "" : "s"} beneath it ${marks === 1 ? "falls" : "fall"} back to Ungrouped`
        );
      }
      if (nested) parts.push(`${nested} nested box${nested === 1 ? " stays" : "es stay"} put`);
      if (notes) parts.push(`${notes} note${notes === 1 ? "" : "s"} on it will be removed`);
      if (used) parts.push(`${used} card${used === 1 ? "" : "s"} reference it as context or frame`);
      return `Delete "${this.boxText(box)}"? ${joinPhrase(parts)}.`;
    }

    const mark = this.markById(id);
    if (!mark) return null;
    const parts: string[] = [];
    if (isCard(mark)) parts.push("card");
    if (mark.cue?.trim()) parts.push("cue");
    if (isGrouped(this.marks(), mark)) parts.push("link to its reveal group");
    if (this.notes.some((n) => n.target === id)) parts.push("note");
    if (!parts.length) return null;
    return `Delete this mark? Its ${joinPhrase(parts)} will be removed with it.`;
  }

  private async deleteEntry(id: string): Promise<void> {
    const entry = this.entities.find((e) => e.id === id);
    if (!entry) return;
    const warning = this.deleteWarning(id);
    if (warning && !window.confirm(warning)) return;
    this.entities = this.entities.filter((e) => e.id !== id);
    if (this.activeId === id) this.activeId = null;
    // Notes anchored to the deleted entry go with it, so none dangle.
    this.notes = this.notes.filter((n) => n.target !== id);
    // Marks that were attached to the deleted box (or nested under it) fall
    // back to page scope rather than disappearing or dangling.
    this.overlay?.setMarks(this.marks());
    this.overlay?.reassignOwners(new Set(this.boxes().map((b) => b.id)));
    this.overlay?.repaint();
    this.segLayer?.setData(this.entities);
    this.refreshOutline();
    this.refreshNotes();
    await this.persistEntities();
    await this.persistNotes();
  }

  private async clearAll(): Promise<void> {
    const total = this.boxes().length;
    if (total && !window.confirm("Clear all boxes and anchors in this document?")) return;
    this.entities = this.marks();
    this.activeId = null;
    this.segLayer?.setData(this.entities);
    this.refreshOutline();
    await this.persistEntities();
  }

  private async persistEntities(): Promise<void> {
    if (!this.store || !this.view || !this.currentPath) return;
    this.syncMarksFromOverlay();
    await this.store.saveEntities(this.currentPath, this.view.kind, this.entities);
  }

  // ---- Reveal groups ----------------------------------------------------

  // Merges two marks into one reveal group from the mark menu (the Shift-swipe
  // is the fast path; this is how groups are built or fixed from existing marks).
  // Each mark may already carry its own note keyed to a mark id; the group keeps
  // one note keyed to the group id, so per-mark notes are folded into it — the
  // bodies joined, never dropped — and the per-mark rows removed.
  private async groupMarks(id: string, otherId: string): Promise<void> {
    const a = this.markById(id);
    const b = this.markById(otherId);
    if (!a || !b || a.id === b.id) return;
    this.overlay?.groupWith(id, otherId);
    const group = this.markById(id)?.groupId;
    if (!group) return;
    const members = new Set(groupMembers(this.marks(), a).map((m) => m.id));
    const memberNotes = this.notes.filter((n) => n.targetKind === "mark" && members.has(n.target));
    if (memberNotes.length) {
      const groupNote = this.notes.find((n) => n.targetKind === "group" && n.target === group);
      const joined = [groupNote?.body, ...memberNotes.map((n) => n.body)].filter(Boolean).join("\n\n");
      this.notes = this.notes.filter((n) => n !== groupNote && !memberNotes.includes(n));
      const now = Date.now();
      this.notes.push({
        id: groupNote?.id ?? newNoteId(),
        target: group,
        targetKind: "group",
        body: joined,
        quote: groupNote?.quote ?? memberNotes[0].quote,
        page: groupNote?.page ?? memberNotes[0].page,
        drawing: [groupNote, ...memberNotes].find((n) => n?.drawing)?.drawing,
        createdAt: groupNote?.createdAt ?? now,
        updatedAt: now
      });
    }
    void this.persist();
    await this.persistNotes();
    this.refreshNotes();
    this.refreshOutline();
  }

  // Dissolves a group but keeps its lines. The group carried one note (keyed by
  // the group id); it is re-homed onto the member the user right-clicked, so the
  // note the group represented is not orphaned by leaving the group.
  private async ungroupMark(id: string): Promise<void> {
    const mark = this.markById(id);
    const group = mark?.groupId;
    if (!mark || !group) return;
    const note = this.notes.find((n) => n.targetKind === "group" && n.target === group);
    this.overlay?.ungroup(id);
    if (note) {
      note.target = mark.id;
      note.targetKind = "mark";
      note.updatedAt = Date.now();
    }
    this.syncMarksFromOverlay();
    void this.persist();
    if (note) await this.persistNotes();
    this.refreshNotes();
    this.refreshOutline();
  }

  // Deletes every line of a group. The group's note (keyed by the group id) has
  // no target once the lines are gone, so it goes too.
  private async removeMarkGroup(id: string): Promise<void> {
    const mark = this.markById(id);
    if (!mark?.groupId) return;
    const group = mark.groupId;
    const ids = groupMembers(this.marks(), mark).map((m) => m.id);
    this.overlay?.removeGroup(id);
    this.notes = this.notes.filter((n) => !(n.targetKind === "group" && n.target === group));
    void this.persist();
    void this.dropReviewRows(ids);
    await this.persistNotes();
    this.refreshNotes();
    this.refreshOutline();
  }

  private async loadPageImage(page: number, scale: number): Promise<PageImage | null> {
    if (!this.view?.getPageImages) return null;
    const images = await this.view.getPageImages([page], scale);
    return images[0] ?? null;
  }

  // Re-homes mark owners against the current boxes (after split/auto-segment).
  private reassignMarkOwners(): void {
    if (!this.overlay) return;
    assignOwners(this.overlay.getMarks(), this.boxes(), true);
    this.overlay.repaint();
  }

  private toggleInspect(): void {
    this.inspect = !this.inspect;
    this.toolbar.setInspect(this.inspect);
    this.overlay?.setInspect(this.inspect);
    this.refreshOutline();
  }

  // Right-click on an uncommitted line draft, or (via onLineContext) on the
  // page while the line tool is armed. The first group commits the draft being
  // right-clicked; the group below sets the line tool's default kind for future
  // swipes. Picking a specific default also commits the current draft, so "set
  // default" and "place this line" are one gesture.
  private openPendingLineMenu(clientX: number, clientY: number): void {
    this.openLineMenu(clientX, clientY, true);
  }

  private openLineSettings(clientX: number, clientY: number): void {
    this.openLineMenu(clientX, clientY, false);
  }

  // Routes a toolbar button's right-click to that tool's options. Only tools
  // that carry an `options` flag in the toolbar (and thus suppress the native
  // context menu) reach here; adding options to another tool is a new case
  // below plus that flag. The line tool reuses the same menu as the page
  // right-click, so the two entry points can't drift apart.
  private openToolMenu(action: string, clientX: number, clientY: number): void {
    if (action === "line") this.openLineSettings(clientX, clientY);
    else if (action === "ink") this.openInkMenu(clientX, clientY);
    else if (action === "text") this.openTextMenu(clientX, clientY);
  }

  // Textbox options: colour quick-pick plus font sizes. Applies to future boxes;
  // an existing box keeps its own colour, changeable from its mark menu.
  private openTextMenu(clientX: number, clientY: number): void {
    const style = this.overlay?.getTextStyle() ?? { color: TEXT_COLOR, weight: TEXT_WEIGHT };
    const names = ["Blue", "Yellow", "Green", "Pink", "Purple"];
    const items: ContextMenuEntry[] = [{ label: "Text color", disabled: true, onSelect: () => undefined }];
    MARK_PALETTE.forEach((color, i) => {
      items.push({
        label: names[i] ?? color,
        swatch: color,
        checked: style.color === color,
        onSelect: () => this.overlay?.setTextStyle(color)
      });
    });
    items.push("separator", { label: "Font size", disabled: true, onSelect: () => undefined });
    for (const [label, weight] of TEXT_SIZES) {
      items.push({
        label,
        checked: style.weight === weight,
        onSelect: () => this.overlay?.setTextStyle(style.color, weight)
      });
    }
    openContextMenu({ title: "Text", items }, clientX, clientY);
  }

  // Pen options: color quick-pick plus stroke sizes. Applies to future strokes.
  private openInkMenu(clientX: number, clientY: number): void {
    const style = this.overlay?.getInkStyle() ?? { color: INK_COLOR, weight: 0.004 };
    const names = ["Blue", "Yellow", "Green", "Pink", "Purple"];
    const items: ContextMenuEntry[] = [{ label: "Pen color", disabled: true, onSelect: () => undefined }];
    MARK_PALETTE.forEach((color, i) => {
      items.push({
        label: names[i] ?? color,
        swatch: color,
        checked: style.color === color,
        onSelect: () => this.overlay?.setInkStyle(color)
      });
    });
    items.push({ label: "Custom…", onSelect: () => this.pickInkColor(style.color) });
    items.push("separator", { label: "Pen size", disabled: true, onSelect: () => undefined });
    const sizes: [string, number][] = [
      ["Thin", 0.003],
      ["Medium", 0.006],
      ["Thick", 0.012]
    ];
    for (const [label, weight] of sizes) {
      items.push({
        label,
        checked: style.weight === weight,
        onSelect: () => this.overlay?.setInkStyle(style.color, weight)
      });
    }
    openContextMenu({ title: "Pen", items }, clientX, clientY);
  }

  private pickInkColor(current: string): void {
    const input = document.createElement("input");
    input.type = "color";
    input.value = /^#[0-9a-fA-F]{6}$/.test(current) ? current : INK_COLOR;
    input.style.position = "fixed";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
    document.body.appendChild(input);
    input.addEventListener("input", () => this.overlay?.setInkStyle(input.value));
    input.addEventListener("blur", () => window.setTimeout(() => input.remove(), 0));
    input.click();
  }

  private openLineMenu(clientX: number, clientY: number, withDraft: boolean): void {
    const commit = (kind: MarkKind) => {
      this.overlay?.commitPending(kind);
      void this.persist();
    };
    const items: ContextMenuEntry[] = [];
    if (withDraft && this.overlay?.hasPending()) {
      items.push(
        { label: "Use as occlusion", swatch: this.lineOcclusionColor, onSelect: () => commit("occlusion") },
        { label: "Use as highlight", swatch: this.lineHighlightColor, onSelect: () => commit("highlight") },
        "separator"
      );
    }
    items.push(
      { label: "Default for new lines", disabled: true, onSelect: () => undefined },
      {
        label: "Occlusion",
        swatch: this.lineOcclusionColor,
        checked: this.lineDefault === "occlusion",
        hint: this.lineDefault === "occlusion" ? "current" : undefined,
        onSelect: () => void this.setLineDefault("occlusion", true)
      },
      {
        label: "Highlight",
        swatch: this.lineHighlightColor,
        checked: this.lineDefault === "highlight",
        hint: this.lineDefault === "highlight" ? "current" : undefined,
        onSelect: () => void this.setLineDefault("highlight", true)
      },
      {
        label: "Ask each swipe",
        checked: this.lineDefault === "none",
        hint: this.lineDefault === "none" ? "current" : undefined,
        onSelect: () => void this.setLineDefault("none", false)
      },
      "separator",
      { label: "Default colors", disabled: true, onSelect: () => undefined },
      {
        label: "Occlusion color…",
        swatch: this.lineOcclusionColor,
        onSelect: () => this.openLineColorMenu("occlusion", clientX, clientY)
      },
      {
        label: "Highlight color…",
        swatch: this.lineHighlightColor,
        onSelect: () => this.openLineColorMenu("highlight", clientX, clientY)
      }
    );
    openContextMenu({ title: withDraft ? "Line — choose a kind" : "Line tool", items }, clientX, clientY);
  }

  // Palette + custom picker for one line-tool default color. Reopens in place
  // of the line menu (there is no submenu primitive; a pick reopens the line
  // menu so the new swatch is visible immediately).
  private openLineColorMenu(kind: MarkKind, clientX: number, clientY: number): void {
    const names = ["Blue", "Yellow", "Green", "Pink", "Purple"];
    const current = kind === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor;
    const items: ContextMenuEntry[] = [];
    MARK_PALETTE.forEach((color, i) => {
      items.push({
        label: names[i] ?? color,
        swatch: color,
        checked: current === color,
        onSelect: () => {
          void this.setLineColor(kind, color);
          this.openLineMenu(clientX, clientY, false);
        }
      });
    });
    items.push({
      label: "Custom…",
      onSelect: () => this.pickLineColor(kind, () => this.openLineMenu(clientX, clientY, false))
    });
    openContextMenu(
      { title: kind === "highlight" ? "Highlight color" : "Occlusion color", items },
      clientX,
      clientY
    );
  }

  // Persists a line-tool default color and applies it to the overlay, so the
  // next swipe (and any rect drawn while that kind is active) uses it.
  private async setLineColor(kind: MarkKind, color: string): Promise<void> {
    if (kind === "highlight") {
      this.lineHighlightColor = color;
      this.overlay?.setLineColors({ highlight: color });
      await this.prefs.update({ lineHighlightColor: color });
    } else {
      this.lineOcclusionColor = color;
      this.overlay?.setLineColors({ occlusion: color });
      await this.prefs.update({ lineOcclusionColor: color });
    }
  }

  private pickLineColor(kind: MarkKind, done: () => void): void {
    const current = kind === "highlight" ? this.lineHighlightColor : this.lineOcclusionColor;
    const input = document.createElement("input");
    input.type = "color";
    input.value = /^#[0-9a-fA-F]{6}$/.test(current) ? current : DEFAULT_OCCLUSION_COLOR;
    input.style.position = "fixed";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
    document.body.appendChild(input);
    input.addEventListener("input", () => void this.setLineColor(kind, input.value));
    input.addEventListener("blur", () => window.setTimeout(() => { input.remove(); done(); }, 0));
    input.click();
  }

  // Sets the line tool's next-swipe kind for this vault. `commitDraft` also
  // places the draft currently on the page, so the setting applies to the very
  // line the menu was invoked from.
  private async setLineDefault(kind: LineDefault, commitDraft: boolean): Promise<void> {
    this.lineDefault = kind;
    this.overlay?.setLineDefault(kind);
    if (commitDraft && kind !== "none") {
      this.overlay?.commitPending(kind);
      void this.persist();
    }
    await this.prefs.update({ lineDefault: kind });
  }

  // Human-readable owner label for inspect mode badges and menus.
  private ownerLabel(owner: string): string {
    if (owner === PAGE_OWNER) return "page";
    const box = this.boxById(owner);
    if (!box) return "orphan";
    return `${this.boxText(box)} (${roleOf(box)})`;
  }

  // Play-item id → marks to paint. Question play passes a box id (use the
  // containment rule below); card play passes a mark id (paint just that card,
  // so a sibling mark sharing the crop does not double-cover it). A grouped card
  // paints every line of its group: the group is one answer, and the crop
  // (cardCrop) already spans it, so the lines have to come along or revealing
  // the card would leave its other lines covered.
  private marksForPlayerItem(id: string): Mark[] {
    const mark = this.markById(id);
    // Uncarded marks reach here from the Alt+click modal, so this cannot key on
    // isCard: the modal has to paint the mark it was opened on.
    if (mark) return groupMembers(this.marks(), mark);
    return this.marksForBox(id);
  }

  // A play-item id is a mark id for card play and a box id for question play.
  // Resolving it through noteAnchor gives the note written during play exactly
  // the target the overlay's note editor would use, so a grouped mark writes to
  // its reveal group rather than to one box of the group.
  private playerNoteAnchor(id: string): { target: string; kind: NoteTargetKind } | null {
    if (this.markById(id)) return this.noteAnchor("mark", id);
    if (this.boxById(id)) return this.noteAnchor("box", id);
    return null;
  }

  private noteForPlayerItem(id: string): PlayerNote | null {
    const anchor = this.playerNoteAnchor(id);
    if (!anchor) return null;
    const note = this.notes.find((n) => n.target === anchor.target);
    const body = note?.body.trim() ?? "";
    return body || note?.drawing ? { body, drawing: note?.drawing } : null;
  }

  // An empty body removes the note, matching what clearing the body in the note
  // editor does.
  private saveNoteForPlayerItem(id: string, body: string): void {
    const anchor = this.playerNoteAnchor(id);
    if (!anchor) return;
    const existing = this.notes.find((n) => n.target === anchor.target);
    const text = body.trim();
    if (!text) {
      if (existing) void this.deleteNote(existing.id);
      return;
    }
    void this.saveNote(anchor.kind, anchor.target, text, existing);
  }

  // Neighbouring occlusions visible in a card's crop, drawn grey behind the
  // focused card. Only marks that actually overlap the shown crop count, and the
  // focused card is excluded. Highlights are skipped: they are annotations, not
  // answers, so greying them would just add clutter. This runs for every card,
  // framed or not: an unpainted neighbour would show its answer through the page
  // raster, and a page-wide band overlapping the neighbouring column is still
  // another card's answer, so it must stay greyed too.
  private contextMarksForCard(id: string, crop: Span): Mark[] {
    const card = this.markById(id);
    if (!card) return [];
    // The card's own group members are its answer, painted in full by
    // marksForPlayerItem; greying them as "context" would double-draw them.
    const own = new Set(groupMembers(this.marks(), card).map((m) => m.id));
    return this.marks().filter((m) => {
      if (own.has(m.id) || !m.tags.includes("occlusion")) return false;
      const s = m.spans[0];
      if (!s || s.page !== crop.page) return false;
      const hit = intersect(crop, s);
      return hit.w > 0 && hit.h > 0;
    });
  }

  // Marks shown for a question in play mode: those attached to it, plus any
  // mark that geometrically sits inside its box but is not attached to a
  // different question (covers free and container-owned marks).
  private marksForBox(boxId: string): Mark[] {
    const box = this.boxById(boxId);
    const span = box?.spans[0];
    const marks = this.marks();
    return marks.filter((m) => {
      if (m.owner === boxId) return true;
      const s = m.spans[0];
      if (!span || !s || s.page !== span.page) return false;
      const inside =
        s.x >= span.x - 1e-6 &&
        s.y >= span.y - 1e-6 &&
        s.x + s.w <= span.x + span.w + 1e-6 &&
        s.y + s.h <= span.y + span.h + 1e-6;
      if (!inside) return false;
      // Another question that also contains it is the truer owner.
      if (m.owner !== PAGE_OWNER) {
        const owner = this.boxById(m.owner);
        if (owner && roleOf(owner) === "question") return false;
      }
      return true;
    });
  }

  // A card's spans, following its reveal group: a grouped card is one answer, so
  // every member line counts for containment/frame-membership, not just the lead
  // mark's own span.
  private cardSpans(mark: Mark): Span[] {
    return groupMembers(this.marks(), mark).flatMap((m) => m.spans);
  }

  // Opens the one-item-at-a-time player. A selected frame plays the cards
  // inside it; otherwise the scope is the selected questions container's
  // descendants, a single question, or all questions.
  private openPlayer(id: string): void {
    if (!this.view?.getPageImages) {
      window.alert("Play mode supports PDFs.");
      return;
    }

    const picked = this.boxById(id);
    if (picked && isFrame(picked)) {
      const frameSpan = picked.spans[0];
      const cards = this.marks().filter((m) => {
        if (!isCard(m)) return false;
        if (m.card?.frame) return m.card.frame === picked.id;
        // No explicit frame: the card belongs to the frame that contains the
        // mark itself. Testing the derived crop would fail for the default
        // full-width band, which never fits inside a column frame.
        return frameSpan ? this.cardSpans(m).some((s) => containsSpan(picked, s)) : false;
      });
      if (!cards.length) {
        window.alert(`No cards in "${this.boxText(picked)}". Make a mark a card first.`);
        return;
      }
      this.playCards(cards);
      return;
    }

    const tree = buildOutlineTree(this.entities);
    const collect = (nodes: OutlineNode[], acc: Box[]): void => {
      for (const n of nodes) {
        const box = n.kind === "box" ? this.boxById(n.id) : undefined;
        if (box && roleOf(box) === "question") acc.push(box);
        collect(n.children, acc);
      }
    };

    let scope: Box[] = [];
    if (picked && roleOf(picked) === "questions") {
      const node = findNode(tree, id);
      collect(node ? node.children : [], scope);
    } else if (picked && roleOf(picked) === "question") {
      scope = [picked];
    } else {
      scope = this.boxes().filter((b) => roleOf(b) === "question");
    }

    scope.sort((a, b) => {
      const pa = a.spans[0]?.page ?? 0;
      const pb = b.spans[0]?.page ?? 0;
      return pa - pb || (a.spans[0]?.y ?? 0) - (b.spans[0]?.y ?? 0);
    });

    if (!scope.length) {
      window.alert("No questions to play. Split a questions container first.");
      return;
    }

    this.player.start(
      scope.map((s) => ({
        id: s.id,
        label: s.label.replace(/^#+\s*/, "") || "question",
        span: s.spans[0] ?? null
      }))
    );
  }

  // Auto-segmentation always runs INSIDE a manually drawn "questions" container.
  private async runSegmentation(): Promise<void> {
    if (!this.view || !this.store || !this.currentPath) return;
    if (this.view.kind !== "pdf" || !this.view.getPageImages) {
      window.alert("Auto-segment currently supports PDFs.");
      return;
    }
    const container =
      this.activeKind === "box"
        ? this.boxes().find((s) => s.id === this.activeId && roleOf(s) === "questions")
        : undefined;
    if (!container) {
      window.alert("Select a 'questions' container, then auto-segment.");
      return;
    }
    if (!container.spans.length) return;

    const rule = DEFAULT_RULES[0];
    const baseText = parseLabel(container.label).text || "Q";
    const startIndex = this.entities.indexOf(container);
    try {
      const found: Box[] = [];
      for (const region of container.spans) {
        const images = await this.view.getPageImages([region.page], 1.2);
        const img = images[0];
        if (!img) continue;
        const bitmap = toBitmap(img.image);
        const part = detectInSpan(
          { page: img.page, bitmap },
          region,
          rule,
          "question",
          `${baseText} `
        );
        found.push(...part);
      }
      if (!found.length) {
        window.alert("No questions detected inside this container. Split it manually.");
        return;
      }
      this.entities.splice(startIndex + 1, 0, ...found);
      this.reassignMarkOwners();
      this.segLayer?.setData(this.entities);
      this.segLayer?.setVisible(true);
      this.refreshOutline();
      this.selectEntry(found[0].id, "box");
      await this.store.saveRule(this.currentPath, this.view.kind, rule);
      await this.persistEntities();
    } catch {
      window.alert("Segmentation failed.");
    }
  }

  private async persist(): Promise<void> {
    if (!this.store || !this.overlay || !this.view || !this.currentPath) return;
    this.syncMarksFromOverlay();
    await this.store.saveEntities(this.currentPath, this.view.kind, this.entities);
    this.pruneDrawings();
  }

  // The overlay owns the marks array it mutates (push/remove/reveal), while
  // this.entities also holds boxes. Recompose before any save so removals and
  // additions inside the overlay are what actually get written.
  private syncMarksFromOverlay(): void {
    if (!this.overlay) return;
    const marks = this.overlay.getMarks();
    uniqueGroupCards(marks);
    this.entities = [...this.entities.filter(isBox), ...marks];
  }

  private teardown(): void {
    // Supersede any load still in flight: bumping loadSeq makes openPath()
    // discard it when it resolves, and aborting lets the adapter itself bail
    // out of expensive setup early instead of racing the new load.
    // Flushes a pending drawing against the document it belongs to before the
    // notes below are swapped out.
    void closeDrawingEditor();
    // Its crops belong to the outgoing document. Back's restore applies too:
    // the sidebar goes back to how it was before the review.
    if (this.reviewPanel?.isOpen()) this.reviewPanel.back();
    this.loading = false;
    this.loadSeq++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    if (this.player.isOpen()) this.player.close();
    this.unmountAiContext();
    this.overlay?.destroy();
    this.overlay = null;
    this.segDrawer?.destroy();
    this.segDrawer = null;
    this.transform?.destroy();
    this.transform = null;
    this.segLayer?.destroy();
    this.segLayer = null;
    this.entities = [];
    this.notes = [];
    this.knownDrawings = new Set();
    this.activeId = null;
    this.drawTool = null;
    this.shell.rail.classList.add("hidden");
    this.shell.root.querySelector(".workspace")?.classList.remove("has-rail");
    this.applyDrawers();
    this.toolbar.setOutline(false);
    this.toolbar.setNotes(false);
    this.zoomCtl?.destroy();
    this.zoomCtl = null;
    this.setDockVisible(false);
    this.toolbar.setZoomVisible(false);
    this.toolbar.setTextDebugVisible(false);
    this.toolbar.setShareContextVisible(false);
    this.toolbar.setPageModeVisible(false);
    this.toolbar.setPage(1, 1);
    this.view?.destroy();
    this.view = null;
    this.refreshNotes();
  }
}
