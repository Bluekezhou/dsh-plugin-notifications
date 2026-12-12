import {createServer, createConnection} from 'node:net';
import {once} from 'node:events';
import {dirname, join} from 'node:path';
import {chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes, randomUUID} from 'node:crypto';
import {LEVELS, MAX_FRAME, parseRequest, socketPath} from './wire.mjs';

const cols='id,title,body,url,created_at AS createdAt,read_at AS readAt,level,scheduled_at AS scheduledAt';
const checkId = id => {if (!Number.isSafeInteger(id) || id<1) throw new TypeError('Invalid notification id');};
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

export const DAY=86400000;
// Days a notice stays after being read. The plugin config may override it (1-365).
export const DEFAULT_READ_DAYS=7;
export const DEFAULT_PREVIEW_MINUTES=15;
// Read notices are purged after readMs; the inbox never holds more than maxItems
// (oldest read first, then oldest unread). Purged dedupe keys stay as tombstones
// so a retried send is still answered `already_exists` instead of re-alerting.
export const RETENTION=Object.freeze({readMs:DEFAULT_READ_DAYS*DAY,maxItems:1000,tombstoneMs:180*DAY,maxTombstones:10000,intervalMs:3600000});
const SCHEMA=`CREATE TABLE notices(
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
      dedupe_key TEXT UNIQUE, created_at INTEGER NOT NULL, read_at INTEGER
    ) STRICT;`;
const INDEXES=`CREATE INDEX IF NOT EXISTS unread ON notices(id) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS read_age ON notices(read_at) WHERE read_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS dedupe_tombstones(dedupe_key TEXT PRIMARY KEY, id INTEGER NOT NULL, purged_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS tombstone_age ON dedupe_tombstones(purged_at);`;
// v3: the level travels with the notice; one delivery row per (notice, channel).
// States: pending (due now or retrying), scheduled (handed to the push server),
// sent (delivered; next_at set while repeating), failed (permanent), skipped (policy).
const V3=`ALTER TABLE notices ADD COLUMN level TEXT NOT NULL DEFAULT 'info';
  CREATE TABLE deliveries(
    notice_id INTEGER NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER, scheduled_for INTEGER, repeat_left INTEGER NOT NULL DEFAULT 0, repeat_interval_ms INTEGER,
    error TEXT, receipt TEXT, ack_token TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(notice_id, channel)) STRICT;
  CREATE INDEX delivery_due ON deliveries(next_at);
  PRAGMA user_version=3;`;
export const CHANNEL='phone';
const BACKOFF=[5000,15000,60000,300000,900000];
const ACK_TOKEN=/^[A-Za-z0-9_-]{22,64}$/;

function migrate(db) {
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if (version>5) throw Error('Unsupported database version');
  if (version===0) db.exec(SCHEMA);
  // v1 ids lacked AUTOINCREMENT: deleting the newest row would let SQLite reuse
  // its id, breaking client cursors and banner high-water marks. Rebuild once.
  if (version===1) db.exec(`DROP INDEX IF EXISTS unread; ALTER TABLE notices RENAME TO notices_v1; ${SCHEMA}
    INSERT INTO notices(id,title,body,url,dedupe_key,created_at,read_at) SELECT id,title,body,url,dedupe_key,created_at,read_at FROM notices_v1;
    DROP TABLE notices_v1;`);
  db.exec(`${INDEXES} CREATE TABLE IF NOT EXISTS inbox_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL) STRICT;`);
  if (version<3) db.exec(V3);
  // Older stores only recorded the schedule on configured phone deliveries.
  if (version<4) db.exec(`ALTER TABLE notices ADD COLUMN scheduled_at INTEGER;
    UPDATE notices SET scheduled_at=d.scheduled_for FROM deliveries d
      WHERE d.notice_id=notices.id AND d.channel='phone' AND d.scheduled_for IS NOT NULL;
    CREATE INDEX notice_schedule ON notices(scheduled_at) WHERE scheduled_at IS NOT NULL;
    PRAGMA user_version=4;`);
  if (version<5) db.exec(`ALTER TABLE notices ADD COLUMN preview_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_PREVIEW_MINUTES} CHECK(preview_minutes BETWEEN 0 AND 10080);
    PRAGMA user_version=5;`);
}

// Quiet hours demote `notify` to the inbox only; `alarm` always rings. The window
// is wall-clock HH:mm in one IANA zone and may cross midnight.
export function makePolicy({timeZone='Asia/Shanghai', quietStart='', quietEnd=''}={}) {
  const hm=/^([01]\d|2[0-3]):([0-5]\d)$/, a=hm.exec(quietStart??''), b=hm.exec(quietEnd??'');
  let formatter=null;
  try {formatter=new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});} catch {}
  const localMinutes = date => {
    if (!formatter) return null;
    const parts=formatter.formatToParts(date); let h=null,m=null;
    for (const p of parts) {if (p.type==='hour') h=Number(p.value); else if (p.type==='minute') m=Number(p.value);}
    return h==null||m==null ? null : h*60+m;
  };
  if (!a || !b || !formatter) return {timeZone,quiet:false,start:null,end:null,localMinutes,demote:level=>level,inQuiet:()=>false};
  const start=Number(a[1])*60+Number(a[2]), end=Number(b[1])*60+Number(b[2]);
  function inQuiet(date) {
    if (start===end) return false;
    const m=localMinutes(date); if (m==null) return false;
    return start<end ? m>=start && m<end : m>=start || m<end;
  }
  return {timeZone,quiet:true,start,end,localMinutes,inQuiet,demote:(level,date)=>level==='notify' && inQuiet(date) ? 'info' : level};
}

function openStore(file,{retention=RETENTION,now=Date.now,channels=[],policy=makePolicy(),ackBase=null}={}) {
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    db.exec('BEGIN IMMEDIATE');
    try {
      migrate(db);
      db.prepare('INSERT INTO inbox_identity(singleton,uuid) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING').run(randomUUID());
      db.exec('COMMIT');
    } catch (err) {db.exec('ROLLBACK'); throw err;}
    const inboxId=db.prepare('SELECT uuid FROM inbox_identity WHERE singleton=1').get().uuid;
    // Earlier builds left a cancelled first delivery as `pending` without a due time; it will never post.
    db.exec("UPDATE deliveries SET status='failed', error='read', updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE status='pending' AND next_at IS NULL");
    const insert=db.prepare('INSERT INTO notices(title,body,url,dedupe_key,created_at,level,scheduled_at,preview_minutes) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING');
    const previous=db.prepare('SELECT id FROM notices WHERE dedupe_key=?'), tombstone=db.prepare('SELECT id FROM dedupe_tombstones WHERE dedupe_key=?');
    const previewAt='(scheduled_at-preview_minutes*60000)';
    const visible=`(scheduled_at IS NULL OR ${previewAt}<=?)`;
    const dueNow='(scheduled_at IS NULL OR scheduled_at<=?)';
    const effective='max(created_at,coalesce(scheduled_at,created_at))';
    // Keep numeric ID cursors (including the banner's direct jump) backwards compatible.
    // A time-ordered page uses a self-contained key, even if its last row is later purged.
    const hasSchedule=db.prepare(`SELECT 1 FROM notices WHERE ${previewAt}<=? LIMIT 1`);
    const pages=[false,true].map(unread=>{
      const base=`SELECT ${cols} FROM notices WHERE ${visible} ${unread?'AND read_at IS NULL':''}`;
      return {byId:db.prepare(`${base} AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT 51`),
        byTime:db.prepare(`${base} AND (? IS NULL OR (${effective},id)<(?,?)) ORDER BY ${effective} DESC,id DESC LIMIT 51`)};
    });
    const counts=db.prepare(`SELECT count(*) AS totalCount, count(read_at) AS readCount,
      count(*) FILTER (WHERE read_at IS NULL AND ${dueNow}) AS unreadCount FROM notices WHERE ${visible}`);
    const newest=db.prepare(`SELECT ${cols} FROM notices WHERE read_at IS NULL AND ${dueNow}
      ORDER BY ${effective} DESC,id DESC LIMIT 1`);
    const nextAt=db.prepare(`SELECT min(CASE WHEN ${previewAt}>? THEN ${previewAt} ELSE scheduled_at END) AS at FROM notices WHERE scheduled_at>?`);
    const mark=db.prepare(`UPDATE notices SET read_at=? WHERE id=? AND read_at IS NULL AND ${dueNow}`),markAll=db.prepare(`UPDATE notices SET read_at=? WHERE read_at IS NULL AND ${dueNow}`);
    const planDelivery=db.prepare(`INSERT INTO deliveries(notice_id,channel,status,attempts,next_at,scheduled_for,repeat_left,repeat_interval_ms,error,receipt,ack_token,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    const cancelRepeats=db.prepare(`UPDATE deliveries SET next_at=NULL, repeat_left=0, updated_at=? WHERE status IN ('sent','scheduled') AND repeat_left>0 AND notice_id IN (SELECT id FROM notices WHERE read_at IS NOT NULL) AND (? IS NULL OR notice_id=?)`);
    const due=db.prepare(`SELECT d.notice_id AS id, d.channel, d.status, d.attempts, d.scheduled_for, d.repeat_left, d.repeat_interval_ms, d.ack_token, d.receipt,
        n.title, n.body, n.url, n.level, n.read_at AS readAt FROM deliveries d JOIN notices n ON n.id=d.notice_id WHERE d.next_at IS NOT NULL AND d.next_at<=? ORDER BY d.next_at LIMIT 1`);
    const stillUnread=db.prepare('SELECT 1 FROM notices WHERE id=? AND read_at IS NULL');
    const byToken=db.prepare(`SELECT notice_id FROM deliveries WHERE channel='${CHANNEL}' AND ack_token=?`);
    const phoneQueries=new Map();
    const phoneOf = ids => {
      if (!ids.length) return [];
      let q=phoneQueries.get(ids.length);
      if (!q) {q=db.prepare(`SELECT notice_id, status, error FROM deliveries WHERE channel='${CHANNEL}' AND notice_id IN (${ids.map(()=>'?').join(',')})`); phoneQueries.set(ids.length,q);}
      return q.all(...ids);
    };
    const decorate = (items,t) => {
      if (!items.length) return items;
      const rows=new Map(phoneOf(items.map(x=>x.id)).map(r=>[r.notice_id,r]));
      return items.map(({level,...n})=>({...n,preview:n.readAt==null && n.scheduledAt!=null && n.scheduledAt>t,level:LEVELS.includes(level)?level:'info',phone:rows.has(n.id)?{status:rows.get(n.id).status,error:rows.get(n.id).error}:null}));
    };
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
    const orphanDrop=db.prepare('DELETE FROM deliveries WHERE notice_id NOT IN (SELECT id FROM notices)');
    function remove(steps) {
      const at=now(); let changed=0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [kind,arg] of steps) {
          const param=typeof arg==='function'?arg(at):arg, q=purgeBy[kind];
          if (param===undefined) {q.keep.run(at); changed+=Number(q.drop.run().changes);}
          else {q.keep.run(at,param); changed+=Number(q.drop.run(param).changes);}
        }
        orphanDrop.run(); tombAged.run(at-retention.tombstoneMs); tombOverflow.run(retention.maxTombstones);
        db.exec('COMMIT');
      } catch (err) {db.exec('ROLLBACK'); throw err;}
      return {changed};
    }
    // Phone routing decided at commit time: unconfigured and demoted sends are
    // recorded, not dropped, so the inbox can show why nothing rang.
    function plan(id,{level,at,repeat}) {
      if (level==='info') return;
      const t=now(), channel=channels.find(c=>c.type==='ntfy');
      if (!channel) return planDelivery.run(id,CHANNEL,'failed',0,null,null,0,null,'unconfigured',null,null,t);
      if (policy.demote(level,new Date(t))!==level) return planDelivery.run(id,CHANNEL,'skipped',0,null,null,0,null,'quiet_hours',null,null,t);
      const count=repeat?Number(repeat.split('x')[1]):0, interval=repeat?Number(repeat.split('x')[0])*1000:null;
      planDelivery.run(id,CHANNEL,'pending',0,t, at?Date.parse(at):null, count, interval, null, null, ackBase?randomBytes(16).toString('base64url'):null, t);
    }
    return {db,send({title,body='',url=null,dedupeKey=null,level='info',at=null,repeat=null,previewMinutes=DEFAULT_PREVIEW_MINUTES}) {
      // SQLite autocommit + FULL sync: run() finishes committing before ACK.
      if (dedupeKey!=null) {const gone=tombstone.get(dedupeKey); if (gone) return {status:'already_exists',id:gone.id};}
      const result=insert.run(title,body,url,dedupeKey,now(),level,at?Date.parse(at):null,previewMinutes);
      if (!result.changes) return {status:'already_exists',id:previous.get(dedupeKey).id};
      const id=Number(result.lastInsertRowid); plan(id,{level,at,repeat});
      return {status:'created',id};
    },list(before,unread=false) {

      // Only the page is filtered; the counts and the banner candidate stay profile-wide.
      const t=now(), cursor=before??null, q=pages[Number(unread)];
      const byTime=typeof cursor==='string' || (cursor==null && !!hasSchedule.get(t));
      const [stamp,id]=typeof cursor==='string'?cursor.split(':').map(Number):[null,null];
      const rows=byTime?q.byTime.all(t,stamp,stamp,id):q.byId.all(t,cursor,cursor);
      const items=decorate(rows.slice(0,50),t), latest=newest.get(t), last=items.at(-1);
      const nextBefore=rows.length<=50?null:byTime?`${Math.max(last.createdAt,last.scheduledAt??last.createdAt)}:${last.id}`:last.id;
      return {inboxId,items,unreadOnly:unread,nextBefore,...counts.get(t,t),
        retention:{readDays:Math.round(retention.readMs/DAY),maxItems:retention.maxItems},latestUnread:latest?decorate([latest],t)[0]:null};
    },nextBoundary(t){
      return nextAt.get(t,t).at;
    },markRead(id){checkId(id);const t=now(),changed=mark.run(t,id,t).changes; if (changed) cancelRepeats.run(t,id,id); return {changed};},
    markAllRead(){const t=now(),changed=markAll.run(t,t).changes; if (changed) cancelRepeats.run(t,null,null); return {changed};},
    // An early phone ack must not stop a scheduled alarm or spend its repeat budget.
    ack(token){if (typeof token!=='string' || !ACK_TOKEN.test(token)) return {changed:0}; const row=byToken.get(token); return row?this.markRead(row.notice_id):{changed:0};},
    due(t){return due.get(t);},
    deferDelivery(row){db.prepare('UPDATE deliveries SET next_at=? WHERE notice_id=? AND channel=?').run(row.scheduled_for,row.id,row.channel);},
    nextDelivery(){return db.prepare('SELECT min(next_at) AS m FROM deliveries').get().m;},
    deliveryDone(row,outcome,t) {
      // Acknowledgement during HTTP cannot recall the POST, but its completion
      // must never re-arm a cancelled retry or repeat (including after restart).
      if (!stillUnread.get(row.id)) {
        if (outcome.status==='pending') outcome={status:'failed',error:'read',repeatLeft:0};
        else outcome={...outcome,nextAt:null,repeatLeft:0};
      }
      const done=db.prepare(`UPDATE deliveries SET status=?, attempts=attempts+1, next_at=?, repeat_left=?, error=?, receipt=?, updated_at=? WHERE notice_id=? AND channel=?`);
      // Cancelled repeats were delivered once and stay `sent`; a first delivery cancelled because the
      // owner read the notice first never rang, so it is reported rather than left waiting forever.
      if (outcome.cancel) return db.prepare(`UPDATE deliveries SET status=CASE WHEN status='pending' THEN 'failed' ELSE status END, error=CASE WHEN status='pending' THEN 'read' ELSE error END, next_at=NULL, repeat_left=0, updated_at=? WHERE notice_id=? AND channel=?`).run(t,row.id,row.channel);
      if (outcome.status==='pending') return done.run('pending',t+BACKOFF[Math.min(row.attempts,BACKOFF.length-1)],row.repeat_left,outcome.error,row.receipt,t,row.id,row.channel);
      return done.run(outcome.status, outcome.nextAt??null, outcome.repeatLeft??row.repeat_left, outcome.error??null, outcome.receipt??row.receipt, t, row.id, row.channel);
    },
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

// One ntfy publish as JSON to the server root: titles and button labels may be
// any Unicode, which plain HTTP headers cannot carry. `priority` 5 is urgent,
// `delay` hands the schedule to the server so the phone rings even while this
// host is down, and `actions` gives the "acknowledged" button. Delivery never
// touches the socket receipt.
export async function postNtfy(channel,row,{fetcher=globalThis.fetch,now=Date.now,policy=makePolicy(),signal}={}) {
  const t=now();
  // markRead refuses early acknowledgements of future scheduled notices.
  if (row.readAt!=null) return {cancel:true};
  const scheduled=row.status==='pending' && row.scheduled_for!=null && row.scheduled_for>t;
  const payload={topic:channel.topic,message:row.body||row.title,priority:row.level==='alarm'?5:3,tags:[row.level==='alarm'?'alarm_clock':'bell']};
  if (row.body) payload.title=row.title;
  // Only an explicit --url is opened on tap; otherwise the notification opens the app (which also stops an alarm).
  if (row.url) payload.click=row.url;
  // ntfy's http action POSTs unless told otherwise; the ack route is a plain GET link.
  if (row.ack_token && channel.ackBase) payload.actions=[{action:'http',label:'知道了',url:`${channel.ackBase}/notifications/ack/${row.ack_token}`,method:'GET',clear:true}];
  if (scheduled) {payload.delay=new Date(row.scheduled_for).toISOString(); payload.timezone=policy.timeZone;}
  const headers={'Content-Type':'application/json'};
  if (channel.token) headers.Authorization=`Bearer ${channel.token}`;
  const timeout=AbortSignal.timeout(15000), combined=signal?AbortSignal.any([timeout,signal]):timeout;
  const res=await fetcher(`${channel.server}/`,{method:'POST',headers,body:JSON.stringify(payload),signal:combined});
  const text=await res.text().catch(()=>''); let receipt=null;
  try {receipt=JSON.parse(text).id??null;} catch {}
  if (res.ok) {
    // `repeat` counts re-posts, not the first ring: a scheduled handoff has not rung yet
    // (the server's own delivery at `at` is the first ring), and only a re-post spends the budget.
    const repost=row.status!=='pending'||row.receipt!=null, repeatLeft=scheduled||!repost?row.repeat_left:Math.max(0,row.repeat_left-1);
    return {status:scheduled?'scheduled':'sent',receipt,nextAt:repeatLeft>0?(scheduled?row.scheduled_for:t+row.repeat_interval_ms):null,repeatLeft};
  }
  const error=`HTTP ${res.status}: ${text.slice(0,200)}`;
  return {status:res.status===429||res.status===408||res.status>=500?'pending':'failed',error};
}

export async function startHost(profileDir,options={}) {
  const path=socketPath(profileDir), policy=options.policy??makePolicy();
  const channels=options.channels??[], ackBase=options.ackBase??channels.find(c=>c.type==='ntfy')?.ackBase??null;
  const fetcher=options.fetch??globalThis.fetch, now=options.now??Date.now;
  const store=openStore(prepareFiles(profileDir,dirname(path)),{...options,channels,policy,ackBase});
  const intervalMs=(options.retention??RETENTION).intervalMs;
  const clients=new Set(), waiters=new Set();
  let closed=false, closing, revision=randomUUID(), timer=null, pumping=false, again=false;
  const life=new AbortController();
  const checkOpen=()=>{if (closed) throw Error('Notification service is closed');};
  function committed() {
    revision=randomUUID();
    for(const wake of waiters) wake();
  }
  // Inbox visibility is independent of the phone pump (which may be awaiting HTTP).
  let boundary=null, boundaryTimer=null;
  function armBoundary() {
    clearTimeout(boundaryTimer);
    const t=now(); boundary=store.nextBoundary(t);
    if (boundary!=null) {
      boundaryTimer=setTimeout(()=>{if (closed) return; if (now()>=boundary) committed(); armBoundary();},Math.min(boundary-t,2147480000));
      boundaryTimer.unref();
    }
  }
  // Compare and subscribe in the same JS turn: a write cannot slip between them.
  async function list(query={}, signal) {
    checkOpen();
    if (!query || typeof query!=='object' || Array.isArray(query) ||
        Object.keys(query).some(k=>k!=='before' && k!=='since' && k!=='unread')) throw TypeError('Invalid notification query');
    const {before,since,unread}=query;
    if (typeof before==='string') {
      if (!/^-?\d{1,16}:[1-9]\d{0,15}$/.test(before) || !before.split(':').map(Number).every(Number.isSafeInteger)) throw TypeError('Invalid notification cursor');
    } else if(before!==undefined) checkId(before);
    if(since!==undefined && (typeof since!=='string' || since.length>128 || before!==undefined)) throw TypeError('Invalid notification revision');
    if(unread!==undefined && typeof unread!=='boolean') throw TypeError('Invalid notification filter');
    signal?.throwIfAborted();
    if (boundary!=null && now()>=boundary) {committed(); armBoundary();}
    if(since===revision) {
      if(waiters.size>=64) throw Error('Too many active notification readers');
      await new Promise(resolve=>{
        const wake=()=>{clearTimeout(timer2); waiters.delete(wake); signal?.removeEventListener('abort',wake); resolve();};
        const timer2=setTimeout(wake,25000); timer2.unref();
        waiters.add(wake); signal?.addEventListener('abort',wake,{once:true});
      });
    }
    signal?.throwIfAborted(); checkOpen();
    return {...store.list(before,unread===true),revision};
  }
  function mutate(fn) {
    checkOpen();
    const result=fn(); // FULL synchronous autocommit completed.
    if(result.changed || result.status==='created') {committed(); armBoundary();}
    return result;
  }
  // Deliveries run off the receipt path: the pump drains due rows one at a time,
  // persists each outcome, then sleeps until the earliest next_at.
  function schedule() {
    clearTimeout(timer); timer=null;
    if (closed) return;
    const next=store.nextDelivery();
    if (next==null) return;
    timer=setTimeout(kick, Math.max(200, Math.min(next-now(), 2147480000))); timer.unref();
  }
  function kick() {
    if (closed) return;
    if (pumping) {again=true; return;}
    pumping=true;
    void (async()=>{
      try {
        let touched=false;
        // Never carry a snapshot of later rows across an awaited network request.
        for (let i=0; i<50 && !closed; i++) {
          const row=store.due(now());
          if (!row) break;
          // ntfy rejects very short delays. Hold these locally instead of ringing early.
          const t=now();
          if (row.status==='pending' && row.scheduled_for>t && row.scheduled_for<=t+15000) {store.deferDelivery(row); continue;}
          const channel=channels.find(c=>c.name===row.channel);
          const outcome=channel ? await postNtfy(channel,row,{fetcher,now,policy,signal:life.signal}).catch(err=>({status:'pending',error:err.message})) : {status:'failed',error:'unconfigured'};
          if (closed) break;
          store.deliveryDone(row,outcome,now()); touched=true;
        }
        if (touched) committed();
      } catch { /* the next kick or send retries */ }
      finally { pumping=false; if (again) {again=false; kick();} else schedule(); }
    })();
  }
  async function test(level='notify', signal) {
    checkOpen(); if (!LEVELS.includes(level) || level==='info') throw TypeError('Invalid notification level');
    const channel=channels.find(c=>c.type==='ntfy');
    if (!channel) return {ok:false,error:'unconfigured',receipt:null};
    const stamp=new Intl.DateTimeFormat('zh-CN',{timeZone:policy.timeZone,dateStyle:'short',timeStyle:'medium',hour12:false}).format(new Date(now()));
    const row={id:null,channel:CHANNEL,status:'pending',attempts:0,scheduled_for:null,repeat_left:0,repeat_interval_ms:null,ack_token:null,receipt:null,
      title:'DSH 手机推送测试',body:`这是一条 ${level==='alarm'?'闹钟（alarm）':'通知（notify）'}级别的测试推送，${stamp} 发出。`,url:null,level,readAt:null};
    try {
      const outcome=await postNtfy(channel,row,{fetcher,now,policy,signal:signal?AbortSignal.any([life.signal,signal]):life.signal});
      return {ok:outcome.status==='sent'||outcome.status==='scheduled',error:outcome.error??null,receipt:outcome.receipt??null};
    } catch (err) {return {ok:false,error:err.message,receipt:null};}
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
      let result;
      try {result=mutate(()=>store.send(request));} catch {return reply({status:'error',code:'unavailable'});}
      reply(result);
      if (result.status==='created') kick(); // the phone leg never delays the receipt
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
  tidy(); armBoundary(); kick();
  const sweeper=setInterval(tidy,intervalMs); sweeper.unref();
  return {
    list,
    markRead: id=>mutate(()=>store.markRead(id)),
    markAllRead: ()=>mutate(()=>store.markAllRead()),
    ack: token=>mutate(()=>store.ack(token)),
    clearRead: ()=>mutate(()=>store.clearRead()),
    purge: ()=>mutate(()=>store.purge()),
    test,
    updateChannels(list) {channels.splice(0,channels.length,...list); kick();},
    close() {
      if (closed) return closing;
      closed=true; life.abort(); clearInterval(sweeper); clearTimeout(timer); clearTimeout(boundaryTimer);
      for(const wake of waiters) wake();
      for(const client of clients) client.destroy();
      closing=new Promise((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
      store.db.close();
      return closing;
    },
  };
}
