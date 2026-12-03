const MINUTE = 60000;
const MAX_SECONDS = 5999;

export function emptyTimer(seconds = 1500) {
  return {mode:'ready', duration:seconds*1000, remaining:seconds*1000, end:0};
}
export function timerStart(seconds, now) {
  const timer = emptyTimer(Math.max(1, Math.min(MAX_SECONDS, seconds)));
  return {...timer, mode:'running', end:now+timer.remaining};
}
export function timerRemaining(timer, now) {
  return timer.mode === 'running' ? Math.max(0, timer.end-now) : timer.remaining;
}
export function timerPause(timer, now) {
  if (timer.mode !== 'running') return timer;
  const remaining = timerRemaining(timer, now);
  return {...timer, remaining, end:0, mode:remaining ? 'paused' : 'done'};
}
export function timerResume(timer, now) {
  return timer.mode === 'paused' ? {...timer, mode:'running', end:now+timer.remaining} : timer;
}
export function dialSeconds(x, y, fullScaleSeconds=3600, divisions=60) {
  const turn = (Math.atan2(x,-y)/(2*Math.PI)+1)%1;
  const position=Math.round(turn*divisions) || divisions;
  return Math.round(position*fullScaleSeconds/divisions);
}
// Steps (seconds) the dial snaps to while it is dragged; one minute unless chosen otherwise.
export const DIAL_STEPS=[60,30,10,5,1];
export const DEFAULT_DIAL_STEP=60;
// Minutes (0-99) and seconds (0-59) typed in their own fields on the dial; full-width digits work too and
// an empty field counts as 0. Returns seconds from 1 to 5999, or 0 when the fields are not a time.
export function parseTimeParts(minutesText, secondsText) {
  const number=text=>{
    const plain=String(text??'').trim().replace(/[０-９]/g,digit=>String.fromCharCode(digit.charCodeAt(0)-0xfee0));
    return plain===''?0:/^\d{1,2}$/.test(plain)?Number(plain):NaN;
  };
  const minutes=number(minutesText), seconds=number(secondsText);
  if (!(minutes>=0&&minutes<=99&&seconds>=0&&seconds<=59)) return 0;
  return minutes*60+seconds||0;
}
// Arrival is planned this many minutes before the start, because the estimate of the trip often runs short.
export const DEFAULT_BUFFER = 30;
export const BUFFER_CHOICES = [0,10,15,20,30,45,60];
export function departure(start, travel, prep, buffer = DEFAULT_BUFFER) {
  const begin = typeof start === 'number' ? start : Date.parse(start);
  const arrival = begin-buffer*MINUTE;
  const leave = arrival-travel*MINUTE;
  return {arrival, leave, prepare:leave-prep*MINUTE};
}
export function mergeRecord(previous, change, at = Date.now()) {
  if (previous?.deleted || (change.kind === 'occurrence' && ['done','skip'].includes(previous?.data?.status))) return previous;
  let patch = change.patch;
  // Start, pause and reset arrive in any order from two devices. A press made well before the one
  // already stored (queued while offline) is dropped; within a minute, device clocks may disagree,
  // so the order of arrival decides.
  if (patch?.run && previous?.data?.run && patch.run.since < previous.data.run.since-MINUTE) {
    patch = {...patch};
    delete patch.run;
  }
  return {kind:change.kind, id:change.id, deleted:!!change.remove, updated:at,
    data:{...previous?.data,...patch}, revision:(previous?.revision??0)+1};
}

const formatters = new Map();
function wall(epoch, zone) {
  if (!formatters.has(zone)) formatters.set(zone, new Intl.DateTimeFormat('en-CA',{
    timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit',
    second:'2-digit', hourCycle:'h23'
  }));
  const parts = Object.fromEntries(formatters.get(zone).formatToParts(epoch).map(part=>[part.type,Number(part.value)]));
  return [parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second];
}
export function zonedDate(epoch, zone, offset, time) {
  const [year,month,day] = wall(epoch,zone);
  const [hour,minute] = time.split(':').map(Number);
  const date = new Date(Date.UTC(year,month,day+offset,hour,minute));
  const wanted = +date;
  let value = wanted;
  for (let index=0;index<4;index++) {
    const difference = wanted-Date.UTC(...wall(value,zone));
    if (difference===0) break;
    value += difference;
  }
  return {weekday:date.getUTCDay(), date:date.toISOString().slice(0,10), value};
}

const DAY = 86400000;
// Minutes a routine can repeat at (the editor's choices). The server accepts only these.
export const INTERVAL_CHOICES = [10,15,20,30,45,60,90,120,180,240,360,480,720];
// Interval alarms handed to a device, across all routines, earliest first. Android lets an app keep
// 500 alarms at once; 150 leaves room for departures, day routines and the timer, also on a phone
// that is not updated yet and books every alarm it receives. Reminders.cs keeps its own limit of 250.
export const INTERVAL_LIMIT = 150;
// How far ahead interval alarms are planned. A phone that cannot sync keeps ringing at most this long;
// sooner when all interval routines together reach INTERVAL_LIMIT (one every 10 minutes: about 25 hours,
// three of them: about 8 hours).
export const INTERVAL_AHEAD = 48*3600000;

// Whether a weekly or every-few-days routine falls on the day of `period` (a zonedDate result).
// Routines saved before 1.8.0 have no `repeat` and are weekly.
export function routineOnDate(data, period) {
  if (data.repeat === 'days') {
    const gap = Math.round((Date.parse(period.date)-Date.parse(data.date))/DAY);
    return gap >= 0 && gap % data.every === 0;
  }
  return (data.days ?? []).includes(period.weekday);
}

// The first time anchor + k*every (k = 1, 2, …) that comes after `after`.
function firstAfter(anchor, every, after) {
  return anchor + Math.max(1, Math.floor((after-anchor)/every)+1)*every;
}
// Every time anchor + k*every (k ≥ 1) with after < time ≤ until.
function series(anchor, every, after, until) {
  const times = [];
  for (let time = firstAfter(anchor, every, after); time <= until; time += every) times.push(time);
  return times;
}
// A routine with a start and end time: the day's hours run from `start` to `end` (the next day when
// the end time is not after the start time). `next` is the following day's start, where the
// timetable takes over again whatever was pressed before.
function hoursOf(data, base, offset) {
  return {
    start:zonedDate(base, data.zone, offset, data.time).value,
    end:zonedDate(base, data.zone, offset+(data.until <= data.time ? 1 : 0), data.until).value,
    next:zonedDate(base, data.zone, offset+1, data.time).value
  };
}
// The last start, pause or reset when it was pressed between `start` and `next`; null otherwise.
// A 'schedule' mark (new times were saved) counts as nothing pressed.
function pressed(run, {start, next}) {
  return run && run.mode !== 'schedule' && run.since >= start && run.since < next ? run : null;
}

// When an interval routine rings, from `from` to `to` (inclusive), as times in milliseconds.
// Without a start time it rings every `every` minutes after Start until Pause or Reset.
// With a start time it follows the day's timetable: start + k*every up to the end time. A press
// inside the hours rules the rest of those hours (Pause and Reset silence them, Start and Resume
// count from the press up to the end time); a press after the end time lasts until the next start.
export function intervalTimes(data, from, to) {
  const every = data.every*MINUTE, run = data.run;
  const after = Math.max(from-1, (data.from ?? 0)-1);
  // The server refuses such records; one that slips through must not stop the whole plan.
  if (!(every>0) || (data.auto && !(data.time && data.until))) return [];
  if (!data.auto) return run?.mode === 'running' ? series(run.anchor, every, Math.max(after, run.since), to) : [];
  const times = [];
  for (let offset = -2; offset <= Math.ceil((to-from)/DAY)+1; offset++) {
    const hours = hoursOf(data, from, offset);
    if (hours.next <= from || hours.start > to) continue;
    const press = pressed(run, hours);
    times.push(...series(hours.start, every, Math.max(after, hours.start), Math.min(hours.end, to, press ? press.since-1 : Infinity)));
    if (press?.mode === 'running')
      times.push(...series(press.anchor, every, Math.max(after, press.since), Math.min(to, press.since <= hours.end ? hours.end : hours.next-1)));
  }
  return times;
}

// What an interval routine's row shows at `now`: ready (Start), running (Pause; next ring at `next`),
// paused (Resume) or waiting (outside its hours; the timetable starts again at `next`).
// `left` is the time to the next ring, at most one interval.
export function routineState(data, now) {
  const every = data.every*MINUTE, run = data.run;
  const ready = {mode:'ready', left:every, every};
  const paused = {mode:'paused', left:Math.min(run?.left ?? every, every), every};
  const ringing = next => ({mode:'running', next, left:next-now, every});
  if (!data.auto) {
    if (run?.mode === 'running') return ringing(firstAfter(run.anchor, every, Math.max(now, run.since)));
    return run?.mode === 'paused' ? paused : ready;
  }
  for (let offset = -1; offset <= 1; offset++) {
    const hours = hoursOf(data, now, offset);
    if (now < hours.start || now >= hours.next) continue;
    const waiting = {mode:'waiting', next:hours.next, left:every, every};
    const press = pressed(run, hours);
    if (!press) {
      const next = firstAfter(hours.start, every, now);
      return next <= hours.end ? ringing(next) : waiting;
    }
    if (press.mode === 'running') {
      const next = firstAfter(press.anchor, every, Math.max(now, press.since));
      return next <= (press.since <= hours.end ? hours.end : hours.next-1) ? ringing(next) : waiting;
    }
    // A pause after the end time keeps its Resume until the next start.
    if (press.mode === 'paused' && (now <= hours.end || press.since > hours.end)) return paused;
    return now <= hours.end ? ready : waiting;
  }
  return ready;
}

// Each departure to make: from a calendar event with trip settings, or from a departure plan
// (a repeating or one-off trip without a calendar event). `occurrence` keys the done/skip record.
export function departureInstances(events, records, now, firstOffset = 0, lastOffset = 1) {
  const active = new Map(records.filter(record=>!record.deleted).map(record=>[record.kind+'/'+record.id,record]));
  const status = key => active.get('occurrence/'+key)?.data?.status;
  const items = [];
  for (const event of events) {
    const key = event.calendar+'/'+event.id;
    const trip = active.get('trip/'+key);
    if (!trip || trip.data.enabled===false || !event.location || !event.start?.includes('T')) continue;
    const start = Date.parse(event.start);
    // The start is part of the key so that moving the event re-arms a departure that was settled before.
    items.push({source:'event', key, occurrence:key+'@'+event.start, title:event.title, location:event.location, start,
      travel:trip.data.travel, prep:trip.data.prep, buffer:trip.data.buffer??DEFAULT_BUFFER,
      ...departure(start,trip.data.travel,trip.data.prep,trip.data.buffer??DEFAULT_BUFFER),
      focus:trip.data.focus!==false, status:status(key+'@'+event.start),
      version:(event.etag??event.updated??'')+'/'+(trip.revision??0),
      changed:Math.max(Date.parse(event.updated)||0, trip.updated||0) || now});
  }
  for (const record of active.values()) {
    if (record.kind !== 'departure') continue;
    const {title, time, zone, days=[], date='', travel, prep, buffer=DEFAULT_BUFFER, location='', focus} = record.data;
    for (let offset=firstOffset;offset<=lastOffset;offset++) {
      const period = zonedDate(now,zone,offset,time);
      if (date ? period.date!==date : !days.includes(period.weekday)) continue;
      const occurrence = record.id+'/'+period.date;
      items.push({source:'plan', key:record.id, occurrence, date:period.date, title, location, start:period.value,
        travel, prep, buffer, ...departure(period.value,travel,prep,buffer), focus:focus!==false,
        status:status(occurrence), version:String(record.revision??0), changed:record.updated||now});
    }
  }
  return items.sort((a,b)=>a.leave-b.leave || a.occurrence.localeCompare(b.occurrence));
}

export function alarmPlan(events, records, now) {
  const alarms = [];
  const active = new Map(records.filter(record=>!record.deleted).map(record=>[record.kind+'/'+record.id,record]));
  for (const item of departureInstances(events, records, now, -1, 8)) {
    if (['done','skip'].includes(item.status)) continue;
    const details = {title:item.title, focus:item.focus, version:item.version};
    // Departure alarms carry no occurrence, so Android does not offer the routine actions (done, 10 more minutes, skip).
    const id = item.source==='event' ? item.key : 'departure/'+item.occurrence;
    if (item.leave<item.changed && item.start>now) {
      alarms.push({id:id+'/late', kind:'late', at:item.changed, ...details});
      continue;
    }
    if (item.prepare>=now-MINUTE) alarms.push({id:id+'/prepare', kind:'prepare', at:item.prepare,...details});
    if (item.leave>=now-MINUTE) alarms.push({id:id+'/leave', kind:'leave', at:item.leave,...details});
  }
  const intervals = [];
  for (const record of active.values()) {
    if (record.kind !== 'routine') continue;
    const {time, zone, title, focus, from=0} = record.data;
    if (record.data.repeat === 'interval') {
      // No occurrence: an interval notice is a plain one, without Done, 10 more minutes or Skip.
      for (const at of intervalTimes(record.data, now-MINUTE, now+INTERVAL_AHEAD))
        intervals.push({id:'routine/'+record.id+'/'+at, kind:'routine', at, title, focus:focus!==false});
      continue;
    }
    for (let offset=-1;offset<=8;offset++) {
      const period = zonedDate(now,zone,offset,time);
      if (!routineOnDate(record.data, period) || period.value<from) continue;
      const occurrence = record.id+'/'+period.date;
      const action = active.get('occurrence/'+occurrence)?.data;
      if (['done','skip'].includes(action?.status)) continue;
      const at = action?.status==='snoozed' ? action.until : period.value;
      if (at>=now-MINUTE) alarms.push({id:'routine/'+occurrence, kind:'routine', at, title, occurrence, focus:focus!==false});
    }
  }
  intervals.sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id));
  alarms.push(...intervals.slice(0, INTERVAL_LIMIT));
  return alarms.sort((a,b)=>a.at-b.at || a.id.localeCompare(b.id));
}
