import { kvGet, kvSet } from "./kv";

// The folder inside a vault that holds everything the app writes: annotation
// sidecars, drawings, the vault copy of progress. It used to be `.ihobs`; a
// dot-folder is hidden, and many sync tools skip hidden folders, so it is now
// plain `ihobs`.
export const DATA_DIR = "ihobs";
export const LEGACY_DATA_DIR = ".ihobs";

interface DirWithEntries extends FileSystemDirectoryHandle {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

async function childDir(dir: FileSystemDirectoryHandle, name: string): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await dir.getDirectoryHandle(name);
  } catch {
    return null;
  }
}

async function hasFile(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

// Copies every file under `from` into `to` that `to` does not already have.
// Never overwrites: if both exist, the new folder's file is the newer one.
async function copyMissing(from: FileSystemDirectoryHandle, to: FileSystemDirectoryHandle): Promise<number> {
  let copied = 0;
  for await (const [name, handle] of (from as DirWithEntries).entries()) {
    if (handle.kind === "directory") {
      const dest = await to.getDirectoryHandle(name, { create: true });
      copied += await copyMissing(handle as FileSystemDirectoryHandle, dest);
    } else if (!(await hasFile(to, name))) {
      const data = await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer();
      const out = await to.getFileHandle(name, { create: true });
      const w = await (out as unknown as { createWritable(): Promise<FileSystemWritableFileStream> }).createWritable();
      await w.write(data);
      await w.close();
      copied++;
    }
  }
  return copied;
}

/**
 * One-time move of a vault's `.ihobs` folder to `ihobs`, run before anything
 * reads the vault's data. It copies rather than moves (the File System Access
 * API cannot rename a folder), so `.ihobs` is left behind untouched, now
 * unused; the user can delete it. Runs once per vault; a failure is retried on
 * the next open.
 */
export async function migrateDataDir(vaultId: string, vault: FileSystemDirectoryHandle): Promise<void> {
  const flag = `ihobs.datadir-migrated:${vaultId}`;
  if (await kvGet<boolean>(flag)) return;
  try {
    const legacy = await childDir(vault, LEGACY_DATA_DIR);
    if (legacy) {
      const dest = await vault.getDirectoryHandle(DATA_DIR, { create: true });
      const n = await copyMissing(legacy, dest);
      if (n) console.info(`Moved ${n} file(s) from ${LEGACY_DATA_DIR}/ to ${DATA_DIR}/`);
    }
    await kvSet(flag, true);
  } catch (err) {
    console.error(`Could not move ${LEGACY_DATA_DIR}/ to ${DATA_DIR}/; will retry next open`, err);
  }
}
