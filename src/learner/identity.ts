import { kvGet, kvSet } from "../store/kv";
import type { DocSource, Sidecar } from "../store/schema";

// Deck identity. Progress is keyed by `deckId`, which an authored sidecar
// carries once written. A sidecar without one (made before identity existed,
// or never saved) gets one derived from the document's bytes, so every copy of
// the same file on every device lands on the same id without coordination.
//
// A derived id can be shared by two different authored decks of the same file.
// That is harmless: mark ids are random, so two decks' cards never collide
// inside the shared namespace.

const hashes = new Map<string, Promise<DocSource>>();

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

interface StoredHash {
  size: number;
  mtime: number;
  sha256: string;
}

/**
 * Hash of a document file. Reading a large PDF in full is the expensive part,
 * so the result is kept, per `key` (vault id + path), until the file's size or
 * modified time changes: in memory for the session, and in kv across sessions.
 */
export function sourceOf(key: string, file: File): Promise<DocSource> {
  const memo = `${key}|${file.size}|${file.lastModified}`;
  let p = hashes.get(memo);
  if (!p) {
    p = (async () => {
      const storeKey = `ihobs.hash:${key}`;
      const known = await kvGet<StoredHash>(storeKey);
      if (known && known.size === file.size && known.mtime === file.lastModified && /^[0-9a-f]{64}$/.test(known.sha256)) {
        return { sha256: known.sha256, bytes: file.size };
      }
      const sha256 = await sha256Hex(await file.arrayBuffer());
      await kvSet(storeKey, { size: file.size, mtime: file.lastModified, sha256 } satisfies StoredHash);
      return { sha256, bytes: file.size };
    })();
    hashes.set(memo, p);
    p.catch(() => hashes.delete(memo));
  }
  return p;
}

export function derivedDeckId(source: DocSource): string {
  return `src-${source.sha256.slice(0, 32)}`;
}

export interface DeckIdentity {
  deckId: string;
  // The sidecar names a different file than the one opened: the deck was
  // authored against another version of the document.
  mismatch: boolean;
  // `deckId` or `source` was missing and has just been filled in on the model.
  // The caller persists it when the sidecar holds real annotations, so the file
  // can be found by hash after the document is moved or renamed.
  filled: boolean;
}

/**
 * Resolves a sidecar's deck id and fills in any missing identity fields on the
 * in-memory model. Nothing is written here (see `filled`).
 */
export function resolveIdentity(model: Sidecar, source: DocSource): DeckIdentity {
  const mismatch = !!model.source && model.source.sha256 !== source.sha256;
  const filled = !model.source || !model.deckId;
  if (!model.source) model.source = source;
  if (!model.deckId) model.deckId = derivedDeckId(model.source);
  return { deckId: model.deckId, mismatch, filled };
}
