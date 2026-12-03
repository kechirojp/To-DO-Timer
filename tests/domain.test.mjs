import test from 'node:test';
import assert from 'node:assert/strict';
import {timerStart,timerPause,timerResume,timerRemaining,dialSeconds,departure,departureInstances,alarmPlan,mergeRecord,parseTimeParts,DIAL_STEPS,DEFAULT_DIAL_STEP} from '../ui/domain.mjs';

test('timer derives remaining time from its deadline after a delayed render', () => {
  let timer = timerStart(25 * 60, 1000);
  assert.equal(timerRemaining(timer, 62000), 1439000);
  timer = timerPause(timer, 62000);
  assert.equal(timerRemaining(timer, 80000), 1439000);
  timer = timerResume(timer, 80000);
  assert.equal(timerRemaining(timer, 83000), 1436000);
  assert.equal(timerRemaining(timer, 2000000), 0);
});

test('dial uses clockwise sectors including 5 and 25 minutes', () => {
  assert.equal(dialSeconds(0.5, -Math.sqrt(3) / 2), 300);
  assert.equal(dialSeconds(0.5, Math.sqrt(3) / 2), 1500);
  assert.equal(dialSeconds(0, -1), 3600);
  assert.equal(dialSeconds(1, 0, 5400), 1350);
  assert.equal(dialSeconds(0, -1, 5999), 5999);
  const angle=2*Math.PI*315/3600;
  assert.equal(dialSeconds(Math.sin(angle),-Math.cos(angle),3600,3600),315);
});

test('14:00 meeting gives 12:30 preparation and 12:50 departure in Japan', () => {
  assert.deepEqual(Object.values(departure('2026-11-29T14:00:00+09:00', 40, 20)).map(x => new Date(x).toISOString()), [
    '2026-11-29T04:30:00.000Z', '2026-11-29T03:50:00.000Z', '2026-11-29T03:30:00.000Z'
  ]);
});

test('move replaces alarms by stable ID, duplicate snapshot stays equal, delete clears them', () => {
  const now = Date.parse('2026-11-29T12:00:00+09:00');
  const event = {id:'meeting', calendar:'test', title:'訪問', start:'2026-11-29T14:00:00+09:00', location:'東京'};
  const records = [{kind:'trip', id:'test/meeting', data:{travel:40, prep:20, location:'東京'}}];
  const plan = alarmPlan([event], records, now);
  assert.deepEqual(plan.map(x=>x.at), ['2026-11-29T03:30:00Z','2026-11-29T03:50:00Z'].map(Date.parse));
  const moved = alarmPlan([{...event,start:'2026-11-29T15:00:00+09:00'}], records, now);
  assert.deepEqual(plan.map(x=>x.id), moved.map(x=>x.id));
  assert.equal(moved[0].at, plan[0].at+3600000);
  assert.deepEqual(alarmPlan([event], records, now),plan);
  assert.deepEqual(alarmPlan([], records, now),[]);
  assert.deepEqual(alarmPlan([{...event,start:'2026-11-29T12:40:00+09:00'}], records, now).map(x=>x.kind), ['late']);
});

test('completion survives a concurrent edit and stale updates cannot restore deletion', () => {
  let task = mergeRecord(undefined,{kind:'todo',id:'x',patch:{title:'初版',done:false}});
  task = mergeRecord(task,{kind:'todo',id:'x',patch:{done:true}});
  assert.equal(mergeRecord(task,{kind:'todo',id:'x',patch:{title:'改訂'}}).data.done,true);
  const removed = mergeRecord(task,{kind:'todo',id:'x',remove:true});
  assert.equal(mergeRecord(removed,{kind:'todo',id:'x',patch:{title:'古い'}}).deleted,true);
});

test('an occurrence retains completion against late snooze and cancels its alarm', () => {
  const now = Date.parse('2026-11-29T00:00:00Z');
  const routine = {kind:'routine',id:'water',data:{title:'水分補給',time:'09:30',days:[0],zone:'Asia/Tokyo',from:now-1000}};
  const initial = alarmPlan([], [routine], now);
  const occurrence = initial[0].occurrence;
  let done = mergeRecord(undefined,{kind:'occurrence',id:occurrence,patch:{status:'done'}});
  done = mergeRecord(done,{kind:'occurrence',id:occurrence,patch:{status:'snoozed',until:now+600000}});
  assert.equal(done.data.status,'done');
  assert.ok(alarmPlan([], [routine,done], now).every(x=>x.occurrence!==occurrence));
});

test('a longer arrival buffer moves preparation and departure earlier by the same amount', () => {
  const base = departure('2026-11-29T14:00:00+09:00', 40, 20);
  const longer = departure('2026-11-29T14:00:00+09:00', 40, 20, 45);
  assert.equal(new Date(base.arrival).toISOString(), '2026-11-29T04:30:00.000Z');
  for (const key of ['arrival','leave','prepare']) assert.equal(base[key]-longer[key], 15*60000);
  assert.equal(departure(Date.parse('2026-11-29T14:00:00+09:00'), 40, 20).leave, base.leave);
});

test('a weekday commute plan makes alarms on weekdays only and skips settled days', () => {
  const now = Date.parse('2026-11-29T12:00:00+09:00'); // Sunday
  const plan = {kind:'departure',id:'commute',revision:1,data:{title:'出勤',time:'09:00',days:[1,2,3,4,5],date:'',
    zone:'Asia/Tokyo',travel:40,prep:20,buffer:30,location:'会社',focus:true}};
  const items = departureInstances([], [plan], now, 0, 7);
  assert.deepEqual(items.map(item=>item.date), ['2026-11-30','2026-12-01','2026-12-02','2026-12-03','2026-12-04']);
  assert.equal(new Date(items[0].leave).toISOString(), '2026-11-29T22:50:00.000Z'); // 07:50 JST
  assert.equal(new Date(items[0].prepare).toISOString(), '2026-11-29T22:30:00.000Z'); // 07:30 JST
  const alarms = alarmPlan([], [plan], now);
  assert.ok(alarms.some(alarm=>alarm.id==='departure/commute/2026-11-30/leave' && alarm.kind==='leave'));
  assert.ok(alarms.every(alarm=>!alarm.id.includes('2026-12-05') && !alarm.id.includes('2026-12-06')));
  const skip = {kind:'occurrence',id:'commute/2026-11-30',data:{status:'skip'}};
  assert.ok(alarmPlan([], [plan,skip], now).every(alarm=>!alarm.id.startsWith('departure/commute/2026-11-30/')));
});

test('a one-off plan and a departed event make alarms only while unsettled', () => {
  const now = Date.parse('2026-11-29T09:00:00+09:00');
  const once = {kind:'departure',id:'meet',data:{title:'待ち合わせ',time:'18:00',days:[],date:'2026-11-29',
    zone:'Asia/Tokyo',travel:30,prep:10,buffer:15}};
  assert.deepEqual(alarmPlan([], [once], now).map(alarm=>alarm.id), ['departure/meet/2026-11-29/prepare','departure/meet/2026-11-29/leave']);
  const event = {calendar:'c',id:'e',title:'会議',location:'本社',start:'2026-11-29T14:00:00+09:00',updated:'2026-11-28T00:00:00Z'};
  const trip = {kind:'trip',id:'c/e',updated:Date.parse('2026-11-28T00:00:00Z'),data:{travel:40,prep:20,buffer:30}};
  assert.deepEqual(alarmPlan([event], [trip], now).map(alarm=>alarm.id), ['c/e/prepare','c/e/leave']);
  const departed = {kind:'occurrence',id:'c/e@2026-11-29T14:00:00+09:00',data:{status:'done'}};
  assert.deepEqual(alarmPlan([event], [trip,departed], now), []);
  // Moving the event to another time re-arms its departure.
  const moved = {...event,start:'2026-11-29T16:00:00+09:00',updated:'2026-11-28T23:00:00Z'};
  assert.deepEqual(alarmPlan([moved], [trip,departed], now).map(alarm=>alarm.id), ['c/e/prepare','c/e/leave']);
  // Plan alarms carry no occurrence, so Android shows no routine actions on them.
  assert.ok(alarmPlan([], [once], now).every(alarm=>alarm.occurrence===undefined));
});

// Typed over the dial digits: minutes and seconds in their own fields, also in full-width digits.
test('minute and second fields turn into seconds, and anything else is refused', ()=>{
  for (const [minutes,seconds,total] of [['25','00',1500],['12','30',750],['0','45',45],['１２','３０',750],['',' 5 ',5],['99','59',5999],['7','',420]])
    assert.equal(parseTimeParts(minutes,seconds),total,minutes+':'+seconds);
  for (const [minutes,seconds] of [['0','0'],['',''],['100','0'],['1','60'],['a','5'],['1.5','0'],['-1','10']])
    assert.equal(parseTimeParts(minutes,seconds),0,minutes+':'+seconds);
});
test('the dial snaps to one minute unless another step is chosen', ()=>{
  assert.equal(DEFAULT_DIAL_STEP,60);
  assert.deepEqual(DIAL_STEPS,[60,30,10,5,1]);
});
