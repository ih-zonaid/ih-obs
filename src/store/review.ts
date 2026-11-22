import type { ReviewRow } from "../srs/row";
import { readText } from "../vault/fs";
import { DATA_DIR } from "./dataDir";

// Pre-sync review files: `ihobs/review/<doc>.json` (copied there from
// `.ihobs/` by migrateDataDir), or `<name>.review.json`
// beside a single file. These held one document's schedule rows keyed by vault
// path. They are superseded by the learner store (src/learner), which keys
// progress by deck id and syncs; this module now only reads them, once, to
// import what they hold.

export const REVIEW_VERSION = 1;

export interface StoredReviewDoc {
	version: number;
	/** The document path these rows belong to, for debugging a moved file. */
	doc: string;
	updatedAt: number;
	/** mark id → schedule row. */
	rows: Record<string, ReviewRow>;
}

const ROOT = DATA_DIR;
const DIR = "review";
const EXT = ".json";
// Single-file mode writes the review document beside the file instead of under
// `ihobs/review`. `.review` keeps it distinct from the `<name>.json`
// annotation sidecar, so the pair sits next to the document as
// `<name>.json` + `<name>.review.json`.
const BESIDE_EXT = ".review.json";

function reviewName(docPath: string, beside = false): string {
	return docPath.replace(/[\\/]/g, "__") + (beside ? BESIDE_EXT : EXT);
}

export interface ReviewOptions {
	beside?: boolean;
}

/** True when a document has no reviews worth persisting. */
export function isEmptyDoc(doc: StoredReviewDoc): boolean {
	return Object.keys(doc.rows).length === 0;
}

/**
 * Brings a stored document up to the current version, or returns null when it
 * cannot be read at all. Null means "treat this document as unreviewed", which
 * loses schedules but never corrupts them, so it is the safe failure.
 */
export function migrateReviewDoc(stored: unknown, docPath: string): StoredReviewDoc | null {
	if (!stored || typeof stored !== "object") return null;
	const data = stored as Partial<StoredReviewDoc>;
	if (typeof data.version !== "number" || data.version > REVIEW_VERSION) return null;
	if (!data.rows || typeof data.rows !== "object") return null;

	const rows: Record<string, ReviewRow> = {};
	for (const [markId, row] of Object.entries(data.rows)) {
		if (!row || typeof row !== "object") continue;
		const r = row as Partial<ReviewRow>;
		if (typeof r.due !== "number" || typeof r.algo !== "string") continue;
		rows[markId] = {
			due: r.due,
			algo: r.algo,
			d: typeof r.d === "object" && r.d ? r.d : {},
			reps: typeof r.reps === "number" ? r.reps : 0,
			lapses: typeof r.lapses === "number" ? r.lapses : 0,
			last: typeof r.last === "number" ? r.last : 0,
		};
	}
	return { version: REVIEW_VERSION, doc: docPath, updatedAt: data.updatedAt ?? 0, rows };
}

/**
 * Reads a document's pre-sync review file, if it has one. Read-only: progress
 * now lives in the learner store (src/learner), and this exists only so the
 * first open after upgrading can carry old rows over. The file is left in
 * place; once imported it is simply never read again.
 */
export async function readLegacyReview(
	vault: FileSystemDirectoryHandle,
	docPath: string,
	options: ReviewOptions = {}
): Promise<Record<string, ReviewRow> | null> {
	const beside = options.beside ?? false;
	try {
		const dir = beside ? vault : await (await vault.getDirectoryHandle(ROOT)).getDirectoryHandle(DIR);
		const file = await dir.getFileHandle(reviewName(docPath, beside));
		const doc = migrateReviewDoc(JSON.parse(await readText(file)), docPath);
		return doc && !isEmptyDoc(doc) ? doc.rows : null;
	} catch {
		return null;
	}
}
