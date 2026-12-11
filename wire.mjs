import {isAbsolute, join} from 'node:path';

// One UTF-8 JSON record and LF per connection. No paths, profile selection,
// client-supplied ids, timestamps or trusted sender identity on the wire.
export const MAX_FRAME = 49152;
// `info` stays in the inbox only; `notify` and `alarm` also reach the phone.
export const LEVELS = Object.freeze(['info', 'notify', 'alarm']);
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const REPEAT = /^(\d{1,5})x(\d{1,2})$/;
export function socketPath(dir) {
  if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) throw Error('Invalid profile directory');
  const path = join(dir,'notifications','send.sock');
  // Fail instead of silently binding a truncated sockaddr_un.sun_path.
  if (Buffer.byteLength(path) > (process.platform === 'linux' ? 107 : 103)) throw Error('Profile socket path too long');
  return path;
}
const own = (o,k) => Object.hasOwn(o,k);
function text(s,max,body=false) {
  return typeof s === 'string' && s.length <= max && s.isWellFormed() && !(body ? /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/u : /[\x00-\x1f\x7f]/u).test(s);
}
export function makeRequest(input) {
  const invalid = () => {throw Error('Invalid notification');};
  if (!input || typeof input !== 'object' || Array.isArray(input) || !own(input,'title') || Object.keys(input).some(k=>!['title','body','url','dedupeKey','level','at','repeat','previewMinutes'].includes(k))) invalid();
  const out = {v:1,op:'send',title:input.title};
  if (!text(out.title,200) || !out.title.trim()) invalid();
  if (own(input,'body')) { if (!text(input.body,4096,true)) invalid(); out.body=input.body; }
  if (own(input,'url')) {
    if (!text(input.url,2048) || !/^https:\/\//i.test(input.url) || /[\s\\]/u.test(input.url)) invalid();
    let u; try {u=new URL(input.url);} catch {invalid();}
    if (u.protocol!=='https:' || u.username || u.password || !u.hostname) invalid(); out.url=input.url;
  }
  if (own(input,'dedupeKey')) { if (!text(input.dedupeKey,256) || !input.dedupeKey.trim()) invalid(); out.dedupeKey=input.dedupeKey; }
  if (own(input,'level')) { if (!LEVELS.includes(input.level)) invalid(); if (input.level!=='info') out.level=input.level; }
  // Absolute ISO-8601 with an explicit offset; all levels share an inbox schedule, independent of phone routing.
  if (own(input,'at')) {
    if (typeof input.at!=='string' || !ISO_AT.test(input.at) || !Number.isFinite(Date.parse(input.at))) invalid();
    out.at=input.at;
  }
  if (own(input,'previewMinutes')) {
    if (!own(out,'at') || !Number.isInteger(input.previewMinutes) || input.previewMinutes<0 || input.previewMinutes>10080) invalid();
    out.previewMinutes=input.previewMinutes;
  }
  // `<interval-seconds>x<count>`: re-post an alarm until it is read or acknowledged.
  if (own(input,'repeat')) {
    if (input.level!=='alarm' || typeof input.repeat!=='string') invalid();
    const m=REPEAT.exec(input.repeat); if (!m) invalid();
    const interval=Number(m[1]), count=Number(m[2]);
    if (interval<30 || interval>86400 || count<1 || count>50) invalid();
    out.repeat=`${interval}x${count}`;
  }
  return out;
}
export function parseRequest(record) {
  if (!record || record.v!==1 || record.op!=='send') throw Error('Invalid request');
  const {v,op,...payload}=record; return makeRequest(payload);
}
// Phone channel server base URL without a trailing slash; `undefined` disables the channel.
export function normalizeServer(server) {
  if (typeof server!=='string') return undefined;
  let u; try {u=new URL(server);} catch {return undefined;}
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || (u.pathname!=='/' && u.pathname!=='')) return undefined;
  return `${u.protocol}//${u.host}`;
}
