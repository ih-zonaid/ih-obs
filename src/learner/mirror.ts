import { ensureDirPath, readText, writeText } from "../vault/fs";
import { DATA_DIR } from "../store/dataDir";
import { asEvent, latestByMark, type LearnerEvent } from "./events";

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

interface MirrorJob {
  target: MirrorTarget;
  // The browser's latest event per card for the deck, read at write time.
  events: () => LearnerEvent[];
  // Takes in events found only in the file.
  absorb: (events: LearnerEvent[]) => Promise<unknown>;
}

/**
 * Coalesces writes: grading a run of cards rewrites the file once, shortly
 * after the run, not once per grade. Each pending write keeps the target it
 * was scheduled for, so switching documents or accounts cannot redirect it.
 *
 * Every write is read-merge-write. The file may have changed since this
 * browser last read it: another browser on the same vault, or another machine
 * through a synced folder (iCloud, Dropbox, Syncthing). Writing this browser's
 * snapshot over it would drop that device's newer reviews, so the file is read
 * again, what only it holds is absorbed into the browser, and the union is
 * written. (A write landing between the read and the write can still be lost;
 * the window is one file read long.)
 */
export class MirrorWriter {
  private readonly pending = new Map<string, MirrorJob>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly delayMs = 1000) {
    // Leaving the page: write now rather than lose the last second of grades.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.flush();
    });
  }

  schedule(target: MirrorTarget, events: MirrorJob["events"], absorb: MirrorJob["absorb"]): void {
    this.pending.set(key(target), { target, events, absorb });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delayMs);
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const { target, events, absorb } of jobs) {
      try {
        const disk = await readMirror(target);
        if (disk.events.length) {
          try {
            await absorb(disk.events);
          } catch (err) {
            // The file still gets the union below; the browser catches up the
            // next time the document opens.
            console.warn("Could not merge the vault copy of progress", err);
          }
        }
        const merged = [...latestByMark([...disk.events, ...events()]).values()];
        const text = mirrorText(target, merged);
        if (text === disk.text) continue;
        await writeMirror(target, text);
      } catch (err) {
        console.error("Could not write progress to the vault", err);
      }
    }
  }
}

// Handles have no stable id of their own; number them per session so two
// vaults holding the same deck never share a pending write.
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
