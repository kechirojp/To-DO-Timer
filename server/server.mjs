import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {GoogleAuth} from 'google-auth-library';
import {alarmPlan, mergeRecord, INTERVAL_CHOICES} from '../ui/domain.mjs';
import {ApiError,calendarWindow,googleService,tokenVault,randomToken,hash} from './calendar.mjs';
import {createMcpIntegration} from './mcp.mjs';

const DAY = 86400000;
const fail = (condition,message,status=400) => { if (condition) throw new ApiError(status,message); };
const validText = (value,limit) => typeof value==='string' && value.length<=limit;
const validNumber = (value,min,max) => Number.isInteger(value) && value>=min && value<=max;
function validZone(value) {
  try { if (!validText(value,100)||!value) return false; new Intl.DateTimeFormat('ja',{timeZone:value}); return true; }
  catch { return false; }
}
const validTime = value => typeof value==='string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
const validDate = value => typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0,10)===value;
// An interval routine's last Start, Pause or Reset (ui/domain.mjs intervalTimes). `since` may run a few
// minutes ahead of this server's clock, never more, so one device cannot hold back the others' presses.
function validRun(run) {
  if (!run || typeof run!=='object' || Array.isArray(run) || !['running','paused','ready','schedule'].includes(run.mode)) return false;
  const keys={running:['anchor'],paused:['left']}[run.mode]??[];
  if (Object.keys(run).some(key=>key!=='mode'&&key!=='since'&&!keys.includes(key))) return false;
  if (!validNumber(run.since,0,Date.now()+5*60000)) return false;
  if (run.mode==='running') return validNumber(run.anchor,run.since-720*60000,run.since);
  if (run.mode==='paused') return validNumber(run.left,1000,720*60000);
  return true;
}
function validateOperation(op) {
  fail(!op || !validText(op.op,100) || !op.op || !validText(op.id,1024) || !op.id ||
    !['event','trip','todo','routine','departure','occurrence'].includes(op.kind),'変更の形式が正しくありません。');
  const p=op.patch;
  if (op.kind==='event') {
    fail(!validText(op.calendar,512)||(!op.create&&!validText(op.etag,512)) ||
      (op.create&&!/^[a-v0-9]{32}$/.test(op.id)),'予定の版または識別子がありません。');
    if (op.remove) return;
    fail(!p || !validText(p.title,240) || !p.title.trim() || !validText(p.location,500) || !validZone(p.zone) ||
      !validText(p.start,40) || !validText(p.end,40) || !(Date.parse(p.end)>Date.parse(p.start)),'予定の入力を確認してください。');
    fail(p.allDay!==undefined && typeof p.allDay!=='boolean','終日予定の形式が正しくありません。');
    if (p.allDay) fail(![p.start,p.end].every(value=>/^\d{4}-\d{2}-\d{2}$/.test(value) &&
      new Date(value).toISOString().slice(0,10)===value),'終日予定の日付を確認してください。');
    return;
  }
  if (op.remove) return;
  fail(!p || typeof p!=='object' || Array.isArray(p),'変更の内容がありません。');
  const definitions = {
    todo:{title:x=>validText(x,240)&&!!x.trim(),next:x=>validText(x,500),due:x=>x===''||(validText(x,40)&&Number.isFinite(Date.parse(x))),done:x=>typeof x==='boolean'},
    trip:{origin:x=>validText(x,500), location:x=>validText(x,500), travel:x=>validNumber(x,0,2880),prep:x=>validNumber(x,0,2880),buffer:x=>validNumber(x,0,60),enabled:x=>typeof x==='boolean',focus:x=>typeof x==='boolean'},
    departure:{title:x=>validText(x,240)&&!!x.trim(),time:validTime,days:x=>Array.isArray(x)&&x.length<=7&&x.every(i=>validNumber(i,0,6)),date:x=>x===''||validDate(x),zone:validZone,travel:x=>validNumber(x,0,2880),prep:x=>validNumber(x,0,2880),buffer:x=>validNumber(x,0,60),location:x=>validText(x,500),focus:x=>typeof x==='boolean'},
    routine:{title:x=>validText(x,240)&&!!x.trim(),time:validTime,days:x=>Array.isArray(x)&&x.length<=7&&x.every(i=>validNumber(i,0,6)),zone:validZone,focus:x=>typeof x==='boolean',from:x=>validNumber(x,0,Date.now()+DAY),
      repeat:x=>['weekly','days','interval'].includes(x),every:x=>validNumber(x,1,720),date:validDate,auto:x=>typeof x==='boolean',until:validTime,run:validRun},
    occurrence:{status:x=>['done','skip','snoozed'].includes(x),until:x=>validNumber(x,0,Date.now()+DAY)}
  };
  const fields=definitions[op.kind];
  fail(Object.keys(p).some(key=>!Object.hasOwn(fields,key)||!fields[key](p[key])),'入力した値を確認してください。');
}
function recordReady(record) {
  if (record.deleted) return;
  const required={todo:['title'],trip:['travel','prep'],routine:['title','time','days','zone'],departure:['title','time','zone','travel','prep'],occurrence:['status']};
  const keys=required[record.kind];
  fail(keys.some(key=>record.data[key]===undefined) ||
    (record.data.status==='snoozed' && !record.data.until) ||
    (record.kind==='departure' && !record.data.date === !record.data.days?.length),'必須項目を入力してください。');
  if (record.kind==='routine') routineReady(record.data);
}
// Each kind of routine needs its own fields. Interval and every-few-days routines keep `days` empty,
// so screens from before 1.8.0 show and ring nothing for them; "every day" is a weekly routine.
function routineReady(data) {
  const {repeat='weekly',every,run}=data;
  if (repeat==='weekly') return fail(!data.days.length,'曜日を選んでください。');
  if (repeat==='days') return fail(!validNumber(every,2,6)||!data.date,'くり返す日数と始める日を入力してください。');
  fail(!INTERVAL_CHOICES.includes(every),'くり返す間隔を選んでください。');
  fail(data.auto && (!data.until || data.until===data.time),'開始と終了は別の時刻にしてください。');
  // validRun checks a press on its own. The interval may be shortened after a pause, so a left time longer
  // than the interval is cut where it is read (routineState) instead of being refused here.
  fail(run?.mode==='running' && run.anchor<run.since-every*60000,'くり返しの起点が正しくありません。');
}
function emptyAccount() { return {revision:0,calendar:'',events:[],records:[],devices:{},calendarAt:0}; }
function same(left,right) {return JSON.stringify(left)===JSON.stringify(right);}

export function createApplication({database,google,vault,firebase,publicOrigin,push=async()=>{},refreshEvery=60000}) {
  const db=new DatabaseSync(database);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (digest TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mutations (account TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(account,id));
  `);
  const pending=new Map(), locks=new Map();
  const get=db.prepare('SELECT data, secret FROM users WHERE id=?');
  const save=db.prepare('UPDATE users SET data=? WHERE id=?');
  const known=db.prepare('SELECT 1 FROM mutations WHERE account=? AND id=?');
  const record=db.prepare('INSERT INTO mutations VALUES (?,?)');
  const session=db.prepare('SELECT account FROM sessions WHERE digest=? AND expires>?');
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try { action(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function serial(id, action) {
    const tail=(locks.get(id)??Promise.resolve()).catch(()=>{}).then(action);
    locks.set(id,tail);
    return tail.finally(()=>{if(locks.get(id)===tail) locks.delete(id);});
  }
  const snapshot = state => ({
    revision:state.revision,calendar:state.calendar,events:state.events,records:state.records,
    alarms:alarmPlan(state.events,state.records,Date.now()),calendarAt:state.calendarAt,error:state.error??'',firebase
  });
  function enqueuePush(state,previousAlarms) {
    const incoming=new Map(snapshot(state).alarms.map(alarm=>[alarm.id,alarm]));
    // An interval notice that has just rung leaves the plan by itself; that is not a cancellation.
    const rung=Date.now()-60000;
    const cancelled=previousAlarms.filter(alarm=>!(alarm.kind==='routine'&&!alarm.occurrence&&alarm.at<rung)).filter(alarm=>{
      const next=incoming.get(alarm.id);
      return !next || next.at!==alarm.at || next.title!==alarm.title || next.focus!==alarm.focus || next.version!==alarm.version;
    }).map(alarm=>[hash(alarm.id),alarm.at]);
    const urgent=cancelled.length>0 || incoming.size!==previousAlarms.length;
    const old=state.pushQueue;
    const entries=[...new Map([...(old?.entries??[]),...cancelled].map(entry=>[entry.join('/'),entry])).values()];
    state.pushQueue={urgent:old?.urgent||urgent, entries:entries.length<=50?entries:[], all:old?.all||entries.length>50};
  }
  async function broadcast(id,state) {
    if (!state.pushQueue) return;
    const {urgent,entries,all}=state.pushQueue;
    const results=await Promise.allSettled(Object.entries(state.devices).map(async ([device,token])=>{
      if (!await push(token,!!urgent,state.revision,entries,!!all)) return;
      delete state.devices[device];
    }));
    if (results.every(x=>x.status==='fulfilled')) delete state.pushQueue;
    save.run(JSON.stringify(state),id);
  }
  async function applyOperation(id,user,state,input,writeReceipt) {
    validateOperation(input);
    if (known.get(id,input.op)) return snapshot(state);
    const previous=snapshot(state).alarms;
    if (input.kind==='event') {
      fail(input.calendar!==state.calendar || !state.calendar,'選択中のカレンダーが変更されました。',409);
      const value=await google.edit(vault.open(user.secret),state.calendar,input);
      state.events=state.events.filter(event=>event.id!==input.id);
      if (value) state.events.push(value);
      state.events.sort((a,b)=>Date.parse(a.start)-Date.parse(b.start)||a.id.localeCompare(b.id));
      state.calendarAt=Date.now();
    } else {
      const index=state.records.findIndex(row=>row.kind===input.kind&&row.id===input.id);
      const value=mergeRecord(state.records[index],input);
      recordReady(value);
      if (index<0) state.records.push(value);
      else state.records[index]=value;
    }
    state.revision++;
    enqueuePush(state,previous);
    transaction(()=>{
      save.run(JSON.stringify(state),id);
      record.run(id,input.op);
      writeReceipt?.();
    });
    await broadcast(id,state);
    return snapshot(state);
  }

  const mcp=createMcpIntegration({
    db,publicOrigin,send,
    withAccount:(id,action)=>serial(id,()=>{
      const user=get.get(id);
      fail(!user,'Account not found.',404);
      const state=JSON.parse(user.data);
      return action({state,apply:(input,receipt)=>applyOperation(id,user,state,input,receipt)});
    })
  });
  async function refresh(id,state,secret) {
    if (!state.calendar) return broadcast(id,state);
    const previous=snapshot(state).alarms;
    try {
      const window=calendarWindow();
      const incoming=await google.events(vault.open(secret),state.calendar,window);
      state.calendarWindow=window;
      const changed=!same(incoming,state.events);
      state.events=incoming;
      state.calendarAt=Date.now();
      delete state.error;
      if (changed) {state.revision++;enqueuePush(state,previous);}
      save.run(JSON.stringify(state),id);
    } catch {
      state.error='Google カレンダーへの接続を確認してください。最後に取得した予定を表示しています。';
      save.run(JSON.stringify(state),id);
    }
    await broadcast(id,state);
  }
  const periodic = setInterval(()=>{
    for (const {id} of db.prepare('SELECT id FROM users').iterate()) {
      if (locks.has(id)) continue;
      void serial(id,async()=>{const user=get.get(id); await refresh(id,JSON.parse(user.data),user.secret);}).catch(()=>{});
    }
    for (const [key,entry] of pending) if (entry.expires<Date.now()) pending.delete(key);
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    mcp.prune();
  },refreshEvery);
  periodic.unref();

  async function body(req) {
    const maximum=32768;
    fail(Number(req.headers['content-length'])>maximum,'入力が長すぎます。',413);
    const chunks=[];
    let size=0;
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      size+=chunk.length;
      fail(size>maximum,'入力が長すぎます。',413);
      chunks.push(chunk);
    }
    try {return JSON.parse(Buffer.concat(chunks,size).toString('utf8')||'{}');}
    catch {throw new ApiError(400,'入力の形式が正しくありません。');}
  }
  function send(res,status,output) {
    const json=typeof output!=='string';
    res.writeHead(status,{'Content-Type':json?'application/json; charset=utf-8':'text/plain; charset=utf-8',
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(json?JSON.stringify(output):output);
  }
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,'http://localhost');
      const route=req.method+' '+url.pathname;
      if (url.pathname==='/mcp') return await mcp.handle(req,res,body);
      if (route==='GET /health') return send(res,200,{ok:true});
      if (route==='POST /api/auth/start') {
        fail(pending.size>=256,'時間をおいて接続してください。',429);
        const state=randomToken(), verifier=randomToken(), key=randomToken();
        pending.set(state,{verifier,key:hash(key),expires:Date.now()+600000});
        return send(res,200,{state,key,url:google.authorization(state,hash(verifier))});
      }
      if (route==='GET /auth/google') {
        const state=url.searchParams.get('state');
        const entry=pending.get(state);
        fail(!entry||entry.expires<Date.now()||entry.used,'ログインの期限が切れました。',403);
        entry.used=true;
        try {
          if (!url.searchParams.get('code')) throw new ApiError(403,'Google への接続が取り消されました。');
          const {id,refresh:credential}=await google.exchange(url.searchParams.get('code'),entry.verifier);
          await serial(id,()=>{
            const old=get.get(id);
            fail(!credential&&!old,'Google への接続を許可し直してください。',403);
            if (!old) db.prepare('INSERT INTO users VALUES(?,?,?)').run(id,JSON.stringify(emptyAccount()),vault.seal(credential));
            else if (credential) db.prepare('UPDATE users SET secret=? WHERE id=?').run(vault.seal(credential),id);
          });
          entry.account=id;
          return send(res,200,'Google に接続しました。To DO Timer に戻ってください。');
        } catch (error) {
          entry.error=error instanceof ApiError?error.message:'Google への接続に失敗しました。';
          return send(res,403,entry.error);
        }
      }
      if (route==='POST /api/auth/poll') {
        const {state,key}=await body(req);
        const entry=pending.get(state);
        fail(!entry||entry.expires<Date.now()||typeof key!=='string'||hash(key)!==entry.key,'ログインの期限が切れました。',403);
        if (entry.error) {pending.delete(state); throw new ApiError(403,entry.error);}
        if (!entry.account) return send(res,200,{waiting:true});
        pending.delete(state);
        const token=randomToken(),device=hash(token);
        db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(device,entry.account,Date.now()+90*DAY);
        return send(res,200,{token});
      }
      const token=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      const device=token&&hash(token);
      const id=device&&session.get(device,Date.now())?.account;
      fail(!id,'Google アカウントに接続してください。',401);
      const input=req.method==='POST' ? await body(req) : null;
      const value=await serial(id,async()=>{
        fail(!session.get(device,Date.now()),'Google アカウントに接続してください。',401);
        const user=get.get(id);
        const state=JSON.parse(user.data);
        switch(route) {
          case 'POST /api/auth/logout':
            delete state.devices[device];
            transaction(()=>{save.run(JSON.stringify(state),id);db.prepare('DELETE FROM sessions WHERE digest=?').run(device);});
            return {ok:true};
          case 'POST /api/device':
            fail(!validText(input?.token,4096)||!input.token,'通知先を登録できません。');
            for (const [other,value] of Object.entries(state.devices)) if (value===input.token) delete state.devices[other];
            state.devices[device]=input.token;
            save.run(JSON.stringify(state),id);
            return {ok:true};
          case 'GET /api/snapshot':
            return snapshot(state);
          case 'GET /api/mcp/keys':
            return mcp.listKeys(id);
          case 'POST /api/mcp/keys':
            return mcp.updateKeys(id,input);
          case 'GET /api/calendars':
            return {calendars:await google.calendars(vault.open(user.secret))};
          case 'POST /api/calendar': {
            if (input?.refresh) { await refresh(id,state,user.secret); return snapshot(state); }
            const credential=vault.open(user.secret);
            fail(!(await google.calendars(credential)).some(c=>c.id===input?.id),'編集可能なカレンダーを選んでください。',403);
            const window=calendarWindow();
            const events=await google.events(credential,input.id,window);
            state.calendarWindow=window;
            const previous=snapshot(state).alarms;
            state.calendar=input.id;
            state.events=events;
            state.calendarAt=Date.now();
            delete state.error;
            state.revision++;
            enqueuePush(state,previous);
            save.run(JSON.stringify(state),id);
            await broadcast(id,state);
            return snapshot(state);
          }
          case 'POST /api/mutate':
            return applyOperation(id,user,state,input);
          default: throw new ApiError(404,'操作が見つかりません。');
        }
      });
      return send(res,200,value);
    } catch (error) {
      if (!res.headersSent) {
        if (error.status===413) res.setHeader('Connection','close');
        send(res,error.status||502,{error:error instanceof ApiError?error.message:'同期できませんでした。時間をおいて再度お試しください。'});
      }
    }
  });
  server.on('close',()=>{clearInterval(periodic); db.close();});
  return server;
}

export function production(env) {
  const required=['PUBLIC_ORIGIN','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_ALLOWED_EMAIL','DATA_KEY','DATABASE_PATH'];
  if (required.some(key=>!env[key])) throw new Error('同期サーバーの必須設定が揃っていません。');
  const url=new URL(env.PUBLIC_ORIGIN);
  if (url.protocol!=='https:' || url.origin!==env.PUBLIC_ORIGIN) throw new Error('公開アドレスは HTTPS のオリジンを指定してください。');
  const key=Buffer.from(env.DATA_KEY,'base64');
  if (key.length!==32) throw new Error('DATA_KEY に32バイトの暗号化鍵を設定してください。');
  const google=googleService({origin:url.origin,clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET,allowedEmail:env.GOOGLE_ALLOWED_EMAIL});
  const firebase=env.FIREBASE_PROJECT_ID&&{projectId:env.FIREBASE_PROJECT_ID,appId:env.FIREBASE_APP_ID,
    senderId:env.FIREBASE_SENDER_ID,apiKey:env.FIREBASE_API_KEY};
  if (firebase && Object.values(firebase).some(v=>!v)) throw new Error('Firebase の公開アプリ設定が揃っていません。');
  const auth=new GoogleAuth({scopes:['https://www.googleapis.com/auth/firebase.messaging']});
  const push=firebase ? async(token,urgent,revision,entries,all)=>{
    const client=await auth.getClient();
    try {
      await client.request({url:'https://fcm.googleapis.com/v1/projects/'+encodeURIComponent(firebase.projectId)+'/messages:send',
        method:'POST', timeout:5000, data:{message:{token,data:{revision:String(revision),urgent:String(urgent),
          cancel:JSON.stringify(entries),all:String(all)},android:{priority:urgent?'high':'normal',
          ...(urgent?{}:{collapse_key:'sync'}),ttl:'1800s'}}}});
      return false;
    } catch (error) {
      if (error.response?.data?.error?.details?.some(x=>x.errorCode==='UNREGISTERED')) return true;
      throw error;
    }
  } : undefined;
  return createApplication({database:env.DATABASE_PATH,publicOrigin:url.origin,google,vault:tokenVault(key),firebase,push});
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  production(process.env).listen(Number(process.env.PORT||8080),process.env.BIND_HOST||'127.0.0.1',()=>console.log('To DO Timer 同期サーバーが起動しました。'));
}
