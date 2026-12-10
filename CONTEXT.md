# ihobs — Project Context

> Drop this file into an AI agent's context before asking it to work on this repo.
> It describes the project's intent, architecture, data model, current features,
> and conventions. Everything here reflects the code as it exists today.

## 1. What this is

`ihobs` ("IH obs") is a **local, Obsidian-style vault reader** built for
**active recall on top of documents** — primarily scanned PDFs, but also images,
markdown, and JSON.

- Client-side web app. Documents and annotations never leave the device. The
  only network use is optional sign-in + sync of study progress (`src/sync/`,
  server in `server/`), and only in a build with `VITE_SYNC_URL` set; without
  it there are no network calls at all.
- Filesystem access via the browser **File System Access API**
  (`showDirectoryPicker`). A "vault" is a directory on disk.
- Annotations are stored **beside the vault files** in an `ihobs/` folder
  (formerly the hidden `.ihobs/`, which sync tools often skip; `migrateDataDir`
  copies it over once per vault), one JSON sidecar per document. Documents and
  annotations are never uploaded.
- The PDF is only the bottom layer. The value of the app is what gets pinned
  on top of it: boxes, marks, notes, and play mode.

Stack: Vite + TypeScript, no UI framework (hand-built DOM). Three runtime deps:
`pdfjs-dist` (PDF rendering + text layer), `marked` (markdown), and `ts-fsrs`
(the FSRS spaced-repetition scheduler, adapted in `src/srs/fsrs.ts`).
Dev deps: `typescript`, `vite`, `@types/chrome`, `@types/node`.

## 2. Core mental model

```
Document page (Surface)
 ├─ Box            (a selected region: container, frame, or anchor line)
 ├─ Mark           (occlusion | highlight)     ← the cloze "answer"
 └─ Note           (markdown)                  ← attaches to ANY entity, or the page
        linked by `owner` + geometric containment; stored in one ihobs sidecar

A Note may instead be pinned to a bare point on a page (no entity under it),
in which case it carries that point itself and is anchored to its own id.
```

Every annotation is stored in **normalized page coordinates (0–1)** relative to a
surface, so it survives zoom and re-render.

A **Surface** is the unit of "page": a PDF page wrapper, the single element of an
image, or the single article element of a markdown/JSON doc. `Surface` is defined
in `src/adapters/types.ts`.

## 3. Data model (`src/store/schema.ts`)

Sidecar schema version is **6** (`Sidecar.version`). Migration from v1–v5 is
handled in `migrate()`.

Two generic primitives; all feature meaning lives in `tags`:

- **`Box`** — `{ kind:"box", id, tags[], label, spans[] }`. A region you select.
  - `tags`: `"anchor"` (a marker line), `"frame"` (a crop/viewport mask, e.g. one
    column of a two-column page), or a role: `"concept" | "questions" |
    "question" | "other"`.
  - `label`: free text where leading `#`s encode markdown heading level
    (`parseLabel`, `MAX_LEVEL = 6`). Plain text = level 0.
  - **An anchor is a `Box` tagged `"anchor"`** with a thin full-width span
    (`ANCHOR_THICKNESS`). It is found by tag, never by height.
- **`Mark`** — `{ kind:"mark", id, tags[], label, spans[], owner, groupId?,
  color?, card? }`. The cloze overlay. Whether a mark is uncovered on screen is
  view state held by the overlay (`revealedIds`), never stored: the sidecar is
  authored content and reading must not rewrite it. Old files' `revealed` is
  dropped on load.
  - `tags`: `"occlusion"` (solid color cover = the hidden answer) or
    `"highlight"` (yellow wash).
  - `owner`: either `PAGE_OWNER` (`"page"`, a free floating mark) or a box id.
  - `groupId?`: a reveal group — several marks that reveal/hide, recolor and
    convert together as one logical answer. Authored by Shift-chaining line-tool
    swipes (or the mark menu's group actions); see §3d.
  - `card?`: presence makes the mark a flashcard (see §3a). At most one member
    of a group holds the card (`uniqueGroupCards`).
- **`Entity`** = `Box | Mark`, held in one `entities[]` array. Features filter by
  `kind` (`isBox`, `isMark`) and by `tags` (`isAnchor`, `isFrame`, `isCard`).
- **`Note`** — `{ target, targetKind, body, at?, quote?, page?, createdAt,
  updatedAt }`.
  - `targetKind`: `"box" | "mark" | "group" | "page" | "point"`.
  - Anchored by id, so it survives when the target's geometry changes.
  - `at?: { page, x, y }` is set only on `"point"` notes (a pin): the note hangs
    off no entity, so it carries its own page-normalized location, and its
    `target` is its own id. That keeps the single `target` lookup key and the
    deletion cascade working for pins exactly as for every other note, and means
    nothing can orphan one.
  - A note with no body is never persisted (treated as noise).
- **`SegmentRule`** — parameters for auto-segmentation (mode, anchor pattern,
  margin/gap/min-height fractions). Defaults in `DEFAULT_RULES`.

### 3a. Flashcards (card property)

A mark **is** a flashcard iff `mark.card` is set. No automatic promotion.

- `card.context?`: box id used as the **question side**. Omitted → the mark's
  **full-width band** (`band()`: page-wide, vertical extent of the mark's spans
  plus `CARD_PAD`).
- `card.frame?`: box id used to **clip** the crop. Omitted → no clip.
- Crop is derived by the single function `cardCrop(mark, entities)`.
- Authoring: right-click a mark → **Make card**, then optionally **Use selected
  box as context** / **Frame with …**. Right-click a `frame` box → **Play cards
  in frame**. Cards can also be assigned context/frame from the mark menu.
  **Alt+click** a mark reveals it in place and opens a small rating popover
  anchored above it (flipping below when there is no room). Rating there creates
  `mark.card` and the review row, so the rating is the commitment; dismissing
  the popover leaves the mark untouched (it is not a card). The popover uses the
  same `cardPreviews` / `gradeCard` path as the player, and digits 1–4 grade.
  Deletion is the mark menu's **Remove**; Alt+click no longer means delete.
  In the player's nav row, **un-card** (`card-minus`, after next, shown only when
  the item is a card) clears `mark.card` and the schedule row while keeping the
  mark, then advances the sitting — the card drops out of every deck.
- Play scope is **within a frame** — cards whose *mark span* falls inside the
  selected frame's span (testing the derived crop would fail for the default
  full-width band; see `openPlayer` in `app.ts`).

### 3b. Scheduling (`src/srs/`, `src/learner/`)

Cards are scheduled with **FSRS** (the `ts-fsrs` engine, adapter at
`src/srs/fsrs.ts`, defaults matching the Obsidian spaced-repetition plugin:
retention 0.9, short-term steps on, the same four grades). Everything is
dependency-free pure logic except `fsrs.ts`, and `now` is always passed in, never
read inside the algorithm.

- **Two layers.** The annotation sidecar is *authored*: what the cards are,
  written by whoever annotates the document. The *learner* layer is one
  person's progress on those cards (`src/learner/`): IndexedDB for fast reads,
  plus a vault copy under `ihobs/progress/` (see below), kept apart from the
  authored files so an authored folder can be shared without anyone's progress.
- **Vault copy of progress** (`learner/mirror.ts`): the latest event per card,
  per deck per profile, at `ihobs/progress/<profile>/<deckId>.json` (single
  file: `<name>.progress.json`, or `<name>.progress.<profile>.json` signed
  in). Opening a document (and refocusing the window) merges file and
  IndexedDB both ways, so clearing browser data or switching browsers loses
  nothing; changes are written back about a second later (and on page hide).
  Every write is read-merge-write, so two browsers or two machines sharing the
  vault through a synced folder don't overwrite each other's reviews.
  Personal: don't share this folder.
- **Card identity is `deckId + mark id`.** `Sidecar.deckId` is the authored
  deck's stable id; a sidecar without one gets `src-<sha256 prefix>` derived
  from the document bytes (`learner/identity.ts`), written with the next
  authored save. Never the vault path, which differs per machine.
  `Sidecar.source` records the file hash the deck was authored against.
- **Progress is an event log** (`learner/events.ts`): `review` / `import` /
  `forget` events, each carrying the resulting `ReviewRow`. A card's row is its
  latest event by `at` (ties on id); `forget` clears it. Merging two devices'
  logs is a union. Deleting or un-carding a mark appends `forget`; marks an
  authored revision removed just stop counting (`App.reviewRows` filters to
  live marks). A `ReviewRow` is `{ due, algo, d, reps, lapses, last }`; `d` is
  opaque to every layer but the algorithm that wrote it.
- **Profiles**: one IndexedDB database per profile (`ihobs-learner-anon`
  signed out, `ihobs-learner-u-<userId>` signed in). Signing in offers to move
  signed-out progress into the account. Tabs on one profile stay in step via a
  `BroadcastChannel`.
- **Legacy review files** (`ihobs/review/*.json`, `*.review.json`) are read
  once per deck per profile and imported with deterministic event ids
  (`src/store/review.ts` is now only that reader). They are left on disk.
- **Sync** (`src/sync/`): local first. `SyncEngine` pushes the outbox and pulls
  after a cursor: shortly after a grade, on focus/online, every 3 min, and on
  page hide (keepalive). Tabs take turns (Web Locks). Server: a
  Cloudflare Worker + D1 in `server/` (email/password, bearer token, sliding
  90-day sessions).
  - Ordering is by device clock, made causal: an event on a card is stamped
    after that card's latest event (`eventTime`), and the server refuses
    events dated more than a day ahead (`MAX_CLOCK_SKEW_MS`, both sides).
  - Pull returns the server database's `epoch`. When it changes, the client
    resets its cursor and queues its whole log again (`requeueAll`), so a
    recreated database is refilled rather than silently stopping sync.
  - `EVENT_SCHEMA` in `sync/engine.ts`: bump it when the client learns a new
    event kind, so events it used to skip are pulled again.
  - "Sign out and remove progress" asks first when the outbox isn't empty.
  - The full design (authored / personal / progress layers, the planned
    personal layer, decisions and build order) is in `docs/layers-and-sync.md`.
- **The algorithm seam** (`src/srs/registry.ts`): algorithms live in an id →
  algorithm table; each card pins `algo` at its first review, so a card never
  switches algorithms when the default changes. SM-2 is the intended second
  implementation and needs one file plus one `registerScheduleAlgorithm()` call —
  no migration. `algorithm.ts` (with optional `toRecord`/`fromRecord`) is the
  whole contract the rest of the app sees.
- **One write path** (`applyReview` in `src/srs/review.ts`); grade buttons show
  the interval each grade *would* schedule, computed by the same `next()` the
  real review runs (`previewIntervals` → `formatPreviews`).
- **Queue** (`src/srs/queue.ts`): cards due now first (longest overdue first),
  then new; cards scheduled ahead are progress, not a queue. `countDeck`,
  `sumCounts`, `buryGroup` (reveal-group siblings) and `shuffleWithinTiers`
  (shuffle inside a tier, never across one) live here too.

### 3c. Decks from the outline

The outline is the **deck filter**. Each row is a scope; its deck is the card
marks in that row's subtree, and counts roll up so a parent already includes its
descendants.

- A card belongs to the box that **owns** it (its deepest container). It is also
  reachable from a row that contains its `card.context` or `card.frame` box, so a
  card's crop boxes are themselves valid deck handles even if the mark sits
  elsewhere.
- Cards no box reaches (page-scoped marks, or marks whose only handle is a box
  that no longer exists) appear as a synthetic **Ungrouped cards** child row
  under the section that holds them (`loose:<nodeId>` in `src/ui/outline.ts`).
  Sections tile the document — a node runs from its start to the next sibling's
  start, the first root reaching back to the document start — so every loose card
  lands in exactly one section, the deepest one containing it. There is no
  global bucket.
- Each row shows a deck badge: `◇` + (due + new), blue when there is work, with
  the full `due · new · scheduled · total` breakdown in the tooltip. A dim play
  button on every row plays that subtree's cards through `buildQueue`.
- `question` and `frame` rows keep their legacy meanings (question plays the one
  box; frame plays the cards inside it). `concept`/`questions`/`other`/anchor
  rows play their subtree as a deck.

### 3d. Reveal groups

A **reveal group** is several marks that act as one logical answer: they reveal
and hide together, recolor together, convert occlusion↔highlight together, and
share one note (targeted by `targetKind:"group"`, keyed to the `groupId`). It is
a plain shared `groupId` — **no group entity**, so the read side and the write
side agree simply by filtering on the id.

- **Authoring.** With the line tool armed, hold **Shift** on a swipe to link it
  to the previous swipe; the *first* Shift press mints a `groupId` and adopts the
  previous line, so two swipes are one group without a third click. A plain swipe
  ends the chain. The mark menu can also group two existing marks (**Group with
  selected …** / **Group with last line**), dissolve a group (**Ungroup**), or
  delete it whole (**Remove whole group**). These are what make a mis-grouped
  line fixable.
- **Broadcast.** `reveal`, `setKind`, `setColor` and `remove` fan out to every
  member (`groupMembers` in `src/store/schema.ts`). Removing one member hands the
  card to a survivor if it carried it; the group's note survives until the group
  does.
- **Cards.** A group is one answer, so it is **one card**: at most one member
  holds `card` (`uniqueGroupCards`, enforced on load, on every group change, and
  before every write). Making a different member a card moves it there. Its crop
  (`cardCrop`) spans the whole group, play paints every member line, and grading
  buries the siblings (`buryGroup`). Frame/deck membership tests **all** of a
  grouped card's lines (`cardSpans`), not just the card-holding one.
- **Visual.** Each grouped mark is bracketed by a purple bar on its left and
  right edge, distinct from the dashed "attached" outline (grouping is
  independent of ownership). The bars are a child element with no text, so they
  survive reveal (which clears the mark's own background and box-shadow, and
  owns `outline`) and never cover the line they mark; the group size is only in
  the mark's tooltip.

### Ownership rules (the heart of the design)

A mark is attached to structure by containment, resolved in this order:

1. Explicit selection wins (the currently selected box).
2. Otherwise the **smallest containing box** wins (`smallestContainingSpan` /
   `smallestContainingBox`; anchors and frames are skipped — a frame is a crop
   mask and must never become an owner).
3. Otherwise the mark is page-scoped (`PAGE_OWNER`).

`assignOwners(marks, boxes, rehome)` applies this:
- `rehome = false` (on load): only free/dangling marks adopt a containing
  box; valid explicit owners are left alone (loading never rewrites intent).
- `rehome = true` (after split / auto-segment): a mark owned by a coarser
  box is moved down to the inner box that now contains it, so occlusions
  end up owned by the specific question.

## 4. The outline tree

`buildOutlineTree(entities)` produces the nested outline shown in the
right rail, from boxes and anchors (marks are published by the overlay). Nesting
comes from two sources, **geometric containment taking priority**:

1. A box whose span sits inside another box's span becomes its child
   (question splits nest under their questions container).
2. Markdown heading levels (`#`) nest the way they do in a document.

Order is **reading order**, not raw y: `readingOrder()` / `compareReading()` in
`schema.ts` (page → slot → column → y). Side-by-side **frames** on a page form a
band; its frames are columns read left to right, a full-width title above them
reads first and a footer last. No frames → plain page-then-y, as before. Anything
that orders the document (the outline, the section a loose card falls in,
`sectionLoose` in `app.ts`) must use this one function or they will disagree.

- A marker placed **inside a frame** spans that frame's width only (`anchorOf`'s
  `column`), so reading order knows which column it belongs to. Outside every
  frame it stays full width.
- Frames never parent a marker (markers stay flat in reading order), but they do
  nest under a heading drawn inside them, else the nearest preceding heading, so
  each frame sits in its own section.
- Collapsing: chevron toggles a row (alt-click: whole subtree), a collapsed row
  shows `+N` hidden entries, header buttons fold/unfold one level (shift: all).
- **Highlights as outline entries**: a highlight tagged `"heading"` (`isHeading`)
  is an outline row (`OutlineNode.kind === "mark"`) titled by `mark.label`, with
  `#` levels as on a box. Made from the selection menu (**Highlight as outline
  entry**, titled by the quoted text) or the mark menu (**Add to outline**, then
  the title is typed in its outline row). Highlights only: an occlusion's title
  would spell out its answer. The row has no counts, deck badge or play button.
  The overlay owns live marks, so `refreshOutline` builds from `allEntities()`
  and `syncOutlineHeadings` rebuilds only when the heading signature changes.

## 5. Features (current)

### Marking
- **Free rectangle draw**: occlusion or highlight (`src/overlay/overlay.ts`).
- **Line tool**: fixed-height band follows the cursor (mouse wheel resizes it);
  swipe sideways to stamp it. Built for occluding one text line at a time in a
  scanned book. Hold **Shift** on a swipe to link it into the previous swipe's
  reveal group. Click a mark to reveal/hide; right-click for options.
- **Mark from text selection**: converts the DOM selection into one union box per
  surface (`src/selection/textSelection.ts`). Works because scanned PDFs here
  carry a word-level OCR text layer over the raster page.
- Mark context menu: reveal/hide, add/edit note, convert occlusion↔highlight,
  color quick-pick + custom color, attach/detach to a box, "snap to
  containing box", remove.

### Structure
- **Boxes** tagged with a role: `frame` / `concept` / `questions` / `question` /
  `other`, drawn manually or produced by split/auto-segment.
- **Anchors** (marker lines): click a page to place a full-width line — a `Box`
  tagged `"anchor"`. **Frames** (crop masks): drawn with the `frame` tool, used
  to scope card play and clip crops.
- **Split tool**: select a `questions` container, click boundary lines on the
  page; the container is sliced into child `question` boxes (one per band).
- **Auto-segment**: OCR-free layout analysis *inside* a manually drawn
  `questions` container (`src/segment/detect.ts` + `src/segment/layout.ts`):
  Otsu threshold → row-ink bands → detect anchor lines by narrow leading indent
  at the left margin or a large vertical gap → merge to boxes. Uses
  `pdf.getPageImages()` to rasterize the container's pages at 1.2x.
- Boxes & anchors can be renamed in place; labels use `#` for heading levels.

### Notes
- Markdown editor popover with Write/Preview (`src/ui/notePopover.ts`).
- One note per target; `[[wikilinks]]` resolve relative to the document
  (`src/notes/render.ts`). Output is lightly sanitized (`safe()`).
- Notes panel in the right rail with filter, focus, edit, delete
  (`src/ui/notesPanel.ts`).
- **Pinned notes** (schema v6, `"point"` kind): right-click any empty spot on a
  page → **Pin note here…** drops a note at that point, with nothing underneath
  it. The pin marker is painted by the overlay (`paintPins`, from the `pins`
  getter — the overlay never owns note state), centred on its point: click opens
  the note, hover previews it, right-click offers edit/delete, and dragging it
  moves the note (committed once, on drop, through `onPinMove`; a press under a
  4px slop is still a click). The page menu keeps its page-wide note too, so the
  two hints name the difference ("note at this spot" vs "whole page"). Pins show
  in the notes panel with a pin icon and focus scrolls their page into view.

### Recall
- **Play mode** (`src/ui/player.ts`): one question at a time. Crops the
  question's span from the page image, paints its marks, and lets the user
  reveal/navigate. Scope = a deck's cards, the selected questions container's
  descendants, a single question, or all questions. Keyboard: ←/→ navigate,
  Space/Enter reveal, `1`–`4` grade, `n` note, Esc close. A question shows marks
  attached to it plus marks geometrically inside it that aren't owned by another
  question (`marksForBox` in `app.ts`).
- **Cards** (schema v6): a mark with `card` set is a flashcard; its question side
  is `card.context` or a full-width band, clipped by `card.frame`. A `frame` box
  plays the cards inside it (▶ in the outline, or the box context menu); a mark's
  menu can play just that card. See §3a.
- **Grading**: revealing a card shows four grade buttons (Again/Hard/Good/Easy)
  labelled with the interval each would schedule. Grading advances the FSRS
  schedule and buries reveal-group siblings. See §3b.
- **Session queue** (in `Player`): a sitting is one list. A card graded onto a
  sub-day step (an FSRS learning step) is *not* finished — it leaves the order
  but re-enters it once its due time arrives, checked lazily on the next
  navigation or grade, so no timer runs while the player idles. Shuffle (the
  head button, or `r`) is off by default and session-only: it re-orders the
  cards still ahead *within their tier* (overdue, or new) through the deck layer,
  leaving the card on screen in place.
- **Decks**: each outline row is a playable deck with a due/new badge; see §3c.
- **Reveal controls**: toggle reveal, hide all, per-mark click toggle.
- **Reveal does not relayout.** The player is a fixed flex column (head, stage,
  note row, nav row, grade row). The grade buttons are built when the item
  changes and only made `visibility: hidden` until reveal, and the note row's
  height is reserved before reveal — so showing the answer changes pixels, never
  the crop's position. The stage keeps its scroll offset across a reveal.
- **Notes in play** (schema unchanged): the note strip is its own fixed-height
  row between the stage and the nav row, not part of the scrolling stage. Only
  its *contents* are reveal-gated — a note usually restates the answer. It
  renders the note as markdown and offers `add note` / `note` (or `n`), which
  swaps the strip for an inline textarea: ⌘/Ctrl+Enter or blur commits, Esc
  cancels, an empty body removes the note. The row reserves the reading height
  when a note exists (`has-note`), a single line otherwise, and grows only for
  user actions (editing, or tapping it open under `@media (pointer: coarse)`).
  The item id is resolved through `playerNoteAnchor`, so a note written in play
  lands on the same target the overlay's note editor would use (a grouped mark
  writes to its reveal group) and appears in the notes panel and outline dot.
  Because the note contents are reveal-gated, the player's window key handler
  must ignore keys from a text field — otherwise the space in a note would hide
  the answer and take the strip down with it.

### Debugging / authoring aids
- **Inspect mode**: paints each mark's resolved owner as a badge, and shows a
  per-box mark count in the outline (`inspectCounts`) — surfaces
  under-attached marks (a question showing 0 while it visually has occlusions).
- **Text-layer debug**: toolbar button cycles off → glyph boxes → glyphs, or
  `?debug=text` / `?debug=text-full` in the URL (PDF only).

### Shell / app
- Multi-vault hub: add, open, rename, forget vaults; handles persisted in
  IndexedDB; permission re-request flow.
- **Single-file mode**: "open file" opens one document directly instead of a
  folder. A picked file handle cannot create a sibling, so a second, one-time
  dialog grants the file's own parent folder (the picker opens there already);
  that folder handle is remembered in IndexedDB like a vault and carries
  `VaultRecord.single` (the file name), so reopening is one pick. The entry's
  `handle` is that folder and `path` is just the file name, so the whole
  `path`-keyed machinery (adapter, overlay, prefs, scroll) is unchanged; only
  the sidecar *layout* differs (see §7). The explorer/quick-open show a
  synthetic one-file tree.
- Explorer tree, quick-open palette (⌘/Ctrl+P), home with recents + pins,
  per-document scroll memory, last-opened restore.
- Zoom (buttons, ctrl+wheel, keys) with page-aware re-render; page indicator
  with type-to-jump; light/dark theme; themed scrollbars (`color-scheme` +
  `scrollbar-color` + `::-webkit-scrollbar`).
- **Side layout**: a durable 46px activity spine on the far left (Files,
  quick-open, Bookmarks — the latter filters the tree to pinned files) with the
  explorer beside it. Both sidebars have a thin drag handle on their inside edge;
  widths are clamped and persisted per vault (`leftWidth`/`rightWidth`), reset by
  double-click. On the hub the spine/explorer are not rendered.
- **Responsive**: at ≤900px the sidebars become slide-in drawers (with scrim,
  Escape/tap-to-close, one at a time) and the toolbar splits into a slim top
  identity row plus a fixed bottom action bar; every remaining control lives in a
  labelled "all tools" bottom sheet. The app tracks the breakpoint with
  `matchMedia` and restores the stored desktop layout when leaving mobile.
- Only supported files are listed: `.md/.markdown/.mdx`, images, `.pdf`, `.json`.
  All dotfiles (including a leftover `.ihobs/`), `.git`, `node_modules` are
  ignored; the `ihobs/` data folder lists like any folder.

## 6. File map

```
src/app/          app.ts (main orchestration, ~1660 lines), main.ts (mount)
src/adapters/     types.ts (DocView/Surface/Adapter iface), index.ts (pickAdapter),
                  pdf.ts, image.ts, markdown.ts, json.ts
src/overlay/      overlay.ts (marks: draw, paint, reveal, owner menus;
                  note pins: paint, open, drag)
src/segment/      detect.ts (layout-based detection), layout.ts (bitmap/band/otsu)
src/selection/    textSelection.ts (DOM selection → normalized hulls)
src/store/        schema.ts (types, outline tree, ownership, migration),
                  sidecar.ts (read/write ihobs/ JSON), review.ts (legacy
                  review-file reader, import only), prefs.ts, kv.ts
src/learner/      events.ts (event log, fold), db.ts (IndexedDB per profile),
                  store.ts (LearnerStore), identity.ts (deck id, file hash),
                  profile.ts (anon profile, device id)
src/sync/         api.ts (server client, VITE_SYNC_URL), engine.ts (push/pull),
                  account.ts (session, profile switch, merge)
src/srs/          algorithm.ts (contract), registry.ts (id → algorithm seam),
                  fsrs.ts (ts-fsrs adapter), review.ts (applyReview, previews),
                  queue.ts (buildQueue, deck counts), workload.ts, format.ts,
                  status.ts, row.ts, grade.ts, index.ts (barrel)
src/notes/        render.ts (markdown → sanitized HTML + wikilinks)
src/ui/           toolbar, explorer, home, vaultHub, palette, outline,
                  segmentDraw, segmentLayer, notesPanel, notePopover,
                  player, contextMenu, zoom, styles.css
src/vault/        fs.ts (FileSystem API helpers), tree.ts (walk + type predicates),
                  types.ts (path helpers)
src/host/         idb.ts (vault handle registry), dom.d.ts (extra DOM typings)
build/            pwa.ts (web app manifest, generated icons, service worker)
```

## 7. Persistence & storage

- **Annotations**: `ihobs/<path with / → __>.json` inside the vault
  (`src/store/sidecar.ts`). One file per document. `SidecarStore` caches in
  memory and writes the whole model atomically per save.
  - `saveEntities`, `saveNotes`, `saveRule` each merge into the existing
    model and rewrite version 6. `saveEntities` writes the whole entity array
    (boxes, anchors and marks together), so there is a single writer.
  - **Single-file mode** (`SidecarStore({ beside: true })`): the store's root is
    the document's own directory, so the sidecar is `<name>.json` beside the
    file (e.g. `book.pdf` → `book.pdf.json`). Same filename transform; only the
    directory differs (no `ihobs/`).
- **Study progress**: IndexedDB `ihobs-learner-<profile>` (stores `events`,
  `outbox`, `meta`), mirrored to `ihobs/progress/<profile>/<deckId>.json` in
  the vault, see §3b. Old `ihobs/review/*.json` files are imported once and no
  longer written.
- **Sync session**: kv key `ihobs.sync.session`; device id `ihobs.learner.device`.
- **Moved / renamed documents**: sidecars are named after the document path,
  so a move outside the app misses the name lookup. On a miss,
  `SidecarStore.relink` finds the sidecar whose `source.sha256` matches the
  opened file (via a `sha → sidecar` index in kv `ihobs.sidecar-index:<vault>`,
  re-reading only files whose size/mtime changed) and re-files it under the
  new name: the old sidecar is removed if its document is gone (move), kept if
  it still exists (copy). Single-file progress copies follow
  (`moveBesideMirrors`). Progress needs nothing: it is keyed by deck id. To be
  findable, a sidecar with annotations gets `source`/`deckId` written on first
  open (`resolveIdentity().filled`). File hashes are cached in kv
  `ihobs.hash:<vault>|<path>` by size + mtime. Not handled: a file both moved
  and edited (its hash changed).
- **Prefs / theme / scroll / recents**: `localStorage` (or
  `chrome.storage.local` if present) via `src/store/kv.ts`.
  Per-vault pref keys: `ihobs:prefs:<vaultId>`.
- **Vault handles / current vault**: IndexedDB (`src/host/idb.ts`).
- **Offline shell**: a service worker precaches `index.html`, `assets/*` and the
  pdf worker into a cache named for a hash of their contents. The app reads its
  vault from disk handles and fetches nothing at runtime, so a cached shell plus
  a granted handle is a fully offline session. Two consequences worth knowing:
  - Nothing is cached in dev — the worker would shadow HMR — so the offline path
    is only observable through `npm run build && npx vite preview`.
  - `chrome-extension://` pages cannot register a worker, so the extension build
    gets its offline behaviour from being local, not from this cache.

## 8. Adapters (how documents load)

`pickAdapter(path)` picks the first adapter whose `matches(path)` is true, in
order: image, pdf, markdown, json. `registerAdapter()` unshifts — the extension
point for new formats.

Each adapter returns a `DocView` with `surfaces`. Optional capabilities gate UI:
`setZoom/getZoom`, `getPageImages` (required for segmentation and play mode),
`pageCount/currentPage/goToPage/onPageChange`, `setTextDebug`. Markdown and JSON
are excluded from overlay/box features (JSON is view-only; overlay skipped
for `kind === "json"`).

## 9. Conventions & invariants

- **No framework**: UI is imperative DOM construction in class-based
  components with handler interfaces (`XxxHandlers` / `XxxOptions`).
- **Normalized coordinates** everywhere; convert to pixels only at paint time
  using the surface's `clientWidth/clientHeight`.
- **Non-destructive ownership**: loading a document never rewrites explicit
  owner intent; only split/auto-segment re-home marks.
- **Comments explain "why", not "what"** — the codebase favors dense rationale
  comments on non-obvious decisions (e.g. binary search over getBoundingClientRect,
  instant scrollIntoView to avoid rasterizing flown-past pages).
- **Deletion cascades**: deleting a box deletes its notes and returns its
  marks to page scope; deleting an anchor deletes its notes.
- Types are strict-ish; `npm run typecheck` = `tsc --noEmit` and is part of
  `npm run build`.

## 10. Scripts

```
npm run dev        # vite dev server
npm run build      # tsc --noEmit && vite build
npm run typecheck  # tsc --noEmit
```

The web app is installable (PWA). `vite build` also emits `webmanifest.json`,
`sw.js` and `icons/`; install and offline behaviour can only be exercised against
a served build (`npx vite preview`), never the dev server.

## 11. Schema version history

- **v6 (current):** two generic entities (`Box`, `Mark`) in one `entities[]`
  array; feature meaning in `tags`; anchor = a `Box` tagged `"anchor"`; optional
  `card` property on a mark for flashcards. See `docs/schema-v6.md` for the full
  design and `docs/schema-v6-plan.md` for how it was implemented. Pinned notes
  (`Note.at`, `targetKind: "point"`) landed inside v6 rather than as v7: the
  field is optional and additive, so only a build *older* than pins would lose
  them — and that build treats an unknown version as an empty sidecar, i.e. it
  would drop the marks and boxes too. Additive optional fields beat a bump.
- **v5 and earlier:** three primitives (`Segment`, `Marker`, `Region`), migrated
  automatically by `migrate()`.

## 12. Known scope / limitations

- Auto-segment and play mode currently **PDF-only** (`getPageImages`).
- Outline only makes sense for paged surfaces (pdf/image); notes work for all
  kinds; JSON is read-only.
- A pin is placed from the page's right-click menu, so on a touch device (which
  has no right-click) there is no way to create one yet — a toolbar pin tool is
  the obvious next step. Pins still *render* everywhere the overlay exists (pdf,
  image and markdown surfaces).
- Auto-segment rules are tuned for numbered MCQ-style layouts (`DEFAULT_RULES`);
  splitting manually is the fallback.
- No OCR in-house — relies on the PDF already having a text layer for
  selection-based marks.
- The installed web app is **desktop Chromium only**. Safari and Firefox have no
  File System Access API, so `showDirectoryPicker` is absent and no vault can be
  opened there; the extension is the fallback on those browsers. Whether a
  directory handle survives a cold start also varies by platform and by whether
  the user chose "Allow on every visit" — the hub's permission re-request flow
  is the answer when it does not, and it works offline.
- Folder names like `hoguth` in prompts are typos for "thought" — this doc is the
  source of truth for intent.
