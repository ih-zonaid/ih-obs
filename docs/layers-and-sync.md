# Layers and Sync — Design

> **Status: partly implemented.**
> - **Done and deployed:** the progress layer and its sync: accounts, the sync
>   server, offline-first grading, and the vault copy of progress. See §2.
> - **Designed, not built:** the personal layer (personal notes first, then any
>   annotation). See §4 for the design and §5 for the build order.
>
> This document is the reference for the decisions in §6. Change it when a
> decision changes.

## 0. Goal

- **The vault stays local** on every device: documents, plus the authored
  annotations in `ihobs/`. It is authored **once** (cards, marks, boxes, notes)
  and copied to each device and to each learner.
- **Each person has their own study state**, synced through the server, so they
  can sign in on a phone, study from that phone's local copy of the vault, and
  find the same state on the desktop. The other direction works too.
- **Study state is not just progress.** In the end, a person can add their own
  notes, and later their own marks, highlights and cards, on top of the shared
  deck. These are private to them and synced like progress.

## 1. Three layers

```
                 ┌───────────────────────────────────────────────┐
  AUTHORED       │ boxes, marks (occlusion, highlight, ink, text,│  global: in the vault,
  (global)       │ image), notes, which marks are cards          │  the same for everyone
                 └───────────────────────────────────────────────┘
                 ┌───────────────────────────────────────────────┐
  PERSONAL       │ the SAME kinds of objects: my notes, later my │  per account: synced
  (per person)   │ marks, boxes, cards; plus my overrides on     │  through the server
                 │ authored objects (card on/off, hide)          │
                 └───────────────────────────────────────────────┘
                 ┌───────────────────────────────────────────────┐
  PROGRESS       │ review state of any card, authored or mine    │  always per person,
  (per person)   │                                               │  never authored
                 └───────────────────────────────────────────────┘
```

| | Authored | Personal | Progress |
|---|---|---|---|
| What | annotations of a deck | a person's own annotations and overrides | review schedule per card |
| Stored | sidecar `ihobs/<doc>.json` in the vault | learner event log (IndexedDB) + vault copy | learner event log (IndexedDB) + vault copy |
| Synced by | copying the vault (by hand or a synced folder) | the sync server | the sync server |
| Who sees it | everyone with the vault | only that account | only that account |
| Built | ✅ | ❌ (designed here) | ✅ |

The schema already suits this. Everything is a `Box`, a `Mark` or a `Note`,
and the meaning lives in `tags` (`docs/schema-v6.md`). The personal layer holds
**the same objects**; it needs no new annotation types.

**Identity.** Everything per person is keyed by `deckId` plus an object id,
never by vault path:
- `deckId` comes from `Sidecar.deckId`, or `src-<sha256 prefix>` of the
  document bytes (`src/learner/identity.ts`).
- Object ids (mark, box, note) are random, so authored and personal ids never
  collide.

So a copied vault lines up on every device, and one person's state follows the
deck across folders and machines.

## 2. What is built

### 2.1 Progress layer (`src/learner/`)

- **Event log** (`events.ts`): `review` / `import` / `forget` events, each
  carrying the resulting `ReviewRow`. A card's state is its latest event.
  Merging two devices' logs is a union.
- **Store** (`store.ts`): one IndexedDB database per profile (`anon` signed
  out, `u-<userId>` signed in), with an outbox of unsent events. Grading
  writes locally first and never waits on the network. A BroadcastChannel keeps
  tabs in step.
- **Vault copy** (`mirror.ts`): the latest event per card, at
  `ihobs/progress/<profile>/<deckId>.json`. It is merged with IndexedDB both
  ways when a document opens and when the window regains focus. Every write is
  read-merge-write, so browsers or machines sharing the vault don't overwrite
  each other. If browser data is cleared, the progress comes back from here.
- **Signing in** offers to move signed-out progress into the account. It
  offers only events the account doesn't already have.

### 2.2 Sync (`src/sync/`, `server/`)

- **Server:** a Cloudflare Worker + D1 at
  `https://ihobs-sync.ihzonaid.workers.dev`, with email/password accounts and
  bearer tokens. Sessions slide: 90 days, extended on use.
- **API:** `POST /sync/push` (deduplicated by event id) and
  `GET /sync/pull?since=<seq>` returning `{events, cursor, more, epoch}`.
- **Client engine** (`engine.ts`):
  - It pushes the outbox and then pulls from the cursor: 2 s after a grade, on
    focus or reconnect, every 3 min, and on page hide (keepalive, ≤ 50
    events).
  - Tabs take turns through Web Locks.
  - Status distinguishes offline from "can't reach the sync server".
- **The app only talks to the server when built with `VITE_SYNC_URL`.**
  Without it the build makes no network calls at all.

### 2.3 Safety mechanisms (commit `a7760ed`)

| Risk | Mechanism |
|---|---|
| Device clocks disagree | An event on a card is stamped after that card's latest event (`eventTime`). The server refuses events dated more than 1 day ahead (`MAX_CLOCK_SKEW_MS`, on both sides). |
| Server database recreated | `meta.epoch` (migration 0002) is returned on every pull. When it changes, the client resets its cursor and queues its whole log again (`requeueAll`). |
| Client learns a new event kind | `EVENT_SCHEMA` in `engine.ts`: bumping it resets the cursor once, so events an older version skipped are pulled again. |
| Server learns a new event kind | Bump the epoch by hand (`server/README.md`), so clients resend events the old server refused. |
| "Sign out and remove" with unsent reviews | It asks first; cancelling stays signed in. |
| Late write into a closed or deleted profile | A closed `LearnerStore` ignores writes. |
| Markdown XSS stealing the token | Rendered markdown goes through DOMPurify. |

### 2.4 Deployed

- **Server:** migrations 0001 and 0002 applied remotely. Worker version
  `883747a7-5789-4aa6-8331-b7babfa2e76f`.
- **App:** GitHub Pages, built with `VITE_SYNC_URL`, deployed by
  `.github/workflows/deploy-pages.yml` on push to `main`.
- **Checked:** on Android, opening a local vault and studying works.

## 3. How a learner uses it today

1. The author builds the deck on the desktop. They open each annotated
   document once, which writes `deckId` into its sidecar.
2. The vault is copied to the phone, or to another learner: the documents plus
   `ihobs/*.json` (sidecars) and `ihobs/drawings/`. **Not** `ihobs/progress/`,
   which is personal.
3. Each learner signs in with their own account and studies. Progress syncs
   between their devices; other learners never see it.
4. When the deck changes, the author redistributes the vault:
   - Ids are stable, so existing progress carries over.
   - New cards appear.
   - Cards the author removed stop counting; their history stays in the log.

**Rule:** author on one device only. Two devices editing the authored sidecar
independently will drift apart; authored data is not merged.

## 4. Personal layer (design)

### 4.1 Generic object events

The personal layer adds **two generic event kinds** to the same learner log.
They are not specific to notes, so any later object type works without
touching the server:

```ts
// Existing progress events stay as they are:
//   { id, deck, kind: "review" | "import" | "forget", mark, grade?, at, device, row }

interface PutEvent {
  id: string;            // event id (random)
  deck: string;          // deckId
  kind: "put";
  type: string;          // "note" first; later "box", "mark", "override"
  key: string;           // the object's id
  value: object;         // the whole object: a Note, Box, Mark, or an override
  at: number;            // eventTime(now, latest event for this type + key)
  device: string;
}

interface DelEvent {
  id: string; deck: string; kind: "del"; type: string; key: string; at: number; device: string;
}
```

- **Folding.** For each `(deck, type, key)`, the latest event wins, using the
  same `isLater` and `eventTime` rules as progress. A `del` is a tombstone.
  Folding a deck's events gives a **personal sidecar** for that deck:
  `{ notes, entities, overrides }`.
- **Progress stays separate.** Progress events are keyed by mark id, and that
  mark can be authored or personal. So a personal card gets progress exactly
  like an authored one.
- **History for free.** The log only grows, so every version of an object stays
  on the server (useful later for undo or history). To keep the log small, an
  edit replaces the object's previous event while that event is still unsent
  in the outbox.

### 4.2 Server

- **Migration 0003:** add `type TEXT` and `value TEXT` to `events`. For
  `put`/`del` events, the existing `mark` column holds `key` (document it as
  the event's *subject*).
- **Validation:**
  - `kind ∈ {review, import, forget, put, del}`.
  - `type` matches `^[a-z][a-z0-9_-]{0,39}$` and is **not** checked against a
    list. That keeps new object types server-free.
  - `value` must be a JSON object of at most 64 KB on `put`, and absent on
    `del`.
- **The server never interprets `value`.** It stores and returns it as is.
- **Per-user storage quota.** Needed now that the server holds text.

### 4.3 Client

- **`events.ts`:** `LearnerEvent` becomes a union of the progress events and
  `put`/`del`. `asEvent` validates both shapes.
- **`store.ts`:**
  - `load(deck)` splits the deck's events into progress (latest per mark) and
    objects (latest per type + key).
  - New read: `personal(deck)` → `{ notes, entities, overrides }`.
  - New writes: `put(deck, type, key, value)` and `del(deck, type, key)`.
- **`mirror.ts`:** the vault copy also holds the latest `put`/`del` per object,
  so clearing browser data loses no personal annotations either.
- **`engine.ts`:**
  - Bump `EVENT_SCHEMA` to 2.
  - **Push in batches by bytes, not by count.** Today it pushes 200 events per
    batch and the server rejects bodies over 1 MB. With 64 KB values, one batch
    could stay too large forever.
  - The keepalive flush must stay under 64 KB too.

### 4.4 Rules between layers

1. **Personal may point at authored; authored never points at personal.**
   Allowed: a personal note on an authored mark, a personal card using an
   authored box as its context, a personal highlight inside an authored box.
   Not allowed in the other direction: other learners don't have your objects.
2. **If an authored target disappears, personal objects detach; they are never
   deleted.**
   - A detached note is listed under "Detached" in the notes panel, with its
     quote and page.
   - A personal mark whose owner box is gone falls back to the page (the loose
     cards path).
   - Point notes carry their own position, so they never detach.
3. **Reveal groups don't mix layers.** A group is all authored or all personal.
4. **Note anchoring follows `noteAnchor`.** A grouped mark's note targets the
   group id. If the author later groups or ungroups marks, a lookup for a
   personal note also checks the member mark ids before calling the note
   detached.

### 4.5 Overrides on authored objects

Some study actions change an authored object today:
- **Make card:** `setCard`, and rating with Alt+click, write `mark.card`.
- **Un-card** in the player clears `mark.card`.
- **Recolor** changes `mark.color`.

In study mode these must not touch the shared deck. They become a personal
`override` object, keyed by the authored id:

```ts
// type: "override", key: <authored entity id>
interface Override { card?: Card | "off"; hidden?: true; color?: string }
```

The app shows **authored + my overrides**. First set: `card` on/off and
`hidden`; `color` comes later.

### 4.6 Study mode and author mode

- **One switch decides which layer edits go to.**
  - **Study mode** (the default): everything created or changed goes to the
    personal layer, and the authored layer is read-only.
  - **Author mode:** edits go to the sidecar, as today.
- **The same switch covers every object type**, so adding personal marks
  later doesn't change the UI model.
- **Signed out:** personal objects go to the `anon` profile, and signing in
  offers to merge them like progress.
- **Builds without a sync server:** the personal layer still works locally
  (IndexedDB + vault copy).

### 4.7 Display

- **Notes:**
  - A target can have both a deck note and my note.
  - The note editor shows the deck note read-only above my editable note.
  - The player shows both.
  - The notes panel lists both; mine are badged.
  - The note indicator on a mark shows if either exists.
- **Annotations:** personal ones are drawn like authored ones, with a subtle
  marker, so it's clear what is mine.
- **`get_page_notes` (webmcp):** returns both, tagged with their layer.

### 4.8 Files: drawings and images

- **Scope:** notes can hold an Excalidraw drawing, and image placements point
  at files. Both are separate files in the vault (`ihobs/drawings/`).
- **Personal versions need file storage on the server** (Cloudflare R2,
  addressed by content hash, per user).
- **Until then:** personal notes are text-only, and the drawing action is not
  offered on them.

### 4.9 Privacy

- **Personal notes are the first real text the server stores.** So far it held
  only ids and schedules.
- **Start:** store plain over HTTPS, with `value` never parsed server-side, so
  end-to-end encryption can be added later without changing the format.
- **Option later:** encrypt `value` on the device with a key derived from the
  password, so the server can't read it. The cost: a forgotten password makes
  personal objects unrecoverable.
- **The sign-in dialog's wording must change** when personal notes ship. It
  currently says "Documents and annotations stay on this device".

### 4.10 Rollout order

1. Deploy the server first (migration 0003, the new kinds).
2. Then deploy the client (`EVENT_SCHEMA = 2`).

If a client ships first, the old server refuses `put`/`del` events and the
client drops them from its outbox. They stay in that device's local log;
bumping the epoch after the server update makes every client resend them.

## 5. Build order

Each step is usable on its own.

| Step | What | Visible change |
|---|---|---|
| 0 | **Layer-aware annotation store.** `app.ts` writes annotations from ~49 call sites (`persist`, `persistEntities`, `persistNotes`, `setCard`, …), all assuming one sidecar. Put one store between the UI and storage that knows which layer each object belongs to. | none (refactor) |
| 1 | **Personal notes.** Generic `put`/`del` events, server migration 0003, note display (§4.7), author mode switch for notes only, text-only. | notes can be personal and sync |
| 2 | **Overrides.** Card on/off and hide, per person. | un-card or hide an authored card for yourself only |
| 3 | **Personal marks and boxes.** Highlights, occlusions, ink, text, and cards of your own. | full personal annotation |
| 4 | **Files.** R2 storage for personal drawings and images. | drawings in personal notes |

## 6. Decisions

**Made:**
- **The three-layer model (§1).** Progress is never authored.
- **The vault is the distribution channel** for authored content. The server
  never stores documents or authored sidecars.
- **Personal state syncs through the server**, keyed by `deckId` and object
  id.
- **The personal layer uses generic object events (§4.1)**, so new object
  types need no server change.
- **Personal notes come first** (step 1). Other objects follow the same
  design.
- **No personal-layer work is scheduled yet.** This document records the
  design.

**Open (decide before step 1):**
- **How a note's layer is chosen.** Recommended: the author mode switch (§4.6).
  Alternatives: a Mine/Deck toggle in each note, or "signed in = personal".
- **Is "being a card" authored, personal, or both?** Recommended: both. The
  author defines cards; each learner can add their own or switch the author's
  off (§4.5).
- **Personal notes stored plain or end-to-end encrypted.** Recommended: plain
  to start (§4.9).
- **When drawings join.** Recommended: step 4.

## 7. Known gaps

- **Accounts:** no password reset, email verification or account deletion.
  Data export is also missing (needs an email provider for the first two).
- **Server housekeeping:** no expired-session cleanup and no per-user quota.
  The event log is never compacted, so a new device pulls the full history.
- **Privacy of deck ids:** derived deck ids are a hash of the document. The
  server could tell which known PDFs a user studies.
- **Vault copy conflicts:** two devices writing the same progress file can
  still lose a write that lands between one device's read and its write. One
  file per device
  (`ihobs/progress/<profile>/<deck>/<device>.json`, each device writes only
  its own and reads all) would close that.
- **No automated tests** for the learner and sync logic. `latestByMark`,
  `asEvent`, `eventTime` and the folding are pure functions and easy to test.
- **Repeat merge prompt:** after "sign out and remove", signing back in may
  offer the merge once more before the first pull. It is harmless (events are
  deduplicated).
