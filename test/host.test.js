import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { mkdtemp, realpath, rm, lstat, writeFile, readFile, mkdir, symlink, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { startHost, RETENTION, DAY, DEFAULT_READ_DAYS } from '../host.mjs';
import { makeRequest, MAX_FRAME, socketPath } from '../wire.mjs';

async function temp(t) {
  const root=await realpath(tmpdir()), prefix=join(root,'dsh-inbox-');
  const dir=await mkdtemp(prefix);
  t.after(async()=>{
    assert.equal(dirname(dir),root); assert.ok(dir.startsWith(prefix));
    await rm(dir,{recursive:true,force:true});
  });
  return dir;
}
async function listen(t,dir,options) {
  const host=await startHost(dir,options); t.after(()=>host.close()); return host;
}
async function frame(dir,bytes) {
  const socket=createConnection(socketPath(dir));
  const chunks=[];
  socket.write(bytes);
  for await(const chunk of socket) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}
const send=(dir,fields)=>frame(dir,JSON.stringify(makeRequest(fields))+'\n');
const dbPath=dir=>join(dir,'notifications','inbox.sqlite');

test('commit is visible on a separate SQLite connection before UI or CLI confirmation; dedupe survives restart',async t=>{
  const dir=await temp(t), host=await listen(t,dir);
  const db=new DatabaseSync(dbPath(dir)); t.after(()=>db.close());
  for(const [path,mode] of [[dirname(socketPath(dir)),0o700],[socketPath(dir),0o600],[dbPath(dir),0o600]]) {
    assert.equal((await lstat(path)).mode & 0o777,mode);
  }
  const {revision}=await host.list();
  const watcher=host.list({since:revision}).then(snapshot=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM notices').get().n,1);
    return snapshot;
  });
  const msg={title:'夜间发布',body:'line 1\nline 2',dedupeKey:'release:1'};
  const [receipt,snapshot]=await Promise.all([send(dir,msg),watcher]);
  assert.deepEqual(receipt,{status:'created',id:1});
  assert.deepEqual(snapshot.latestUnread,snapshot.items[0]); assert.equal(snapshot.unreadCount,1);
  assert.equal(snapshot.latestUnread.title,msg.title); assert.equal(snapshot.latestUnread.url,null);
  assert.equal(snapshot.latestUnread.body,msg.body); assert.equal(snapshot.latestUnread.readAt,null);
  assert.ok(!Object.hasOwn(snapshot.latestUnread,'dedupeKey'));
  assert.deepEqual(await send(dir,msg),{status:'already_exists',id:1});
  assert.equal((await host.list()).revision,snapshot.revision);
  await host.close(); await assert.rejects(lstat(socketPath(dir)),{code:'ENOENT'});
  const restarted=await listen(t,dir);
  assert.deepEqual(await send(dir,msg),{status:'already_exists',id:1});
  const restored=await restarted.list({since:snapshot.revision});
  assert.equal(restored.latestUnread.id,1);
  assert.match(snapshot.inboxId,/^[0-9a-f-]{36}$/); assert.equal(restored.inboxId,snapshot.inboxId);
});

test('newest first, stable older cursor; single and bulk read synchronize other clients',async t=>{
  const dir=await temp(t), host=await listen(t,dir);
  for(let i=1;i<=52;i++) await send(dir,{title:String(i)});
  const first=await host.list(), older=await host.list({before:first.nextBefore});
  assert.equal(first.unreadCount,52); assert.equal(first.items.length,50);
  assert.equal(first.items[0].id,52); assert.deepEqual(older.items.map(x=>x.id),[2,1]); assert.equal(older.nextBefore,null);
  const a=host.list({since:first.revision}), b=host.list({since:first.revision});
  assert.deepEqual(host.markRead(52),{changed:1}); const after=await a; assert.deepEqual(after,await b);
  assert.equal(after.latestUnread.id,51); assert.equal(after.unreadCount,51); assert.ok(after.items[0].readAt);
  assert.deepEqual(host.markRead(52),{changed:0}); assert.equal((await host.list()).revision,after.revision);
  const changed=host.list({since:after.revision}); assert.deepEqual(host.markAllRead(),{changed:51});
  assert.equal((await changed).latestUnread,null); assert.equal((await host.list()).unreadCount,0);
  assert.deepEqual(host.markAllRead(),{changed:0}); assert.throws(()=>host.markRead('1'));
  for(const query of [{before:0},{before:'2'},{id:1},{since:42},{before:1,since:'x'},null]) await assert.rejects(host.list(query));
  await host.close(); const again=await listen(t,dir); assert.equal((await again.list()).unreadCount,0);
});

test('socket rejects other operations, invalid UTF-8 and oversized records; failed insert has no notification',async t=>{
  const dir=await temp(t), host=await listen(t,dir), before=await host.list();
  for(const bytes of ['{}\n','{"v":1,"op":"markAllRead"}\n','{"v":1,"op":"send","title":"x","profile":"other"}\n',
      '{"v":1,"op":"send","title":"x","url":"javascript:evil"}\n',Buffer.concat([Buffer.from('{"v":1,"op":"send","title":"'),Buffer.from([255]),Buffer.from('"}\n')]),Buffer.alloc(MAX_FRAME+1,32)]) {
    assert.deepEqual(await frame(dir,bytes),{status:'error',code:'invalid_input'});
  }
  const db=new DatabaseSync(dbPath(dir)); t.after(()=>db.close());
  db.exec("CREATE TRIGGER stop_write BEFORE INSERT ON notices BEGIN SELECT raise(ABORT,'fail'); END;");
  assert.deepEqual(await send(dir,{title:'not saved'}),{status:'error',code:'unavailable'});
  assert.deepEqual(await host.list(),before);
});

test('dispose aborts pending reads and partial frames, permits rebind; active and non-socket entries retained',async t=>{
  const dir=await temp(t), host=await listen(t,dir), path=socketPath(dir);
  await assert.rejects(startHost(dir),/already active/);
  const socket=createConnection(path); await once(socket,'connect'); socket.write('{');
  socket.on('error',err=>assert.equal(err.code,'ECONNRESET'));
  const closed=new Promise(resolve=>socket.once('close',resolve));
  const {revision}=await host.list(), ctrl=new AbortController();
  const canceled=host.list({since:revision},ctrl.signal); ctrl.abort(); await assert.rejects(canceled,{name:'AbortError'});
  const pending=assert.rejects(host.list({since:revision}),/closed/);
  await Promise.all([host.close(),closed,pending]);
  await host.close(); const again=await listen(t,dir); await again.close();
  await writeFile(path,'retain me'); await assert.rejects(startHost(dir),/Unsafe socket entry/);
  assert.equal(await readFile(path,'utf8'),'retain me');
});

test('reclaims crashed socket and isolates profiles',async t=>{
  const a=await temp(t), b=await temp(t);
  await mkdir(dirname(socketPath(a)),{mode:0o700});
  execFileSync(process.execPath,['-e',"require('node:net').createServer().listen(process.argv[1],()=>process.exit(0))",socketPath(a)]);
  assert.ok((await lstat(socketPath(a))).isSocket());
  const first=await listen(t,a), second=await listen(t,b);
  assert.notEqual((await first.list()).inboxId,(await second.list()).inboxId);
  await send(a,{title:'a',dedupeKey:'key'}); assert.equal((await second.list()).items.length,0);
  await send(b,{title:'b',dedupeKey:'key'}); assert.equal((await first.list()).latestUnread.title,'a');
});

test('actual Typert Remote markers, fail-closed principal checks on all methods, owner round trip and effect cleanup',async t=>{
  // Load the workspace plugin against the installed peers without installing anything in a profile.
  const here=createRequire(import.meta.url);
  const peers=['@deepseek-ai/dsh-typert-protocol','@deepseek-ai/schemastery','@deepseek-ai/dsh-credentials'];
  let manifest, peersDir={};
  try { for(const pkg of peers) peersDir[pkg]=dirname(here.resolve(pkg+'/package.json',{paths:[process.env.DSH_INSTALL_DIR ?? '.', '.']})); manifest=peersDir[peers[0]]; }
  catch { return t.skip('DSH Typert peers not installed'); }
  const dir=await temp(t), pkgDir=join(dir,'bundle');
  await mkdir(join(pkgDir,'node_modules','@deepseek-ai'),{recursive:true});
  for(const pkg of peers) await symlink(peersDir[pkg],join(pkgDir,'node_modules',pkg),'dir');
  for(const name of ['index.js','host.mjs','wire.mjs','package.json']) await copyFile(new URL('../'+name,import.meta.url),join(pkgDir,name));
  const {apply,Config}=await import(pathToFileURL(join(pkgDir,'index.js')));
  const {remoteMethods}=createRequire(join(pkgDir,'index.js'))(peers[0]);
  let service, stored={}; const disposers=[]; const records=new Map(), routes=[];
  const ctx={profileContext:{dir},reflect:{provide(name,value){assert.equal(name,'notifications');service=value;}},effect(fn){disposers.push(fn());},
    get(name){
      if(name==='configEditor') return {async edit(entry,fn){assert.equal(entry,'row');stored=fn(stored);}};
      if(name==='credentials') return {async readRecord(key){return records.get(String(key));},async modifyRecord(key,fn){const next=await fn(records.get(String(key)));if(next) records.set(String(key),next);},async deleteRecord(key){records.delete(String(key));}};
      if(name==='webServer') return {getOrigin:()=> 'http://127.0.0.1:7891', register(route){routes.push(route);return ()=>{};}};
    }, fiber:{entry:'row'}, on(){return ()=>{};}};
  const old=process.env.DSH_PROFILE_DIR; delete process.env.DSH_PROFILE_DIR;
  try {await apply(ctx,{phoneEnabled:true,readRetentionDays:3});} finally {if(old!==undefined) process.env.DSH_PROFILE_DIR=old;}
  t.after(async()=>{for(const d of disposers.reverse()) await d?.();});
  const methods=['list','markRead','markAllRead','clearRead','test','phoneConfig','savePhone'];
  assert.deepEqual(remoteMethods(service).map(x=>x.method),methods);
  await send(dir,{title:'secured'});
  for(const peer of [undefined,{principal:{kind:'guest'}}]) {
    ctx.invocation=peer && {peer};
    for(const [method,args] of [['list',[{}]],['markRead',[1]],['markAllRead',[]],['clearRead',[]],['test',[{level:'alarm'}]],['phoneConfig',[]],['savePhone',[{enabled:false}]],['savePhone',[{readDays:30}]]])
      await assert.rejects(service[method](...args),{code:'remote-access/denied'});
  }
  ctx.invocation={peer:{principal:{kind:'owner'}}};
  assert.equal((await service.list({})).unreadCount,1);
  // The applied retention row reaches the host; the schema defaults to seven days and bounds the range.
  assert.deepEqual((await service.list({})).retention,{readDays:3,maxItems:1000});
  assert.equal(Config({}).readRetentionDays,DEFAULT_READ_DAYS); assert.equal(RETENTION.readMs,7*DAY);
  for (const value of [0,366,2.5,'7',true]) assert.throws(()=>Config({readRetentionDays:value}),TypeError);
  assert.deepEqual(await service.markRead(1),{changed:1}); assert.deepEqual(await service.markAllRead(),{changed:0});
  // Phone settings: masked secrets only, validated writes, and the token-only ack route.
  assert.deepEqual(await service.phoneConfig(),{readDays:3,enabled:true,server:'https://ntfy.sh',timeZone:'Asia/Shanghai',quietStart:'',quietEnd:'',ackBase:'http://127.0.0.1:7891',configured:false,topicMasked:'',tokenSet:false,quiet:false});
  assert.deepEqual(await service.test({level:'alarm'}),{ok:false,error:'unconfigured',receipt:null});
  await assert.rejects(service.test('nope'),{name:'TypeError'});
  await assert.rejects(service.savePhone({bogus:1}),{code:'notifications/input-invalid'});
  await assert.rejects(service.savePhone({topic:'has spaces'}),{code:'notifications/input-invalid'});
  await assert.rejects(service.savePhone({quietStart:'25:00'}),{code:'notifications/input-invalid'});
  for (const readDays of [0,366,2.5,'7',null,true]) await assert.rejects(service.savePhone({readDays}),{code:'notifications/input-invalid'});
  const saved=await service.savePhone({enabled:true,topic:'dsh-abcdefgh1234',token:'tkn',quietStart:'23:00',quietEnd:'07:00'});
  assert.equal(saved.configured,true); assert.equal(saved.topicMasked,'dsh-…1234'); assert.equal(saved.tokenSet,true); assert.equal(saved.quiet,true);
  assert.deepEqual(records.get('dsh-plugin-notifications/phone'),{kind:'grant',payload:{topic:'dsh-abcdefgh1234',token:'tkn'}});
  assert.deepEqual(stored,{phoneEnabled:true,phoneQuietStart:'23:00',phoneQuietEnd:'07:00'});
  // Retention is an ordinary config field: validated, saved through the editor, and echoed by the view.
  assert.equal(Object.hasOwn(Config({}),'previewMinutes'),false);
  await assert.rejects(service.savePhone({previewMinutes:15}),{code:'notifications/input-invalid'});
  const kept=await service.savePhone({readDays:14});
  assert.equal(kept.readDays,14); assert.equal(stored.readRetentionDays,14); assert.deepEqual(Object.keys(stored).sort(),['phoneEnabled','phoneQuietEnd','phoneQuietStart','readRetentionDays']);
  assert.equal(routes.length,1); assert.equal(routes[0].kind,'prefix'); assert.equal(routes[0].path,'/notifications/ack'); assert.equal(routes[0].auth,'anonymous'); assert.equal(typeof routes[0].handler,'function');
  const answer = async (method) => { let body; const req={url:`/notifications/ack/${method==='POST'?'':'not-a-'}token`,method,resume(){}}, res={status:0,headers:{},writeHead(s,h){this.status=s;Object.assign(this.headers,h);},end(b){body=b;}}; await routes[0].handler(req,res); return {status:res.status,headers:res.headers,body}; };
  for (const method of ['GET','POST']) { const r=await answer(method); assert.equal(r.status,200); assert.equal(r.headers['cache-control'],'no-store'); assert.match(r.body,/通知未更改/); }
  assert.equal((await answer('HEAD')).body, undefined);
  await disposers[0](); await assert.rejects(lstat(socketPath(dir)),{code:'ENOENT'});
});

test('retention purges aged read notices and caps total, unread kept first; ids never reused; dedupe survives purge',async t=>{
  const dir=await temp(t); let clock=1_000_000;
  const retention={...RETENTION,readMs:1000,maxItems:3,maxTombstones:2,tombstoneMs:5000};
  const host=await listen(t,dir,{retention,now:()=>clock});
  for(let i=1;i<=3;i++) await send(dir,{title:String(i),dedupeKey:'k'+i});
  host.markRead(1); host.markRead(3); clock+=999; assert.deepEqual(host.purge(),{changed:0});
  clock+=1; const {revision}=await host.list(), woke=host.list({since:revision});
  assert.deepEqual(host.purge(),{changed:2}); const after=await woke;
  assert.deepEqual(after.items.map(x=>x.id),[2]); assert.equal(after.totalCount,1); assert.equal(after.unreadCount,1);
  assert.deepEqual(after.retention,{readDays:0,maxItems:3});
  assert.deepEqual(await send(dir,{title:'again',dedupeKey:'k3'}),{status:'already_exists',id:3});
  assert.deepEqual(await send(dir,{title:'4'}),{status:'created',id:4});
  for(let i=5;i<=7;i++) await send(dir,{title:String(i)});
  host.markRead(6); await send(dir,{title:'8'}); // cap: oldest read (6) goes first, then oldest unread (2)
  assert.deepEqual((await host.list()).items.map(x=>x.id),[8,7,5]);
  assert.deepEqual(await send(dir,{title:'again',dedupeKey:'k2'}),{status:'already_exists',id:2});
  clock+=5000; host.purge(); // tombstones expire after tombstoneMs
  assert.deepEqual(await send(dir,{title:'new life',dedupeKey:'k1'}),{status:'created',id:9});
});

test('clearRead removes only read notices and keeps paging cursors valid',async t=>{
  const dir=await temp(t), host=await listen(t,dir);
  for(let i=1;i<=4;i++) await send(dir,{title:String(i),dedupeKey:'c'+i});
  host.markRead(2); host.markRead(4);
  assert.deepEqual(host.clearRead(),{changed:2}); assert.deepEqual(host.clearRead(),{changed:0});
  const page=await host.list(); assert.deepEqual(page.items.map(x=>x.id),[3,1]); assert.equal(page.totalCount,2);
  assert.deepEqual((await host.list({before:4})).items.map(x=>x.id),[3,1]);
  assert.deepEqual(await send(dir,{title:'x',dedupeKey:'c4'}),{status:'already_exists',id:4});
  assert.deepEqual(await send(dir,{title:'5'}),{status:'created',id:5});
});

test('default retention keeps read notices for seven days',async t=>{
  const dir=await temp(t); let clock=1_000_000;
  const host=await listen(t,dir,{now:()=>clock});
  await send(dir,{title:'kept',dedupeKey:'k'});
  host.markRead(1); clock+=7*DAY-1; assert.deepEqual(host.purge(),{changed:0});
  assert.deepEqual((await host.list()).retention,{readDays:7,maxItems:1000});
  clock+=1; assert.deepEqual(host.purge(),{changed:1}); assert.equal((await host.list()).totalCount,0);
  assert.equal(DEFAULT_READ_DAYS,7); assert.equal(RETENTION.readMs,7*DAY);
});

test('unread-only pages skip read notices while counts and the banner candidate stay profile-wide',async t=>{
  const dir=await temp(t), host=await listen(t,dir);
  for(let i=1;i<=60;i++) await send(dir,{title:String(i)});
  for(const id of [60,59,40,3,1]) host.markRead(id);
  const expected=[...Array(60).keys()].map(i=>60-i).filter(id=>![60,59,40,3,1].includes(id)); // 55 unread, newest first
  const all=await host.list(), only=await host.list({unread:true});
  assert.equal(all.unreadOnly,false); assert.equal(all.items.length,50); assert.equal(all.items[0].id,60);
  assert.equal(only.unreadOnly,true); assert.deepEqual(only.items.map(x=>x.id),expected.slice(0,50)); assert.ok(only.items.every(x=>x.readAt==null));
  assert.equal(only.nextBefore,expected[49]); assert.equal(only.unreadCount,55); assert.equal(only.totalCount,60); assert.equal(only.latestUnread.id,expected[0]);
  const rest=await host.list({unread:true,before:only.nextBefore});
  assert.deepEqual(rest.items.map(x=>x.id),expected.slice(50)); assert.equal(rest.nextBefore,null);
  // The same cursor without the scope still pages through every notice, read or not; false is the default.
  assert.deepEqual((await host.list({before:only.nextBefore})).items.map(x=>x.id),[7,6,5,4,3,2,1]);
  assert.deepEqual(await host.list({unread:false}),await host.list());
  // The long poll honours the scope: reading the newest unread notice moves it out of the page.
  const {revision}=only, woke=host.list({since:revision,unread:true});
  assert.deepEqual(host.markRead(expected[0]),{changed:1}); const after=await woke;
  assert.equal(after.unreadOnly,true); assert.deepEqual(after.items.map(x=>x.id),expected.slice(1,51)); assert.equal(after.unreadCount,54); assert.equal(after.totalCount,60);
  for (const query of [{unread:1},{unread:'true'},{unread:null},{unread:true,before:0},{unread:false,since:42}]) await assert.rejects(host.list(query));
  host.markAllRead(); const empty=await host.list({unread:true});
  assert.deepEqual(empty.items,[]); assert.equal(empty.nextBefore,null); assert.equal(empty.unreadCount,0); assert.equal(empty.latestUnread,null); assert.equal(empty.totalCount,60);
});

test('v1 inbox migrates in place keeping rows, read state, identity and dedupe',async t=>{
  const dir=await temp(t); await mkdir(dirname(dbPath(dir)),{mode:0o700});
  const old=new DatabaseSync(dbPath(dir));
  old.exec(`CREATE TABLE notices(id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT,
    dedupe_key TEXT UNIQUE, created_at INTEGER NOT NULL, read_at INTEGER) STRICT; CREATE INDEX unread ON notices(id) WHERE read_at IS NULL;
    CREATE TABLE inbox_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), uuid TEXT NOT NULL) STRICT;
    INSERT INTO inbox_identity VALUES(1,'00000000-0000-4000-8000-000000000000');
    INSERT INTO notices VALUES(1,'a','',NULL,'m1',${Date.now()},NULL),(7,'b','',NULL,NULL,${Date.now()},${Date.now()});
    PRAGMA user_version=1;`); old.close();
  const host=await listen(t,dir), page=await host.list();
  assert.equal(page.inboxId,'00000000-0000-4000-8000-000000000000'); assert.deepEqual(page.items.map(x=>[x.id,!!x.readAt]),[[7,true],[1,false]]);
  assert.deepEqual(await send(dir,{title:'x',dedupeKey:'m1'}),{status:'already_exists',id:1});
  host.clearRead(); const fresh=await send(dir,{title:'n'}); assert.equal(fresh.status,'created'); assert.ok(fresh.id>7);
  const db=new DatabaseSync(dbPath(dir)); t.after(()=>db.close()); assert.equal(db.prepare('PRAGMA user_version').get().user_version,5);
  assert.deepEqual({...db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='deliveries'`).get()},{name:'deliveries'});
  assert.equal(db.prepare('SELECT level FROM notices WHERE id=1').get().level,'info');
});


test('a scheduled inbox-only notice wakes existing readers at preview and due, without a write',async t=>{
  const dir=await temp(t); let clock=1_000_000;
  t.mock.timers.enable({apis:['setTimeout']});
  const host=await listen(t,dir,{now:()=>clock});
  const due=clock+15*60000+1000;
  const {id}=await send(dir,{title:'later',at:new Date(due).toISOString()});
  let page=await host.list(); assert.equal(page.totalCount,0); assert.deepEqual(page.items,[]);
  assert.equal(page.latestUnread,null); assert.deepEqual(host.markRead(id),{changed:0});
  const next=host.list({since:page.revision,unread:true});
  // Jump the test wall clock to the first boundary; tick only its scheduled callback.
  clock+=1000; t.mock.timers.tick(1000);
  const preview=await next; assert.notEqual(preview.revision,page.revision);
  assert.deepEqual(preview.items.map(x=>[x.id,x.preview,x.scheduledAt]),[[id,true,due]]);
  assert.deepEqual([preview.unreadCount,preview.readCount,preview.totalCount,preview.latestUnread],[0,0,1,null]);
  assert.deepEqual(host.markRead(id),{changed:0}); assert.deepEqual(host.markAllRead(),{changed:0});
  await send(dir,{title:'newer id'}); page=await host.list(); assert.equal(page.latestUnread.id,id+1);
  // Subscribe less than a poll timeout before due, leaving the due timer armed.
  clock=due-10000; t.mock.timers.tick(15*60000-10000);
  const ringing=host.list({since:page.revision}); clock=due; t.mock.timers.tick(10000);
  page=await ringing; assert.equal(page.latestUnread.id,id); assert.equal(page.latestUnread.preview,false); assert.equal(page.unreadCount,2);
  assert.deepEqual(host.markRead(id),{changed:1});
});

test('restart and zero preview keep the original schedule without a phone channel',async t=>{
  const dir=await temp(t); let clock=1_000_000; const due=clock+600000;
  const first=await listen(t,dir,{now:()=>clock});
  const msg={title:'unconfigured alarm',at:new Date(due).toISOString(),level:'alarm',dedupeKey:'once',previewMinutes:0};
  await send(dir,msg); assert.deepEqual((await first.list()).items,[]); await first.close();
  const next=await listen(t,dir,{now:()=>clock}); clock=due-1;
  assert.deepEqual(await send(dir,{...msg,previewMinutes:20}),{status:'already_exists',id:1}); assert.deepEqual((await next.list()).items,[]);
  clock++; const page=await next.list(); assert.equal(page.latestUnread.preview,false); assert.equal(page.items[0].scheduledAt,due);
  assert.equal(page.latestUnread.phone.error,'unconfigured');
});

test('v3 migration recovers stored phone schedules and preserves existing reads and identity',async t=>{
  const dir=await temp(t), t0=1_000_000, due=t0+60*60000;
  const host=await listen(t,dir,{now:()=>t0}); const {inboxId}=await host.list();
  await send(dir,{title:'old reminder',level:'alarm',dedupeKey:'old'});
  await send(dir,{title:'ordinary'}); host.markRead(2);
  await send(dir,{title:'already acknowledged',level:'alarm'}); host.markRead(3); await host.close();
  const old=new DatabaseSync(dbPath(dir));
  old.exec(`ALTER TABLE notices DROP COLUMN preview_minutes; DROP INDEX notice_schedule; ALTER TABLE notices DROP COLUMN scheduled_at;
    UPDATE deliveries SET scheduled_for=${due}; PRAGMA user_version=3;`); old.close();
  let clock=t0; const migrated=await listen(t,dir,{now:()=>clock});
  let page=await migrated.list(); assert.equal(page.inboxId,inboxId); assert.equal(page.readCount,1);
  assert.deepEqual(page.items.map(x=>[x.title,x.readAt]),[['ordinary',t0]]);
  assert.deepEqual(await send(dir,{title:'no duplicate',dedupeKey:'old'}),{id:1,status:'already_exists'});
  clock=due-15*60000-1; assert.equal((await migrated.list()).totalCount,1);
  clock++; page=await migrated.list(); assert.equal(page.totalCount,3);
  assert.deepEqual(page.items.filter(x=>x.readAt!=null).map(x=>[x.id,x.preview]),[[3,false],[2,false]]);
  clock=due; page=await migrated.list(); assert.deepEqual([page.latestUnread.id,page.latestUnread.scheduledAt],[1,due]);
});

test('a long-planned reminder leads the preview page even with over 50 newer IDs',async t=>{
  const dir=await temp(t); let clock=1_000_000; const due=clock+60*60000;
  const host=await listen(t,dir,{now:()=>clock});
  await send(dir,{title:'long-planned',at:new Date(due).toISOString()});
  clock++; for(let i=0;i<55;i++) await send(dir,{title:String(i)});
  clock=due-60000; const first=await host.list({unread:true});
  assert.deepEqual([first.items[0].id,first.items[0].preview],[1,true]);
  assert.equal(first.items.length,50); assert.equal(new Set(first.items.map(x=>x.id)).size,50);
  host.markRead(first.items.at(-1).id); host.clearRead();
  assert.deepEqual((await host.list({unread:true,before:first.nextBefore})).items.map(x=>x.id),[7,6,5,4,3,2]);
  clock=due; const page=await host.list(); assert.equal(page.items[0].id,1); assert.equal(page.latestUnread.id,1);
});

test('v4 migration gives scheduled inbox-only notices exactly fifteen minutes of preview',async t=>{
  const dir=await temp(t); let clock=1_000_000; const due=clock+20*60000;
  const first=await listen(t,dir,{now:()=>clock});
  await send(dir,{title:'legacy',at:new Date(due).toISOString()}); await first.close();
  const old=new DatabaseSync(dbPath(dir));
  old.exec('ALTER TABLE notices DROP COLUMN preview_minutes; PRAGMA user_version=4;'); old.close();
  const host=await listen(t,dir,{now:()=>clock});
  clock=due-15*60000-1; assert.deepEqual((await host.list()).items,[]);
  clock++; const page=await host.list(); assert.deepEqual(page.items.map(x=>[x.title,x.preview]),[['legacy',true]]);
  assert.equal(page.unreadCount,0); assert.equal(page.latestUnread,null);
});

test('the next boundary can belong to a later notice with a longer preview',async t=>{
  const dir=await temp(t); let clock=1_000_000;
  t.mock.timers.enable({apis:['setTimeout']});
  const host=await listen(t,dir,{now:()=>clock});
  const short=await send(dir,{title:'sooner, no preview',at:new Date(clock+2000).toISOString(),previewMinutes:0});
  const long=await send(dir,{title:'later, long preview',at:new Date(clock+10080*60000+1000).toISOString(),previewMinutes:10080});
  let page=await host.list(); assert.deepEqual(page.items,[]);
  const advance=async()=>{const waiting=host.list({since:page.revision}); clock+=1000; t.mock.timers.tick(1000); return waiting;};
  page=await advance(); assert.deepEqual(page.items.map(x=>[x.id,x.preview]),[[long.id,true]]);
  assert.equal(page.unreadCount,0); assert.equal(page.latestUnread,null);
  page=await advance(); assert.deepEqual(page.items.map(x=>[x.id,x.preview]),[[long.id,true],[short.id,false]]);
  assert.equal(page.unreadCount,1); assert.equal(page.latestUnread.id,short.id);
});
