import { restore } from "../src/backup";
const dir=process.argv[2]; if(!dir){console.error("usage: bun run scripts/restore.ts <backup-dir>");process.exit(1)}
console.log(restore(dir,process.env.SIMPUL_DB??"data/simpul.db",process.env.SIMPUL_FILES_DIR??"data/files"));
