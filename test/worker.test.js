import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {MemoryCoordinator} from '../src/worker.js';

const env = {MCP_ACCESS_TOKEN:'x'.repeat(64), OMI_DEVELOPER_KEY:'omi_dev_testingkey'};
function bindCoordinator(bindings){const map=new Map();const storage={async get(k){return map.get(k)},async put(k,v){if(typeof k==='string')map.set(k,v);else Object.entries(k).forEach(([a,b])=>map.set(a,b))}};const obj=new MemoryCoordinator({storage},bindings);bindings.MEMORY_COORDINATOR={idFromName:n=>n,get:()=>({fetch:r=>obj.fetch(r)})};return map;}
let ledger=bindCoordinator(env);
const endpoint = 'https://example.test/mcp';
async function request(method, params={}, auth='Bearer '+env.MCP_ACCESS_TOKEN, bindings=env, extra={}) {
  return worker.fetch(new Request(endpoint, {
    method:'POST', headers:{...(auth?{Authorization:auth}:{}), ...extra},
    body: JSON.stringify({jsonrpc:'2.0',id:1,method,params})
  }), bindings);
}
async function call(name,args={}) {
  const r=await request('tools/call',{name,arguments:args});
  const b=await r.json();
  return JSON.parse(b.result.content[0].text);
}

test('fail closed on missing/short credentials; reject absent or wrong token', async()=> {
  assert.equal((await request('tools/list',{},null,{})).status,503);
  assert.equal((await request('tools/list',{},null,{MCP_ACCESS_TOKEN:'short'})).status,503);
  assert.equal((await request('tools/list',{},null)).status,401);
  assert.equal((await request('tools/list',{},'Bearer wrong')).status,401);
  assert.equal((await request('tools/list',{},'Bearer '+env.MCP_ACCESS_TOKEN,env,{Origin:'https://other.test'})).status,403);
});

test('MCP initialize and authenticated discovery expose 15 tools, no delete', async()=>{
  const init=await (await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}})).json();
  assert.equal(init.result.protocolVersion,'2025-11-25');
  const list=await (await request('tools/list')).json();
  assert.equal(list.result.tools.length,18);
  assert.ok(!list.result.tools.some(t=>t.name.includes('delete')));
});

test('key status and read probes use only documented host and do not follow redirects', async(t)=>{
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    assert.ok(String(u).startsWith('https://api.omi.me/v1/dev/'));
    assert.equal(o.redirect,'manual');
    return new Response(JSON.stringify(o.headers.Authorization?(String(u).endsWith('/key')?{scopes:['memories:read','memories:write']}:[]):{error:'authentication required'}),{status:o.headers.Authorization?200:401});
  });
  const result=await call('get_connection_status');
  assert.equal(result.network_probe.http_status,401);
  assert.equal(result.authenticated_key_probe.ok,true);
  assert.equal(result.memory_write_scope,true);
  assert.equal(result.read_probes.length,5);
  assert.ok(result.read_probes.every(p=>p.ok));
});

test('current facts support source attribution, chronological immutable revisions, and stale conflict refusal', async(t)=>{
  ledger=bindCoordinator(env);
  let rows=[],writes=0,patches=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    assert.ok(String(u).startsWith('https://api.omi.me/v1/dev/user/memories'));
    assert.equal(o.redirect,'manual');
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){writes++;const v={...JSON.parse(o.body),id:'mock'+writes,created_at:new Date().toISOString()};rows.unshift(v);return Response.json(v)}
    if(o.method==='PATCH'){patches++;throw Error('history must not be edited')}
    throw Error('unexpected method');
  });
  const a=await call('sync_memory',{mode:'current',topic_key:'test.goal',content:'Test goal A',source:'chatgpt',effective_at:'2026-01-01',evidence:'user_confirmed'});
  assert.equal(a.status,'created'); assert.equal(a.memory.visibility,'private'); assert.equal(a.memory.source,'chatgpt');
  const b=await call('sync_memory',{mode:'current',topic_key:'test.goal',content:'Test goal B',source:'claude',evidence:'user_confirmed',effective_at:'2026-01-02',memory_id:a.memory.id,expected_content:a.memory.content});
  assert.equal(b.status,'updated');assert.equal(b.previous_memory_id,a.memory.id);assert.equal(b.memory.source,'claude');assert.notEqual(b.memory.id,a.memory.id);
  const stale=await call('update_memory',{memory_id:a.memory.id,expected_content:a.memory.content,content:'stale update',source:'grokbot',evidence:'user_confirmed'});
  assert.match(stale.error,/Stale/);
  const h=await call('get_memory_history',{topic_key:'test.goal'});assert.equal(h.current.id,b.memory.id);assert.equal(h.history.length,2);assert.equal(h.history[0].content,'Test goal A');assert.equal(h.history[0].memory_state,'superseded');
  assert.equal(patches,0);assert.equal(writes,2);
  const history=await call('get_memories',{limit:10});assert.equal(history.memories.find(x=>x.id===a.memory.id).memory_state,'superseded');
});

test('legacy event save deduplicates across agents; events are immutable and credentials/excluded terms refused',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});if(o.method==='POST'){const v={...JSON.parse(o.body),id:'ev'+(++writes)};rows.unshift(v);return Response.json(v)}throw Error('unexpected method')});
  const a=await call('save_memory',{content:'Test milestone',source:'chatgpt'});
  const b=await call('save_memory',{content:'Test milestone',source:'grokbot'});
  assert.equal(a.status,'created');assert.equal(b.status,'duplicate');assert.equal(writes,1);
  assert.match((await call('update_memory',{memory_id:a.memory.id,expected_content:a.memory.content,content:'change',source:'claude',evidence:'verified'})).error,/immutable/);
  assert.match((await call('save_memory',{content:'password: EXAMPLE123456',source:'chatgpt'})).error,/credential/);
  env.MEMORY_EXCLUDED_TERMS='["excluded-topic"]';
  assert.match((await call('save_memory',{content:'excluded-topic project',source:'chatgpt'})).error,/excluded/);
  delete env.MEMORY_EXCLUDED_TERMS;assert.equal(writes,1);
});

test('concurrent current updates serialize; only one revision wins',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});if(o.method==='POST'){await new Promise(r=>setTimeout(r,5));const v={...JSON.parse(o.body),id:'co'+(++writes)};rows.unshift(v);return Response.json(v)}throw Error('unexpected method')});
  const a=await call('sync_memory',{mode:'current',topic_key:'test.concurrent',content:'initial',source:'chatgpt',effective_at:'2026-01-01',evidence:'verified'});
  const args={memory_id:a.memory.id,expected_content:'initial',evidence:'user_confirmed',effective_at:'2026-01-02'};
  const results=await Promise.all([call('update_memory',{...args,source:'claude',content:'first'}),call('update_memory',{...args,source:'grokbot',content:'second'})]);
  assert.equal(results.filter(x=>x.status==='updated').length,1);assert.equal(results.filter(x=>x.error).length,1);assert.equal(writes,2);
});

test('ambiguous POST fails closed; repeated request never blindly creates again',async(t)=>{
  ledger=bindCoordinator(env);let writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{if(o.method==='GET')return Response.json([],{headers:{'X-Omi-Has-More':'false'}});if(o.method==='POST'){writes++;return Response.json({error:'unknown'},{status:500})}throw Error('unexpected method')});
  const a={content:'ambiguous event',source:'chatgpt'};
  assert.match((await call('save_memory',a)).error,/HTTP 500/);
  assert.match((await call('save_memory',a)).error,/uncertain/);assert.equal(writes,1);
});

test('reject upstream redirect without following it', async(t)=>{
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    assert.equal(o.redirect,'manual');
    return new Response(null,{status:307,headers:{Location:'https://other.test'}});
  });
  const s=await call('get_connection_status');
  assert.equal(s.network_probe.http_status,307);
  assert.match(s.authenticated_key_probe.error,/HTTP 307/);
  const w=await call('save_memory',{content:'mock',source:'chatgpt'});
  assert.match(w.error,/HTTP 307/);
});

test('history hydrates a newly created revision absent from default feed using category list',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    const url=new URL(u);
    if(o.method==='GET')return Response.json(url.searchParams.has('categories')?rows:rows.filter(r=>r.id!=='hyd2'),{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){const v={...JSON.parse(o.body),id:'hyd'+(++writes)};rows.unshift(v);return Response.json(v)}
    throw Error('unexpected');
  });
  const a=await call('sync_memory',{mode:'current',topic_key:'test.hydration',content:'prior',source:'chatgpt',effective_at:'2026-01-01',evidence:'verified',category:'manual'});
  const b=await call('sync_memory',{mode:'current',topic_key:'test.hydration',memory_id:a.memory.id,expected_content:a.memory.content,content:'current',source:'chatgpt',effective_at:'2026-01-02',evidence:'verified'});
  const history=await call('get_memory_history',{topic_key:'test.hydration'});
  assert.equal(history.current.id,b.memory.id);
  assert.deepEqual(history.history.map(x=>x.memory_state),['superseded','current']);
});

test('upstream normalization can exceed 500 chars; exact prior text still allows revision',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){const p=JSON.parse(o.body);const v={...p,content:writes===0?'x'.repeat(550):p.content,id:'normalized'+(++writes)};rows.unshift(v);return Response.json(v)}
    throw Error('unexpected');
  });
  const a=await call('sync_memory',{mode:'current',topic_key:'test.normalization',content:'short input',source:'chatgpt',effective_at:'2026-01-01',evidence:'verified'});
  assert.equal(a.memory.content.length,550);
  const b=await call('sync_memory',{mode:'current',topic_key:'test.normalization',memory_id:a.memory.id,expected_content:a.memory.content,content:'short new input',source:'chatgpt',effective_at:'2026-01-02',evidence:'verified'});
  assert.equal(b.status,'updated');assert.equal(b.previous_memory_id,a.memory.id);
});

test('long logical memory splits, rehydrates from part search hit, and preserves revision history',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0,patches=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    const url=new URL(u);
    if(o.method==='GET'){
      if(url.pathname.endsWith('/search'))return Response.json({memories:rows.filter(r=>r.tags.includes('chunk:2/3')).map(({id,content})=>({id,content}))});
      return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    }
    if(o.method==='POST'){const body=JSON.parse(o.body);assert.ok(body.content.length<=500);assert.equal(body.visibility,'private');const v={...body,id:'long'+(++writes)};rows.unshift(v);return Response.json(v)}
    if(o.method==='PATCH'){patches++;throw Error('must not mutate Omi records')}
    throw Error('unexpected');
  });
  const text='A useful test observation with several words and numbers 12345. '.repeat(20).trim();
  const a=await call('sync_memory',{mode:'current',topic_key:'test.long',content:text,source:'chatgpt',effective_at:'2026-01-01',evidence:'verified',category:'manual'});
  assert.equal(a.status,'created');assert.equal(a.memory.part_count,3);assert.equal(a.memory.content.replace(/\s+/g,' '),text.replace(/\s+/g,' '));assert.equal(writes,3);
  const list=await call('get_memories',{limit:25});assert.equal(list.memories.length,1);assert.equal(list.memories[0].id,a.memory.id);
  const found=await call('search_memories',{query:'test',limit:5});assert.equal(found.memories.length,1);assert.equal(found.memories[0].id,a.memory.id);assert.equal(found.memories[0].content,a.memory.content);
  const b=await call('sync_memory',{mode:'current',topic_key:'test.long',memory_id:a.memory.id,expected_content:a.memory.content,content:'A short replacement',source:'grokbot',effective_at:'2026-01-02',evidence:'verified'});
  assert.equal(b.status,'updated');assert.equal(patches,0);
  const h=await call('get_memory_history',{topic_key:'test.long'});assert.equal(h.current.id,b.memory.id);assert.equal(h.history.length,2);assert.equal(h.history[0].content,a.memory.content);assert.equal(h.history[0].memory_state,'superseded');
});

test('rate-limited partial logical memory is hidden, cooldown enforced, and identical retry resumes only missing parts',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0,attempts=0;let now=Date.now();t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){attempts++;const p=JSON.parse(o.body);if(attempts===2)return Response.json({error:'rate limit'},{status:429,headers:{'Retry-After':'60'}});const v={...p,id:'resume'+(++writes)};rows.unshift(v);return Response.json(v);}
    throw Error('unexpected');
  });
  const content='Rate limit test sentence with useful words. '.repeat(26).trim();
  const a={mode:'current',topic_key:'test.resume',content,source:'chatgpt',effective_at:'2026-01-01',evidence:'verified',category:'manual'};
  assert.match((await call('sync_memory',a)).error,/HTTP 429/);assert.equal(writes,1);
  const initial=await call('get_memories',{limit:25});assert.equal(initial.memories.length,0);assert.ok(initial.pending_parts_omitted);
  assert.match((await call('sync_memory',a)).error,/rate-limited/i);assert.equal(attempts,2);
  now+=61000;
  const b=await call('sync_memory',a);assert.equal(b.status,'created');assert.equal(b.memory.part_count,3);assert.equal(writes,3);assert.equal(attempts,4);
  const h=await call('get_memory_history',{topic_key:'test.resume'});assert.equal(h.current.id,b.memory.id);
});

test('ambiguous mid-group write never publishes or overwrites previous logical state',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],attempts=0,writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){attempts++;if(attempts===3)return Response.json({error:'unknown'},{status:500});const v={...JSON.parse(o.body),id:'partial'+(++writes)};rows.unshift(v);return Response.json(v);}
    throw Error('unexpected');
  });
  const a=await call('sync_memory',{mode:'current',topic_key:'test.partial',content:'prior current',source:'chatgpt',effective_at:'2026-01-01',evidence:'verified'});
  const p={mode:'current',topic_key:'test.partial',memory_id:a.memory.id,expected_content:a.memory.content,content:'New long note with useful detail. '.repeat(35).trim(),source:'chatgpt',effective_at:'2026-01-02',evidence:'verified'};
  assert.match((await call('sync_memory',p)).error,/HTTP 500/);
  const h=await call('get_memory_history',{topic_key:'test.partial'});assert.equal(h.current.id,a.memory.id);
  assert.match((await call('sync_memory',p)).error,/uncertain/);assert.equal(attempts,3);
  const r=await call('get_memories',{limit:25});assert.equal(r.memories.length,1);assert.equal(r.memories[0].id,a.memory.id);
});

test('known pre-upgrade 429 can be resumed only with operator fingerprint and elapsed cooldown',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0,now=Date.now();
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){const v={...JSON.parse(o.body),id:'recovery'+(++writes)};rows.unshift(v);return Response.json(v);}
    throw Error('unexpected');
  });
  const a={mode:'current',topic_key:'test.old429',content:'Definitive 429 test only',source:'chatgpt',effective_at:'2026-01-01',evidence:'verified',category:'manual'};
  const f=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['current',a.topic_key,'',a.content,'']))))).map(b=>b.toString(16).padStart(2,'0')).join('');
  ledger.set('op:'+f,{state:'pending',at:new Date(now-120000).toISOString(),old:null});ledger.set('pending:topic:'+a.topic_key,f);
  env.MEMORY_LEGACY_429_RECOVERY=JSON.stringify({[f]:new Date(now+86400000).toISOString()});
  assert.match((await call('sync_memory',a)).error,/legacy write/);assert.equal(writes,0);
  now+=15*60*1000;
  const v=await call('sync_memory',a);assert.equal(v.status,'created');assert.equal(writes,1);
  delete env.MEMORY_LEGACY_429_RECOVERY;
});

test('maximum logical length, multi-byte splitting, and full-input secret detection',async(t)=>{
  ledger=bindCoordinator(env);let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
    if(o.method==='POST'){const p=JSON.parse(o.body);assert.ok(p.content.length<=500);const v={...p,id:'unicode'+(++writes)};rows.unshift(v);return Response.json(v);}
    throw Error('unexpected');
  });
  const a=await call('save_memory',{source:'chatgpt',content:'測試🐶 '.repeat(300).trim()});assert.equal(a.status,'created');assert.ok(a.memory.part_count>1);
  const before=writes;
  assert.match((await call('save_memory',{source:'chatgpt',content:'x'.repeat(4001)})).error,/4000/);
  assert.match((await call('save_memory',{source:'chatgpt',content:'safe words '.repeat(50)+'password: EXAMPLE123456'})).error,/credential/);
  assert.equal(writes,before);
});

test('shared rolling read budget survives multiple callers',async t=>{
 const map=bindCoordinator(env);
 let count=0;
 t.mock.method(globalThis,'fetch',async()=>{count++;return Response.json([])});
 map.set('traffic',{memoryRead:{hits:Array(107).fill(Date.now())}});
 const pair=await Promise.all([call('get_memories',{limit:1}),call('get_memories',{limit:2})]);
 assert.equal(count,1);assert.match(pair[1].error,/budget paused/);
});

test('private warm cache avoids duplicate reads and expires',async t=>{
 bindCoordinator(env);let count=0,now=Date.now();
 t.mock.method(Date,'now',()=>now);
 t.mock.method(globalThis,'fetch',async()=>{count++;return Response.json([])});
 await call('get_memories');await call('get_memories');assert.equal(count,1);
 now+=31000;await call('get_memories');assert.equal(count,2);
});

function durable(){
 const m=new Map();let alarm;
 const storage={get:async k=>structuredClone(m.get(k)),put:async(k,v)=>{
 if(typeof k==='string')m.set(k,structuredClone(v));else for(const [a,b] of Object.entries(k))m.set(a,structuredClone(b))
 },delete:async k=>m.delete(k),list:async({prefix})=>new Map([...m].filter(([k])=>k.startsWith(prefix))),
 setAlarm:async n=>alarm=n,getAlarm:async()=>alarm};
 const instance=()=>new MemoryCoordinator({storage},env);
 const obj=instance();env.MEMORY_COORDINATOR={idFromName:n=>n,get:()=>obj};
 return {instance,m,alarm:()=>alarm};
}
const event={mode:'event',content:'retry example',source:'chatgpt',effective_at:'2026-12-25',evidence:'verified'};
test('DO alarm resumes a definite rejection after coordinator restart',async t=>{
 let now=Date.now(),attempt=0;t.mock.method(Date,'now',()=>now);
 const d=durable();
 t.mock.method(globalThis,'fetch',async(u,o)=>o.method==='GET'?Response.json([]):
 ++attempt===1?new Response('',{status:429,headers:{'Retry-After':'60'}}):Response.json({...JSON.parse(o.body),id:'ok1'}));
 const a=await call('sync_memory',event);assert.equal(a.status,'queued');
 assert.equal((await call('sync_memory',event)).job_id,a.job_id);
 now=d.alarm()+1;await d.instance().alarm();
 assert.equal(attempt,2);assert.equal(d.m.get('job-log')[0].status,'committed');
});

test('usage reports physical requests without disclosing bodies',async t=>{
 durable();t.mock.method(globalThis,'fetch',async()=>Response.json([]));
 await call('search_memories',{query:'never disclose'});
 const result=await call('get_api_usage');
 assert.equal(result.windows.memoryRead.remaining,107);
 assert.ok(!JSON.stringify(result).includes('never disclose'));
});

test('two events share a scan and multipart content uses one batch',async t=>{
 durable();let reads=0,writes=0;
 t.mock.method(globalThis,'fetch',async(u,o)=>{
   if(o.method==='GET'){reads++;return Response.json([])}
   const b=JSON.parse(o.body);writes++;
   if(u.endsWith('/batch'))return Response.json({memories:b.memories.map((m,i)=>({...m,id:'b'+i}))});
   return Response.json({...b,id:'single'});
 });
 const r=await call('sync_events',{events:[event,{...event,content:'a'.repeat(480)+'b'.repeat(50)}]});
 assert.ok(r.results,JSON.stringify(r));assert.deepEqual(r.results.map(x=>x.status),['created','created']);assert.equal(reads,1);assert.equal(writes,2);
});

import {DatabaseSync} from 'node:sqlite';
function sqlite(){
 const db=new DatabaseSync(':memory:');
 return {prepare(sql){const st=db.prepare(sql);let a=[];
 return {bind(...v){a=v;return this},run:()=>st.run(...a),all:()=>({results:st.all(...a)})}},
 batch:ops=>ops.map(x=>x.run())};
}
test('D1 write-through and reconciliation preserve private search, exclude outsiders and prune deletions',async t=>{
 env.MEMORY_DB=sqlite();t.after(()=>delete env.MEMORY_DB);
 const d=durable();let rows=[],requests=0;
 t.mock.method(globalThis,'fetch',async(u,o)=>{
   requests++;if(o.method==='GET')return Response.json(rows);
   const row={...JSON.parse(o.body),id:'local1'};rows.push(row);return Response.json(row)
 });
 const result=await call('sync_memory',event);
 assert.equal(result.mirror,'synced');
 const query=()=>call('search_memory_mirror',{query:'RETRY example'});
 const n=requests;assert.equal((await call("search_memories",{query:"mirror:retry"})).memories.length,1);assert.equal((await query()).memories.length,1);assert.equal(requests,n);
 rows=[{...rows[0],id:'unrelated',tags:[]}];
 await d.instance().refresh();assert.equal((await query()).memories.length,0);
});
test('an offline mirror cannot turn a committed POST into a failed write',async t=>{
 env.MEMORY_DB={prepare(){throw Error('database unavailable')}};t.after(()=>delete env.MEMORY_DB);
 durable();t.mock.method(globalThis,'fetch',async(u,o)=>Response.json(o.method==='GET'?[]:{...JSON.parse(o.body),id:'ok'}));
 const r=await call('sync_memory',event);assert.equal(r.status,'created');assert.equal(r.mirror,'pending');
});

test('an ambiguous native batch does not get an automatic retry',async t=>{
 const d=durable();let posts=0;
 t.mock.method(globalThis,'fetch',async(u,o)=>{
   if(o.method==='GET')return Response.json([]);
   posts++;throw Error('connection lost')
 });
 const a={...event,content:'a'.repeat(480)+'b'.repeat(123)};
 assert.match((await call('sync_memory',a)).error,/unknown/);
 assert.match((await call('sync_memory',a)).error,/Uncertain batch/);
 assert.equal(posts,1);assert.equal(d.alarm(),undefined);
});
test('D1 withholds superseded records even when the mirror is stale',async t=>{
 env.MEMORY_DB=sqlite();t.after(()=>delete env.MEMORY_DB);
 const d=durable();t.mock.method(globalThis,'fetch',async(u,o)=>Response.json(o.method==='GET'?[]:{...JSON.parse(o.body),id:'old'}));
 await call('sync_memory',event);d.m.set('next:old','new');
 assert.deepEqual((await call('search_memory_mirror',{query:'retry'})).memories,[]);
});

function primarySetup(t){
 env.MEMORY_DB=sqlite();env.MEMORY_PRIMARY="1";t.after(()=>{delete env.MEMORY_DB;delete env.MEMORY_PRIMARY;});
 const d=durable();d.m.set('refreshed',Date.now());return d;
}
test('D1-first accepts, searches, lists and reads history with no upstream requests during cooldown',async t=>{
 const d=primarySetup(t);let calls=0;
 d.m.set('traffic',{memoryRead:{hits:Array(108).fill(Date.now())}});
 t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('upstream unavailable')});
 const a=await call('sync_memory',{mode:'current',topic_key:'test.primary',content:'Local pending blue lantern',source:'chatgpt',evidence:'user_confirmed',effective_at:'2026-12-25'});
 assert.equal(a.status,'queued');assert.equal(a.local_committed,true);assert.equal(a.committed,false);assert.equal(a.memory.sync_status,'pending');assert.equal(calls,0);
 const h=await call('get_memory_history',{topic_key:'test.primary'});assert.equal(h.current.id,a.memory.id);
 const s=await call('search_memories',{query:'blue lantern'});assert.equal(s.memories[0].id,a.memory.id);
 const m=await call('get_memories');assert.equal(m.memories[0].id,a.memory.id);
 const live=await call('get_memories',{live:true});assert.match(live.error,/budget paused/);
 assert.equal(calls,0);
 assert.equal((await call('get_api_usage')).primary.pending[0].id,a.memory.id);
});
test('D1 journal provides stable ID and exact local text after normalized Omi commit; dependent queued revision maps upstream IDs',async t=>{
 let now=Date.now(),calls=0,posts=0,rows=[];t.mock.method(Date,'now',()=>now);
 const d=primarySetup(t);
 t.mock.method(globalThis,'fetch',async(u,o)=>{
   calls++;if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
   const v={...JSON.parse(o.body),content:'Normalized '+JSON.parse(o.body).content,id:'remote'+(++posts),created_at:new Date(now).toISOString()};
   rows.unshift(v);return Response.json(v)
 });
 const a=await call('sync_memory',{mode:'current',topic_key:'test.localrevision',content:'Original local wording',source:'chatgpt',evidence:'user_confirmed',effective_at:'2026-12-25'});
 assert.equal(a.status,'queued');assert.equal(calls,0);
 now+=10;
 const b=await call('sync_memory',{mode:'current',topic_key:'test.localrevision',memory_id:a.memory.id,expected_content:a.memory.content,content:'New local wording',source:'grokbot',evidence:'user_confirmed',effective_at:'2026-12-25T23:00:00Z'});
 assert.equal(b.status,'queued');assert.equal(calls,0);
 const stale=await call('update_memory',{memory_id:a.memory.id,expected_content:a.memory.content,content:'Stale revision',source:'claude',evidence:'user_confirmed'});assert.match(stale.error,/Stale/);
 let h=await call('get_memory_history',{topic_key:'test.localrevision'});assert.equal(h.current.id,b.memory.id);assert.equal(h.history.length,2);assert.equal(h.history[0].memory_state,'superseded');
 now=d.alarm()+1;await d.instance().alarm();assert.equal(posts,1);
 now=d.alarm()+1;await d.instance().alarm();assert.equal(posts,2);
 h=await call('get_memory_history',{topic_key:'test.localrevision'});assert.equal(h.current.id,b.memory.id);assert.equal(h.current.content,'New local wording');assert.equal(h.current.sync_status,'synced');assert.equal(h.current.omi_id,'remote2');
 assert.equal((await call('search_memories',{query:'local wording'})).memories.length,1);
 assert.equal((await call('get_memories')).memories.length,1);
 assert.ok(rows[0].tags.includes('supersedes:remote1'));
});
test('D1 outbox persists on definite 429 and remains readable after restart; ambiguity never blind retries',async t=>{
 let now=Date.now(),posts=0,rows=[];t.mock.method(Date,'now',()=>now);const d=primarySetup(t);
 t.mock.method(globalThis,'fetch',async(u,o)=>{
   if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});
   if(++posts===1)return new Response('',{status:429,headers:{'Retry-After':'60'}});
   throw Error('connection dropped; ambiguous outcome')
 });
 const a=await call('sync_memory',event);
 assert.equal(a.local_committed,true);
 now=d.alarm()+1;await d.instance().alarm();assert.equal(posts,1);
 assert.equal((await call('get_memory_history',{memory_id:a.memory.id})).current.sync_status,'pending');
 now=d.alarm()+1;await d.instance().alarm();assert.equal(posts,2);
 assert.equal((await call('get_memory_history',{memory_id:a.memory.id})).current.sync_status,'needs_review');
 now+=60000;await d.instance().alarm();assert.equal(posts,2);
 assert.equal((await call('sync_memory',event)).status,'duplicate');
});
test('D1 primary retains exclusions, credential guard, and refuses unknown topic when snapshot is uninitialized',async t=>{
 const d=primarySetup(t);env.MEMORY_EXCLUDED_TERMS='["excluded-topic"]';t.after(()=>delete env.MEMORY_EXCLUDED_TERMS);let writes=0;
 t.mock.method(globalThis,'fetch',async()=>{writes++;throw Error('unexpected')});
 assert.match((await call('save_memory',{content:'password: EXAMPLE123456',source:'chatgpt'})).error,/credential/);
 assert.match((await call('save_memory',{content:'excluded-topic private note',source:'chatgpt'})).error,/excluded/);
 d.m.delete('refreshed');
 assert.match((await call('sync_memory',event)).error,/snapshot not ready/);
 assert.equal(writes,0);
});
test('D1 primary adopts a pre-migration memory without overwriting its prior snapshot',async t=>{
 const d=primarySetup(t);let rows=[],writes=0;
 t.mock.method(globalThis,'fetch',async(u,o)=>{if(o.method==='GET')return Response.json(rows,{headers:{'X-Omi-Has-More':'false'}});const m={...JSON.parse(o.body),id:'remote'+(++writes),created_at:new Date().toISOString()};rows.unshift(m);return Response.json(m)});
 // Seed via old mode first and then switch D1 primary on.
 delete env.MEMORY_PRIMARY;
 const a=await call('sync_memory',{mode:'current',topic_key:'test.legacy',content:'Old source text',source:'chatgpt',evidence:'user_confirmed',effective_at:'2026-12-25'});
 assert.equal(a.status,'created');env.MEMORY_PRIMARY="1";
 const b=await call('sync_memory',{mode:'current',topic_key:'test.legacy',memory_id:a.memory.id,expected_content:a.memory.content,content:'New source text',source:'chatgpt',evidence:'user_confirmed',effective_at:'2026-12-25T23:00:00Z'});
 assert.equal(b.status,'queued');assert.equal(writes,1);
 const h=await call('get_memory_history',{topic_key:'test.legacy'});assert.equal(h.current.id,b.memory.id);assert.equal(h.history[0].content,'Old source text');assert.equal(h.history[0].memory_state,'superseded');
});

test('primary batch returns individual accepted local records without a remote scan',async t=>{
 primarySetup(t);let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('no upstream')});
 const a=await call('sync_events',{events:[event,{...event,content:'A second independently accepted event'}]});
 assert.equal(a.results.length,2);assert.ok(a.results.every(x=>x.local_committed===true&&x.status==='queued'));assert.equal(calls,0);
 assert.equal((await call('get_memories')).memories.length,2);
});
test('primary D1 failure does not secretly fall back to upstream writes',async t=>{
 const d=primarySetup(t);env.MEMORY_DB={prepare(){throw Error('D1 unavailable')}};let writes=0;
 t.mock.method(globalThis,'fetch',async()=>{writes++;throw Error('unexpected upstream')});
 assert.match((await call('sync_memory',event)).error,/D1 unavailable/);assert.equal(writes,0);
});
test('live list still retrieves unclassified native Omi records, without copying them into D1',async t=>{
 primarySetup(t);let calls=0;
 t.mock.method(globalThis,'fetch',async(u,o)=>{calls++;return Response.json([{id:'native-one',visibility:'private',content:'Native captured fact',tags:[]}],{headers:{'X-Omi-Has-More':'false'}})});
 const local=await call('get_memories');assert.equal(local.memories.length,0);assert.equal(calls,0);
 const live=await call('get_memories',{live:true});assert.equal(live.memories[0].id,'native-one');assert.equal(calls,1);
});
