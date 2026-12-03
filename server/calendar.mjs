import {createHash, randomBytes, createCipheriv, createDecipheriv} from 'node:crypto';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const calendarApi = 'https://www.googleapis.com/calendar/v3';
const baseScopes = ['openid','email','https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events'];
export const hash = token => createHash('sha256').update(token).digest('base64url');
export const randomToken = () => randomBytes(32).toString('base64url');
const day=86400000;
export const calendarWindow=(now=Date.now())=>({start:now-3*day,end:now+45*day});

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function tokenVault(key) {
  return {
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',key,iv);
      return Buffer.concat([iv,cipher.update(value,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64url');
    },
    open(value) {
      const data = Buffer.from(value,'base64url');
      const cipher = createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      cipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]).toString();
    }
  };
}
export function googleService({origin, clientId, clientSecret, allowedEmail, fetcher = fetch}) {
  const redirect = origin+'/auth/google';
  function authorization(state, challenge) {
    return 'https://accounts.google.com/o/oauth2/v2/auth?'+new URLSearchParams({
      client_id:clientId, redirect_uri:redirect, response_type:'code', scope:baseScopes.join(' '),
      access_type:'offline', prompt:'consent', code_challenge:challenge, code_challenge_method:'S256', state
    });
  }
  async function request(url, init) {
    const response = await fetcher(url,{...init,signal:AbortSignal.timeout(15000)});
    if (!response.ok) {
      if (response.status===412) throw new ApiError(409,'Google カレンダーで変更されています。最新の内容を確認してください。');
      if ([404,410].includes(response.status)) throw new ApiError(404,'Google カレンダーの予定が見つかりません。');
      if (response.status===409) throw new ApiError(409,'同じ識別子の予定がすでにあります。');
      if ([400,401,403].includes(response.status)) throw new ApiError(403,'Google カレンダーの接続と編集権限を確認してください。');
      throw new ApiError(502,'Google カレンダーに接続できません。');
    }
    return response.status===204 ? null : response.json();
  }
  function token(form) {
    return request(tokenUrl,{method:'POST', body:new URLSearchParams({
      client_id:clientId,client_secret:clientSecret,...form
    })});
  }
  async function exchange(code, verifier) {
    const credential = await token({grant_type:'authorization_code', code, code_verifier:verifier, redirect_uri:redirect});
    const scopes = new Set(credential.scope?.split(' '));
    if (!baseScopes.slice(2).every(scope=>scopes.has(scope))) throw new ApiError(403,'カレンダーの読み書きの許可が必要です。');
    const user = await request('https://openidconnect.googleapis.com/v1/userinfo',{
      headers:{Authorization:'Bearer '+credential.access_token}
    });
    if (!user.email_verified || !user.sub || user.email.toLowerCase()!==allowedEmail.toLowerCase())
      throw new ApiError(403,'このサーバーに登録した Google アカウントを選んでください。');
    return {id:user.sub, refresh:credential.refresh_token};
  }
  const access = new Map();
  async function google(refresh, path, {method='GET', body, etag}={}) {
    let cached = access.get(refresh);
    if (!cached || cached.until<=Date.now()) {
      const next = await token({grant_type:'refresh_token',refresh_token:refresh});
      cached = {token:next.access_token,until:Date.now()+Math.max(0,next.expires_in-60)*1000};
      access.set(refresh,cached);
    }
    const headers = {Authorization:'Bearer '+cached.token};
    if (body) headers['Content-Type']='application/json';
    if (etag) headers['If-Match']=etag;
    return request(calendarApi+path,{method,headers,body:body&&JSON.stringify(body)});
  }
  async function list(refresh, path, params) {
    const items = [];
    do {
      const page = await google(refresh,path+'?'+new URLSearchParams(params));
      items.push(...(page.items??[]));
      params = {...params,pageToken:page.nextPageToken};
    } while (params.pageToken);
    return items;
  }
  const eventsPath = calendar => '/calendars/'+encodeURIComponent(calendar)+'/events';
  function normalize(calendar,event) {
    return {calendar,id:event.id,title:event.summary||'無題の予定',start:event.start?.dateTime ?? event.start?.date,
      end:event.end?.dateTime ?? event.end?.date,location:event.location??'',etag:event.etag,updated:event.updated,
      zone:event.start?.timeZone??'', allDay:!!event.start?.date, recurring:!!event.recurringEventId};
  }
  return {
    authorization,exchange,
    async calendars(refresh) {
      const entries = await list(refresh,'/users/me/calendarList',{minAccessRole:'writer'});
      return entries.map(x=>({id:x.id,title:x.summaryOverride||x.summary}));
    },
    async events(refresh, calendar, window=calendarWindow()) {
      const entries = await list(refresh,eventsPath(calendar),{
        singleEvents:'true', showDeleted:'false', orderBy:'startTime', maxResults:'2500',
        timeMin:new Date(window.start).toISOString(),timeMax:new Date(window.end).toISOString()
      });
      return entries.filter(x=>x.status!=='cancelled' && x.start).map(x=>normalize(calendar,x));
    },
    async edit(refresh, calendar, operation) {
      const base = eventsPath(calendar);
      const path = base+'/'+encodeURIComponent(operation.id);
      if (operation.remove) {
        try { await google(refresh,path,{method:'DELETE',etag:operation.etag}); }
        catch (error) { if (error.status!==404) throw error; }
        return null;
      }
      const {title,start,end,location,zone,allDay} = operation.patch;
      const date = value => allDay ? {date:value} : {dateTime:value,timeZone:zone};
      const body = {summary:title,start:date(start),end:date(end),location};
      const equivalent = (current,value) => allDay ? current?.date===value : Date.parse(current?.dateTime)===Date.parse(value);
      const matches = event => event.summary===title && (event.location??'')===location &&
        equivalent(event.start,start) && equivalent(event.end,end);
      try {
        const value = operation.create
          ? await google(refresh,base,{method:'POST',body:{id:operation.id,...body}})
          : await google(refresh,path,{method:'PATCH',body,etag:operation.etag});
        return normalize(calendar,value);
      } catch (error) {
        if (error.status!==409) throw error;
        const current = await google(refresh,path);
        if (!matches(current)) throw error;
        return normalize(calendar,current);
      }
    }
  };
}
