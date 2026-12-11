#!/usr/bin/env node
import { createConnection } from 'node:net';
import { socketPath, makeRequest } from '../wire.mjs';

const usage = 'Usage: dsh-notify send --title TEXT [--body TEXT] [--url HTTPS_URL] [--dedupe-key KEY] [--level info|notify|alarm] [--at ISO8601 [--preview-minutes 0..10080]] [--repeat SECONDSxCOUNT] [--json]';
const fields = new Map([['--title','title'], ['--body','body'], ['--url','url'], ['--dedupe-key','dedupeKey'], ['--level','level'], ['--at','at'], ['--preview-minutes','previewMinutes'], ['--repeat','repeat']]);
class InputError extends Error {}
function parse(args) {
  if (args.shift() !== 'send') throw new InputError('Expected the send command.');
  const values = {}, seen = new Set();
  while (args.length) {
    const arg = args.shift(), i = arg.indexOf('='), flag = i === -1 ? arg : arg.slice(0,i);
    if (seen.has(flag)) throw new InputError('Duplicate option.');
    seen.add(flag);
    if (flag === '--json' && i === -1) continue;
    if (!fields.has(flag)) throw new InputError('Unknown option.');
    const value = i === -1 ? args.shift() : arg.slice(i+1);
    if (value === undefined || (i === -1 && value.startsWith('--'))) throw new InputError('Option requires a value (use --flag=value for text beginning with --).');
    if (flag === '--preview-minutes' && !/^\d+$/.test(value)) throw new InputError('--preview-minutes requires an integer from 0 to 10080.');
    values[fields.get(flag)] = flag === '--preview-minutes' ? Number(value) : value;
  }
  // Keep scheduled sends at notify and repeating sends at alarm unless explicitly set.
  if (values.repeat && !values.level) values.level = 'alarm';
  else if (values.at && !values.level) values.level = 'notify';
  let request;
  try { request = makeRequest(values); } catch { throw new InputError('Invalid notification fields; check title, lengths, HTTPS URL, level, at, preview-minutes (requires --at, 0..10080) and repeat.'); }
  return { request, json: seen.has('--json') };
}

// Whole-operation deadline (including connect and receipt), not a resettable idle timer.
function send(path, request) {
  return new Promise((resolve, reject) => {
    const s = createConnection({path});
    const timer = setTimeout(() => { s.destroy(); reject(new Error('Timed out awaiting notification receipt.')); }, 3000);
    const chunks = []; let bytes = 0, finished = false;
    function finish(err, value) {
      if (finished) return;
      finished = true; clearTimeout(timer); s.destroy();
      if (err) reject(err); else resolve(value);
    }
    s.once('error', () => finish(new Error('Cannot reach the notification host; check the plugin and current profile.')));
    s.once('close', () => finish(new Error('Connection closed without a confirmed receipt.')));
    s.once('connect', () => s.write(JSON.stringify(request)+'\n'));
    s.on('data', chunk => {
      const nl = chunk.indexOf(10), part = nl < 0 ? chunk : chunk.subarray(0,nl);
      bytes += part.length;
      if (bytes > 2048) return finish(new Error('Invalid notification receipt.'));
      chunks.push(part);
      if (nl < 0) return;
      let r;
      try { r = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return finish(new Error('Invalid notification receipt.')); }
      if (r?.status === 'error' && r.code === 'invalid_input') return finish(new InputError('The host rejected the notification fields.'));
      if (!['created','already_exists'].includes(r?.status) || !Number.isSafeInteger(r.id) || r.id <= 0) return finish(new Error('The host did not confirm a saved notification.'));
      finish(null,{status:r.status,id:r.id});
    });
  });
}
try {
  const args = process.argv.slice(2);
  if (['--help','-h'].includes(args.at(-1)) && (args.length === 1 || (args.length === 2 && args[0] === 'send'))) {
    console.log(usage + '\n  --preview-minutes N  Show this scheduled notice in the WebUI inbox N minutes before --at (default: 15; 0: only at due time).');
  } else {
    const { request, json } = parse(args);
    if (!process.env.DSH_PROFILE_DIR) throw new Error('DSH_PROFILE_DIR must identify the current DSH profile.');
    let path;
    try { path = socketPath(process.env.DSH_PROFILE_DIR); } catch { throw new Error('Invalid DSH profile socket path.'); }
    const r = await send(path, request);
    console.log(json ? JSON.stringify(r) : `${r.status} #${r.id}`);
  }
} catch (err) {
  console.error(err.message);
  if (err instanceof InputError) console.error(usage);
  process.exitCode = err instanceof InputError ? 2 : 1;
}
