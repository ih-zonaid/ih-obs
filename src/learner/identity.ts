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

/** Hash of a document file, cached by path + size + mtime for this session. */
export function sourceOf(path: string, file: File): Promise<DocSource> {
  const key = `${path}|${file.size}|${file.lastModified}`;
  let p = hashes.get(key);
  if (!p) {
    p = file.arrayBuffer().then(async (buf) => ({ sha256: await sha256Hex(buf), bytes: file.size }));
    hashes.set(key, p);
    p.catch(() => hashes.delete(key));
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
}

/**
 * Resolves a sidecar's deck id and fills in any missing identity fields on the
 * in-memory model. Nothing is written here: the fields reach disk with the
 * next authored save, and until then the derived id is recomputed identically.
 */
export function resolveIdentity(model: Sidecar, source: DocSource): DeckIdentity {
  const mismatch = !!model.source && model.source.sha256 !== source.sha256;
  if (!model.source) model.source = source;
  if (!model.deckId) model.deckId = derivedDeckId(model.source);
  return { deckId: model.deckId, mismatch };
}
