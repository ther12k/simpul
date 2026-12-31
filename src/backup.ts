import { Database } from "bun:sqlite";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";

const blob = z.object({ size: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const manifestSchema = z.object({ at: z.string(), db: blob,
  files: z.array(blob.extend({ name: z.string().regex(/^[\w-]+\.[\w-]+$/) })) });
type BlobInfo = z.infer<typeof blob>;
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function digest(path: string): BlobInfo {
  const info = stat(path);
  if (!info?.isFile()) throw new Error(`Expected a regular backup file: ${path}`);
  return { size: info.size, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}
function verify(path: string, expected: BlobInfo) {
  const actual = digest(path);
  if (actual.sha256 !== expected.sha256 || actual.size !== expected.size)
    throw new Error(`Backup hash mismatch: ${path}`);
}

function documents(snapshot: string) {
  const db = new Database(snapshot, { readonly: true });
  try {
    const check = db.query("PRAGMA quick_check").values();
    if (check.length !== 1 || check[0]?.[0] !== "ok") throw new Error("Backup database integrity check failed");
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='documents'").get()) return [];
    return (db.query("SELECT storage_path,size,sha256 FROM documents").all() as
      (BlobInfo & {storage_path: string})[]).map(({ storage_path, ...info }) => ({
        name: basename(storage_path), ...info,
      }));
  } finally { db.close(); }
}

/** Build a new snapshot from referenced documents only. Run offline for a stable file set. */
export function backup(dbPath: string, filesDir: string, outDir: string) {
  if (stat(outDir)) throw new Error("Backup destination already exists");
  mkdirSync(dirname(outDir), { recursive: true });
  const stage = mkdtempSync(join(dirname(outDir), ".simpul-backup-"));
  try {
    const snap = join(stage, "simpul.db");
    const db = new Database(dbPath, { readonly: true });
    try { db.query("VACUUM INTO ?").run(snap); } finally { db.close(); }
    const files = documents(snap);
    const manifest = manifestSchema.parse({ at: new Date().toISOString(), db: digest(snap), files });
    const output = join(stage, "files");
    mkdirSync(output);
    for (const entry of manifest.files) {
      const source = join(filesDir, entry.name);
      if (!stat(source)?.isFile()) throw new Error(`Missing backup document: ${entry.name}`);
      const target = join(output, entry.name);
      copyFileSync(source, target);
      verify(target, entry);
    }
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
    renameSync(stage, outDir);
    return manifest;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

const contains = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
};
const destination = (path: string) => {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  return join(realpathSync(dirname(target)), basename(target));
};

/** Offline restore: verify staged data, then replace targets with rollback on failure. */
export function restore(backupDir: string, dbPath: string, filesDir: string) {
  const source = realpathSync(backupDir);
  const dbTarget = destination(dbPath), filesTarget = destination(filesDir);
  const paths = [source, dbTarget, `${dbTarget}-wal`, `${dbTarget}-shm`, `${dbTarget}-journal`, filesTarget];
  for (const [i, path] of paths.entries()) {
    if (paths.some((other, j) => i !== j && contains(path, other)))
      throw new Error("Backup and restore paths must not overlap");
  }
  for (const target of paths.slice(1)) {
    const info = stat(target);
    if (info && !(target === filesTarget ? info.isDirectory() : info.isFile()))
      throw new Error(`Invalid restore target: ${target}`);
  }
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")));
  const entries = new Map(manifest.files.map(entry => [entry.name, entry]));
  if (entries.size !== manifest.files.length) throw new Error("Duplicate backup file name");

  const stages: string[] = [];
  let preserveStages = false;
  const undo: (() => void)[] = [];
  try {
    const dbStage = mkdtempSync(join(dirname(dbTarget), ".simpul-restore-"));
    stages.push(dbStage);
    const filesStage = mkdtempSync(join(dirname(filesTarget), ".simpul-restore-"));
    stages.push(filesStage);
    const stagedDb = join(dbStage, "next.db");
    const stagedFiles = join(filesStage, "next");
    mkdirSync(stagedFiles);
    const copyVerified = (src: string, dest: string, info: BlobInfo) => {
      if (!stat(src)?.isFile()) throw new Error(`Expected a regular backup file: ${src}`);
      copyFileSync(src, dest);
      verify(dest, info);
    };
    copyVerified(join(source, "simpul.db"), stagedDb, manifest.db);
    if (!stat(join(source, "files"))?.isDirectory()) throw new Error("Invalid backup file directory");
    for (const entry of manifest.files)
      copyVerified(join(source, "files", entry.name), join(stagedFiles, entry.name), entry);
    for (const doc of documents(stagedDb)) {
      const entry = entries.get(doc.name);
      if (!entry || doc.sha256 !== entry.sha256 || doc.size !== entry.size)
        throw new Error(`Backup document missing or inconsistent: ${doc.name}`);
    }

    const move = (from: string, to: string) => {
      renameSync(from, to);
      undo.push(() => renameSync(to, from));
    };
    for (const [i, target] of paths.slice(1, -1).entries())
      if (stat(target)) move(target, join(dbStage, `previous-${i}`));
    if (stat(filesTarget)) move(filesTarget, join(filesStage, "previous"));
    move(stagedDb, dbTarget);
    move(stagedFiles, filesTarget);
    return manifest;
  } catch (error) {
    const failures: unknown[] = [];
    for (const rollback of undo.reverse()) {
      try { rollback(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length) {
      preserveStages = true;
      throw new AggregateError([error, ...failures], `Restore rollback failed; recover from ${stages.join(", ")}`);
    }
    throw error;
  } finally {
    if (!preserveStages) for (const stage of stages) rmSync(stage, { recursive: true, force: true });
  }
}
