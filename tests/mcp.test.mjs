import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {createApplication} from '../server/server.mjs';
import {tokenVault} from '../server/calendar.mjs';

const requireServer = createRequire(new URL('../server/package.json', import.meta.url));
const permissions = ['tasks:read','tasks:write','calendar:read'];
const testDay=new Date().toISOString().slice(0,10);
const dayAtOffset=offset=>new Date(Date.parse(testDay)+offset*86400000).toISOString().slice(0,10);
const previousDay=dayAtOffset(-1);
const nextDay=dayAtOffset(1);

async function fixture(t) {
  const pushes=[];
  const google={
    authorization:state=>'https://accounts.google.com/test?state='+state,
    exchange:async id=>({id,refresh:'fixture-refresh'}),
    calendars:async()=>[{id:'fixture',title:'Test calendar'}],
    events:async()=>[
      {id:'private-id',title:'夜をまたぐ予定',start:previousDay+'T12:00:00Z',end:previousDay+'T16:00:00Z',location:'private address',description:'private body'},
      {id:'end-midnight',title:'前日に終了',start:previousDay+'T12:00:00Z',end:previousDay+'T15:00:00Z'},
      {id:'whole-day',title:'終日',start:testDay,end:nextDay},
      {id:'outside',title:'対象外',start:nextDay,end:dayAtOffset(2)}
    ]
  };
  const server=createApplication({database:':memory:',google,vault:tokenVault(Buffer.alloc(32)),
    push:async(id,urgent,revision)=>{pushes.push({id,urgent,revision});}});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const call=async(path,token,body)=>{
    const response=await fetch(base+path,{
      method:body===undefined?'GET':'POST',
      headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body)
    });
    return {status:response.status,headers:response.headers,value:await response.json()};
  };
  const signIn=async(id='mcp-user')=>{
    const init=(await call('/api/auth/start',null,{})).value;
    assert.equal((await fetch(base+'/auth/google?'+new URLSearchParams({state:init.state,code:id}))).status,200);
    const result=await call('/api/auth/poll',null,{state:init.state,key:init.key});
    assert.equal(result.status,200);
    return result.value.token;
  };
  const issue=async(session,scopes=permissions)=>{
    const result=await call('/api/mcp/keys',session,{action:'create',label:'MCP fixture',scopes,timeZone:'Asia/Tokyo'});
    assert.equal(result.status,200);
    return result.value;
  };
  const connect=async token=>{
    const {Client}=requireServer('@modelcontextprotocol/sdk/client/index.js');
    const {StreamableHTTPClientTransport}=requireServer('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client=new Client({name:'todo-test',version:'1.0.0'});
    const transport=new StreamableHTTPClientTransport(new URL(base+'/mcp'),{
      requestInit:{headers:{Authorization:'Bearer '+token}}
    });
    await client.connect(transport);
    t.after(()=>client.close());
    return client;
  };
  return {base,call,signIn,issue,connect,pushes};
}

test('MCP credentials require a device session and obey scope, ownership, origin and revocation',async t=>{
  const {base,call,signIn,issue,connect}=await fixture(t);
  const owner=await signIn();
  assert.deepEqual((await call('/api/mcp/keys',owner)).value,{keys:[]});
  assert.equal((await call('/api/mcp/keys',null,{})).status,401);
  const rejected=await call('/api/mcp/keys',owner,{action:'create',label:'Bad',scopes:['all'],timeZone:'Asia/Tokyo'});
  assert.equal(rejected.status,400);
  const {key,token}=await issue(owner,['tasks:read']);
  assert.equal((await call('/api/snapshot',token)).status,401);
  assert.equal((await call('/api/mcp/keys',token)).status,401);
  const list=await call('/api/mcp/keys',owner);
  assert.deepEqual(list.value,{keys:[key]});
  assert.ok(!JSON.stringify(list.value).includes(token));
  const noKey=await call('/mcp',owner,{jsonrpc:'2.0',id:1,method:'tools/list'});
  assert.equal(noKey.status,401);
  assert.match(noKey.headers.get('www-authenticate'),/Bearer/);
  const deniedOrigin=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,Origin:'https://other.example'}});
  assert.equal(deniedOrigin.status,403);
  const oversized=await fetch(base+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify('x'.repeat(33000))});
  assert.equal(oversized.status,413);
  const client=await connect(token);
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name),['list_tasks']);
  const unauthorized=await client.callTool({name:'create_task',arguments:{title:'Denied'}});
  assert.equal(unauthorized.isError,true);
  const other=await signIn('other');
  assert.deepEqual((await call('/api/mcp/keys',other)).value,{keys:[]});
  assert.equal((await call('/api/mcp/keys',other,{action:'revoke',id:key.id})).status,404);
  assert.equal((await call('/api/mcp/keys',owner,{action:'revoke',id:key.id})).status,200);
  assert.equal((await call('/mcp',token,{jsonrpc:'2.0',id:2,method:'tools/list'})).status,401);
});

test('MCP tools read calendar safely and use the same task sync, with serialized retries',async t=>{
  const {call,signIn,issue,connect,pushes}=await fixture(t);
  const desktop=await signIn();
  const phone=await signIn();
  await call('/api/device',phone,{token:'test-phone'});
  await call('/api/calendar',desktop,{id:'fixture'});
  const issued=await issue(desktop);
  const client=await connect(issued.token);
  assert.deepEqual((await client.listTools()).tools.map(x=>x.name).sort(),['complete_task','create_task','list_events','list_tasks']);
  const listed=await client.callTool({name:'list_events',arguments:{date:testDay}});
  assert.deepEqual(listed.structuredContent.events,[
    {title:'夜をまたぐ予定',start:previousDay+'T12:00:00Z',end:previousDay+'T16:00:00Z'},
    {title:'終日',start:testDay,end:nextDay}
  ]);
  assert.equal(listed.structuredContent.time_zone,'Asia/Tokyo');
  assert.equal(listed.structuredContent.covered,true);
  const outside=await client.callTool({name:'list_events',arguments:{date:dayAtOffset(60)}});
  assert.equal(outside.structuredContent.covered,false);
  assert.deepEqual(outside.structuredContent.events,[]);
  assert.ok(!JSON.stringify(listed).includes('private'));
  const createArgs={title:'見積もりを送る',due:'2026-11-30',request_id:'e0699fd7-6fa5-4077-a30a-31588b88db04'};
  const create=()=>client.callTool({name:'create_task',arguments:createArgs});
  const [first,retry]=await Promise.all([create(),create()]);
  const taskId=first.structuredContent.task_id;
  assert.equal(retry.structuredContent.task_id,taskId);
  assert.equal(Number(first.structuredContent.replayed)+Number(retry.structuredContent.replayed),1);
  const conflict=await client.callTool({name:'create_task',arguments:{...createArgs,title:'Different'}});
  assert.equal(conflict.isError,true);
  assert.match(conflict.content[0].text,/request_id/);
  const when=await client.callTool({name:'list_tasks',arguments:{due_date:'2026-11-30'}});
  assert.deepEqual(when.structuredContent.tasks.map(row=>[row.id,row.title,row.due,row.completed]),[[taskId,'見積もりを送る','2026-11-30',false]]);
  let snapshot=(await call('/api/snapshot',phone)).value;
  assert.equal(snapshot.records.filter(row=>row.id===taskId).length,1);
  const before=snapshot.revision;
  const complete=()=>client.callTool({name:'complete_task',arguments:{task_id:taskId}});
  assert.equal((await complete()).structuredContent.changed,true);
  assert.equal((await complete()).structuredContent.changed,false);
  snapshot=(await call('/api/snapshot',phone)).value;
  assert.equal(snapshot.records.find(row=>row.id===taskId).data.done,true);
  assert.equal(snapshot.revision,before+1);
  assert.ok(pushes.some(entry=>entry.id==='test-phone'&&entry.revision===snapshot.revision));
  const other=await signIn('other');
  const otherKey=await issue(other,['tasks:read','tasks:write']);
  const otherClient=await connect(otherKey.token);
  const hidden=await otherClient.callTool({name:'complete_task',arguments:{task_id:taskId}});
  assert.equal(hidden.isError,true);
  assert.ok(!JSON.stringify(hidden).includes('見積もりを送る'));
});

test('installed Codex discovers and calls the MCP tools without using a model',{
  skip:process.env.TEST_TODO_CODEX!=='1',timeout:30000
},async t=>{
  const {base,call,signIn,issue}=await fixture(t);
  const device=await signIn();
  const issued=await issue(device,['tasks:read','tasks:write']);
  const url=JSON.stringify(base+'/mcp');
  const serverName='todo_timer_fixture';
  const config='mcp_servers={'+serverName+'={url='+url+',bearer_token_env_var="TODO_TIMER_CODEX_TEST_KEY",startup_timeout_sec=5}}';
  const child=spawn(process.platform==='win32'?'codex.exe':'codex',['app-server','--stdio','-c',config],{
    cwd:tmpdir(),env:{...process.env,TODO_TIMER_CODEX_TEST_KEY:issued.token},stdio:['pipe','pipe','ignore'],windowsHide:true
  });
  const inflight=new Map();
  let counter=0;
  child.on('error',error=>{for (const reply of inflight.values()) reply.reject(error);});
  child.on('exit',()=>{for (const reply of inflight.values()) reply.reject(new Error('Codex app-server exited early'));});
  const lines=createInterface({input:child.stdout});
  t.after(()=>{
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
  });
  lines.on('line',line=>{
    let message;
    try {message=JSON.parse(line);} catch {return;}
    const reply=inflight.get(message.id);
    if (!reply) return;
    if (message.error) reply.reject(new Error(message.error.message));
    else reply.resolve(message.result);
  });
  function request(method,params) {
    const id=++counter;
    return new Promise((resolve,reject)=>{
      inflight.set(id,{resolve,reject});
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    }).finally(()=>inflight.delete(id));
  }
  await request('initialize',{clientInfo:{name:'todo-timer-test',title:null,version:'1.0.0'},capabilities:null});
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'initialized'})+'\n');
  const servers=await request('mcpServerStatus/list',{});
  const mcp=servers.data.find(row=>row.name===serverName);
  assert.deepEqual(Object.keys(mcp?.tools??{}).sort(),['complete_task','create_task','list_tasks']);
  const {thread}=await request('thread/start',{ephemeral:true,cwd:tmpdir()});
  const invoke=(tool,args)=>request('mcpServer/tool/call',{threadId:thread.id,server:serverName,tool,arguments:args});
  const added=await invoke('create_task',{title:'Codex fixture'});
  assert.ok(!added.isError);
  const task_id=added.structuredContent.task_id;
  const listed=await invoke('list_tasks',{query:'Codex fixture'});
  assert.deepEqual(listed.structuredContent.tasks.map(row=>row.id),[task_id]);
  const completed=await invoke('complete_task',{task_id});
  assert.deepEqual(completed.structuredContent,{task_id,completed:true,changed:true});
  assert.equal((await call('/api/snapshot',device)).value.records.find(row=>row.id===task_id).data.done,true);
});
