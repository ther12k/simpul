import { backup } from "../src/backup";
const out=process.argv[2]??`backups/${new Date().toISOString().slice(0,19).replaceAll(":","")}`;
console.log(JSON.stringify(backup(process.env.SIMPUL_DB??"data/simpul.db",process.env.SIMPUL_FILES_DIR??"data/files",out),null,2));
console.log("backup ->",out);
