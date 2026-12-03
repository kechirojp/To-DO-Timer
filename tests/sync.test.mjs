import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createApplication} from '../server/server.mjs';
import {ApiError,hash,tokenVault} from '../server/calendar.mjs';

test('two sessions synchronize CRUD, replace and cancel alarms, and suppress duplicate work',async t=>{
  const calendar='dedicated-test';
  const changes=[], events=new Map(), pushes=[];
  const google={
    authorization:state=>'https://accounts.google.com/test?state='+state,
    exchange:async()=>({id:'test-account',refresh:'fake-refresh'}),
    calendars:async()=>[{id:calendar,title:'専用テストカレンダー'}],
    events:async()=>[...events.values()],
    edit:async(_credential,target,operation)=>{
      assert.equal(target,calendar);
      changes.push(operation.op);
      if (operation.remove) {events.delete(operation.id);return null;}
      if (!operation.create&&events.get(operation.id)?.etag!==operation.etag) throw new ApiError(409,'競合');
      const entry={...operation.patch,id:operation.id,calendar,etag:'rev'+changes.length,updated:new Date().toISOString()};
      events.set(operation.id,entry);return entry;
    }
  };
  const server=createApplication({database:':memory:',google,vault:tokenVault(Buffer.alloc(32)),
    push:async (destination,urgent,revision,entries)=>{pushes.push({destination,urgent,revision,entries});}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  async function call(path,data,token) {
    const response=await fetch(base+path,{method:data===undefined?'GET':'POST',headers:{
      ...(token?{Authorization:'Bearer '+token}:{}),...(data===undefined?{}:{'Content-Type':'application/json'})
    },body:data===undefined?undefined:JSON.stringify(data)});
    const value=await response.json();
    return {status:response.status,value};
  }
  async function signIn() {
    const init=(await call('/api/auth/start',{})).value;
    assert.equal((await call('/api/auth/poll',{state:init.state,key:'wrong'})).status,403);
    assert.equal((await fetch(base+'/auth/google?code=fake&state='+init.state)).status,200);
    const paired=(await call('/api/auth/poll',{state:init.state,key:init.key})).value;
    assert.equal(paired.token.length,43);
    assert.equal((await call('/api/auth/poll',{state:init.state,key:init.key})).status,403);
    return paired.token;
  }
  const desktop=await signIn(),phone=await signIn();
  const snapshot=async device=>(await call('/api/snapshot',undefined,device)).value;
  const change=async(device,operation)=>{
    const result=await call('/api/mutate',operation,device);
    assert.equal(result.status,200,JSON.stringify(result.value));
    return result.value;
  };
  assert.equal((await call('/api/snapshot')).status,401);
  assert.equal((await call('/api/device',{token:'phone-test'},phone)).status,200);
  assert.equal((await call('/api/calendar',{id:'different-calendar'},desktop)).status,403);
  assert.equal((await call('/api/calendar',{id:calendar},desktop)).status,200);
  const id='0'.repeat(32);
  const start=Date.now()+5*3600000;
  const patch={title:'テスト予定',location:'テスト住所',zone:'Asia/Tokyo',
    start:new Date(start).toISOString(),end:new Date(start+3600000).toISOString()};
  const create={kind:'event',op:'create',calendar,id,create:true,patch};
  await change(desktop,create);
  await change(desktop,create);
  assert.equal(changes.length,1);
  await change(phone,{kind:'trip',op:'trip',id:calendar+'/'+id,patch:{travel:40,prep:20,location:'テスト住所',enabled:true}});
  const before=await snapshot(phone);
  assert.equal(before.alarms.length,2);
  const modified={...patch,start:new Date(start+3600000).toISOString(),end:new Date(start+7200000).toISOString()};
  const moved=await change(desktop,{kind:'event',op:'move',calendar,id,etag:before.events[0].etag,patch:modified});
  const after=await snapshot(phone);
  assert.deepEqual(after.alarms.map(x=>x.id),before.alarms.map(x=>x.id));
  assert.deepEqual(after.alarms.map(x=>x.at),before.alarms.map(x=>x.at+3600000));
  assert.equal(pushes.at(-1).urgent,true);
  assert.equal(pushes.at(-1).revision,after.revision);
  assert.deepEqual(pushes.at(-1).entries,before.alarms.map(alarm=>[hash(alarm.id),alarm.at]));
  const stale=await call('/api/mutate',{...create,op:'stale',create:false,etag:'old'},phone);
  assert.equal(stale.status,409);
  assert.equal((await change(phone,{kind:'event',op:'delete',calendar,id,etag:moved.events[0].etag,remove:true})).alarms.length,0);
  assert.equal((await snapshot(desktop)).events.length,0);

  await change(desktop,{kind:'todo',op:'create-task',id:'task',patch:{title:'資料',done:false}});
  assert.equal(pushes.at(-1).urgent,false);
  assert.deepEqual(pushes.at(-1).entries,[]);
  await change(phone,{kind:'todo',op:'complete-task',id:'task',patch:{done:true}});
  await change(desktop,{kind:'todo',op:'rename-task',id:'task',patch:{title:'資料の確認'}});
  assert.deepEqual((await snapshot(phone)).records.find(x=>x.id==='task').data,{title:'資料の確認',done:true});
  await change(phone,{kind:'routine',op:'make-routine',id:'water',patch:{title:'水分補給',zone:'Asia/Tokyo',time:'13:00',days:[0,1,2,3,4,5,6]}});
  const current=(await snapshot(desktop)).alarms.find(x=>x.kind==='routine');
  assert.ok(current);
  await Promise.all([
    change(desktop,{kind:'occurrence',op:'done',id:current.occurrence,patch:{status:'done'}}),
    change(phone,{kind:'occurrence',op:'skip',id:current.occurrence,patch:{status:'skip'}})
  ]);
  const completed=await snapshot(phone);
  assert.equal(completed.records.filter(x=>x.id===current.occurrence).length,1);
  assert.ok(!completed.alarms.some(x=>x.occurrence===current.occurrence));

  // A departure plan without a calendar event reaches the other device's alarm plan, and "departed" cancels that day.
  const plan={title:'出勤',time:'23:59',days:[0,1,2,3,4,5,6],date:'',zone:'Asia/Tokyo',travel:1,prep:1,buffer:0,location:'会社',focus:true};
  await change(desktop,{kind:'departure',op:'make-departure',id:'commute',patch:plan});
  const planned=(await snapshot(phone)).alarms.filter(x=>x.id.startsWith('departure/commute/'));
  assert.ok(planned.some(x=>x.kind==='leave'));
  const day=planned[0].id.split('/')[2];
  await change(phone,{kind:'occurrence',op:'departed',id:'commute/'+day,patch:{status:'done'}});
  assert.ok(!(await snapshot(desktop)).alarms.some(x=>x.id.startsWith('departure/commute/'+day+'/')));
  assert.equal((await call('/api/mutate',{kind:'departure',op:'bad-departure',id:'nodays',patch:{...plan,days:[]}},phone)).status,400);
  assert.equal((await call('/api/mutate',{kind:'trip',op:'bad-buffer',id:'x/y',patch:{travel:1,prep:1,buffer:500}},phone)).status,400);

  // An interval routine started on one device rings on the other, as plain notices without actions.
  const now=Date.now();
  const water={title:'水を飲む',repeat:'interval',every:60,time:'09:00',days:[],zone:'Asia/Tokyo',focus:true,from:now,
    run:{mode:'running',anchor:now,since:now}};
  await change(desktop,{kind:'routine',op:'make-interval',id:'drink',patch:water});
  const rings=(await snapshot(phone)).alarms.filter(x=>x.id.startsWith('routine/drink/'));
  assert.equal(rings.length,48);
  assert.equal(rings[0].at,now+3600000);
  assert.ok(rings.every(x=>x.occurrence===undefined));
  // A pause queued offline long before the stored start is dropped; the title in the same change still applies.
  await change(phone,{kind:'routine',op:'old-pause',id:'drink',patch:{title:'水',run:{mode:'paused',left:60000,since:now-300000}}});
  const kept=(await snapshot(desktop)).records.find(x=>x.id==='drink').data;
  assert.equal(kept.title,'水');
  assert.equal(kept.run.mode,'running');
  await change(phone,{kind:'routine',op:'pause',id:'drink',patch:{run:{mode:'paused',left:60000,since:now+1000}}});
  assert.ok(!(await snapshot(desktop)).alarms.some(x=>x.id.startsWith('routine/drink/')));
  await change(desktop,{kind:'routine',op:'make-days',id:'plants',
    patch:{title:'植物に水',repeat:'days',every:3,date:'2026-12-01',time:'08:00',days:[],zone:'Asia/Tokyo'}});
  const refused=[
    ['interval-choice',{...water,every:25}],
    ['same-hours',{...water,auto:true,until:'09:00'}],
    ['no-left',{...water,run:{mode:'paused',since:now}}],
    ['zero-left',{...water,run:{mode:'paused',left:0,since:now}}],
    ['future-press',{...water,run:{mode:'ready',since:now+3600000}}],
    ['anchor-later',{...water,run:{mode:'running',anchor:now+7200000,since:now}}],
    ['unknown-mode',{...water,run:{mode:'stopped',since:now}}],
    ['no-date',{title:'植物',repeat:'days',every:3,time:'08:00',days:[],zone:'Asia/Tokyo'}],
    ['bad-date',{title:'植物',repeat:'days',every:3,date:'2026-13-45',time:'08:00',days:[],zone:'Asia/Tokyo'}],
    ['week-days',{title:'植物',repeat:'days',every:7,date:'2026-12-01',time:'08:00',days:[],zone:'Asia/Tokyo'}],
    ['no-weekday',{title:'散歩',time:'08:00',days:[],zone:'Asia/Tokyo'}]
  ];
  for (const [name,patch] of refused)
    assert.equal((await call('/api/mutate',{kind:'routine',op:'bad-'+name,id:'bad-'+name,patch},phone)).status,400,name);
});
