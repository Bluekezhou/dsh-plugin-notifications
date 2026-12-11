import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {startHost} from '../host.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/dsh-notify.js', import.meta.url));

test('CLI scheduled notice survives restart and previews without phone push configured', async () => {
  const base = await realpath(tmpdir()), profile = await mkdtemp(join(base, 'dsh-inbox-window-'));
  const at = Date.now() + 3600000;
  let clock = at - 3600000, host;
  try {
    host = await startHost(profile, {now: () => clock});
    const {stdout} = await exec(process.execPath, [cli,'send','--title','Meeting','--preview-minutes','30','--at',new Date(at).toISOString(),'--json'], {env:{...process.env, DSH_PROFILE_DIR:profile}, timeout:5000});
    const {id} = JSON.parse(stdout);
    assert.deepEqual((await host.list()).items, []);
    await host.close(); host = undefined;
    clock = at - 30 * 60000;
    host = await startHost(profile, {now: () => clock});
    const preview = await host.list({unread:true});
    assert.equal(preview.items[0].id, id);
    assert.equal(preview.items[0].preview, true);
    assert.equal(preview.unreadCount, 0);
    clock = at;
    const due = await host.list({unread:true});
    assert.equal(due.items[0].id, id);
    assert.equal(due.items[0].preview, false);
    assert.equal(due.unreadCount, 1);
  } finally {
    await host?.close();
    if (dirname(profile) === base && profile.startsWith(join(base,'dsh-inbox-window-'))) await rm(profile,{recursive:true,force:true});
  }
});
test('CLI receipt survives Host restart, concurrent retries and read-state changes', async () => {
  const base = await realpath(tmpdir());
  const profile = await mkdtemp(join(base, 'dsh-inbox-e2e-'));
  const send = async () => JSON.parse((await exec(process.execPath, [cli,'send','--title','Nightly build','--dedupe-key','build:42','--json'], {env:{...process.env, DSH_PROFILE_DIR:profile}, timeout:5000})).stdout);
  let host;
  try {
    host = await startHost(profile);
    const receipts = await Promise.all(Array.from({length:6}, send));
    const {id} = receipts[0];
    assert.deepEqual(new Set(receipts.map(x => x.id)), new Set([id]));
    assert.equal(receipts.filter(x => x.status === 'created').length, 1);
    assert.equal(receipts.filter(x => x.status === 'already_exists').length, 5);
    assert.equal((await host.list()).unreadCount, 1);
    await host.close(); host = undefined;
    host = await startHost(profile);
    assert.deepEqual(await send(), {status:'already_exists', id});
    assert.equal((await host.list()).items[0].title, 'Nightly build');
    host.markRead(id);
    await host.close(); host = undefined;
    host = await startHost(profile);
    assert.equal((await host.list()).unreadCount, 0);
    assert.ok((await host.list()).items[0].readAt);
  } finally {
    await host?.close();
    if (dirname(profile) === base && profile.startsWith(join(base, 'dsh-inbox-e2e-'))) await rm(profile,{recursive:true,force:true});
  }
});
