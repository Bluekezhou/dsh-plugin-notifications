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

function openStore(file) {
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (db.prepare('PRAGMA user_version').get().user_version>1) throw Error('Unsupported database version');
    db.exec(`BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS notices(
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
      dedupe_key TEXT UNIQUE, created_at INTEGER NOT NULL, read_at INTEGER
    ) STRICT; CREATE INDEX IF NOT EXISTS unread ON notices(id) WHERE read_at IS NULL;
    CREATE TABLE IF NOT EXISTS inbox_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL) STRICT;
    PRAGMA user_version=1;`);
    db.prepare('INSERT INTO inbox_identity(singleton,uuid) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING').run(randomUUID());
    const inboxId=db.prepare('SELECT uuid FROM inbox_identity WHERE singleton=1').get().uuid;
    db.exec('COMMIT');
    const insert=db.prepare('INSERT INTO notices(title,body,url,dedupe_key,created_at) VALUES(?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING');
    const previous=db.prepare('SELECT id FROM notices WHERE dedupe_key=?');
    const recent=db.prepare(`SELECT ${cols} FROM notices ORDER BY id DESC LIMIT 51`), older=db.prepare(`SELECT ${cols} FROM notices WHERE id<? ORDER BY id DESC LIMIT 51`);
    const count=db.prepare('SELECT count(*) AS n FROM notices WHERE read_at IS NULL'), newest=db.prepare(`SELECT ${cols} FROM notices WHERE read_at IS NULL ORDER BY id DESC LIMIT 1`);
    const mark=db.prepare('UPDATE notices SET read_at=? WHERE id=? AND read_at IS NULL'),markAll=db.prepare('UPDATE notices SET read_at=? WHERE read_at IS NULL');
    return {db,send({title,body='',url=null,dedupeKey=null}) {
      // SQLite autocommit + FULL sync: run() finishes committing before ACK. No deletion in v1.
      const result=insert.run(title,body,url,dedupeKey,Date.now());
      return result.changes ? {status:'created',id:result.lastInsertRowid} : {status:'already_exists',id:previous.get(dedupeKey).id};
    },list(before) {
      if (before!==undefined && before!==null) checkId(before);
      const rows=before==null?recent.all():older.all(before), items=rows.slice(0,50);
      return {inboxId,items,nextBefore:rows.length>50?items.at(-1).id:null,unreadCount:count.get().n,latestUnread:newest.get()??null};
    },markRead(id){checkId(id);return {changed:mark.run(Date.now(),id).changes};},markAllRead(){return {changed:markAll.run(Date.now()).changes};}};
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

export async function startHost(profileDir) {
  const path=socketPath(profileDir), store=openStore(prepareFiles(profileDir,dirname(path)));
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
      try {reply(mutate(()=>store.send(request)));} catch {reply({status:'error',code:'unavailable'});}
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
  return {
    list,
    markRead: id=>mutate(()=>store.markRead(id)),
    markAllRead: ()=>mutate(()=>store.markAllRead()),
    close() {
      if(closed) return closing;
      closed=true;
      for(const wake of waiters) wake();
      for(const client of clients) client.destroy();
      closing=new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
      store.db.close();
      return closing;
    },
  };
}
