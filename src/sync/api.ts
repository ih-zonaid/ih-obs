import type { LearnerEvent } from "../learner/events";

// The sync server's URL, from `VITE_SYNC_URL` at build time. Unset means the
// build has no server: the account control is hidden and everything stays
// local, exactly as before sync existed.
export const SYNC_URL: string | null =
  (import.meta.env.VITE_SYNC_URL as string | undefined)?.trim().replace(/\/+$/, "") || null;

export interface Account {
  id: string;
  email: string;
}

export interface Session {
  token: string;
  user: Account;
}

export interface PullPage {
  events: unknown[];
  cursor: number;
  more: boolean;
  // The server database's generation; absent from servers that predate it.
  epoch?: string | null;
}

/** `status` 0 means the request never reached the server (offline, DNS, CORS). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export class SyncApi {
  constructor(private readonly base: string) {}

  signup(email: string, password: string): Promise<Session> {
    return this.call("POST", "/auth/signup", { body: { email, password } });
  }

  login(email: string, password: string): Promise<Session> {
    return this.call("POST", "/auth/login", { body: { email, password } });
  }

  async logout(token: string): Promise<void> {
    await this.call("POST", "/auth/logout", { token });
  }

  push(
    token: string,
    events: LearnerEvent[],
    keepalive = false
  ): Promise<{ accepted: string[]; rejected: string[] }> {
    return this.call("POST", "/sync/push", { token, body: { events }, keepalive });
  }

  pull(token: string, since: number, limit = 500): Promise<PullPage> {
    return this.call("GET", `/sync/pull?since=${since}&limit=${limit}`, { token });
  }

  private async call<T>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; keepalive?: boolean }
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        keepalive: opts.keepalive,
        cache: "no-store"
      });
    } catch {
      throw new ApiError(0, "can't reach the sync server");
    }
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      /* non-JSON error page */
    }
    if (!res.ok) {
      const msg = (data as { error?: unknown } | null)?.error;
      throw new ApiError(res.status, typeof msg === "string" ? msg : `request failed (${res.status})`);
    }
    return data as T;
  }
}
