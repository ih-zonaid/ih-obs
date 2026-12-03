import type { ReviewGrade } from "../srs/grade";
import type { ReviewRow } from "../srs/row";

// The learner layer: one person's study progress, kept apart from the authored
// sidecar. The authored file says WHAT the cards are; this says how one user is
// doing on them. It is keyed by `deck + mark`, never by vault path, so the same
// progress follows a document across folders, machines and accounts.
//
// Progress is stored as an append-only log of events rather than as rows. Two
// devices reviewing offline then merge by plain union: nothing is overwritten,
// so nothing is lost. A card's current row is derived from the log.

export type LearnerEventKind =
  // A grade given in a study session.
  | "review"
  // A row carried over from a pre-sync `.review.json` file.
  | "import"
  // Schedule cleared: the mark was removed, or stopped being a card.
  | "forget";

export interface LearnerEvent {
  /** Globally unique; makes every push safe to retry. */
  id: string;
  deck: string;
  mark: string;
  kind: LearnerEventKind;
  /** Set on `review` events only. */
  grade?: ReviewGrade;
  /** When it happened, on the device that did it. Orders events per card. */
  at: number;
  device: string;
  /**
   * The schedule this event left the card in, stored rather than recomputed.
   * Replaying grades would not reproduce it on another device, because the
   * scheduler balances against that device's workload. `null` for `forget`.
   */
  row: ReviewRow | null;
}

/** Later wins. Ties on `at` break on id so every device picks the same one. */
export function isLater(a: LearnerEvent, b: LearnerEvent): boolean {
  return a.at !== b.at ? a.at > b.at : a.id > b.id;
}

// How far ahead of the server's clock an event may be dated. The server
// refuses events past this, so the client must not date its own past it.
export const MAX_CLOCK_SKEW_MS = 86_400_000;

/**
 * The time to stamp on a new event for a card whose latest event is `prev`.
 * Usually `now`; but a change made after seeing `prev` must beat it, even when
 * the device that wrote `prev` has a clock running ahead of this one. A `prev`
 * dated beyond the skew limit is not followed (the server would refuse the
 * result).
 */
export function eventTime(now: number, prev: LearnerEvent | undefined): number {
  if (prev && prev.at >= now && prev.at < now + MAX_CLOCK_SKEW_MS) return prev.at + 1;
  return now;
}

/**
 * Folds events into the latest event per mark. Order of `events` does not
 * matter, which is what makes merging two logs a union.
 */
export function latestByMark(events: Iterable<LearnerEvent>): Map<string, LearnerEvent> {
  const out = new Map<string, LearnerEvent>();
  for (const e of events) {
    const prev = out.get(e.mark);
    if (!prev || isLater(e, prev)) out.set(e.mark, e);
  }
  return out;
}

export function newEventId(): string {
  return crypto.randomUUID();
}

const GRADES: ReadonlySet<string> = new Set(["again", "hard", "good", "easy"]);
const KINDS: ReadonlySet<string> = new Set(["review", "import", "forget"]);

function isRow(raw: unknown): raw is ReviewRow {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Partial<ReviewRow>;
  return (
    typeof r.due === "number" &&
    typeof r.algo === "string" &&
    !!r.d &&
    typeof r.d === "object" &&
    typeof r.reps === "number" &&
    typeof r.lapses === "number" &&
    typeof r.last === "number"
  );
}

/** Validates an event from storage or the network; null when unusable. */
export function asEvent(raw: unknown): LearnerEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Partial<LearnerEvent>;
  if (typeof e.id !== "string" || !e.id) return null;
  if (typeof e.deck !== "string" || !e.deck) return null;
  if (typeof e.mark !== "string" || !e.mark) return null;
  if (typeof e.kind !== "string" || !KINDS.has(e.kind)) return null;
  if (typeof e.at !== "number" || !Number.isFinite(e.at)) return null;
  const row = e.kind === "forget" ? null : isRow(e.row) ? e.row : undefined;
  if (row === undefined) return null;
  return {
    id: e.id,
    deck: e.deck,
    mark: e.mark,
    kind: e.kind,
    grade: typeof e.grade === "string" && GRADES.has(e.grade) ? (e.grade as ReviewGrade) : undefined,
    at: e.at,
    device: typeof e.device === "string" ? e.device : "",
    row
  };
}
