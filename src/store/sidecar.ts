import { ensureDirPath, readText, writeText } from "../vault/fs";
import { DATA_DIR } from "./dataDir";
import { kvGet, kvSet } from "./kv";
import {
  emptySidecar,
  migrate,
  type Entity,
  type ColumnMap,
  type Note,
  type SegmentRule,
  type Sidecar
} from "./schema";

const ROOT = DATA_DIR;
const EXT = ".json";

function sidecarName(docPath: string): string {
  return docPath.replace(/[\\/]/g, "__") + EXT;
}

// Files in the sidecar directory that are not sidecars. Under `ihobs/` the
// other data lives in subfolders, so this only matters beside a single file,
// where the directory is the user's own folder.
function maybeSidecar(name: string): boolean {
  if (!name.endsWith(EXT)) return false;
  return !/\.progress(\.[^.]+)?\.json$/.test(name) && !name.endsWith(".review.json");
}

// Too big to be an annotation file; skip rather than read it just to index.
const INDEX_MAX_BYTES = 20_000_000;

// What the hash index remembers per sidecar file: enough to skip re-reading an
// unchanged file, plus the two fields relinking needs.
interface IndexEntry {
  size: number;
  mtime: number;
  sha: string | null;
  doc: string | null;
}

interface DirWithEntries extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

export interface RelinkResult {
  // The document path the annotations belonged to before.
  from: string;
  // True when the old document is gone (a move/rename) and the old sidecar was
  // removed; false when it still exists (a copy) and both keep a sidecar.
  moved: boolean;
}

export interface SidecarOptions {
  // Single-file mode. `vault` is then the document's own directory rather than
  // a vault root, so the sidecar is written beside the document as
  // `<name>.json` instead of under `ihobs/`. The filename transform is the
  // same either way; only the directory differs.
  beside?: boolean;
}

export class SidecarStore {
  private readonly vault: FileSystemDirectoryHandle;
  private readonly beside: boolean;
  private readonly cache = new Map<string, Sidecar>();

  constructor(vault: FileSystemDirectoryHandle, options: SidecarOptions = {}) {
    this.vault = vault;
    this.beside = options.beside ?? false;
  }

  private async dir(): Promise<FileSystemDirectoryHandle> {
    return this.beside ? this.vault : ensureDirPath(this.vault, [ROOT]);
  }

  async load(docPath: string, kind: Sidecar["kind"]): Promise<Sidecar> {
    const hit = this.cache.get(docPath);
    if (hit) return hit;
    const dir = await this.dir();
    let parsed: unknown = null;
    try {
      const file = await dir.getFileHandle(sidecarName(docPath));
      parsed = JSON.parse(await readText(file));
    } catch {
      parsed = null;
    }
    const model = parsed ? migrate(parsed, docPath, kind) : emptySidecar(docPath, kind);
    this.cache.set(docPath, model);
    return model;
  }

  // One writer for the whole entity array. Marks, boxes, and anchors all live in
  // a single list, so saving any one of them must write the whole array; keeping
  // one entry point avoids lost updates across the old split writers.
  async saveEntities(docPath: string, kind: Sidecar["kind"], entities: Entity[]): Promise<Sidecar> {
    const current = await this.load(docPath, kind);
    return this.write(docPath, { ...current, entities });
  }

  async saveNotes(docPath: string, kind: Sidecar["kind"], notes: Note[]): Promise<Sidecar> {
    const current = await this.load(docPath, kind);
    return this.write(docPath, { ...current, notes });
  }

  async saveRule(docPath: string, kind: Sidecar["kind"], rule: SegmentRule): Promise<Sidecar> {
    const current = await this.load(docPath, kind);
    return this.write(docPath, { ...current, rule });
  }

  // An empty map drops the field, so a document with nothing set carries none.
  async saveColumns(docPath: string, kind: Sidecar["kind"], columns: ColumnMap): Promise<Sidecar> {
    const current = await this.load(docPath, kind);
    return this.write(docPath, { ...current, columns: Object.keys(columns).length ? columns : undefined });
  }

  private async write(docPath: string, model: Omit<Sidecar, "version" | "updatedAt">): Promise<Sidecar> {
    const next: Sidecar = { ...model, version: 6, updatedAt: Date.now() };
    const dir = await this.dir();
    await writeText(dir, sidecarName(docPath), JSON.stringify(next, null, 2));
    this.cache.set(docPath, next);
    return next;
  }

  /** Whether this document has a sidecar file at its path-derived name. */
  async exists(docPath: string): Promise<boolean> {
    try {
      await (await this.dir()).getFileHandle(sidecarName(docPath));
      return true;
    } catch {
      return false;
    }
  }

  /** Writes the cached model as is (used to save filled-in identity fields). */
  async persist(docPath: string): Promise<void> {
    const model = this.cache.get(docPath);
    if (model) await this.write(docPath, model);
  }

  /**
   * Finds the annotations of a document that was moved or renamed outside the
   * app. Sidecars are named after the document's path, so after a move the
   * lookup by name misses; this finds the sidecar whose recorded `source`
   * hash matches the document instead, and re-files it under the new name.
   *
   * If the old document is gone it is a move: the old sidecar is removed. If
   * it still exists it is a copy: the old one stays and both have annotations.
   * Returns null when there was nothing to relink.
   */
  async relink(
    docPath: string,
    kind: Sidecar["kind"],
    sha256: string,
    indexKey: string,
    docExists: (path: string) => Promise<boolean>
  ): Promise<RelinkResult | null> {
    if (await this.exists(docPath)) return null;
    const target = sidecarName(docPath);
    const index = await this.index(indexKey);
    const candidates = Object.entries(index).filter(([name, e]) => e.sha === sha256 && name !== target);
    if (!candidates.length) return null;

    // Prefer a sidecar whose document no longer exists: that is the move.
    let pick: [string, IndexEntry] | null = null;
    let moved = false;
    for (const c of candidates) {
      const gone = !c[1].doc || !(await docExists(c[1].doc));
      if (gone) {
        pick = c;
        moved = true;
        break;
      }
      pick ??= c;
    }
    if (!pick) return null;

    const dir = await this.dir();
    const [oldName, entry] = pick;
    const raw: unknown = JSON.parse(await readText(await dir.getFileHandle(oldName)));
    const model = migrate(raw, docPath, kind);
    model.doc = docPath;
    await this.write(docPath, model);
    if (moved) {
      try {
        await dir.removeEntry(oldName);
      } catch {
        /* already gone */
      }
      if (entry.doc) this.cache.delete(entry.doc);
    }
    return { from: entry.doc ?? oldName, moved };
  }

  // sha256 → sidecar lookup, built by reading each sidecar's `source`. Kept in
  // kv (not in the vault, where two devices would fight over one shared file),
  // and only files whose size or mtime changed since the last scan are read.
  private async index(indexKey: string): Promise<Record<string, IndexEntry>> {
    const key = `ihobs.sidecar-index:${indexKey}`;
    const stored = (await kvGet<Record<string, IndexEntry>>(key)) ?? {};
    const next: Record<string, IndexEntry> = {};
    const dir = await this.dir();
    for await (const [name, handle] of (dir as DirWithEntries).entries()) {
      if (handle.kind !== "file" || !maybeSidecar(name)) continue;
      const file = await (handle as FileSystemFileHandle).getFile();
      const prev = stored[name];
      if (prev && prev.size === file.size && prev.mtime === file.lastModified) {
        next[name] = prev;
        continue;
      }
      let sha: string | null = null;
      let doc: string | null = null;
      if (file.size <= INDEX_MAX_BYTES) {
        try {
          const data = JSON.parse(await file.text()) as { source?: { sha256?: unknown }; doc?: unknown };
          if (typeof data?.source?.sha256 === "string") sha = data.source.sha256;
          if (typeof data?.doc === "string") doc = data.doc;
        } catch {
          /* not JSON, or not ours */
        }
      }
      next[name] = { size: file.size, mtime: file.lastModified, sha, doc };
    }
    await kvSet(key, next);
    return next;
  }

  invalidate(docPath: string): void {
    this.cache.delete(docPath);
  }
}
