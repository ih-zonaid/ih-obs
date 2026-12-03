import { LearnerDb } from "../learner/db";
import { ANON_PROFILE, deviceId } from "../learner/profile";
import { LearnerStore } from "../learner/store";
import { kvGet, kvRemove, kvSet } from "../store/kv";
import { SYNC_URL, SyncApi, type Account, type Session } from "./api";
import { SyncEngine, type SyncStatus } from "./engine";

// Signed out, progress lives in the "anon" profile and never leaves the device.
// Signed in, it lives in a profile for that account and syncs. Sign-in is an
// enhancement: nothing about studying requires it.

const SESSION_KEY = "ihobs.sync.session";

function userProfile(user: Account): string {
  return `u-${user.id}`;
}

function asSession(raw: unknown): Session | null {
  const s = raw as Partial<Session> | null;
  if (!s || typeof s.token !== "string" || !s.user) return null;
  if (typeof s.user.id !== "string" || typeof s.user.email !== "string") return null;
  return { token: s.token, user: { id: s.user.id, email: s.user.email } };
}

export interface AccountHost {
  // Swap the app's learner store (the open document's deck is reloaded).
  useLearner(store: LearnerStore): void;
  // Ask before moving signed-out progress into an account.
  confirmMerge(count: number, email: string): Promise<boolean>;
  // Removing this account's progress from the device would lose `count`
  // reviews the server has not received (offline, or it failed). Go ahead?
  confirmDiscard(count: number): Promise<boolean>;
  // Account or sync status changed; redraw whatever shows it.
  onAccountChange(): void;
}

export class AccountController {
  readonly enabled = !!SYNC_URL;
  private readonly api = SYNC_URL ? new SyncApi(SYNC_URL) : null;
  private session: Session | null = null;
  private engine: SyncEngine | null = null;
  private device = "";

  constructor(private readonly host: AccountHost) {}

  get user(): Account | null {
    return this.session?.user ?? null;
  }

  get status(): SyncStatus | null {
    return this.engine?.status ?? null;
  }

  /** Picks the profile for this boot and starts syncing if signed in. */
  async start(): Promise<void> {
    this.device = await deviceId();
    this.session = this.enabled ? asSession(await kvGet(SESSION_KEY)) : null;
    this.activate();
  }

  async signIn(mode: "login" | "signup", email: string, password: string): Promise<void> {
    if (!this.api) throw new Error("sync is not configured");
    const session =
      mode === "signup" ? await this.api.signup(email, password) : await this.api.login(email, password);
    await kvSet(SESSION_KEY, session);
    this.session = session;
    const target = new LearnerStore(userProfile(session.user), this.device);
    await this.offerMerge(target, session.user.email);
    this.activate(target);
  }

  /**
   * Signs out. `forget` also deletes this account's progress from the device,
   * but never silently drops reviews the server does not have yet: if any are
   * left after a last push, the owner is asked, and saying no keeps them
   * signed in. Resolves to whether the sign-out happened.
   */
  async signOut(forget: boolean): Promise<boolean> {
    const session = this.session;
    if (!session) return true;
    const profile = userProfile(session.user);
    // Push what is queued while the token still works. Anything left stays in
    // this account's outbox and goes up on the next sign-in, unless `forget`
    // drops it, which is why this is attempted first.
    if (this.engine) {
      await Promise.race([this.engine.syncNow(), new Promise((r) => setTimeout(r, 4000))]);
    }
    if (forget) {
      const db = new LearnerDb(profile);
      const unsent = await db.pendingCount();
      db.close();
      if (unsent && !(await this.host.confirmDiscard(unsent))) return false;
    }
    // Another sign-out (an expired session) may have run while this waited.
    if (this.session === session) {
      this.engine?.stop();
      this.engine = null;
      this.session = null;
      await kvRemove(SESSION_KEY);
      this.activate();
      if (this.api) void this.api.logout(session.token).catch(() => {});
    }
    if (forget) await LearnerDb.destroy(profile);
    return true;
  }

  syncNow(): void {
    void this.engine?.syncNow();
  }

  private activate(store?: LearnerStore): void {
    this.engine?.stop();
    this.engine = null;
    const session = this.session;
    const next = store ?? new LearnerStore(session ? userProfile(session.user) : ANON_PROFILE, this.device);
    this.host.useLearner(next);
    if (session && this.api) {
      const engine = new SyncEngine(next, this.api, session.token, () => {
        // Keep the local copy; the user signs in again to resume syncing.
        void this.signOut(false);
      });
      engine.onStatus(() => this.host.onAccountChange());
      this.engine = engine;
      engine.start();
    }
    this.host.onAccountChange();
  }

  // Progress made while signed out belongs to the person signing in, unless
  // they say otherwise. Moved, not copied. Only what the account lacks is
  // offered: the signed-out vault copy (ihobs/progress/anon/) outlives the
  // move and is read back in after a sign-out, and those events must not be
  // offered again on the next sign-in.
  private async offerMerge(target: LearnerStore, email: string): Promise<void> {
    const anon = new LearnerDb(ANON_PROFILE);
    const events = await anon.allEvents();
    anon.close();
    const fresh = await target.db.missing(events);
    if (fresh.length && !(await this.host.confirmMerge(fresh.length, email))) return;
    if (fresh.length) await target.adopt(fresh);
    if (events.length) await LearnerDb.destroy(ANON_PROFILE);
  }
}
