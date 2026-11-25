import {isAbsolute, join} from 'node:path';

// One UTF-8 JSON record and LF per connection. No paths, profile selection,
// client-supplied ids, timestamps or trusted sender identity on the wire.
export const MAX_FRAME = 49152;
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
  if (!input || typeof input !== 'object' || Array.isArray(input) || !own(input,'title') || Object.keys(input).some(k=>!['title','body','url','dedupeKey'].includes(k))) invalid();
  const out = {v:1,op:'send',title:input.title};
  if (!text(out.title,200) || !out.title.trim()) invalid();
  if (own(input,'body')) { if (!text(input.body,4096,true)) invalid(); out.body=input.body; }
  if (own(input,'url')) {
    if (!text(input.url,2048) || !/^https:\/\//i.test(input.url) || /[\s\\]/u.test(input.url)) invalid();
    let u; try {u=new URL(input.url);} catch {invalid();}
    if (u.protocol!=='https:' || u.username || u.password || !u.hostname) invalid(); out.url=input.url;
  }
  if (own(input,'dedupeKey')) { if (!text(input.dedupeKey,256) || !input.dedupeKey.trim()) invalid(); out.dedupeKey=input.dedupeKey; }
  return out;
}
export function parseRequest(record) {
  if (!record || record.v!==1 || record.op!=='send') throw Error('Invalid request');
  const {v,op,...payload}=record; return makeRequest(payload);
}
