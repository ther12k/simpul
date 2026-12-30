import type { Database } from "bun:sqlite";
import { existsSync, rmSync } from "node:fs";
const has=(db:Database,t:string)=>!!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const del=(db:Database,sql:string,...a:any[])=>{try{db.query(sql).run(...a)}catch{}};
/** Delete a channel and all dependent rows + doc files. */
export function deleteChannelData(db:Database,channelId:string){
  const docs=has(db,"documents")?db.query("SELECT storage_path FROM documents WHERE channel_id=?").all(channelId) as any[]:[];
  db.transaction(()=>{
    for(const [t,c] of [["message_mentions","message_id IN (SELECT id FROM messages WHERE channel_id=?)"],["messages","channel_id=?"],["channel_members","channel_id=?"],["tasks","channel_id=?"],["doc_presentations","channel_id=?"],["documents","channel_id=?"],["stream_events","channel_id=?"],["companion_channels","channel_id=?"],["channels","id=?"]] as const)
      if(has(db,t))del(db,`DELETE FROM ${t} WHERE ${c}`,channelId);
  })();
  for(const d of docs)if(existsSync(d.storage_path))rmSync(d.storage_path);
  return {deleted:channelId,files:docs.length};
}
/** Delete a user: sessions, credentials, memberships, bot principal; messages anonymized. */
export function deleteUserData(db:Database,userId:string){
  db.transaction(()=>{
    del(db,"UPDATE messages SET body='[deleted]' WHERE author_id=?",userId);
    for(const [t,c] of [["sessions","user_id=?"],["passkey_credentials","user_id=?"],["channel_members","user_id=?"],["message_mentions","user_id=?"],["user_model_configs","user_id=?"],["companions","owner_id=?"],["principals","owner_id=?"],["users","id=?"]] as const)
      if(has(db,t))del(db,`DELETE FROM ${t} WHERE ${c}`,userId);
    del(db,"DELETE FROM users WHERE id=?",`bot:${userId}`);
  })();
  return {deleted:userId};
}
/** Retention purge: stream events + audit + challenges older than N days. */
export function purgeOld(db:Database,days=90,now=Date.now()){
  const cut=now-days*86400000; let n=0;
  for(const [t,c] of [["stream_events","created_at"],["audit_logs","at"],["auth_challenges","expires_at"],["sessions","expires_at"]] as const)
    if(has(db,t)){const r=db.query(`DELETE FROM ${t} WHERE ${c}<?`).run(cut) as any;n+=r.changes??0}
  return {purged:n,cutoff:cut};
}
