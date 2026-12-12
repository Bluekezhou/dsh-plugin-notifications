import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startHost, makePolicy, CHANNEL, RETENTION } from '../host.mjs';
import { makeRequest, normalizeServer } from '../wire.mjs';

const T0 = Date.parse('2026-06-01T12:00:00Z'); // 12:00 UTC
const wait = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 5)); } throw Error('timed out waiting for the phone leg'); };
async function temp(t) {
  const root = await realpath(tmpdir()), prefix = join(root, 'dsh-phone-');
  const dir = await mkdtemp(prefix);
  t.after(async () => { assert.equal(dirname(dir), root); assert.ok(dir.startsWith(prefix)); await rm(dir, { recursive: true, force: true }); });
  return dir;
}
async function frame(dir, bytes) {
  const socket = createConnection(join(dir, 'notifications', 'send.sock'));
  const chunks = []; socket.write(bytes);
  for await (const chunk of socket) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}
const send = (dir, fields) => frame(dir, JSON.stringify(makeRequest(fields)) + '\n');
const channel = { name: CHANNEL, type: 'ntfy', server: 'https://ntfy.example', topic: 'dsh-test', ackBase: 'http://dsh.local:7891' };
// Records every publish and answers from a per-call script: a status, a body, or a thrown error.
function fakeFetch(script = []) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, headers: { ...init.headers }, body: init.headers['Content-Type'] === 'application/json' ? JSON.parse(init.body) : init.body });
    const step = script[Math.min(calls.length - 1, script.length - 1)] ?? {};
    if (step instanceof Error) throw step;
    return new Response(step.body ?? JSON.stringify({ id: 'n_' + calls.length, event: 'message' }), { status: step.status ?? 200 });
  };
  return { calls, fetch };
}
const deliveries = (dir) => new DatabaseSync(join(dir, 'notifications', 'inbox.sqlite')).prepare('SELECT notice_id, status, attempts, next_at, repeat_left, error, receipt, ack_token FROM deliveries WHERE channel=? ORDER BY notice_id').all(CHANNEL);
const phone = (item) => item?.phone?.status ?? null;
// Wait for a persisted delivery outcome: the publish call precedes its receipt by a few ticks.
// Rows that will never post again (skipped by policy, failed for good) count as settled.
const settled = async (dir, attempts = 1, rows = 1) => wait(() => {
  const d = deliveries(dir);
  return d.length === rows && d.every(r => r.status === 'skipped' || r.status === 'failed' || r.attempts >= attempts);
});

async function fixture(t, { script, channels = [channel], policy = makePolicy({ timeZone: 'UTC' }), ...rest } = {}) {
  const dir = await temp(t), { calls, fetch } = fakeFetch(script);
  let clock = T0;
  const host = await startHost(dir, { channels, policy, fetch, now: () => clock, ...rest });
  t.after(() => host.close());
  const db = new DatabaseSync(join(dir, 'notifications', 'inbox.sqlite')); t.after(() => db.close());
  return { dir, host, calls, db, advance: ms => { clock += ms; }, poke: () => host.updateChannels(channels) };
}

test('wire: level, at and repeat are validated; servers normalize to an origin', () => {
  assert.equal(makeRequest({ title: 'a' }).level, undefined);
  assert.equal(makeRequest({ title: 'a', level: 'info' }).level, undefined);
  assert.equal(makeRequest({ title: 'a', level: 'alarm' }).level, 'alarm');
  for (const level of ['loud', '', 'ALARM', 3]) assert.throws(() => makeRequest({ title: 'a', level }));
  assert.equal(makeRequest({ title: 'a', at: '2026-12-06T07:00:00+08:00' }).at, '2026-12-06T07:00:00+08:00');
  for (const at of ['2026-12-06 07:00', '2026-12-06T07:00', 'tomorrow', '2026-13-06T07:00:00Z', 123]) assert.throws(() => makeRequest({ title: 'a', at }), undefined, String(at));
  const scheduled={title:'a',at:'2026-12-06T07:00:00Z'};
  for (const previewMinutes of [0,15,10080]) assert.equal(makeRequest({...scheduled,previewMinutes}).previewMinutes,previewMinutes);
  for (const previewMinutes of [-1,10081,0.5,'15',null,true,undefined]) assert.throws(()=>makeRequest({...scheduled,previewMinutes}));
  assert.throws(()=>makeRequest({title:'a',previewMinutes:0}));
  assert.throws(() => makeRequest({ title: 'a', repeat: '60x10' })); // repeat requires alarm
  assert.throws(() => makeRequest({ title: 'a', level: 'notify', repeat: '60x10' }));
  assert.equal(makeRequest({ title: 'a', level: 'alarm', repeat: '60x10' }).repeat, '60x10');
  for (const repeat of ['10x3', '90000x3', '60x0', '60x51', '60', '60xx', '1m', '']) assert.throws(() => makeRequest({ title: 'a', level: 'alarm', repeat }));
  assert.equal(normalizeServer('https://ntfy.sh/'), 'https://ntfy.sh');
  assert.equal(normalizeServer('http://192.168.1.2:8080'), 'http://192.168.1.2:8080');
  for (const bad of ['ftp://x', 'https://user:pw@ntfy.sh', 'https://ntfy.sh/path', 'https://ntfy.sh?x=1', 'ntfy.sh', '', 5]) assert.equal(normalizeServer(bad), undefined, String(bad));
});

test('info stays in the inbox; notify posts with default priority; alarm posts urgent with the alarm tag, link and ack button', async t => {
  const f = await fixture(t);
  assert.deepEqual(await send(f.dir, { title: 'build done' }), { status: 'created', id: 1 });
  assert.deepEqual(await send(f.dir, { title: 'review', body: 'PR 42', level: 'notify' }), { status: 'created', id: 2 });
  assert.deepEqual(await send(f.dir, { title: '吃药', body: '该吃药了', level: 'alarm', url: 'https://example.org/r/42' }), { status: 'created', id: 3 });
  await settled(f.dir, 1, 2);
  assert.equal(f.calls.length, 2);
  const [notice, alarm] = f.calls;
  const { actions, ...plain } = notice.body;
  assert.equal(notice.url, 'https://ntfy.example/'); assert.deepEqual({ ...plain }, { topic: 'dsh-test', title: 'review', message: 'PR 42', priority: 3, tags: ['bell'] }); // no click: tapping opens the app
  assert.equal(actions.length, 1); assert.deepEqual({ ...actions[0], url: '' }, { action: 'http', label: '知道了', url: '', method: 'GET', clear: true });
  assert.match(actions[0].url, /^http:\/\/dsh\.local:7891\/notifications\/ack\/[A-Za-z0-9_-]{22}$/);
  assert.equal(alarm.body.priority, 5); assert.deepEqual(alarm.body.tags, ['alarm_clock']); assert.equal(alarm.body.click, 'https://example.org/r/42');
  assert.equal(alarm.body.delay, undefined); assert.equal(alarm.body.actions[0].label, '知道了'); assert.equal(alarm.headers.Authorization, undefined); assert.equal(notice.headers['Content-Type'], 'application/json');
  const page = await f.host.list();
  assert.deepEqual(page.items.map(x => [x.id, x.level, phone(x)]), [[3, 'alarm', 'sent'], [2, 'notify', 'sent'], [1, 'info', null]]);
  assert.equal(page.items[2].phone, null); assert.equal(page.items[0].phone.error, null);
  assert.equal(page.latestUnread.phone.status, 'sent');
  const rows = deliveries(f.dir); assert.deepEqual(rows.map(r => [r.status, r.attempts, r.next_at, r.repeat_left]), [['sent', 1, null, 0], ['sent', 1, null, 0]]);
  assert.equal(rows[0].receipt, 'n_1'); assert.equal(rows[1].receipt, 'n_2');
});

test('a bearer token is sent when the channel has one; quiet hours demote notify but never alarm', async t => {
  const quiet = makePolicy({ timeZone: 'UTC', quietStart: '00:00', quietEnd: '23:59' }); // T0 is 12:00 UTC: inside
  const f = await fixture(t, { channels: [{ ...channel, token: 'tk_nfy' }], policy: quiet });
  await send(f.dir, { title: 'hush', level: 'notify' });
  await send(f.dir, { title: 'wake up', level: 'alarm' });
  await settled(f.dir, 1, 2);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers.Authorization, 'Bearer tk_nfy'); assert.equal(f.calls[0].body.message, 'wake up');
  const page = await f.host.list();
  assert.deepEqual(page.items.map(x => [x.title, phone(x), x.phone?.error]), [['wake up', 'sent', null], ['hush', 'skipped', 'quiet_hours']]);
  assert.equal(quiet.demote('notify', new Date('2026-06-01T23:59:30Z')), 'notify'); // window is [start, end)
  const night = makePolicy({ timeZone: 'Asia/Shanghai', quietStart: '23:00', quietEnd: '07:00' }); // crosses midnight
  assert.equal(night.demote('notify', new Date('2026-06-01T16:00:00Z')), 'info'); // 00:00 Shanghai
  assert.equal(night.demote('notify', new Date('2026-06-01T14:59:00Z')), 'notify'); // 22:59 Shanghai
  assert.equal(night.demote('alarm', new Date('2026-06-01T16:00:00Z')), 'alarm');
  assert.equal(makePolicy({ timeZone: 'Mars/Olympus', quietStart: '01:00', quietEnd: '02:00' }).quiet, false);
  assert.equal(makePolicy({ timeZone: 'UTC', quietStart: '01:00', quietEnd: '' }).quiet, false);
});

test('without a phone channel, phone levels are recorded as unconfigured instead of silently dropped', async t => {
  const f = await fixture(t, { channels: [] });
  await send(f.dir, { title: 'x', level: 'alarm' });
  const page = await f.host.list();
  assert.deepEqual(page.items[0].phone, { status: 'failed', error: 'unconfigured' });
  assert.equal(f.calls.length, 0);
  // Configuring later does not replay history; the next send goes out.
  f.host.updateChannels([channel]);
  await send(f.dir, { title: 'y', level: 'notify' });
  await settled(f.dir, 1, 2);
  assert.equal((await f.host.list()).items.filter(x => x.phone?.status === 'sent').length, 1);
});

test('transient failures retry with backoff and permanent failures stop; the receipt path never waits on the phone', async t => {
  const f = await fixture(t, { script: [{ status: 503, body: 'later' }, { status: 429 }, {}] });
  const receipt = await send(f.dir, { title: 'retry me', level: 'notify' });
  assert.equal(receipt.status, 'created');
  await settled(f.dir);
  assert.deepEqual(deliveries(f.dir).map(r => [r.status, r.attempts, r.error]), [['pending', 1, 'HTTP 503: later']]);
  assert.equal(deliveries(f.dir)[0].next_at, T0 + 5000);
  f.advance(4999); f.poke(); await new Promise(r => setTimeout(r, 20));
  assert.equal(f.calls.length, 1); // not due yet
  f.advance(1); f.poke();
  await settled(f.dir, 2);
  assert.equal(f.calls[1].body.priority, 3); assert.equal(deliveries(f.dir)[0].next_at, T0 + 5000 + 15000);
  f.advance(15000); f.poke();
  await settled(f.dir, 3);
  assert.deepEqual(deliveries(f.dir).map(r => [r.status, r.attempts, r.error, r.receipt]), [['sent', 3, null, 'n_3']]);
  assert.equal((await f.host.list()).items[0].phone.status, 'sent');
  const g = await fixture(t, { script: [{ status: 400, body: '{"code":40009,"error":"invalid delay"}' }] });
  await send(g.dir, { title: 'bad', level: 'alarm' });
  await settled(g.dir);
  assert.deepEqual(deliveries(g.dir).map(r => [r.status, r.next_at, r.error]), [['failed', null, 'HTTP 400: {"code":40009,"error":"invalid delay"}']]);
  const h = await fixture(t, { script: [new Error('network down')] });
  await send(h.dir, { title: 'net', level: 'notify' });
  await settled(h.dir);
  assert.equal(deliveries(h.dir)[0].status, 'pending'); assert.equal(deliveries(h.dir)[0].error, 'network down');
});

test('a scheduled send hands the time to the server, starts its repeats from it, and drops the schedule once it is past', async t => {
  const f = await fixture(t);
  const at = new Date(T0 + 3600_000).toISOString(); // one hour ahead of the injected clock
  await send(f.dir, { title: 'stand-up', body: '07:00', level: 'alarm', at, previewMinutes:60, repeat: '30x2' });
  await settled(f.dir);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.host.list()).items[0].preview,true);
  assert.equal(f.calls[0].body.previewMinutes,undefined); assert.equal(f.calls[0].body.delay, at); assert.equal(f.calls[0].body.timezone, 'UTC');
  assert.deepEqual(deliveries(f.dir).map(r => [r.status, r.repeat_left, r.next_at]), [['scheduled', 2, T0 + 3600_000]]);
  f.advance(3600_000 - 60000);
  assert.deepEqual(f.host.ack(deliveries(f.dir)[0].ack_token),{changed:0});
  await send(f.dir,{title:'immediate'}); assert.deepEqual(f.host.markAllRead(),{changed:1});
  assert.equal(deliveries(f.dir)[0].repeat_left,2);
  f.advance(61000); f.poke();
  await settled(f.dir, 2);
  assert.equal(f.calls[1].body.delay, undefined); assert.equal(f.calls[1].body.priority, 5);
  assert.deepEqual(deliveries(f.dir).map(r => [r.status, r.repeat_left, r.next_at]), [['sent', 1, T0 + 3600_000 + 1000 + 30_000]]);
  const g = await fixture(t);
  await send(g.dir, { title: 'late', level: 'notify', at: new Date(T0 - 600_000).toISOString() }); // already past: send now
  await settled(g.dir);
  assert.equal(g.calls[0].body.delay, undefined); assert.equal(deliveries(g.dir)[0].status, 'sent');
});

test('reading or acknowledging stops repeats; garbage tokens change nothing', async t => {
  const f = await fixture(t);
  await send(f.dir, { title: 'call me', level: 'alarm', repeat: '30x3' });
  await settled(f.dir);
  const token = deliveries(f.dir)[0].ack_token; assert.match(token, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(f.host.ack('nope'), { changed: 0 });
  f.advance(31_000); f.poke();
  await settled(f.dir, 2);
  assert.deepEqual(deliveries(f.dir).map(r => [r.status, r.repeat_left]), [['sent', 2]]);
  assert.deepEqual(f.host.ack(token), { changed: 1 }); assert.deepEqual(f.host.ack(token), { changed: 0 });
  assert.deepEqual(deliveries(f.dir).map(r => [r.repeat_left, r.next_at]), [[0, null]]);
  f.advance(31_000); f.poke(); await new Promise(r => setTimeout(r, 30));
  assert.equal(f.calls.length, 2); assert.equal((await f.host.list()).unreadCount, 0);
  const g = await fixture(t);
  await send(g.dir, { title: 'ring', level: 'alarm', repeat: '30x2' });
  await settled(g.dir);
  g.host.markRead(1); g.advance(31_000); g.poke(); await new Promise(r => setTimeout(r, 30));
  assert.equal(g.calls.length, 1); assert.equal(deliveries(g.dir)[0].repeat_left, 0);
  const h = await fixture(t);
  await send(h.dir, { title: 'exhaust', level: 'alarm', repeat: '30x2' });
  await settled(h.dir);
  h.advance(31_000); h.poke(); await settled(h.dir, 2);
  h.advance(31_000); h.poke(); await settled(h.dir, 3);
  h.advance(31_000); h.poke(); await new Promise(r => setTimeout(r, 30));
  assert.equal(h.calls.length, 3); assert.equal(deliveries(h.dir)[0].repeat_left, 0); assert.equal(deliveries(h.dir)[0].next_at, null);
  // Read before the first delivery went out: the retry is cancelled and reported, not left pending.
  const k = await fixture(t, { script: [new Error('down')] });
  await send(k.dir, { title: 'missed', level: 'notify' });
  await settled(k.dir);
  k.host.markRead(1); k.advance(6000); k.poke();
  await wait(() => deliveries(k.dir)[0].status === 'failed');
  const { notice_id, ack_token, receipt, next_at, ...row } = deliveries(k.dir)[0];
  assert.deepEqual({ ...row }, { status: 'failed', attempts: 1, repeat_left: 0, error: 'read' }); assert.equal(next_at, null);
  assert.equal(k.calls.length, 1); assert.equal((await k.host.list()).items[0].phone.status, 'failed');
});

test('a restart resumes pending deliveries and keeps receipts; purging a notice drops its delivery row', async t => {
  const dir = await temp(t), { calls, fetch } = fakeFetch([{ status: 503 }, {}]);
  const first = await startHost(dir, { channels: [channel], fetch, now: () => T0 });
  await (async () => { const s = createConnection(join(dir, 'notifications', 'send.sock')); s.write(JSON.stringify(makeRequest({ title: 'resume', level: 'alarm' })) + '\n'); await new Promise(r => s.on('data', r)); s.destroy(); })();
  await settled(dir); await first.close();
  assert.equal(calls.length, 1);
  let clock = T0 + 6000;
  const second = await startHost(dir, { channels: [channel], fetch, now: () => clock, retention: { ...RETENTION, readMs: 1000 } });
  t.after(() => second.close());
  await settled(dir, 2);
  assert.equal(calls.length, 2); assert.equal(calls[1].body.priority, 5);
  const page = await second.list();
  assert.equal(page.items[0].phone.status, 'sent');
  const db = new DatabaseSync(join(dir, 'notifications', 'inbox.sqlite')); t.after(() => db.close());
  assert.deepEqual({ ...db.prepare('SELECT attempts, receipt FROM deliveries').get() }, { attempts: 2, receipt: 'n_2' });
  second.markRead(1); clock += 1000; second.purge();
  assert.equal(db.prepare('SELECT count(*) AS n FROM notices').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries').get().n, 0);
});

test('startup reports a first delivery left pending without a due time instead of waiting forever', async t => {
  const dir = await temp(t), { fetch } = fakeFetch([{}]);
  const first = await startHost(dir, { channels: [channel], fetch, now: () => T0 });
  await (async () => { const s = createConnection(join(dir, 'notifications', 'send.sock')); s.write(JSON.stringify(makeRequest({ title: 'stale', level: 'alarm' })) + '\n'); await new Promise(r => s.on('data', r)); s.destroy(); })();
  await settled(dir); await first.close();
  const db = new DatabaseSync(join(dir, 'notifications', 'inbox.sqlite')); t.after(() => db.close());
  db.exec("UPDATE deliveries SET status='pending', next_at=NULL, error=NULL");
  const second = await startHost(dir, { channels: [channel], fetch, now: () => T0 }); t.after(() => second.close());
  assert.deepEqual({ ...db.prepare('SELECT status, error, next_at FROM deliveries').get() }, { status: 'failed', error: 'read', next_at: null });
  assert.equal((await second.list()).items[0].phone.status, 'failed');
});

test('test() pushes a transient message without storing a notice and reports the outcome', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.host.test('alarm'), { ok: true, receipt: 'n_1', error: null });
  assert.equal(f.calls[0].url, 'https://ntfy.example/'); assert.equal(f.calls[0].body.priority, 5); assert.equal(f.calls[0].body.title, 'DSH 手机推送测试');
  assert.match(f.calls[0].body.message, /闹钟（alarm）/);
  assert.equal((await f.host.list()).totalCount, 0); assert.equal(deliveries(f.dir).length, 0);
  await assert.rejects(f.host.test('info'), TypeError); await assert.rejects(f.host.test('loud'), TypeError);
  const g = await fixture(t, { script: [{ status: 400, body: 'nope' }] });
  assert.deepEqual(await g.host.test('notify'), { ok: false, receipt: null, error: 'HTTP 400: nope' });
  const h = await fixture(t, { channels: [] });
  assert.deepEqual(await h.host.test('notify'), { ok: false, error: 'unconfigured', receipt: null });
});

test('short delays ring at due time rather than being handed to ntfy as an immediate message',async t=>{
  const f=await fixture(t); const due=T0+5000;
  await send(f.dir,{title:'soon',level:'alarm',at:new Date(due).toISOString()});
  assert.equal(f.calls.length,0); assert.equal(deliveries(f.dir)[0].next_at,due);
  f.advance(5000); f.poke(); await settled(f.dir); assert.equal(f.calls.length,1); assert.equal(f.calls[0].body.delay,undefined);
});

test('slow HTTP cannot revive an acknowledged repeat or send stale queued rows', async t => {
  const requests = [], slow = Promise.withResolvers();
  const f = await fixture(t, { fetch: async (_, init) => {
    requests.push(JSON.parse(init.body).message);
    if (requests.length === 4) await slow.promise;
    return Response.json({id:'received'});
  } });
  for (const title of ['slow','read','keep']) await send(f.dir, { title, level:'alarm', repeat:'30x3' });
  await settled(f.dir,1,3);
  f.advance(30000); f.poke();
  await wait(() => requests.length === 4);
  try {
    assert.equal(f.host.ack(deliveries(f.dir)[0].ack_token).changed,1);
    assert.equal(f.host.markRead(2).changed,1);
  } finally { slow.resolve(); }
  await wait(() => deliveries(f.dir)[2].attempts === 2);
  assert.deepEqual(requests, ['slow','read','keep','slow','keep']);
  assert.deepEqual(deliveries(f.dir).slice(0,2).map(r => [r.attempts,r.next_at,r.repeat_left]),[[2,null,0],[1,null,0]]);
});

test('read during a failed first attempt prevents retries and a queued immediate post', async t => {
  const slow = Promise.withResolvers(), requests = [];
  const f = await fixture(t, { fetch: async (_, init) => {
    requests.push(JSON.parse(init.body).message);
    if (requests.length === 1) { await slow.promise; throw Error('network'); }
    return Response.json({id:'unexpected'});
  } });
  await send(f.dir, {title:'slow',level:'notify'});
  await wait(() => requests.length === 1);
  try {
    await send(f.dir, {title:'queued',level:'notify'});
    assert.equal(f.host.markAllRead().changed,2);
  } finally { slow.resolve(); }
  await settled(f.dir,1,2);
  assert.deepEqual(requests,['slow']);
  assert.deepEqual(deliveries(f.dir).map(r => [r.attempts,r.error,r.next_at]),[[1,'read',null],[0,'read',null]]);
});
