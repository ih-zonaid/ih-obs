import { ensureDirPath, readText, writeText } from "../vault/fs";
import { DATA_DIR } from "../store/dataDir";
import { asEvent, type LearnerEvent } from "./events";

// The vault copy of study progress. Browser storage (IndexedDB) can be wiped by
// clearing site data or by switching browsers; the vault is the user's own
// folder and survives that. So every deck's progress is also written into the
// vault, and opening a document merges the two copies both ways: events only
// the file has go into the browser, and the file is rewritten from the result.
//
// Where it lives, one file per deck per profile:
//   vault:        ihobs/progress/<profile>/<deckId>.json
//   single file:  <name>.progress.json            (signed out)
//                 <name>.progress.<profile>.json  (signed in)
//
// The file holds the latest event per card, not the whole log. That is all a
// restore needs (each event carries its resulting schedule), it stays bounded
// by the number of cards, and the full history is the server's job.
//
// This folder is personal. When sharing an authored vault with someone, share
// the documents and `ihobs/*.json`, not `ihobs/progress/`.

const FORMAT = "ihobs-progress";
const VERSION = 1;

export interface MirrorTarget {
  vault: FileSystemDirectoryHandle;
  // Single-file mode: the file sits beside the document instead of in ihobs/.
  beside: boolean;
  docPath: string;
  deck: string;
  profile: string;
}

function safe(name: string): string {
  return name.replace(/[^\w.-]/g, "_");
}

function location(t: MirrorTarget): { dirs: string[]; name: string } {
  if (t.beside) {
    const base = t.docPath.replace(/[\\/]/g, "__");
    const suffix = t.profile === "anon" ? "" : `.${safe(t.profile)}`;
    return { dirs: [], name: `${base}.progress${suffix}.json` };
  }
  return { dirs: [DATA_DIR, "progress", safe(t.profile)], name: `${safe(t.deck)}.json` };
}

/** The file's events, or an empty list when there is no file (or it is unreadable). */
export async function readMirror(t: MirrorTarget): Promise<{ events: LearnerEvent[]; text: string | null }> {
  const { dirs, name } = location(t);
  try {
    let dir = t.vault;
    for (const d of dirs) dir = await dir.getDirectoryHandle(d);
    const text = await readText(await dir.getFileHandle(name));
    const data = JSON.parse(text) as { format?: unknown; deck?: unknown; events?: unknown };
    if (data.format !== FORMAT || !Array.isArray(data.events)) return { events: [], text: null };
    // A file for another deck (a renamed or copied file) must not leak in.
    const events = data.events
      .map(asEvent)
      .filter((e): e is LearnerEvent => !!e && e.deck === t.deck);
    return { events, text };
  } catch {
    return { events: [], text: null };
  }
}

/** Serialized with sorted keys, so an unchanged deck produces identical text. */
export function mirrorText(t: MirrorTarget, events: LearnerEvent[]): string {
  const sorted = [...events].sort((a, b) => (a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0));
  return JSON.stringify({ format: FORMAT, version: VERSION, deck: t.deck, profile: t.profile, events: sorted }, null, 1);
}

export async function writeMirror(t: MirrorTarget, text: string): Promise<void> {
  const { dirs, name } = location(t);
  const dir = dirs.length ? await ensureDirPath(t.vault, dirs) : t.vault;
  await writeText(dir, name, text);
}

/**
 * Coalesces writes: grading a run of cards rewrites the file once, shortly
 * after the run, not once per grade. Each pending write keeps the target it
 * was scheduled for, so switching documents or accounts cannot redirect it.
 */
export class MirrorWriter {
  private readonly pending = new Map<string, { target: MirrorTarget; events: () => LearnerEvent[] }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly last = new Map<string, string>();

  constructor(private readonly delayMs = 1000) {
    // Leaving the page: write now rather than lose the last second of grades.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.flush();
    });
  }

  /** Remembers what is on disk, so an unchanged deck is not rewritten. */
  known(t: MirrorTarget, text: string | null): void {
    if (text !== null) this.last.set(key(t), text);
  }

  schedule(target: MirrorTarget, events: () => LearnerEvent[]): void {
    this.pending.set(key(target), { target, events });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delayMs);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const { target, events } of jobs) {
      const k = key(target);
      const text = mirrorText(target, events());
      if (this.last.get(k) === text) continue;
      try {
        await writeMirror(target, text);
        this.last.set(k, text);
      } catch (err) {
        console.error("Could not write progress to the vault", err);
      }
    }
  }
}

// Handles have no stable id of their own; number them per session so two
// vaults holding the same deck never share a pending write or a cache entry.
const vaultIds = new WeakMap<FileSystemDirectoryHandle, number>();
let nextVault = 1;

function key(t: MirrorTarget): string {
  let v = vaultIds.get(t.vault);
  if (!v) vaultIds.set(t.vault, (v = nextVault++));
  return `${v}|${t.profile}|${t.beside ? t.docPath : t.deck}`;
}

/**
 * Single-file mode names the progress copy after the document, so when a
 * document's annotations are relinked after a rename, its progress copies
 * follow: `<old>.progress[.<profile>].json` → `<new>.progress[.<profile>].json`.
 * Never overwrites an existing file. (Vault mode needs nothing: those files
 * are named by deck id.)
 */
export async function moveBesideMirrors(dir: FileSystemDirectoryHandle, oldDoc: string, newDoc: string): Promise<void> {
  const oldBase = `${oldDoc.replace(/[\\/]/g, "__")}.progress`;
  const newBase = `${newDoc.replace(/[\\/]/g, "__")}.progress`;
  const moves: [string, string][] = [];
  for await (const [name, handle] of (dir as FileSystemDirectoryHandle & {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }).entries()) {
    if (handle.kind !== "file" || !name.startsWith(oldBase) || !name.endsWith(".json")) continue;
    const rest = name.slice(oldBase.length);
    if (rest === ".json" || /^\.[^.]+\.json$/.test(rest)) moves.push([name, newBase + rest]);
  }
  for (const [from, to] of moves) {
    try {
      await dir.getFileHandle(to);
      continue; // the new name already has a copy; leave both
    } catch {
      /* free: move it */
    }
    const text = await readText(await dir.getFileHandle(from));
    await writeText(dir, to, text);
    await dir.removeEntry(from);
  }
}
