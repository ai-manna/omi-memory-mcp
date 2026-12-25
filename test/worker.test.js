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
