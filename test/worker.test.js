import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const env = {MCP_ACCESS_TOKEN:'x'.repeat(64), OMI_DEVELOPER_KEY:'omi_dev_testingkey'};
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

test('MCP initialize and authenticated discovery expose 12 tools, no delete', async()=>{
  const init=await (await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}})).json();
  assert.equal(init.result.protocolVersion,'2025-11-25');
  const list=await (await request('tools/list')).json();
  assert.equal(list.result.tools.length,12);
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

test('private create/duplicate/guarded update and refusal for stale or untagged records', async(t)=>{
  let rows=[],writes=0;
  t.mock.method(globalThis,'fetch',async(u,o)=>{
    assert.ok(String(u).startsWith('https://api.omi.me/v1/dev/user/memories'));
    assert.equal(o.redirect,'manual');
    if(o.method==='GET')return Response.json(rows);
    if(o.method==='POST'){writes++;const v={...JSON.parse(o.body),id:'mock1'};rows.push(v);return Response.json(v)}
    if(o.method==='PATCH'){writes++;rows[0]={...rows[0],...JSON.parse(o.body)};return Response.json(rows[0])}
    throw Error('unexpected method');
  });
  let a=await call('save_memory',{content:'mock test',source:'chatgpt'});
  assert.equal(a.status,'created');
  assert.equal(a.memory.visibility,'private');
  assert.ok(a.memory.tags.includes('ai-memory-bridge'));
  let b=await call('save_memory',{content:'mock test',source:'chatgpt'});
  assert.equal(b.status,'duplicate');
  assert.equal(writes,1);
  let d=await call('update_memory',{memory_id:'mock1',expected_content:'mock test',content:'mock update'});
  assert.equal(d.status,'updated');
  let e=await call('update_memory',{memory_id:'mock1',expected_content:'wrong',content:'bad'});
  assert.ok(e.error);
  rows.push({id:'foreign',content:'foreign',visibility:'private',tags:[]});
  let f=await call('update_memory',{memory_id:'foreign',expected_content:'foreign',content:'bad'});
  assert.ok(f.error);
  assert.equal(writes,2);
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
