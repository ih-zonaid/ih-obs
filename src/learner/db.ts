import { asEvent, type LearnerEvent } from "./events";

// One IndexedDB database per learner profile ("anon", or a signed-in user id),
// so accounts on a shared browser never see each other's progress and signing
// out can drop one profile wholesale.
//
//   events  the log, keyed by event id, indexed by deck
//   outbox  ids of events not yet acknowledged by the server
//   meta    small values: sync cursor, legacy-import flags

const VERSION = 1;
const EVENTS = "events";
const OUTBOX = "outbox";
const META = "meta";

export function learnerDbName(profile: string): string {
  return `ihobs-learner-${profile}`;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export class LearnerDb {
  private conn: Promise<IDBDatabase> | null = null;

  constructor(readonly profile: string) {}

  private db(): Promise<IDBDatabase> {
    if (!this.conn) {
      this.conn = new Promise((resolve, reject) => {
        const open = indexedDB.open(learnerDbName(this.profile), VERSION);
        open.onupgradeneeded = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains(EVENTS)) {
            db.createObjectStore(EVENTS, { keyPath: "id" }).createIndex("deck", "deck");
          }
          if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, { keyPath: "id" });
          if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
        };
        open.onsuccess = () => {
          const db = open.result;
          // Another tab deleting this profile (sign-out) must not be blocked.
          db.onversionchange = () => {
            db.close();
            this.conn = null;
          };
          resolve(db);
        };
        open.onerror = () => reject(open.error);
      });
    }
    return this.conn;
  }

  async eventsForDeck(deck: string): Promise<LearnerEvent[]> {
    const db = await this.db();
    const t = db.transaction(EVENTS, "readonly");
    const raw = await req(t.objectStore(EVENTS).index("deck").getAll(deck));
    return raw.map(asEvent).filter((e): e is LearnerEvent => !!e);
  }

  async allEvents(): Promise<LearnerEvent[]> {
    const db = await this.db();
    const t = db.transaction(EVENTS, "readonly");
    const raw = await req(t.objectStore(EVENTS).getAll());
    return raw.map(asEvent).filter((e): e is LearnerEvent => !!e);
  }

  /**
   * Stores the events this log does not have yet and returns those. With
   * `outbox`, the new ones are also queued for upload (local writes); events
   * that came from the server are not.
   */
  async addEvents(events: LearnerEvent[], outbox: boolean): Promise<LearnerEvent[]> {
    if (!events.length) return [];
    const db = await this.db();
    const t = db.transaction([EVENTS, OUTBOX], "readwrite");
    const store = t.objectStore(EVENTS);
    const queue = t.objectStore(OUTBOX);
    const added: LearnerEvent[] = [];
    for (const e of events) {
      const have = await req(store.getKey(e.id));
      if (have !== undefined) continue;
      store.put(e);
      if (outbox) queue.put({ id: e.id });
      added.push(e);
    }
    await done(t);
    return added;
  }

  /** The events of `events` this log does not hold (by id). */
  async missing(events: LearnerEvent[]): Promise<LearnerEvent[]> {
    if (!events.length) return [];
    const db = await this.db();
    const store = db.transaction(EVENTS, "readonly").objectStore(EVENTS);
    const out: LearnerEvent[] = [];
    for (const e of events) if ((await req(store.getKey(e.id))) === undefined) out.push(e);
    return out;
  }

  /**
   * Queues every event in the log for upload again. For a server that has
   * lost what it was sent (its database was recreated): pushing is
   * idempotent, so whatever it does still hold is simply skipped.
   */
  async requeueAll(): Promise<number> {
    const db = await this.db();
    const t = db.transaction([EVENTS, OUTBOX], "readwrite");
    const ids = (await req(t.objectStore(EVENTS).getAllKeys())) as string[];
    const queue = t.objectStore(OUTBOX);
    for (const id of ids) queue.put({ id });
    await done(t);
    return ids.length;
  }

  /** Up to `limit` queued events, in event-id order (random, not by age). */
  async pending(limit: number): Promise<LearnerEvent[]> {
    const db = await this.db();
    const t = db.transaction([OUTBOX, EVENTS], "readonly");
    const ids = (await req(t.objectStore(OUTBOX).getAllKeys(null, limit))) as string[];
    const events = t.objectStore(EVENTS);
    const out: LearnerEvent[] = [];
    for (const id of ids) {
      const e = asEvent(await req(events.get(id)));
      if (e) out.push(e);
    }
    return out;
  }

  async pendingCount(): Promise<number> {
    const db = await this.db();
    return req(db.transaction(OUTBOX, "readonly").objectStore(OUTBOX).count());
  }

  async markSent(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const db = await this.db();
    const t = db.transaction(OUTBOX, "readwrite");
    for (const id of ids) t.objectStore(OUTBOX).delete(id);
    await done(t);
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    const db = await this.db();
    return req(db.transaction(META, "readonly").objectStore(META).get(key)) as Promise<T | undefined>;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    const db = await this.db();
    const t = db.transaction(META, "readwrite");
    t.objectStore(META).put(value, key);
    await done(t);
  }

  close(): void {
    void this.conn?.then((db) => db.close());
    this.conn = null;
  }

  /** Removes this profile's local copy entirely. */
  static async destroy(profile: string): Promise<void> {
    await new Promise<void>((resolve) => {
      const r = indexedDB.deleteDatabase(learnerDbName(profile));
      r.onsuccess = () => resolve();
      r.onerror = () => resolve();
      r.onblocked = () => resolve();
    });
  }
}
