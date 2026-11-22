import { ensureDirPath, readText, writeText } from "../vault/fs";
import { DATA_DIR } from "./dataDir";
import {
  emptySidecar,
  migrate,
  type Entity,
  type Note,
  type SegmentRule,
  type Sidecar
} from "./schema";

const ROOT = DATA_DIR;
const EXT = ".json";

function sidecarName(docPath: string): string {
  return docPath.replace(/[\\/]/g, "__") + EXT;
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

  private async write(docPath: string, model: Omit<Sidecar, "version" | "updatedAt">): Promise<Sidecar> {
    const next: Sidecar = { ...model, version: 6, updatedAt: Date.now() };
    const dir = await this.dir();
    await writeText(dir, sidecarName(docPath), JSON.stringify(next, null, 2));
    this.cache.set(docPath, next);
    return next;
  }

  invalidate(docPath: string): void {
    this.cache.delete(docPath);
  }
}
