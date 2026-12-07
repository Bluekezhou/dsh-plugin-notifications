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
function fixture(t, indexedDB=fakeIDB()) {
  const calls=[], slots={}, effects=[], timers=new Map(), doc=new EventTarget(), win=new EventTarget();
  let factory;
  Object.assign(win,{ indexedDB, document:doc, __ModuleLoader__:{ load(def){assert.equal(def.id,'dsh-plugin-notifications');factory=def.factory;} },setTimeout(fn){timers.set(fn,fn);return fn;},clearTimeout(fn){timers.delete(fn);} });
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
  assert.deepEqual(calls[0].args,{query:{}});calls[0].ok(snapshot('start',[item(4),item(3)]));await flush();
  assert.equal(state().banner,null);assert.equal(state().count,2);assert.deepEqual(calls[1].args,{query:{since:'start'}});
  api.dismiss();api.open();assert.equal(state().count,2);assert.equal(state().banner,null);api.close();
  calls[1].ok(snapshot('same',[item(4),item(3)]));await flush();assert.equal(state().banner,null);
  calls[2].ok(snapshot('new',[item(5),item(4)]));await flush();assert.equal(state().banner.id,5);
  assert.ok(calls.every(c=>c.method==='notifications/list'));
});
test('cross-browser read updates and local read commands use host snapshots, not optimistic state',async t=>{
  const {api,state,calls}=fixture(t);calls[0].ok(snapshot('a',[item(9)]));await flush();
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
  win.dispatchEvent(new Event('online'));assert.equal(timers.size,0);assert.deepEqual(calls[2].args,{query:{}});
  win.dispatchEvent(new Event('pageshow'));calls[2].ok(snapshot('stale',[item(2)]));calls[3].ok(snapshot('recovered',[item(7)]));await flush();
  assert.equal(state().banner,null);assert.equal(state().rows[0].id,7);assert.equal(state().status,'ready');dispose();assert.ok(calls[4].signal.aborted);
  calls[4].ok(snapshot('late',[item(8)]));win.dispatchEvent(new Event('online'));await flush();assert.equal(calls.length,5);assert.equal(state().banner,null);assert.equal(state().rows[0].id,7);
});
test('paging follows exclusive cursors and refreshes even if a revision arrives mid-navigation',async t=>{
  const {api,state,calls}=fixture(t);calls[0].ok(snapshot('a',[item(55)],55,55));await flush();api.open();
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
 f.calls[2].ok(snapshot('c',[item(15),item(12)]));await flush();void f.api.viewBanner(clicked);assert.equal(f.state().open,true);assert.equal(f.state().banner,null);assert.equal(f.state().rows[0].id,12);assert.deepEqual(f.calls[4].args,{query:{before:13}});
 f.api.close();f.calls[4].ok(snapshot('c',[item(12)]));await flush();assert.equal(f.state().rows[0].id,15);assert.equal(f.state().banner,null);assert.ok(f.calls.every(c=>c.method==='notifications/list'));
});
test('clear read asks for confirmation, then refreshes from the host',async t=>{
 const f=fixture(t);let asked=0,answer=false;f.win.confirm=q=>{asked++;assert.equal(q,'sure?');return answer;};
 f.calls[0].ok({...snapshot('a',[{...item(2),readAt:5},item(1)],1),totalCount:2,retention:{readDays:30,maxItems:1000}});await flush();
 assert.equal(f.state().total,2);assert.deepEqual(f.state().retention,{readDays:30,maxItems:1000});
 await f.api.clear('sure?');assert.equal(asked,1);assert.equal(f.calls.length,2);
 answer=true;const run=f.api.clear('sure?');assert.equal(f.calls[2].method,'notifications/clearRead');assert.deepEqual(f.calls[2].args,{});
 f.calls[2].ok({changed:1});await run;assert.equal(f.state().feedback,'cleared');assert.ok(f.calls[1].signal.aborted);assert.deepEqual(f.calls[3].args,{query:{}});
});
test('unread-only view pulls a filtered baseline, pages inside the scope and keeps profile-wide counts',async t=>{
  const {api,state,calls}=fixture(t), read={...item(9),readAt:5};
  calls[0].ok({...snapshot('a',[item(11),read,item(10)],2),totalCount:3});await flush();
  assert.equal(state().unreadOnly,false);assert.equal(state().rows.length,3);
  void api.filter(true);assert.equal(state().unreadOnly,true);assert.equal(state().status,'loading');assert.equal(state().rows.length,0);assert.ok(calls[1].signal.aborted);
  assert.deepEqual(calls[2].args,{query:{unread:true}});
  void api.filter(true);assert.equal(calls.length,3); // same scope: nothing to refetch
  calls[2].ok({...snapshot('b',[item(11),item(10)],2,10),totalCount:3,unreadOnly:true});await flush();
  assert.equal(state().status,'ready');assert.deepEqual(state().rows.map(n=>n.id),[11,10]);assert.equal(state().count,2);assert.equal(state().total,3);assert.equal(state().next,10);
  assert.deepEqual(calls[3].args,{query:{since:'b',unread:true}});
  void api.older();assert.deepEqual(calls[4].args,{query:{before:10,unread:true}});
  calls[4].ok(snapshot('b',[read],2,null));await flush();assert.equal(state().previous,true);assert.equal(state().rows[0].readAt,5);
  api.newer();assert.deepEqual(state().rows.map(n=>n.id),[11,10]);assert.equal(calls.length,5); // home page is reused, no request
  const mark=api.mark(11);assert.deepEqual(calls[5].args,{id:11});calls[5].ok({changed:1});await mark;
  assert.ok(calls[3].signal.aborted);assert.deepEqual(calls[6].args,{query:{unread:true}}); // a read restarts on a fresh baseline, inside the scope
  calls[6].ok(snapshot('c',[{...item(11),readAt:7},item(10)],1,10));await flush();assert.equal(state().count,1);assert.equal(state().rows[0].readAt,7);
  assert.deepEqual(calls[7].args,{query:{since:'c',unread:true}});
  void api.filter(false);assert.equal(state().unreadOnly,false);assert.equal(state().status,'loading');assert.ok(calls[7].signal.aborted);assert.deepEqual(calls[8].args,{query:{}});
  calls[8].ok(snapshot('c',[{...item(11),readAt:7},read,item(10)],1,10));await flush();assert.equal(state().rows.length,3);
  assert.deepEqual(calls[9].args,{query:{since:'c'}});
  assert.ok(calls.every(c=>c.method==='notifications/list'||c.method==='notifications/markRead'));
});
test('view opens the clicked alert inside the unread scope without a read command',async t=>{
  const {api,state,calls}=fixture(t);calls[0].ok(snapshot('a',[]));await flush();void api.filter(true);
  calls[2].ok(snapshot('b',[item(12),item(11)]));await flush();assert.deepEqual(calls[3].args,{query:{since:'b',unread:true}});
  void api.viewBanner(item(11));assert.equal(state().open,true);assert.deepEqual(calls[4].args,{query:{before:12,unread:true}});
  calls[4].ok(snapshot('b',[item(11)]));await flush();assert.deepEqual(state().rows.map(n=>n.id),[11]);assert.equal(state().previous,true);
  assert.ok(calls.every(c=>c.method==='notifications/list'));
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
