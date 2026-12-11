import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { socketPath } from '../wire.mjs';

const cli=fileURLToPath(new URL('../bin/dsh-notify.js',import.meta.url));
async function run(args,profileDir='') {
  const p=spawn(process.execPath,[cli,...args],{env:{...process.env,DSH_PROFILE_DIR:profileDir},stdio:['ignore','pipe','pipe'],timeout:9000});
  let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);
  const [code]=await once(p,'close'); return {code,out,err};
}
async function fixture(t, respond) {
  const base=await realpath(tmpdir()),dir=await mkdtemp(join(base,'dsh-notify-cli-'));
  const path=socketPath(dir); await mkdir(dirname(path),{recursive:true});
  const received=[],sockets=new Set();
  const server=createServer(s=>{
    sockets.add(s);s.once('close',()=>sockets.delete(s));s.on('error',()=>{});
    let data='';s.setEncoding('utf8');s.on('data',part=>{data+=part;if(data.includes('\n')){received.push(JSON.parse(data));respond(s,received.length);}});
  });
  t.after(async()=>{ for(const s of sockets)s.destroy();if(server.listening)await new Promise(r=>server.close(r));if(dirname(dir)===base && dir.startsWith(join(base,'dsh-notify-cli-')))await rm(dir,{recursive:true,force:true}); });
  server.listen(path);await once(server,'listening');return {dir,received};
}

test('only title is required; whitespace and Unicode travel as a single value',async t=>{
  const {dir,received}=await fixture(t,s=>s.write('{"status":"created","id":7}\n'));
  const r=await run(['send','--title','构建 完成'],dir);
  assert.equal(r.code,0,r.err);assert.equal(r.out.trim(),'created #7');assert.equal(received[0].title,'构建 完成');
});
test('all flags produce one NDJSON request and sanitized structured receipts',async t=>{
  const {dir,received}=await fixture(t,(s,n)=>s.end(JSON.stringify({status:n===1?'created':'already_exists',id:42,raw:'never print'})+'\n'));
  const args=['send','--title=--title文字','--body','first\nsecond','--url=https://example.org/r','--dedupe-key','rc:1','--json'];
  for(const status of ['created','already_exists']){const r=await run(args,dir);assert.equal(r.code,0,r.err);assert.deepEqual(JSON.parse(r.out),{status,id:42});}
  assert.deepEqual(received[0],{v:1,op:'send',title:'--title文字',body:'first\nsecond',url:'https://example.org/r',dedupeKey:'rc:1'});
  assert.equal(received.length,2);
});
test('rejects malformed arguments as exit 2, without connecting',async()=>{
  for(const args of [[],['send'],['send','--title','  '],['send','--title'],['send','--title','x','--dedupe-key',''],['send','--title','x','--title','y'],['send','--title','x','--url','http://example.org'],['send','--title','x','--url','https://foo:pass@example.org'],['send','--title','a'.repeat(201)],['send','--title','x','--unknown'],['send','--title','x','--json=1'],
    ['send','--title','x','--level','loud'],['send','--title','x','--at','tomorrow'],['send','--title','x','--preview-minutes','15'], ...['','1.5','-1','NaN','10081'].map(n=>['send','--title','x','--at','2026-12-06T07:00:00+08:00',`--preview-minutes=${n}`]),['send','--title','x','--level','notify','--repeat','60x3'],['send','--title','x','--level','alarm','--repeat','5x3'],['send','--title','x','--repeat','60x99']]) {
    const r=await run(args);assert.equal(r.code,2,args.join(' '));assert.equal(r.out,'');
  }
  assert.equal((await run(['--help'])).code,0);
});
test('level, at and repeat travel on the wire; timing options infer the phone level',async t=>{
  const {dir,received}=await fixture(t,s=>s.write('{"status":"created","id":3}\n'));
  for(const args of [
    ['send','--title','ring','--level=alarm','--at','2026-12-06T07:00:00+08:00','--repeat','60x3'],
    ['send','--title','later','--at','2026-12-06T07:00:00+08:00'],
    ['send','--title','again','--repeat','120x2'],
    ['send','--title','quiet','--level','info','--at','2026-12-06T07:00:00+08:00'],
  ]) { const r=await run(args,dir); assert.equal(r.code,0,r.err); }
  assert.deepEqual(received[0],{v:1,op:'send',title:'ring',level:'alarm',at:'2026-12-06T07:00:00+08:00',repeat:'60x3'});
  assert.deepEqual(received[1],{v:1,op:'send',title:'later',level:'notify',at:'2026-12-06T07:00:00+08:00'});
  assert.deepEqual(received[2],{v:1,op:'send',title:'again',level:'alarm',repeat:'120x2'});
  assert.deepEqual(received[3],{v:1,op:'send',title:'quiet',at:'2026-12-06T07:00:00+08:00'});
});
test('missing/wrong profile and absent listener are operational failures',async()=>{
  for(const path of ['', 'relative-profile','/nonexistent-dsh-profile']) assert.equal((await run(['send','--title','test'],path)).code,1);
});
test('never confirms malformed, incomplete, oversize or rejected receipts',async t=>{
  const replies=['{broken}\n','{}','{"status":"error","code":"invalid_input"}\n','{"status":"error","code":"unavailable"}\n','{"status":"created","id":0}\n','X'.repeat(2050)+'\n'];
  const {dir}=await fixture(t,(s,n)=>s.end(replies[n-1]));
  for(const code of [1,1,2,1,1,1]){const r=await run(['send','--title','text','--json'],dir);assert.equal(r.code,code);assert.equal(r.out,'');}
});
test('bounds total runtime on a host that never completes a receipt',{timeout:10000},async t=>{
  const {dir}=await fixture(t,()=>{});const r=await run(['send','--title','text'],dir);assert.equal(r.code,1);assert.match(r.err,/timed out/i);
});
