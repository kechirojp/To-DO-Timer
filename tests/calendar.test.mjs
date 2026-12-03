import test from 'node:test';
import assert from 'node:assert/strict';
import {googleService} from '../server/calendar.mjs';

test('Calendar adapter uses paging, explicit Google event IDs, version conditions and retry matching',async()=>{
  const exchanges=[];
  const events=new Map();
  const fetcher=async(address,{method,headers,body}={})=>{
    const url=new URL(address);
    const init={method,headers,body};
    exchanges.push({url,init});
    const json=(data,status=200)=>new Response(JSON.stringify(data),{status});
    if (url.host==='oauth2.googleapis.com') return json({access_token:'fake-access',expires_in:3600});
    if (url.pathname.endsWith('/calendarList')) {
      if (url.searchParams.get('pageToken')==='2') return json({items:[{id:'else',summary:'別のカレンダー'}]});
      return json({items:[{id:'test',summary:'専用テストカレンダー'}],nextPageToken:'2'});
    }
    if (method==='POST') {
      const patch=JSON.parse(body);
      if (events.has(patch.id)) return json({},409);
      const value={...patch,etag:'first'};
      events.set(patch.id,value);return json(value);
    }
    const id=url.pathname.split('/').at(-1);
    if (method==='PATCH') {
      if (headers['If-Match']!==events.get(id)?.etag) return json({},412);
      const value={id,...JSON.parse(body),etag:'second'};
      events.set(id,value);return json(value);
    }
    if (method==='DELETE') {
      if (!events.has(id)) return json({},404);
      if (headers['If-Match']!==events.get(id).etag) return json({},412);
      events.delete(id);
      return new Response(null,{status:204});
    }
    const current=events.get(id);
    if (current?.location==='') {const {location,...other}=current; return json(other);}
    return json(current??{},current?200:404);
  };
  const google=googleService({origin:'https://todo.invalid',clientId:'mock',clientSecret:'mock',allowedEmail:'test@example.test',fetcher});
  const listed=await google.calendars('fake');
  assert.equal(listed.length,2);
  assert.ok(exchanges.some(({url})=>url.searchParams.get('minAccessRole')==='writer'));
  const change={id:'0123456789ab',create:true,patch:{title:'テスト',location:'',zone:'Asia/Tokyo',
    start:'2026-11-29T05:00:00Z',end:'2026-11-29T06:00:00Z'}};
  const first=await google.edit('fake','test',change);
  assert.equal(first.id,change.id);
  assert.deepEqual(await google.edit('fake','test',change),first);
  const updated=await google.edit('fake','test',{...change,create:false,etag:first.etag,patch:{...change.patch,title:'更新'}});
  assert.equal(updated.title,'更新');
  await assert.rejects(()=>google.edit('fake','test',{...change,create:false,etag:first.etag}),{status:409});
  await google.edit('fake','test',{id:change.id,remove:true,etag:updated.etag});
  await google.edit('fake','test',{id:change.id,remove:true,etag:updated.etag});
  assert.equal(events.size,0);
  const fullDays=await google.edit('fake','test',{id:change.id,create:true,patch:{title:'終日',allDay:true,
    location:'',zone:'Asia/Tokyo',start:'2026-11-29',end:'2026-12-02'}});
  assert.equal(fullDays.allDay,true);
  assert.equal(fullDays.end,'2026-12-02');
});
