import {createServer, createConnection} from 'node:net';
import {once} from 'node:events';
import {dirname, join} from 'node:path';
import {chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {MAX_FRAME, parseRequest, socketPath} from './wire.mjs';

const cols='id,title,body,url,created_at AS createdAt,read_at AS readAt';
const checkId = id => {if (!Number.isSafeInteger(id) || id < 1) throw new TypeError('Invalid notification id');};
function prepareFiles(profileDir,dir) {
  const uid=process.getuid(), profile=lstatSync(profileDir);
  if (!profile.isDirectory() || profile.uid!==uid || (profile.mode&0o022)) throw Error('Unsafe profile directory');
  try {mkdirSync(dir,{mode:0o700});} catch (e) {if (e.code!=='EEXIST') throw e;}
  const info=lstatSync(dir);
  if (!info.isDirectory() || info.uid!==uid || (info.mode&0o077)) throw Error('Unsafe notification directory');
  const file=join(dir,'inbox.sqlite');
  for (const suffix of ['','-journal','-wal','-shm']) {
    const st=lstatSync(file+suffix,{throwIfNoEntry:false});
    if (st && (!st.isFile() || st.nlink!==1 || st.uid!==uid || (st.mode&0o077))) throw Error('Unsafe database file');
  }
  const fd=openSync(file,constants.O_CREAT|constants.O_NOFOLLOW|constants.O_RDWR,0o600); closeSync(fd); return file;
}

const DAY=86400000;
// Read notices are purged after readMs; the inbox never holds more than maxItems
// (oldest read first, then oldest unread). Purged dedupe keys stay as tombstones
// so a retried send is still answered `already_exists` instead of re-alerting.
export const RETENTION=Object.freeze({readMs:30*DAY,maxItems:1000,tombstoneMs:180*DAY,maxTombstones:10000,intervalMs:3600000});
const SCHEMA=`CREATE TABLE notices(
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
      dedupe_key TEXT UNIQUE, created_at INTEGER NOT NULL, read_at INTEGER
    ) STRICT;`;
const INDEXES=`CREATE INDEX IF NOT EXISTS unread ON notices(id) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS read_age ON notices(read_at) WHERE read_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS dedupe_tombstones(dedupe_key TEXT PRIMARY KEY, id INTEGER NOT NULL, purged_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS tombstone_age ON dedupe_tombstones(purged_at);`;

function migrate(db) {
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if (version>2) throw Error('Unsupported database version');
  if (version===0) db.exec(SCHEMA);
  // v1 ids lacked AUTOINCREMENT: deleting the newest row would let SQLite reuse
  // its id, breaking client cursors and banner high-water marks. Rebuild once.
  if (version===1) db.exec(`DROP INDEX IF EXISTS unread; ALTER TABLE notices RENAME TO notices_v1; ${SCHEMA}
    INSERT INTO notices(id,title,body,url,dedupe_key,created_at,read_at) SELECT id,title,body,url,dedupe_key,created_at,read_at FROM notices_v1;
    DROP TABLE notices_v1;`);
  db.exec(`${INDEXES} CREATE TABLE IF NOT EXISTS inbox_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL) STRICT;
    PRAGMA user_version=2;`);
}

function openStore(file,{retention=RETENTION,now=Date.now}={}) {
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (db.prepare('PRAGMA user_version').get().user_version>2) throw Error('Unsupported database version');
    db.exec('BEGIN IMMEDIATE');
    try {
      migrate(db);
      db.prepare('INSERT INTO inbox_identity(singleton,uuid) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING').run(randomUUID());
      db.exec('COMMIT');
    } catch (err) {db.exec('ROLLBACK'); throw err;}
    const inboxId=db.prepare('SELECT uuid FROM inbox_identity WHERE singleton=1').get().uuid;
    const insert=db.prepare('INSERT INTO notices(title,body,url,dedupe_key,created_at) VALUES(?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING');
    const previous=db.prepare('SELECT id FROM notices WHERE dedupe_key=?'), tombstone=db.prepare('SELECT id FROM dedupe_tombstones WHERE dedupe_key=?');
    const recent=db.prepare(`SELECT ${cols} FROM notices ORDER BY id DESC LIMIT 51`), older=db.prepare(`SELECT ${cols} FROM notices WHERE id<? ORDER BY id DESC LIMIT 51`);
    const count=db.prepare('SELECT count(*) AS n FROM notices WHERE read_at IS NULL'), total=db.prepare('SELECT count(*) AS n FROM notices'), newest=db.prepare(`SELECT ${cols} FROM notices WHERE read_at IS NULL ORDER BY id DESC LIMIT 1`);
    const mark=db.prepare('UPDATE notices SET read_at=? WHERE id=? AND read_at IS NULL'),markAll=db.prepare('UPDATE notices SET read_at=? WHERE read_at IS NULL');
    // Each victim set is expressed once and used for both the tombstone copy and the delete.
    const victims={
      aged:'read_at IS NOT NULL AND read_at<=?',
      overflow:'id IN (SELECT id FROM notices ORDER BY read_at IS NULL DESC, id DESC LIMIT -1 OFFSET ?)',
      read:'read_at IS NOT NULL',
    };
    const purgeBy=Object.fromEntries(Object.entries(victims).map(([k,where])=>[k,{
      keep:db.prepare(`INSERT INTO dedupe_tombstones(dedupe_key,id,purged_at) SELECT dedupe_key,id,? FROM notices WHERE dedupe_key IS NOT NULL AND ${where} ON CONFLICT(dedupe_key) DO NOTHING`),
      drop:db.prepare(`DELETE FROM notices WHERE ${where}`),
    }]));
    const tombAged=db.prepare('DELETE FROM dedupe_tombstones WHERE purged_at<=?');
    const tombOverflow=db.prepare('DELETE FROM dedupe_tombstones WHERE dedupe_key IN (SELECT dedupe_key FROM dedupe_tombstones ORDER BY purged_at DESC, id DESC LIMIT -1 OFFSET ?)');
    function remove(steps) {
      const at=now(); let changed=0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [kind,arg] of steps) {
          const param=typeof arg==='function'?arg(at):arg, q=purgeBy[kind];
          if (param===undefined) {q.keep.run(at); changed+=Number(q.drop.run().changes);}
          else {q.keep.run(at,param); changed+=Number(q.drop.run(param).changes);}
        }
        tombAged.run(at-retention.tombstoneMs); tombOverflow.run(retention.maxTombstones);
        db.exec('COMMIT');
      } catch (err) {db.exec('ROLLBACK'); throw err;}
      return {changed};
    }
    return {db,send({title,body='',url=null,dedupeKey=null}) {
      // SQLite autocommit + FULL sync: run() finishes committing before ACK.
      if (dedupeKey!=null) {const gone=tombstone.get(dedupeKey); if (gone) return {status:'already_exists',id:gone.id};}
      const result=insert.run(title,body,url,dedupeKey,now());
      return result.changes ? {status:'created',id:result.lastInsertRowid} : {status:'already_exists',id:previous.get(dedupeKey).id};
    },list(before) {
      if (before!==undefined && before!==null) checkId(before);
      const rows=before==null?recent.all():older.all(before), items=rows.slice(0,50);
      return {inboxId,items,nextBefore:rows.length>50?items.at(-1).id:null,unreadCount:count.get().n,totalCount:total.get().n,
        retention:{readDays:Math.round(retention.readMs/DAY),maxItems:retention.maxItems},latestUnread:newest.get()??null};
    },markRead(id){checkId(id);return {changed:mark.run(now(),id).changes};},markAllRead(){return {changed:markAll.run(now()).changes};},
    purge(){return remove([['aged',at=>at-retention.readMs],['overflow',retention.maxItems]]);},
    clearRead(){return remove([['read',undefined]]);}};
  } catch (err) {db.close(); throw err;}
}

// Called only under the profile database write lock. Never unlink an arbitrary file or live listener.
async function removeDeadSocket(path) {
  const st=lstatSync(path,{throwIfNoEntry:false}); if (!st) return;
  if (!st.isSocket() || st.uid!==process.getuid()) throw Error('Unsafe socket entry');
  const inUse=await new Promise((resolve,reject)=>{
    const probe=createConnection(path); probe.setTimeout(1000,()=>probe.destroy(Error('Socket probe timed out')));
    probe.once('connect',()=>{probe.destroy();resolve(true);});
    probe.once('error',e=>e.code==='ECONNREFUSED'?resolve(false):reject(e));
  });
  if (inUse) throw Error('Notification listener already active');
  const now=lstatSync(path); if (now.dev!==st.dev || now.ino!==st.ino || !now.isSocket()) throw Error('Socket changed');
  unlinkSync(path);
}

export async function startHost(profileDir,options={}) {
  const path=socketPath(profileDir), store=openStore(prepareFiles(profileDir,dirname(path)),options);
  const intervalMs=(options.retention??RETENTION).intervalMs;
  const clients=new Set(), waiters=new Set();
  let closed=false, closing, revision=randomUUID();
  const checkOpen=()=>{if(closed) throw Error('Notification service is closed');};
  function committed() {
    revision=randomUUID();
    for(const wake of waiters) wake();
  }
  // Compare and subscribe in the same JS turn: a write cannot slip between them.
  async function list(query={}, signal) {
    checkOpen();
    if (!query || typeof query!=='object' || Array.isArray(query) ||
        Object.keys(query).some(k=>k!=='before' && k!=='since')) throw TypeError('Invalid notification query');
    const {before,since}=query;
    if(before!==undefined) checkId(before);
    if(since!==undefined && (typeof since!=='string' || since.length>128 || before!==undefined)) throw TypeError('Invalid notification revision');
    signal?.throwIfAborted();
    if(since===revision) {
      if(waiters.size>=64) throw Error('Too many active notification readers');
      await new Promise(resolve=>{
        const wake=()=>{clearTimeout(timer); waiters.delete(wake); signal?.removeEventListener('abort',wake); resolve();};
        const timer=setTimeout(wake,25000); timer.unref();
        waiters.add(wake); signal?.addEventListener('abort',wake,{once:true});
      });
    }
    signal?.throwIfAborted(); checkOpen();
    return {...store.list(before),revision};
  }
  function mutate(fn) {
    checkOpen();
    const result=fn(); // FULL synchronous autocommit completed.
    if(result.changed || result.status==='created') committed();
    return result;
  }
  // Retention failures never block delivery or reads; the next pass retries.
  const tidy=()=>{try{if(!closed) mutate(()=>store.purge());}catch{}};
  const server=createServer(socket=>{
    if (closed || clients.size>=32) {socket.destroy();return;}
    clients.add(socket); const chunks=[]; let size=0,done=false;
    const deadline=setTimeout(()=>socket.destroy(),3000); deadline.unref();
    socket.on('error',()=>{}); socket.on('close',()=>{clearTimeout(deadline);clients.delete(socket);});
    const reply=x=>{done=true; socket.end(JSON.stringify(x)+'\n');};
    socket.on('data',buf=>{
      if (done || closed) return;
      size+=buf.length;
      if (size>MAX_FRAME) return reply({status:'error',code:'invalid_input'});
      chunks.push(buf); const newline=buf.indexOf(10); if (newline<0) return;
      let request;
      try {
        if (newline!==buf.length-1) throw Error();
        request=parseRequest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size))));
      } catch {return reply({status:'error',code:'invalid_input'});}
      try {reply(mutate(()=>store.send(request)));} catch {return reply({status:'error',code:'unavailable'});}
      tidy();
    });
  });
  server.maxConnections=32;
  try {
    store.db.exec('BEGIN IMMEDIATE');
    await removeDeadSocket(path);
    const listening=once(server,'listening');server.listen(path);await listening;
    chmodSync(path,0o600);store.db.exec('COMMIT');
  } catch (err) {
    if (server.listening) await new Promise(resolve=>server.close(resolve));
    store.db.close(); throw err;
  }
  tidy();
  const sweeper=setInterval(tidy,intervalMs); sweeper.unref();
  return {
    list,
    markRead: id=>mutate(()=>store.markRead(id)),
    markAllRead: ()=>mutate(()=>store.markAllRead()),
    clearRead: ()=>mutate(()=>store.clearRead()),
    purge: ()=>mutate(()=>store.purge()),
    close() {
      if(closed) return closing;
      closed=true; clearInterval(sweeper);
      for(const wake of waiters) wake();
      for(const client of clients) client.destroy();
      closing=new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
      store.db.close();
      return closing;
    },
  };
}
