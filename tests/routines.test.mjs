import test from 'node:test';
import assert from 'node:assert/strict';
import {alarmPlan,intervalTimes,routineState,routineOnDate,mergeRecord,zonedDate,INTERVAL_LIMIT} from '../ui/domain.mjs';

const MINUTE=60000, HOUR=3600000;
const zone='Asia/Tokyo';
// Wall time in Tokyo on 2026-12-01 (a Tuesday) plus whole days.
const at=(time,days=0)=>Date.parse('2026-12-01T'+time+':00+09:00')+days*24*HOUR;
const clock=list=>list.map(time=>new Date(time).toLocaleTimeString('ja-JP',{timeZone:zone,hour:'2-digit',minute:'2-digit'}));
const water=(data={})=>({kind:'routine',id:'water',revision:1,
  data:{title:'水を飲む',repeat:'interval',every:60,time:'09:00',days:[],zone,from:at('00:00',-7),focus:true,...data}});

test('a started interval routine rings every interval until it is paused', ()=>{
  const now=at('10:30');
  const routine=water({run:{mode:'running',anchor:at('10:13'),since:at('10:13')}});
  assert.deepEqual(clock(intervalTimes(routine.data,now-MINUTE,now+3*HOUR)),['11:13','12:13','13:13']);
  const alarms=alarmPlan([],[routine],now);
  assert.equal(alarms.length,48);
  assert.deepEqual(alarms[0],{id:'routine/water/'+at('11:13'),kind:'routine',at:at('11:13'),title:'水を飲む',focus:true});
  // Interval alarms carry no occurrence: the notice has no buttons.
  assert.ok(alarms.every(alarm=>alarm.occurrence===undefined));
  assert.deepEqual(routineState(routine.data,now),{mode:'running',next:at('11:13'),left:43*MINUTE,every:HOUR});

  const paused=water({run:{mode:'paused',left:43*MINUTE,since:now}});
  assert.deepEqual(alarmPlan([],[paused],now),[]);
  assert.deepEqual(routineState(paused.data,now),{mode:'paused',left:43*MINUTE,every:HOUR});
  // Resuming later rings after the time that was left, then every interval.
  const later=at('12:00');
  const resumed=water({run:{mode:'running',anchor:later+43*MINUTE-HOUR,since:later}});
  assert.deepEqual(clock(intervalTimes(resumed.data,later,later+3*HOUR)),['12:43','13:43','14:43']);

  const reset=water({run:{mode:'ready',since:now}});
  assert.deepEqual(alarmPlan([],[reset],now),[]);
  assert.deepEqual(routineState(reset.data,now),{mode:'ready',left:HOUR,every:HOUR});
  assert.deepEqual(routineState(water().data,now),{mode:'ready',left:HOUR,every:HOUR});
  // A pause saved before the interval was shortened never shows more than one interval.
  assert.equal(routineState(water({every:30,run:{mode:'paused',left:50*MINUTE,since:now}}).data,now).left,30*MINUTE);
});

test('a routine with a start and end time follows the timetable every day', ()=>{
  const data={auto:true,time:'09:00',until:'21:00'};
  const now=at('10:30');
  const routine=water(data);
  const today=intervalTimes(routine.data,now,at('23:59'));
  // The start time itself does not ring; the end time does.
  assert.deepEqual(clock(today),['11:00','12:00','13:00','14:00','15:00','16:00','17:00','18:00','19:00','20:00','21:00']);
  assert.deepEqual(clock(intervalTimes(routine.data,at('00:00',1),at('23:59',1))).slice(0,2),['10:00','11:00']);
  assert.deepEqual(routineState(routine.data,now),{mode:'running',next:at('11:00'),left:30*MINUTE,every:HOUR});
  assert.deepEqual(routineState(routine.data,at('21:30')),{mode:'waiting',next:at('09:00',1),left:HOUR,every:HOUR});

  // Paused inside today's hours: silent for the rest of the day, back on the timetable tomorrow.
  const paused=water({...data,run:{mode:'paused',left:30*MINUTE,since:now}});
  assert.deepEqual(intervalTimes(paused.data,now,at('23:59')),[]);
  assert.equal(intervalTimes(paused.data,now,at('23:59',1))[0],at('10:00',1));
  assert.equal(routineState(paused.data,now).mode,'paused');
  assert.equal(routineState(paused.data,at('22:00')).mode,'waiting');
  assert.equal(routineState(paused.data,at('09:30',1)).mode,'running');
  // Reset inside the hours: nothing until tomorrow, and the start button shows.
  const reset=water({...data,run:{mode:'ready',since:now}});
  assert.deepEqual(intervalTimes(reset.data,now,at('23:59')),[]);
  assert.equal(routineState(reset.data,now).mode,'ready');
  // A "schedule" mark (saved new times) is the same as no action.
  const saved=water({...data,run:{mode:'schedule',since:now}});
  assert.deepEqual(intervalTimes(saved.data,now,at('23:59')),today);

  // Started by hand after the end time: runs through the night until the next start,
  // then the timetable takes over and stops at the end time.
  const night=water({...data,run:{mode:'running',anchor:at('22:00'),since:at('22:00')}});
  assert.deepEqual(clock(intervalTimes(night.data,at('22:00'),at('23:59',1))),
    ['23:00','00:00','01:00','02:00','03:00','04:00','05:00','06:00','07:00','08:00',
      '10:00','11:00','12:00','13:00','14:00','15:00','16:00','17:00','18:00','19:00','20:00','21:00']);
  // Started by hand inside the hours: counts from the press and stops at the end time.
  const early=water({...data,run:{mode:'running',anchor:at('19:20'),since:at('19:20')}});
  assert.deepEqual(clock(intervalTimes(early.data,at('19:20'),at('23:59'))),['20:20']);
  assert.equal(routineState(early.data,at('20:30')).mode,'waiting');
});

test('hours that cross midnight end on the next day', ()=>{
  const routine=water({auto:true,time:'22:00',until:'02:00',every:30});
  assert.deepEqual(clock(intervalTimes(routine.data,at('23:10'),at('12:00',1))),['23:30','00:00','00:30','01:00','01:30','02:00']);
  assert.deepEqual(routineState(routine.data,at('23:10')),{mode:'running',next:at('23:30'),left:20*MINUTE,every:30*MINUTE});
  assert.deepEqual(routineState(routine.data,at('03:00',1)),{mode:'waiting',next:at('22:00',1),left:30*MINUTE,every:30*MINUTE});
  // Inside yesterday's hours just after midnight.
  assert.equal(routineState(routine.data,at('00:40')).next,at('01:00'));
});

test('routines that repeat every few days ring on those days only', ()=>{
  const now=at('07:00');
  const routine={kind:'routine',id:'plants',data:{title:'植物に水',repeat:'days',every:3,date:'2026-12-01',time:'08:00',days:[],zone,from:0}};
  const alarms=alarmPlan([],[routine],now);
  assert.deepEqual(alarms.map(alarm=>alarm.id),['routine/plants/2026-12-01','routine/plants/2026-12-04','routine/plants/2026-12-07']);
  assert.ok(alarms.every(alarm=>alarm.occurrence===alarm.id.slice('routine/'.length)));
  assert.equal(routineOnDate(routine.data,zonedDate(now,zone,-3,'08:00')),false);
  assert.equal(routineOnDate(routine.data,zonedDate(now,zone,6,'08:00')),true);
  // Weekly routines and routines saved before 1.8.0 (no repeat) keep their weekdays.
  assert.equal(routineOnDate({days:[2]},zonedDate(now,zone,0,'08:00')),true);
  assert.equal(routineOnDate({repeat:'weekly',days:[1]},zonedDate(now,zone,0,'08:00')),false);
});

test('interval alarms are capped across routines, earliest first, and other alarms stay', ()=>{
  const now=at('10:00');
  const fast=['a','b'].map((id,index)=>({kind:'routine',id,data:{...water().data,every:10,
    run:{mode:'running',anchor:now+index*MINUTE,since:now}}}));
  const daily={kind:'routine',id:'walk',data:{title:'散歩',time:'18:00',days:[0,1,2,3,4,5,6],zone,from:0}};
  const alarms=alarmPlan([],[...fast,daily],now);
  const interval=alarms.filter(alarm=>alarm.occurrence===undefined);
  assert.equal(interval.length,INTERVAL_LIMIT);
  const everything=fast.flatMap(row=>intervalTimes(row.data,now-MINUTE,now+48*HOUR)).sort((a,b)=>a-b);
  assert.deepEqual(interval.map(alarm=>alarm.at),everything.slice(0,INTERVAL_LIMIT));
  assert.ok(alarms.filter(alarm=>alarm.occurrence?.startsWith('walk/')).length>=8);
  assert.deepEqual(alarms.map(alarm=>alarm.at),[...alarms.map(alarm=>alarm.at)].sort((a,b)=>a-b));
});

test('a start, pause or reset queued long before the stored one cannot overwrite it', ()=>{
  const since=at('10:00');
  const current={kind:'routine',id:'water',revision:3,updated:1,data:{title:'水',run:{mode:'ready',since}}};
  // Queued offline five minutes earlier: dropped, while the rest of the change still applies.
  const stale=mergeRecord(current,{kind:'routine',id:'water',patch:{title:'水を飲む',run:{mode:'paused',left:1000,since:since-5*MINUTE}}});
  assert.deepEqual(stale.data,{title:'水を飲む',run:{mode:'ready',since}});
  // Within a minute the clocks of two devices may disagree, so the later arrival wins.
  const close=mergeRecord(current,{kind:'routine',id:'water',patch:{run:{mode:'paused',left:1000,since:since-30000}}});
  assert.equal(close.data.run.mode,'paused');
  const newer=mergeRecord(current,{kind:'routine',id:'water',patch:{run:{mode:'running',anchor:since+1000,since:since+1000}}});
  assert.deepEqual(newer.data.run,{mode:'running',anchor:since+1000,since:since+1000});
});

test('presses after midnight inside overnight hours, the creation time and broken records', ()=>{
  const hours={auto:true,time:'22:00',until:'02:00',every:30};
  // Paused at 00:40 inside the hours that began yesterday: silent until tonight's start.
  const paused=water({...hours,run:{mode:'paused',left:20*MINUTE,since:at('00:40')}});
  assert.deepEqual(clock(intervalTimes(paused.data,at('00:40'),at('23:00'))),['22:30','23:00']);
  // Started at 03:00, after those hours ended: rings until tonight's start, then the timetable.
  const started=water({...hours,run:{mode:'running',anchor:at('03:00'),since:at('03:00')}});
  const times=clock(intervalTimes(started.data,at('03:00'),at('23:00')));
  assert.equal(times[0],'03:30');
  assert.ok(times.includes('21:30')&&!times.includes('22:00'));
  assert.equal(times.at(-1),'23:00');
  // Nothing rings before the routine was made.
  const made=water({auto:true,time:'09:00',until:'21:00',from:at('14:20')});
  assert.equal(intervalTimes(made.data,at('09:00'),at('23:00'))[0],at('15:00'));
  // A record without an end time or interval is skipped instead of breaking every alarm.
  assert.deepEqual(intervalTimes(water({auto:true,until:undefined}).data,at('09:00'),at('23:00')),[]);
  assert.deepEqual(alarmPlan([],[water({every:undefined,run:{mode:'running',anchor:at('09:00'),since:at('09:00')}})],at('10:00')),[]);
  // Exactly one minute older than the stored press still applies (the order of arrival decides).
  const stored={kind:'routine',id:'water',data:{run:{mode:'ready',since:at('10:00')}}};
  assert.equal(mergeRecord(stored,{kind:'routine',id:'water',patch:{run:{mode:'paused',left:1000,since:at('09:59')}}}).data.run.mode,'paused');
});

test('a routine switched from start and end times to a hand start shows Start', ()=>{
  // Switching hours off leaves a 'schedule' mark until the next press; by hand it means "not started".
  const routine=water({run:{mode:'schedule',since:at('10:00')}});
  assert.deepEqual(intervalTimes(routine.data,at('10:00'),at('23:00')),[]);
  assert.equal(routineState(routine.data,at('10:30')).mode,'ready');
});
