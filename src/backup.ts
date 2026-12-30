import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
const sha=(p:string)=>createHash("sha256").update(readFileSync(p)).digest("hex");
/** Backup: VACUUM INTO consistent SQLite snapshot + files dir copy + manifest. */
export function backup(dbPath:string, filesDir:string, outDir:string){
  mkdirSync(outDir,{recursive:true});
  const db=new Database(dbPath,{readonly:true});
  const snap=join(outDir,"simpul.db");
  if(existsSync(snap))rmSync(snap);
  db.exec(`VACUUM INTO '${snap.replaceAll("'","''")}'`); db.close();
  const filesOut=join(outDir,"files"); mkdirSync(filesOut,{recursive:true});
  if(existsSync(filesDir))cpSync(filesDir,filesOut,{recursive:true});
  const entries=readdirSync(filesOut).map(n=>({name:n,size:statSync(join(filesOut,n)).size,sha256:sha(join(filesOut,n))}));
  const manifest={at:new Date().toISOString(),db:{size:statSync(snap).size,sha256:sha(snap)},files:entries};
  writeFileSync(join(outDir,"manifest.json"),JSON.stringify(manifest,null,2));
  return manifest;
}
/** Restore: verify manifest hashes, then replace db+files. Refuses corrupt backup. */
export function restore(backupDir:string, dbPath:string, filesDir:string){
  const m=JSON.parse(readFileSync(join(backupDir,"manifest.json"),"utf8"));
  if(sha(join(backupDir,"simpul.db"))!==m.db.sha256)throw new Error("backup db hash mismatch");
  for(const f of m.files)if(sha(join(backupDir,"files",f.name))!==f.sha256)throw new Error(`backup file hash mismatch: ${f.name}`);
  mkdirSync(join(dbPath,".."),{recursive:true});
  for(const s of ["","-wal","-shm"])if(existsSync(dbPath+s))rmSync(dbPath+s);
  cpSync(join(backupDir,"simpul.db"),dbPath);
  if(existsSync(filesDir))rmSync(filesDir,{recursive:true});
  cpSync(join(backupDir,"files"),filesDir,{recursive:true});
  return m;
}
