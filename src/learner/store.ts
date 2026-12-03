import type { WorkloadLookup } from "../srs/algorithm";
import type { ReviewGrade } from "../srs/grade";
import { applyReview } from "../srs/review";
import type { ReviewRow } from "../srs/row";
import { LearnerDb } from "./db";
import { eventTime, isLater, latestByMark, newEventId, type LearnerEvent } from "./events";

// The learner store: the app's one entry point to study progress. Reads are
// synchronous against an in-memory fold of each deck's log (render paths need
// that), writes append an event locally first and are queued for sync. Nothing
// here waits on the network.

export type DecksChanged = (decks: ReadonlySet<string>) => void;

export class LearnerStore {
  readonly db: LearnerDb;
  // deck → mark → latest event. Only decks that have been loaded.
  private readonly latest = new Map<string, Map<string, LearnerEvent>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly listeners = new Set<DecksChanged>();
  // Fired after any local write, so a sync engine can push soon.
  onLocalWrite: (() => void) | null = null;
  // Other tabs on the same profile write to the same database; this tells them
  // which decks to re-read, so a grade or a pull in one tab shows in all.
  private readonly channel: BroadcastChannel | null;
  // Set by close(). A late caller (a vault write scheduled before an account
  // switch) must not reopen this profile's database: after "sign out and
  // remove" that would recreate the one just deleted.
  private closed = false;

  constructor(
    readonly profile: string,
    readonly device: string
  ) {
    this.db = new LearnerDb(profile);
    this.channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(`ihobs-learner-${profile}`);
    if (this.channel) this.channel.onmessage = (e) => void this.reread(e.data);
  }

  load(deck: string): Promise<void> {
    if (this.latest.has(deck)) return Promise.resolve();
    let p = this.loading.get(deck);
    if (!p) {
      p = this.db
        .eventsForDeck(deck)
        .then((events) => {
          this.latest.set(deck, latestByMark(events));
        })
        .catch((err) => {
          console.error("learner: could not read progress", err);
          this.latest.set(deck, new Map());
        })
        .finally(() => this.loading.delete(deck));
      this.loading.set(deck, p);
    }
    return p;
  }

  /** The latest event per card of a loaded deck (what the vault copy holds). */
  snapshot(deck: string): LearnerEvent[] {
    return [...(this.latest.get(deck)?.values() ?? [])];
  }

  /** Current schedule rows for a loaded deck; forgotten cards have none. */
  rows(deck: string): Record<string, ReviewRow> {
    const out: Record<string, ReviewRow> = {};
    for (const [mark, e] of this.latest.get(deck) ?? []) if (e.row) out[mark] = e.row;
    return out;
  }

  async grade(params: {
    deck: string;
    markId: string;
    grade: ReviewGrade;
    workload?: WorkloadLookup;
    now?: number;
  }): Promise<ReviewRow> {
    const { deck, markId, grade, workload, now = Date.now() } = params;
    await this.load(deck);
    const prev = this.latest.get(deck)?.get(markId);
    // The schedule is computed at the real time; only the event's ordering
    // stamp is adjusted (see eventTime).
    const row = applyReview({ row: prev?.row ?? null, grade, now, workload });
    const at = eventTime(now, prev);
    await this.append([{ id: newEventId(), deck, mark: markId, kind: "review", grade, at, device: this.device, row }]);
    return row;
  }

  /** Clears schedules. Recorded as events so the clearing syncs too. */
  async forget(deck: string, markIds: string[]): Promise<void> {
    await this.load(deck);
    const current = this.latest.get(deck);
    const now = Date.now();
    const events: LearnerEvent[] = markIds
      .filter((id) => current?.get(id)?.row)
      .map((mark) => ({
        id: newEventId(),
        deck,
        mark,
        kind: "forget",
        at: eventTime(now, current?.get(mark)),
        device: this.device,
        row: null
      }));
    await this.append(events);
  }

  /**
   * Carries rows over from a pre-sync review file. Ids are derived from the
   * row, so importing the same file again, on any device or into any account,
   * adds nothing; and an import never beats a newer review, because it is
   * dated at the row's own last review.
   */
  async importRows(deck: string, rows: Record<string, ReviewRow>): Promise<number> {
    const events: LearnerEvent[] = Object.entries(rows).map(([mark, row]) => ({
      id: `imp:${deck}:${mark}:${row.last}:${row.due}`,
      deck,
      mark,
      kind: "import",
      at: row.last,
      device: this.device,
      row
    }));
    const added = await this.append(events);
    return added.length;
  }

  /** Events from the server. Not queued for upload; folded in and announced. */
  async applyRemote(events: LearnerEvent[]): Promise<void> {
    if (this.closed) return;
    const added = await this.db.addEvents(events, false);
    this.fold(added);
    this.announce(added);
  }

  /** Copies another profile's log into this one, queued for upload. */
  async adopt(events: LearnerEvent[]): Promise<number> {
    const added = await this.append(events);
    return added.length;
  }

  onChange(listener: DecksChanged): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.channel?.close();
    this.db.close();
    this.listeners.clear();
    this.onLocalWrite = null;
  }

  private async append(events: LearnerEvent[]): Promise<LearnerEvent[]> {
    if (!events.length || this.closed) return [];
    const added = await this.db.addEvents(events, true);
    this.fold(added);
    this.announce(added);
    if (added.length) this.onLocalWrite?.();
    return added;
  }

  private announce(events: LearnerEvent[]): void {
    if (!this.channel || !events.length) return;
    this.channel.postMessage([...new Set(events.map((e) => e.deck))]);
  }

  // Another tab changed these decks: re-read the loaded ones from the log.
  private async reread(decks: unknown): Promise<void> {
    if (!Array.isArray(decks)) return;
    const changed = new Set<string>();
    for (const deck of decks) {
      if (typeof deck !== "string" || !this.latest.has(deck)) continue;
      this.latest.set(deck, latestByMark(await this.db.eventsForDeck(deck)));
      changed.add(deck);
    }
    if (changed.size) for (const l of this.listeners) l(changed);
  }

  // Folds new events into the loaded decks and tells listeners which changed.
  // Decks not loaded are skipped: their next load reads the log fresh.
  private fold(events: LearnerEvent[]): void {
    const changed = new Set<string>();
    for (const e of events) {
      const deck = this.latest.get(e.deck);
      if (!deck) continue;
      const prev = deck.get(e.mark);
      if (!prev || isLater(e, prev)) {
        deck.set(e.mark, e);
        changed.add(e.deck);
      }
    }
    if (changed.size) for (const l of this.listeners) l(changed);
  }
}
