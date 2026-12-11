import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../client.js',import.meta.url),'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
function fakeIDB() {
  const data=new Map(); let serial=Promise.resolve();
  return {open() { const req={result:{close(){},transaction(){ const tx={objectStore(){return { get(k){ const r={}; serial=serial.then(()=>{r.result=data.get(k);r.onsuccess();tx.oncomplete();}); return r; },put(v,k){data.set(k,v);} }; }};return tx;}}};queueMicrotask(()=>req.onsuccess());return req;}};
}
const KEY='dsh-notifications/unread-only';
const memoryStorage=(init={})=>{const m=new Map(Object.entries(init));return {getItem:k=>m.get(k)??null,setItem:(k,v)=>{m.set(k,String(v));},removeItem:k=>{m.delete(k);}};};
const allScope=()=>memoryStorage({[KEY]:'0'}); // a profile whose user already picked "all"
function fixture(t, indexedDB=fakeIDB(), storage=null) {
  const calls=[], slots={}, effects=[], timers=new Map(), doc=new EventTarget(), win=new EventTarget();
  let factory;
  Object.assign(win,{ indexedDB, ...(storage && {localStorage:storage}), document:doc, __ModuleLoader__:{ load(def){assert.equal(def.id,'dsh-plugin-notifications');factory=def.factory;} },setTimeout(fn){timers.set(fn,fn);return fn;},clearTimeout(fn){timers.delete(fn);} });
  vm.runInNewContext(source,{window:win,URL,AbortController});
  const plugin=factory(id=>{assert.equal(id,'react');return {};});
  const rpc={call(channel,method,payload,signal){assert.equal(channel,'/api');return new Promise((resolve,reject)=>{
    calls.push({method,args:JSON.parse(JSON.stringify(payload.args)),signal,ok:v=>resolve({ok:true,value:v}),fail:reject});
  });}};
  plugin.apply({connection:{rpc},locale:{register(){return ()=>{};}},effect(fn){effects.push(fn());},slots:{inject(n,fn){fn();return ()=>{};},register(opts){if(opts.name==='conversation.session.header.utilities') assert.equal(opts.order,-1000); slots[opts.name]=opts.inject?opts.inject():null;}}});
  assert.deepEqual(Object.keys(slots).sort(),['conversation.session.header.utilities','settings.section','shell.overlay']);
  const {api,hooks}=slots['shell.overlay'];assert.equal(slots['conversation.session.header.utilities'].hooks.inbox,hooks.inbox);
  const dispose=()=>effects.splice(0).reverse().forEach(fn=>fn());t.after(dispose);
  return {api,win,doc,calls,timers,dispose,state:hooks.inbox.getSnapshot};
}
const item=id=>({id,title:`Alert ${id}`,body:'',url:null,createdAt:1000,readAt:null});
const snapshot=(revision,items,unreadCount=items.length,nextBefore=null)=>({inboxId:'test-profile',revision,items,unreadCount,nextBefore,latestUnread:items.find(n=>n.readAt==null)??null});

test('startup catches up offline unread; dismissing and opening never send read receipts',async t=>{
  const {api,state,calls}=fixture(t);
  assert.deepEqual(calls[0].args,{query:{unread:true}});calls[0].ok(snapshot('start',[item(4),item(3)]));await flush();
  assert.equal(state().banner,null);assert.equal(state().count,2);assert.deepEqual(calls[1].args,{query:{since:'start',unread:true}});
  api.dismiss();api.open();assert.equal(state().count,2);assert.equal(state().banner,null);api.close();
  calls[1].ok(snapshot('same',[item(4),item(3)]));await flush();assert.equal(state().banner,null);
  calls[2].ok(snapshot('new',[item(5),item(4)]));await flush();assert.equal(state().banner.id,5);
  assert.ok(calls.every(c=>c.method==='notifications/list'));
});
test('cross-browser read updates and local read commands use host snapshots, not optimistic state',async t=>{
  const {api,state,calls}=fixture(t,fakeIDB(),allScope());calls[0].ok(snapshot('a',[item(9)]));await flush();
  const attempt=api.mark(9);assert.deepEqual(calls[2].args,{id:9});assert.equal(calls[2].method,'notifications/markRead');
  calls[2].fail(Error('lost'));await attempt;assert.equal(state().failed,true);assert.equal(state().count,1);
  const all=api.mark();assert.equal(calls[3].method,'notifications/markAllRead');assert.deepEqual(calls[3].args,{});
  calls[3].ok({changed:1});await all;assert.ok(calls[1].signal.aborted);assert.equal(state().count,1);
  calls[4].ok(snapshot('b',[{...item(9),readAt:1234}],0));await flush();assert.equal(state().count,0);assert.equal(state().banner,null);
  calls[5].ok(snapshot('c',[item(10)]));await flush();assert.equal(state().count,1);
  calls[6].ok(snapshot('d',[{...item(10),readAt:1357}],0));await flush();assert.equal(state().count,0);assert.equal(state().rows[0].readAt,1357);
});
test('reconnect pulls a fresh baseline; stale responses and disposed timers have no effect',async t=>{
  const {state,calls,win,timers,dispose}=fixture(t);calls[0].ok(snapshot('before',[item(1)]));await flush();
  calls[1].fail(Error('offline'));await flush();assert.equal(state().status,'offline');assert.equal(timers.size,1);
  win.dispatchEvent(new Event('online'));assert.equal(timers.size,0);assert.deepEqual(calls[2].args,{query:{unread:true}});
  win.dispatchEvent(new Event('pageshow'));calls[2].ok(snapshot('stale',[item(2)]));calls[3].ok(snapshot('recovered',[item(7)]));await flush();
  assert.equal(state().banner,null);assert.equal(state().rows[0].id,7);assert.equal(state().status,'ready');dispose();assert.ok(calls[4].signal.aborted);
  calls[4].ok(snapshot('late',[item(8)]));win.dispatchEvent(new Event('online'));await flush();assert.equal(calls.length,5);assert.equal(state().banner,null);assert.equal(state().rows[0].id,7);
});
test('paging follows exclusive cursors and refreshes even if a revision arrives mid-navigation',async t=>{
  const {api,state,calls}=fixture(t,fakeIDB(),allScope());calls[0].ok(snapshot('a',[item(55)],55,55));await flush();api.open();
  void api.older();assert.deepEqual(calls[2].args,{query:{before:55}});
  calls[1].ok(snapshot('b',[item(56)],56,56));await flush();assert.ok(calls[2].signal.aborted);assert.deepEqual(calls[3].args,{query:{before:55}});
  calls[3].ok(snapshot('b',[{...item(54),readAt:100}],56,54));calls[2].ok(snapshot('a',[item(54)],55,54));await flush();
  assert.equal(state().rows[0].readAt,100);assert.equal(state().previous,true);await api.newer();assert.equal(state().rows[0].id,56);
});
test('permission loss drops retained notifications',async t=>{
  const {api,state,calls}=fixture(t);calls[0].ok(snapshot('a',[item(20)]));await flush();api.open();calls[1].fail(Error('transport failure: HTTP 403'));await flush();
  assert.equal(state().count,null);assert.equal(state().rows.length,0);assert.equal(state().banner,null);assert.equal(state().open,false);
});
test('unknown and stale counts are never reported as zero, offline writes are blocked',async t=>{
 const f=fixture(t);assert.equal(f.state().count,null);await f.api.mark();assert.equal(f.calls.length,1);
 f.calls[0].ok(snapshot('r',[item(1)]));await flush();f.win.dispatchEvent(new Event('offline'));assert.equal(f.state().count,null);assert.equal(f.state().rows.length,1);await f.api.mark(1);assert.equal(f.calls.length,2);
});
test('shared storage claims each live banner once per profile; times out without marking',async t=>{
 const db=fakeIDB(), tabs=[fixture(t,db),fixture(t,db),fixture(t,db)];
 for(let i=0;i<3;i++) tabs[i].calls[0].ok({...snapshot('a',[]),inboxId:i===2?'B':'A'});await flush();
 for(let i=0;i<3;i++) tabs[i].calls[1].ok({...snapshot('b',[item(1)]),inboxId:i===2?'B':'A'});await flush();
 const active=tabs.slice(0,2).filter(f=>f.state().banner);assert.equal(active.length,1);assert.equal(tabs[2].state().banner.id,1);
 const winner=active[0];assert.equal(winner.timers.size,1);Array.from(winner.timers.values())[0]();assert.equal(winner.state().banner,null);assert.equal(winner.state().count,1);assert.equal(winner.timers.size,0);
 tabs[2].api.dismiss();assert.equal(tabs[2].state().banner,null);assert.equal(tabs[2].timers.size,0);assert.ok(tabs.every(f=>f.calls.every(c=>c.method==='notifications/list')));
 const reloaded=fixture(t,db);reloaded.calls[0].ok({...snapshot('b',[item(1)]),inboxId:'A'});await flush();assert.equal(reloaded.state().banner,null);
});
test('view opens the clicked alert, not a newer snapshot, without sending a read command',async t=>{
 const f=fixture(t);f.calls[0].ok(snapshot('a',[]));await flush();f.calls[1].ok(snapshot('b',[item(12)]));await flush();const clicked=f.state().banner;
 f.calls[2].ok(snapshot('c',[item(15),item(12)]));await flush();void f.api.viewBanner(clicked);assert.equal(f.state().open,true);assert.equal(f.state().banner,null);assert.equal(f.state().rows[0].id,12);assert.deepEqual(f.calls[4].args,{query:{before:13,unread:true}});
 f.api.close();f.calls[4].ok(snapshot('c',[item(12)]));await flush();assert.equal(f.state().rows[0].id,15);assert.equal(f.state().banner,null);assert.ok(f.calls.every(c=>c.method==='notifications/list'));
});
test('clear read asks for confirmation, then refreshes from the host',async t=>{
 const f=fixture(t,fakeIDB(),allScope());let asked=0,answer=false;f.win.confirm=q=>{asked++;assert.equal(q,'sure?');return answer;};
 f.calls[0].ok({...snapshot('a',[{...item(2),readAt:5},item(1)],1),totalCount:2,retention:{readDays:30,maxItems:1000}});await flush();
 assert.equal(f.state().total,2);assert.deepEqual(f.state().retention,{readDays:30,maxItems:1000});
 await f.api.clear('sure?');assert.equal(asked,1);assert.equal(f.calls.length,2);
 answer=true;const run=f.api.clear('sure?');assert.equal(f.calls[2].method,'notifications/clearRead');assert.deepEqual(f.calls[2].args,{});
 f.calls[2].ok({changed:1});await run;assert.equal(f.state().feedback,'cleared');assert.ok(f.calls[1].signal.aborted);assert.deepEqual(f.calls[3].args,{query:{}});
});
test('the unread default pages inside the scope; switching to all and back keeps profile-wide counts',async t=>{
  const {api,state,calls}=fixture(t), read={...item(9),readAt:5};
  assert.equal(state().unreadOnly,true);calls[0].ok({...snapshot('a',[item(11),item(10)],2,10),totalCount:3,unreadOnly:true});await flush();
  assert.equal(state().status,'ready');assert.deepEqual(state().rows.map(n=>n.id),[11,10]);assert.equal(state().count,2);assert.equal(state().total,3);assert.equal(state().next,10);
  assert.deepEqual(calls[1].args,{query:{since:'a',unread:true}});
  void api.filter(true);assert.equal(calls.length,2); // same scope: nothing to refetch
  void api.older();assert.deepEqual(calls[2].args,{query:{before:10,unread:true}});
  calls[2].ok(snapshot('a',[item(8)],2,null));await flush();assert.equal(state().previous,true);assert.equal(state().rows[0].id,8);
  api.newer();assert.deepEqual(state().rows.map(n=>n.id),[11,10]);assert.equal(calls.length,3); // home page is reused, no request
  const mark=api.mark(11);assert.deepEqual(calls[3].args,{id:11});calls[3].ok({changed:1});await mark;
  assert.ok(calls[1].signal.aborted);assert.deepEqual(calls[4].args,{query:{unread:true}}); // a read restarts on a fresh baseline, inside the scope
  calls[4].ok(snapshot('c',[item(10)],1,10));await flush();assert.equal(state().count,1);assert.deepEqual(state().rows.map(n=>n.id),[10]);
  assert.deepEqual(calls[5].args,{query:{since:'c',unread:true}});
  void api.filter(false);assert.equal(state().unreadOnly,false);assert.equal(state().status,'loading');assert.equal(state().rows.length,0);assert.ok(calls[5].signal.aborted);assert.deepEqual(calls[6].args,{query:{}});
  calls[6].ok(snapshot('c',[{...item(11),readAt:7},read,item(10)],1,10));await flush();assert.equal(state().rows.length,3);
  assert.deepEqual(calls[7].args,{query:{since:'c'}});
  void api.filter(true);assert.equal(state().unreadOnly,true);assert.ok(calls[7].signal.aborted);assert.deepEqual(calls[8].args,{query:{unread:true}});
  assert.ok(calls.every(c=>c.method==='notifications/list'||c.method==='notifications/markRead'));
});
test('view opens the clicked alert inside the unread scope without a read command',async t=>{
  const {api,state,calls}=fixture(t);assert.deepEqual(calls[0].args,{query:{unread:true}});calls[0].ok(snapshot('a',[]));await flush();assert.deepEqual(calls[1].args,{query:{since:'a',unread:true}});
  calls[1].ok(snapshot('b',[item(12),item(11)]));await flush();assert.equal(state().banner.id,12);
  void api.viewBanner(item(11));assert.equal(state().open,true);assert.equal(state().banner,null);assert.deepEqual(calls[3].args,{query:{before:12,unread:true}});
  calls[3].ok(snapshot('b',[item(11)]));await flush();assert.deepEqual(state().rows.map(n=>n.id),[11]);assert.equal(state().previous,true);
  assert.ok(calls.every(c=>c.method==='notifications/list'));
});
test('the scope starts unread-only, is remembered across reloads, and unknown or cleared values fall back',async t=>{
  const store=memoryStorage(), first=fixture(t,fakeIDB(),store);
  assert.equal(first.state().unreadOnly,true);assert.deepEqual(first.calls[0].args,{query:{unread:true}});first.calls[0].ok(snapshot('a',[item(1)]));await flush();
  first.api.filter(false);assert.equal(store.getItem(KEY),'0');first.calls[2].ok(snapshot('b',[item(1),{...item(2),readAt:1}]));await flush();
  first.api.filter(true);assert.equal(store.getItem(KEY),'1');first.calls[4].ok(snapshot('c',[item(1)]));await flush();
  const again=fixture(t,fakeIDB(),store);assert.equal(again.state().unreadOnly,true);again.calls[0].ok(snapshot('d',[item(1)]));await flush();again.api.filter(false);
  const all=fixture(t,fakeIDB(),store);assert.equal(all.state().unreadOnly,false);assert.deepEqual(all.calls[0].args,{query:{}});all.calls[0].ok(snapshot('e',[item(1)]));await flush();
  store.setItem(KEY,'nonsense');const odd=fixture(t,fakeIDB(),store);assert.equal(odd.state().unreadOnly,true);odd.calls[0].ok(snapshot('f',[]));await flush();
  store.removeItem(KEY);const cleared=fixture(t,fakeIDB(),store);assert.equal(cleared.state().unreadOnly,true);cleared.calls[0].ok(snapshot('g',[]));await flush();
});
test('other tabs follow a remembered change, a cleared key returns to the default, and blocked storage only loses the memory',async t=>{
  const store=allScope(), a=fixture(t,fakeIDB(),store), b=fixture(t,fakeIDB(),store), follow=(key,newValue)=>Object.assign(new Event('storage'),{key,newValue});
  for(const f of [a,b]){assert.equal(f.state().unreadOnly,false);f.calls[0].ok(snapshot('a',[item(1)]));}await flush();
  b.win.dispatchEvent(follow(KEY,'1'));assert.equal(b.state().unreadOnly,true);assert.deepEqual(b.calls[2].args,{query:{unread:true}});assert.equal(a.state().unreadOnly,false);assert.equal(a.calls.length,2); // the event reaches the other tabs only
  b.win.dispatchEvent(follow('other','0'));b.win.dispatchEvent(follow(KEY,'1'));b.win.dispatchEvent(follow(null,null));assert.equal(b.calls.length,3); // unrelated keys, the same scope and a cleared key change nothing
  b.calls[2].ok(snapshot('b',[item(1)]));await flush();assert.equal(b.state().status,'ready');
  a.win.dispatchEvent(follow(KEY,null));assert.equal(a.state().unreadOnly,true);assert.deepEqual(a.calls[2].args,{query:{unread:true}}); // a removal elsewhere resets to the default
  const locked={getItem(){throw Error('SecurityError');},setItem(){throw Error('QuotaExceededError');}}, c=fixture(t,fakeIDB(),locked);
  assert.equal(c.state().unreadOnly,true);c.calls[0].ok(snapshot('c',[item(1)]));await flush();c.api.filter(false);assert.equal(c.state().unreadOnly,false);assert.deepEqual(c.calls[2].args,{query:{}}); // the page still switches
  b.dispose();b.win.dispatchEvent(follow(KEY,'0'));assert.equal(b.calls.length,4);assert.equal(b.state().unreadOnly,true); // a disposed page stops listening
});
test('a preview stays visible but cannot be marked, counted or claimed for a banner before due',async t=>{
  const f=fixture(t), upcoming={...item(7),scheduledAt:4000,preview:true};
  f.calls[0].ok(snapshot('start',[]));await flush();
  f.calls[1].ok({...snapshot('preview',[upcoming],0),latestUnread:null,totalCount:1,readCount:0});await flush();
  assert.equal(f.state().rows[0].scheduledAt,4000);assert.equal(f.state().rows[0].preview,true);
  assert.equal(f.state().count,0);assert.equal(f.state().readCount,0);assert.equal(f.state().banner,null);
  await f.api.mark(7);await f.api.mark();assert.equal(f.calls.length,3);
  const due={...upcoming,preview:false};f.calls[2].ok({...snapshot('due',[due]),readCount:0});await flush();
  assert.equal(f.state().rows[0].preview,false);assert.equal(f.state().count,1);assert.equal(f.state().banner.id,7);
  const marked=f.api.mark(7);assert.equal(f.calls[4].method,'notifications/markRead');f.calls[4].ok({changed:1});await marked;
});

test('a reminder created before another banner still alerts once across tabs at its due time',async t=>{
  const db=fakeIDB(), tabs=[fixture(t,db),fixture(t,db)];
  const upcoming={...item(1),preview:true,scheduledAt:3000}, instant={...item(2),createdAt:2000}, due={...upcoming,preview:false};
  for (const f of tabs) f.calls[0].ok({...snapshot('preview',[upcoming],0),latestUnread:null});await flush();
  for (const f of tabs) f.calls[1].ok(snapshot('instant',[instant,upcoming],1));await flush();
  assert.equal(tabs.filter(f=>f.state().banner?.id===2).length,1);
  for (const f of tabs) f.calls[2].ok({...snapshot('due',[instant,due]),latestUnread:due});await flush();
  assert.equal(tabs.filter(f=>f.state().banner?.id===1).length,1);assert.ok(tabs.every(f=>f.state().count===2));
  for (const f of tabs) f.calls[3].ok(snapshot('read',[instant]));await flush();assert.ok(tabs.every(f=>!f.state().banner));
});

test('scheduled inbox pages pass an opaque host cursor unchanged',async t=>{
  const f=fixture(t), opaque='3000:9';f.calls[0].ok(snapshot('initial',[item(10)],1,opaque));await flush();
  const request=f.api.older();assert.deepEqual(f.calls[2].args,{query:{before:opaque,unread:true}});
  f.calls[2].ok(snapshot('initial',[item(9)]));await request;assert.equal(f.state().previous,true);
});

test('changing read retention never writes phone credentials',()=>{
  // Capture the pure patch builder from the factory without exporting a production API.
  let build;const window={__ModuleLoader__:{load(def){def.factory(()=>({}));}}};
  vm.runInNewContext(source.replace('return { inject:', 'capture(settingsPatch); return { inject:'),{window,capture(fn){build=fn;}});
  const config={readDays:7,enabled:false,server:'https://ntfy.sh',quietStart:'',quietEnd:'',timeZone:'Asia/Shanghai',ackBase:null,topicMasked:''};
  const form={...config,ackBase:'',topic:'',token:''};
  for (const value of ['1','365']) assert.deepEqual(JSON.parse(JSON.stringify(build({...form,readDays:value},config))),{readDays:Number(value)});
  for (const value of ['',0,366,1.5]) assert.throws(()=>build({...form,readDays:value},config),/input-invalid/);
});

test('settings typography follows the native settings pages through the --dsw-font-* tokens',()=>{
  assert.match(source,/\.dsh-n-settings\{[^}]*font:var\(--dsw-font-s-14\)/);
  assert.match(source,/\.dsh-n-settings h2\{[^}]*font:var\(--dsw-font-base-strong-16\)/);
  assert.match(source,/\.dsh-n-settings label\{[^}]*font:var\(--dsw-font-xs-strong-13\)/);
  assert.match(source,/\.dsh-n-settings input\[type=text\][^}]*\{font:var\(--dsw-font-xs-13\)/);
  assert.match(source,/\.dsh-n-settings p\[role\]\{font:var\(--dsw-font-s-14\)/);
  assert.match(source,/\.dsh-n-settings p\[role=alert\]\{color:var\(--dsw-alias-state-error-primary\)\}/);
  assert.match(source,/\.dsh-n-settings small\{font:var\(--dsw-font-xxs-12\)/);
  assert.match(source,/any-pointer:coarse\)\{[\s\S]*?\.dsh-n-settings input\[type=text\][^}]*font-size:16px\}/);
  assert.doesNotMatch(source,/sans-serif|monospace/);
});
