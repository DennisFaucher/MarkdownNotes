import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getIndex } from "./db.js";
import { isIndexableFile } from "./fileFilter.js";
import { JOURNALS_DIR, PAGES_DIR, VAULT_PATH } from "../config.js";
import { parseDoc } from "../markdown/tokenize.js";
import { deriveBlock } from "../markdown/derive.js";
import { readRaw, hashContent } from "../vault/write.js";
import { filenameToPageTitle, formatJournalTitle, journalDateFromFilename } from "../vault/files.js";

function relPath(absPath: string): string {
  return relative(VAULT_PATH, absPath).split("\\").join("/");
}

function titleFor(absPath: string, kind: "journal" | "page", filename: string): string {
  if (kind === "journal") {
    const date = journalDateFromFilename(filename);
    return date ? formatJournalTitle(date) : filename;
  }
  return filenameToPageTitle(filename);
}

// Serializes indexFile calls that land on the same path. The background
// rebuild (many paths, run concurrently — see rebuildIndex) and the file
// watcher (started immediately, not after the rebuild finishes) can now both
// end up indexing the *same* path around the same time — e.g. the watcher's
// poller notices a file rebuildIndex hasn't reached yet. Each call's own
// delete-then-insert is fine in isolation, but two interleaved without a lock
// race: the second call's DELETE runs before the first's INSERT lands, so
// nothing removes that first row before the second call tries to insert its
// own — a UNIQUE constraint violation on files.path. A per-path queue makes
// overlapping calls run one after another instead, closing that window.
const pathLocks = new Map<string, Promise<void>>();

function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prior = pathLocks.get(path) ?? Promise.resolve();
  const result = prior.then(fn, fn);
  const tracked = result.then(
    () => undefined,
    () => undefined,
  );
  pathLocks.set(path, tracked);
  tracked.finally(() => {
    if (pathLocks.get(path) === tracked) pathLocks.delete(path);
  });
  return result;
}

type Statement = ReturnType<DatabaseSync["prepare"]>;

interface Statements {
  db: DatabaseSync;
  insertFile: Statement;
  insertBlock: Statement;
  insertFts: Statement;
  insertTag: Statement;
  insertLink: Statement;
  deleteFile: Statement;
  deleteBlocks: Statement;
  deleteFts: Statement;
  deleteTags: Statement;
  deleteLinks: Statement;
}

let cachedStatements: Statements | null = null;

/** Prepared statements, cached across files (they're normally prepared per file). */
function statements(): Statements {
  const db = getIndex();
  if (cachedStatements && cachedStatements.db === db) return cachedStatements;
  cachedStatements = {
    db,
    insertFile: db.prepare("INSERT INTO files (path, kind, title, mtime, hash) VALUES (?, ?, ?, ?, ?)"),
    insertBlock: db.prepare(
      "INSERT INTO blocks (id, path, block_index, depth, content, marker, top_content) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ),
    insertFts: db.prepare("INSERT INTO blocks_fts (content, block_id, path) VALUES (?, ?, ?)"),
    insertTag: db.prepare("INSERT INTO tags (tag, block_id, path) VALUES (?, ?, ?)"),
    insertLink: db.prepare("INSERT INTO links (from_path, to_title) VALUES (?, ?)"),
    deleteFile: db.prepare("DELETE FROM files WHERE path = ?"),
    deleteBlocks: db.prepare("DELETE FROM blocks WHERE path = ?"),
    deleteFts: db.prepare("DELETE FROM blocks_fts WHERE path = ?"),
    deleteTags: db.prepare("DELETE FROM tags WHERE path = ?"),
    deleteLinks: db.prepare("DELETE FROM links WHERE from_path = ?"),
  };
  return cachedStatements;
}

/**
 * Runs `fn` as one SQLite transaction.
 *
 * `fn` MUST be synchronous. This is the load-bearing constraint: there is a
 * single connection, and the rebuild drives 16 workers over it concurrently
 * while the watcher also indexes files. An `await` inside a transaction yields
 * the event loop with BEGIN still open, so the next file's BEGIN throws
 * ("cannot start a transaction within a transaction") — or worse, its inserts
 * are silently committed by this call's COMMIT. Because the body never yields,
 * nothing can interleave and no extra mutex is needed.
 *
 * This also makes each file's delete-then-insert atomic: a failure leaves the
 * file's previous rows in place (stale but searchable) instead of removed.
 */
function inTransaction<T>(fn: () => T): T {
  const db = getIndex();
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Nothing left to roll back (COMMIT itself failed, say) — the original
      // error is the one worth surfacing.
    }
    throw err;
  }
}

/**
 * Re-indexes a single file: clears its old rows (if any) and inserts fresh
 * ones. Used for both the initial full rebuild and incremental updates from
 * the watcher. Returns the file's content hash — the watcher forwards it in
 * the live-sync broadcast so a client can tell "this is just an echo of my
 * own save" (hash matches what it already has) from a genuine external
 * change (hash differs), without needing separate self-write suppression.
 */
export function indexFile(absPath: string, kind: "journal" | "page"): Promise<{ hash: string } | null> {
  return withPathLock(relPath(absPath), () => indexFileLocked(absPath, kind));
}

async function indexFileLocked(absPath: string, kind: "journal" | "page"): Promise<{ hash: string } | null> {
  const path = relPath(absPath);
  const filename = path.split("/").pop()!;

  // Read and parse before opening the transaction: these are the only async
  // steps in this function, and a transaction must never span an `await` (see
  // inTransaction). Everything after this point runs synchronously.
  const raw = await readRaw(absPath);
  if (raw === null) {
    // Deleted between the watch event and this read — drop whatever rows it had.
    inTransaction(() => removeFileFromIndex(path));
    return null;
  }

  const doc = parseDoc(raw);
  const title = titleFor(absPath, kind, filename);
  const hash = hashContent(raw);
  const { insertFile, insertBlock, insertFts, insertTag, insertLink } = statements();

  // One transaction per file, rather than node:sqlite autocommitting every
  // statement: the rebuild is otherwise ~6 fsync'd transactions per file plus
  // ~2 per block, which is what made it block the event loop for minutes.
  inTransaction(() => {
    removeFileFromIndex(path);
    insertFile.run(path, kind, title, Date.now(), hash);

    // Tracks the nearest preceding (or own) depth-0 block's content as we walk
    // the file in order, so every block can be stamped with "which top-level
    // section am I under" without a parent pointer or a runtime tree-walk.
    let topContent = title;
    doc.blocks.forEach((block, index) => {
      const derived = deriveBlock(block);
      const content = derived.content.trim();
      if (block.depth === 0 && content.length > 0) topContent = content;
      if (content.length === 0) return; // nothing to search or tag

      insertBlock.run(block.id, path, index, block.depth, content, derived.marker ?? null, topContent);
      insertFts.run(content, block.id, path);
      for (const tag of derived.tags) insertTag.run(tag, block.id, path);
      for (const ref of derived.refs) insertLink.run(path, ref);
    });
  });

  return { hash };
}

export function removeFileFromIndex(path: string): void {
  const { deleteFile, deleteBlocks, deleteFts, deleteTags, deleteLinks } = statements();
  deleteFile.run(path);
  deleteBlocks.run(path);
  deleteFts.run(path);
  deleteTags.run(path);
  deleteLinks.run(path);
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries.filter(isIndexableFile).map((f) => join(dir, f));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

// Bounded rather than a single Promise.all over every file: each read is a
// separate round trip to the underlying filesystem, and on a slow one (NFS,
// especially) hundreds of those in true parallel risk exhausting connections/
// file descriptors rather than helping. A modest concurrency window still
// gets nearly all of the win over doing them one at a time.
const REBUILD_CONCURRENCY = 16;

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Hands the event loop back so queued HTTP handlers can run between files. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Full rebuild from the markdown vault — the index's only source of truth. */
export async function rebuildIndex(): Promise<void> {
  const [journalFiles, pageFiles] = await Promise.all([listMarkdownFiles(JOURNALS_DIR), listMarkdownFiles(PAGES_DIR)]);
  // One transaction per file makes indexing fast, but without an explicit yield
  // the whole scan still starves the event loop — health checks, /api/sync polls
  // and (crucially) outbound fetches like LanguageTool all stall until it ends.
  // See the transaction/yield notes in AGENTS.md §11 and §16.
  const indexAndYield = async (file: string, kind: "journal" | "page") => {
    await indexFile(file, kind);
    await yieldToEventLoop();
  };
  await mapWithConcurrency(journalFiles, REBUILD_CONCURRENCY, (f) => indexAndYield(f, "journal"));
  await mapWithConcurrency(pageFiles, REBUILD_CONCURRENCY, (f) => indexAndYield(f, "page"));
}

export function pathKind(absPath: string): "journal" | "page" | null {
  const rel = relPath(absPath);
  if (rel.startsWith("journals/")) return "journal";
  if (rel.startsWith("pages/")) return "page";
  return null;
}

export { relPath };
