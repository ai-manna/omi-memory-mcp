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
  assert.equal(list.result.tools.length,15);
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
