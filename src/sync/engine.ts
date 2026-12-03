import { asEvent, type LearnerEvent } from "../learner/events";
import type { LearnerStore } from "../learner/store";
import { ApiError, type SyncApi } from "./api";

// Background sync for one signed-in profile. Local first: grading never waits
// on this. Push sends the outbox (safe to retry, the server dedupes by event
// id); pull fetches everything after the stored cursor and folds it in.

export type SyncStatus =
  | { state: "idle"; at: number }
  | { state: "syncing" }
  | { state: "offline" }
  | { state: "error"; message: string };

const PUSH_BATCH = 200;
// Browsers cap a keepalive request's body at 64 KiB; an event is a few hundred
// bytes, so this stays well inside it.
const FLUSH_BATCH = 50;
const PULL_BATCH = 500;
const PUSH_DELAY_MS = 2_000;
const INTERVAL_MS = 3 * 60_000;
const CURSOR = "sync-cursor";
const EPOCH = "sync-epoch";
const SCHEMA = "sync-schema";
// What this client can read. Pulled events it cannot parse are skipped, and
// the cursor still moves past them; bump this when the client learns a new
// event kind or row shape, and the cursor resets once so they are fetched
// again.
const EVENT_SCHEMA = 1;

export class SyncEngine {
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  // start() runs a pass right away.
  private statusNow: SyncStatus = { state: "syncing" };
  private readonly listeners = new Set<(s: SyncStatus) => void>();

  constructor(
    private readonly store: LearnerStore,
    private readonly api: SyncApi,
    private readonly token: string,
    // The server no longer accepts this session (expired, or signed out
    // elsewhere). Local progress is kept; the owner decides what to do.
    private readonly onUnauthorized: () => void
  ) {}

  get status(): SyncStatus {
    return this.statusNow;
  }

  onStatus(listener: (s: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    this.store.onLocalWrite = () => this.soon();
    window.addEventListener("online", this.onWake);
    window.addEventListener("focus", this.onWake);
    document.addEventListener("visibilitychange", this.onVisibility);
    this.interval = setInterval(this.onWake, INTERVAL_MS);
    void this.syncNow();
  }

  stop(): void {
    this.stopped = true;
    if (this.store.onLocalWrite) this.store.onLocalWrite = null;
    window.removeEventListener("online", this.onWake);
    window.removeEventListener("focus", this.onWake);
    document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.interval) clearInterval(this.interval);
    if (this.timer) clearTimeout(this.timer);
    this.listeners.clear();
  }

  /** Runs one push + pull. Concurrent calls coalesce into one extra pass. */
  syncNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.withLock(() => this.pass()).finally(() => {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        void this.syncNow();
      }
    });
    return this.running;
  }

  private readonly onWake = (): void => void this.syncNow();

  // Leaving the page: push what is queued with a request that outlives it.
  private readonly onVisibility = (): void => {
    if (document.visibilityState === "visible") void this.syncNow();
    else void this.flush();
  };

  private soon(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.syncNow();
    }, PUSH_DELAY_MS);
  }

  // One tab per profile syncs at a time. Tabs wait their turn rather than
  // skip: the outbox and cursor are shared, so a pass after another tab's is
  // one empty pull, and this tab's status stays true and its grades go up now
  // rather than at the next interval.
  private async withLock(fn: () => Promise<void>): Promise<void> {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    if (!locks) return fn();
    await locks.request(`ihobs-sync-${this.store.profile}`, async () => {
      if (!this.stopped) await fn();
    });
  }

  private async pass(): Promise<void> {
    this.setStatus({ state: "syncing" });
    try {
      await this.pushAll();
      // A server that lost our events gets the whole log again.
      if (await this.pullAll()) await this.pushAll();
      this.setStatus({ state: "idle", at: Date.now() });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        this.setStatus({ state: "error", message: "signed out: session expired" });
        this.onUnauthorized();
      } else if (err instanceof ApiError && err.status === 0) {
        // A failed fetch while the browser is online is the server (down, or
        // refusing this origin under CORS), not the network: say so, or a
        // misconfiguration reads as "offline" forever.
        this.setStatus(
          navigator.onLine === false ? { state: "offline" } : { state: "error", message: "can't reach the sync server" }
        );
      } else {
        console.error("sync failed", err);
        this.setStatus({ state: "error", message: err instanceof Error ? err.message : "sync failed" });
      }
    }
  }

  private async pushAll(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const batch = await this.store.db.pending(PUSH_BATCH);
      if (!batch.length) return;
      const { accepted, rejected } = await this.api.push(this.token, batch);
      if (rejected.length) console.warn("sync: server rejected events", rejected);
      // Rejected events are dropped from the outbox too: retrying a malformed
      // event forever would block everything queued behind it.
      await this.store.db.markSent([...accepted, ...rejected]);
      if (batch.length < PUSH_BATCH) return;
    }
  }

  /** Pulls to the end. True when the whole log was queued for upload again. */
  private async pullAll(): Promise<boolean> {
    const db = this.store.db;
    // Older events this client skipped may be readable now: fetch them again.
    // (No stored schema is a client from before this check: nothing to redo.)
    const schema = await db.getMeta<number>(SCHEMA);
    if (schema !== undefined && schema < EVENT_SCHEMA) await db.setMeta(CURSOR, 0);
    if (schema !== EVENT_SCHEMA) await db.setMeta(SCHEMA, EVENT_SCHEMA);

    let requeued = false;
    let cursor = (await db.getMeta<number>(CURSOR)) ?? 0;
    for (;;) {
      if (this.stopped) return requeued;
      const page = await this.api.pull(this.token, cursor, PULL_BATCH);
      if (page.epoch) {
        const known = await db.getMeta<string>(EPOCH);
        if (known !== page.epoch) {
          await db.setMeta(EPOCH, page.epoch);
          // A different generation (not first contact): the server may hold
          // none of what we sent, and our cursor means nothing there. Without
          // this the client would stop pulling for good, with an empty outbox.
          if (known !== undefined) {
            await db.requeueAll();
            requeued = true;
            if (cursor !== 0) {
              cursor = 0;
              await db.setMeta(CURSOR, 0);
              continue;
            }
          }
        }
      }
      const events = page.events.map(asEvent).filter((e): e is LearnerEvent => !!e);
      await this.store.applyRemote(events);
      cursor = page.cursor;
      await db.setMeta(CURSOR, cursor);
      if (!page.more) return requeued;
    }
  }

  private async flush(): Promise<void> {
    if (this.stopped) return;
    try {
      const batch = await this.store.db.pending(FLUSH_BATCH);
      if (!batch.length) return;
      const { accepted, rejected } = await this.api.push(this.token, batch, true);
      await this.store.db.markSent([...accepted, ...rejected]);
    } catch {
      /* the next pass retries */
    }
  }

  private setStatus(s: SyncStatus): void {
    this.statusNow = s;
    for (const l of this.listeners) l(s);
  }
}
