// ihobs sync server. One Worker, one D1 database.
//
//   POST /auth/signup   {email, password}      → {token, user}
//   POST /auth/login    {email, password}      → {token, user}
//   POST /auth/logout                          → {}
//   GET  /auth/me                              → {user}
//   POST /sync/push     {events: LearnerEvent[]} → {accepted, rejected}
//   GET  /sync/pull?since=<seq>&limit=<n>      → {events, cursor, more, epoch}
//
// Auth is a bearer token, not a cookie, so cross-origin calls from the app
// (a static host, or a chrome-extension:// page) need no CSRF handling.

export interface Env {
  DB: D1Database;
  // Comma-separated origins allowed to call the API, or "*".
  ALLOWED_ORIGINS: string;
  // Per-IP limit on signup and login.
  AUTH_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

interface User {
  id: string;
  email: string;
}

const DAY_MS = 86_400_000;
// Sliding: a session used at least once in this many days never expires.
const SESSION_DAYS = 90;
// Event times come from device clocks. One set far ahead would win every
// later review of its cards forever, so times past this are refused.
const MAX_CLOCK_SKEW_MS = DAY_MS;
const PBKDF2_ITERATIONS = 100_000; // the Workers runtime maximum
const MAX_BODY = 1_000_000;
const PUSH_MAX = 500;
const PULL_MAX = 1000;
const KINDS = new Set(["review", "import", "forget"]);
const GRADES = new Set(["again", "hard", "good", "easy"]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

// ---- encoding / crypto -------------------------------------------------------

const enc = new TextEncoder();

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function b64url(bytes: Uint8Array): string {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pbkdf2(password: string, salt: BufferSource, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(hash)}`;
}

async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2-sha256" || !iter || !salt || !hash) return false;
  return sameBytes(await pbkdf2(password, unb64(salt), Number(iter)), unb64(hash));
}

// Run for unknown emails too, so a login's timing does not reveal whether the
// account exists.
const DUMMY_HASH = `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64(new Uint8Array(16))}$${b64(new Uint8Array(32))}`;

// ---- http helpers -------------------------------------------------------------

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes("*") || allowed.includes(origin);
  if (!ok) return {};
  return {
    "Access-Control-Allow-Origin": allowed.includes("*") ? "*" : origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin"
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get("Content-Length") ?? "0");
  if (len > MAX_BODY) throw new HttpError(413, "request too large");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "request too large");
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "expected a JSON object");
}

// ---- auth ---------------------------------------------------------------------

function credentials(body: Record<string, unknown>): { email: string; password: string } {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new HttpError(400, "enter a valid email address");
  }
  if (password.length < 8 || password.length > 256) {
    throw new HttpError(400, "password must be 8 to 256 characters");
  }
  return { email, password };
}

async function startSession(env: Env, user: User): Promise<Response> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), user.id, now, now + SESSION_DAYS * DAY_MS)
    .run();
  return json({ token, user });
}

async function signup(req: Request, env: Env): Promise<Response> {
  const { email, password } = credentials(await readJson(req));
  const user: User = { id: crypto.randomUUID(), email };
  const result = await env.DB.prepare(
    "INSERT INTO users (id, email, password, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING"
  )
    .bind(user.id, email, await hashPassword(password), Date.now())
    .run();
  if (!result.meta.changes) throw new HttpError(409, "an account with this email already exists");
  return startSession(env, user);
}

async function login(req: Request, env: Env): Promise<Response> {
  const { email, password } = credentials(await readJson(req));
  const row = await env.DB.prepare("SELECT id, email, password FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string; email: string; password: string }>();
  const ok = await checkPassword(password, row?.password ?? DUMMY_HASH);
  if (!row || !ok) throw new HttpError(401, "wrong email or password");
  return startSession(env, { id: row.id, email: row.email });
}

function bearer(req: Request): string | null {
  const h = req.headers.get("Authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() || null : null;
}

async function authed(req: Request, env: Env): Promise<User> {
  const token = bearer(req);
  if (!token) throw new HttpError(401, "sign in required");
  const hash = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    "SELECT u.id, u.email, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"
  )
    .bind(hash, now)
    .first<User & { expires_at: number }>();
  if (!row) throw new HttpError(401, "session expired");
  // Extend a session in use, at most once a day, so an active device is never
  // signed out in the middle of studying.
  if (row.expires_at < now + (SESSION_DAYS - 1) * DAY_MS) {
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
      .bind(now + SESSION_DAYS * DAY_MS, hash)
      .run();
  }
  return { id: row.id, email: row.email };
}

async function logout(req: Request, env: Env): Promise<Response> {
  const token = bearer(req);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
  return json({});
}

// ---- sync ---------------------------------------------------------------------

interface WireEvent {
  id: string;
  deck: string;
  mark: string;
  kind: string;
  grade: string | null;
  at: number;
  device: string;
  row: unknown;
}

function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

// Light validation only: the row is the client scheduler's business. The
// server checks shape and size so one bad client cannot poison other devices.
function asWireEvent(raw: unknown, now: number): WireEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const id = str(e.id, 200);
  const deck = str(e.deck, 200);
  const mark = str(e.mark, 200);
  const kind = typeof e.kind === "string" && KINDS.has(e.kind) ? e.kind : null;
  if (!id || !deck || !mark || !kind) return null;
  if (typeof e.at !== "number" || !Number.isFinite(e.at)) return null;
  if (e.at <= 0 || e.at > now + MAX_CLOCK_SKEW_MS) return null;
  const grade = typeof e.grade === "string" && GRADES.has(e.grade) ? e.grade : null;
  const row = kind === "forget" ? null : e.row;
  if (kind !== "forget" && (!row || typeof row !== "object")) return null;
  if (row && JSON.stringify(row).length > 4000) return null;
  return { id, deck, mark, kind, grade, at: e.at, device: typeof e.device === "string" ? e.device.slice(0, 100) : "", row };
}

async function push(req: Request, env: Env, user: User): Promise<Response> {
  const body = await readJson(req);
  const list = Array.isArray(body.events) ? body.events : null;
  if (!list) throw new HttpError(400, "expected {events: [...]}");
  if (list.length > PUSH_MAX) throw new HttpError(413, `at most ${PUSH_MAX} events per push`);

  const accepted: string[] = [];
  const rejected: string[] = [];
  const now = Date.now();
  const insert = env.DB.prepare(
    `INSERT INTO events (user_id, id, deck, mark, kind, grade, at, device, row, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, id) DO NOTHING`
  );
  const statements: D1PreparedStatement[] = [];
  for (const raw of list) {
    const e = asWireEvent(raw, now);
    if (!e) {
      const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : null;
      if (typeof id === "string") rejected.push(id);
      continue;
    }
    statements.push(
      insert.bind(user.id, e.id, e.deck, e.mark, e.kind, e.grade, e.at, e.device, e.row ? JSON.stringify(e.row) : null, now)
    );
    // A duplicate is accepted too: the server already has it, which is all
    // the client needs to know to clear it from its outbox.
    accepted.push(e.id);
  }
  if (statements.length) await env.DB.batch(statements);
  return json({ accepted, rejected });
}

async function pull(req: Request, env: Env, user: User): Promise<Response> {
  const url = new URL(req.url);
  const since = Math.max(0, Math.floor(Number(url.searchParams.get("since") ?? "0")) || 0);
  const limit = Math.min(PULL_MAX, Math.max(1, Math.floor(Number(url.searchParams.get("limit") ?? "500")) || 500));
  const { results } = await env.DB.prepare(
    `SELECT seq, id, deck, mark, kind, grade, at, device, row FROM events
     WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`
  )
    .bind(user.id, since, limit + 1)
    .all<{ seq: number; id: string; deck: string; mark: string; kind: string; grade: string | null; at: number; device: string; row: string | null }>();
  const more = results.length > limit;
  const page = more ? results.slice(0, limit) : results;
  const events = page.map((r) => ({
    id: r.id,
    deck: r.deck,
    mark: r.mark,
    kind: r.kind,
    grade: r.grade ?? undefined,
    at: r.at,
    device: r.device,
    row: r.row ? JSON.parse(r.row) : null
  }));
  return json({ events, cursor: page.length ? page[page.length - 1].seq : since, more, epoch: await epoch(env) });
}

// Read on every pull, never cached: isolates holding different values after a
// bump would make clients see the epoch flip back and forth, and each flip
// re-pushes their whole log. Null (clients then skip the check) until
// migration 0002 has run.
async function epoch(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'epoch'").first<{ value: string }>();
    return row?.value ?? null;
  } catch {
    return null;
  }
}

// ---- router -------------------------------------------------------------------

async function route(req: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(req.url);
  const m = req.method;
  if (m === "POST" && (pathname === "/auth/signup" || pathname === "/auth/login")) {
    const { success } = await env.AUTH_LIMIT.limit({ key: req.headers.get("CF-Connecting-IP") ?? "unknown" });
    if (!success) throw new HttpError(429, "too many attempts, wait a minute and try again");
  }
  if (m === "POST" && pathname === "/auth/signup") return signup(req, env);
  if (m === "POST" && pathname === "/auth/login") return login(req, env);
  if (m === "POST" && pathname === "/auth/logout") return logout(req, env);
  if (m === "GET" && pathname === "/auth/me") return json({ user: await authed(req, env) });
  if (m === "POST" && pathname === "/sync/push") return push(req, env, await authed(req, env));
  if (m === "GET" && pathname === "/sync/pull") return pull(req, env, await authed(req, env));
  if (m === "GET" && pathname === "/") return json({ ok: true });
  throw new HttpError(404, "not found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    let res: Response;
    try {
      res = await route(req, env);
    } catch (err) {
      if (err instanceof HttpError) res = json({ error: err.message }, err.status);
      else {
        console.error(err);
        res = json({ error: "server error" }, 500);
      }
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
} satisfies ExportedHandler<Env>;
