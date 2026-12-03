import {emptyTimer,timerStart,timerPause,timerResume,timerRemaining,dialSeconds,DIAL_STEPS,DEFAULT_DIAL_STEP,parseTimeParts,departure,departureInstances,DEFAULT_BUFFER,BUFFER_CHOICES,zonedDate,alarmPlan,mergeRecord,routineOnDate,routineState,INTERVAL_CHOICES} from './domain.mjs';
import {api,native} from './device.mjs';
import {dateForPreset,composeDue,dueSortKey,splitDue} from './task-due.mjs';
import {locales,supportsLocale,translate} from './i18n.mjs';
import {enableAudio,resumeAudio,noise,finishSound,stopFinish,finishPlaying,isBuiltIn,listSounds,addSound,removeSound,restoreSound,SoundError,SOUND_LIMITS,BUILT_IN_SOUNDS,CUSTOM_PREFIX} from './audio.mjs';

const byId=id=>document.getElementById(id);
const token=()=>crypto.randomUUID().replaceAll('-','');
const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[char]);
const zone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;
let dateFormat,dayFormat,timeFormat,longFormat,weekdaysFormat;
const localInput=value=>{
  const date=new Date(value);
  if (isNaN(date)) return '';
  return new Date(+date-date.getTimezoneOffset()*60000).toISOString().slice(0,16);
};
const dayKey=(time,timezone=zone())=>new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(time);
const stamp=()=>Date.now();
function load(key,fallback) {
  try {return JSON.parse(localStorage.getItem(key))??fallback;} catch {return fallback;}
}
const store=(key,value)=>localStorage.setItem(key,JSON.stringify(value));
const defaults={seconds:300,dialSize:90,dialStep:DEFAULT_DIAL_STEP,face:'',sector:'',theme:'system',locale:'ja',font:'system',finish:'chime',
  whiteOn:false,whiteVol:35,brownOn:false,brownVol:40,hosts:[],pinned:false,task:null,departureDismissed:{}};
const blank={revision:0,calendar:'',events:[],records:[],calendarAt:0};
const state={
  tab:'timer',date:dayKey(stamp()),prefs:{...defaults,...load('prefs',{})},device:{},timer:load('timer',null),
  snapshot:load('snapshot',blank),outbox:load('outbox',[]),synced:load('synced',0),failure:'',
  pendingActions:[],notices:[],windowFired:load('windowFired',{}),calendarOptions:[],auth:null
};
let dialGesture=null;
state.timer??=emptyTimer(state.prefs.seconds);
if (!supportsLocale(state.prefs.locale)) state.prefs.locale='ja';
const systemDark=matchMedia('(prefers-color-scheme:dark)');
const t=(key,values)=>translate(state.prefs.locale,key,values);
const timers={ready:'ready',running:'running',paused:'paused',done:'ended'};
const tabs={today:['schedule','addEvent'],todo:['todo','addTask'],routine:['routine','addRoutine'],departure:['departures','addDeparture']};

function applyLocale() {
  const locale=state.prefs.locale;
  document.documentElement.lang=locale;
  dateFormat=new Intl.DateTimeFormat(locale,{year:'numeric',month:'short',day:'numeric'});
  dayFormat=new Intl.DateTimeFormat(locale,{month:'long',day:'numeric',weekday:'long'});
  timeFormat=new Intl.DateTimeFormat(locale,{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  longFormat=new Intl.DateTimeFormat(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  weekdaysFormat=new Intl.DateTimeFormat(locale,{weekday:'short',timeZone:'UTC'});
  const presets=Array.from({length:19},(_,i)=>{
    const minutes=(i+1)*5;
    return new Option(t('presetMinutes',{count:minutes}),String(minutes*60));
  });
  const picker=byId('durationPreset');
  picker.replaceChildren(...presets);
  delete byId('durationPreset').dataset.rendered;
  for (const element of document.querySelectorAll('[data-text]')) element.textContent=t(element.dataset.text);
  for (const element of document.querySelectorAll('[data-label]')) {
    const label=t(element.dataset.label);
    element.setAttribute('aria-label',label);
    if (element.hasAttribute('title')) element.title=label;
  }
}

const weekdayName=day=>weekdaysFormat.format(Date.UTC(2024,0,7+day));


function accept(snapshot) {
  if (snapshot.revision<state.snapshot.revision) return;
  state.snapshot=snapshot;
  store('snapshot',snapshot);
  state.synced=stamp();
  store('synced',state.synced);
}
function effective() {
  const records=new Map(state.snapshot.records.map(row=>[row.kind+'/'+row.id,row]));
  const events=new Map(state.snapshot.events.map(event=>[event.calendar+'/'+event.id,event]));
  for (const change of [...state.outbox,...state.pendingActions]) {
    if (change.kind!=='event') {
      const key=change.kind+'/'+change.id;
      records.set(key,mergeRecord(records.get(key),change,change.at??stamp()));
      continue;
    }
    const key=change.calendar+'/'+change.id;
    if (change.remove) events.delete(key);
    else events.set(key,{...events.get(key),...change.patch,id:change.id,calendar:change.calendar,
      pending:true,updated:new Date(change.at).toISOString(),etag:change.etag});
  }
  return {records:[...records.values()].filter(row=>!row.deleted),events:[...events.values()]};
}
const find=(kind,id)=>effective().records.find(row=>row.kind===kind&&row.id===id);
function localAlarmPlan() {
  const model=effective();
  return alarmPlan(model.events,model.records,stamp());
}
function updateLocalAlarms() {
  if (state.device.platform!=='android') return;
  const alarms=localAlarmPlan();
  const scopes=state.outbox.filter(operation=>!operation.error).map(operation=>{
    const {kind,id,calendar}=operation;
    if (kind==='event') return {id:calendar+'/'+id+'/',prefix:true};
    if (kind==='trip') return {id:id+'/',prefix:true};
    if (kind==='routine') return {id:'routine/'+id+'/',prefix:true};
    if (kind==='departure') return {id:'departure/'+id+'/',prefix:true};
    // An occurrence settles a routine, a departure plan's day or an event's departure.
    // An event departure's occurrence is <calendar>/<event>@<start>; its alarms are <calendar>/<event>/... .
    if (kind==='occurrence') return [{id:'routine/'+id,prefix:false},{id:'departure/'+id+'/',prefix:true},
      {id:(id.includes('@')?id.slice(0,id.lastIndexOf('@')):id)+'/',prefix:true}];
    return null;
  }).flat().filter(Boolean);
  const plan=state.device.connected ? {scopes,alarms:alarms.filter(alarm=>
    scopes.some(scope=>scope.prefix?alarm.id.startsWith(scope.id):alarm.id===scope.id))} : {scopes:[],alarms:[]};
  void native('localPlan',{alarms:state.device.connected?[]:alarms}).catch(()=>{});
  void native('pendingPlan',plan).catch(()=>{});
}
function enqueue(operations) {
  for (const operation of operations) state.outbox.push({op:token(),at:stamp(),...operation});
  store('outbox',state.outbox);
  render();
  reconcileDeparture();
  updateLocalAlarms();
  void sync();
}
let syncing=false;
async function refreshDevice() {
  const device=await native('status').catch(()=>state.device);
  state.device=device;
  document.documentElement.dataset.platform=device.platform??'';
  state.pendingActions=device.pendingActions??[];
}
async function sync(manual=false) {
  if (syncing || !state.device.connected) return;
  syncing=true;
  state.failure='';
  renderStatus();
  try {
    for (const operation of state.outbox.slice()) {
      if (operation.error) continue;
      try {
        accept(await api('mutate',operation));
        state.outbox=state.outbox.filter(x=>x.op!==operation.op);
        store('outbox',state.outbox);
      } catch (error) {
        if (![400,403,404,409].includes(error.status)) throw error;
        operation.error=error.message;
        store('outbox',state.outbox);
      }
    }
    accept(manual?await api('calendar',{refresh:true}):await api('snapshot'));
  } catch (error) {
    state.failure=error.message;
  } finally {
    syncing=false;
    await refreshDevice();
    render();
    reconcileDeparture();
    updateLocalAlarms();
  }
}
function showToast(text) {
  if (byId('dialog').open) {
    byId('formStatus').textContent=text;
    byId('formStatus').hidden=false;
    return;
  }
  byId('toast').textContent=text;
  byId('toast').hidden=false;
  clearTimeout(showToast.timeout);
  showToast.timeout=setTimeout(()=>{byId('toast').hidden=true;},4200);
}
// A separate bar keeps the undo button available while other toasts come and go.
// Completions made while the bar is shown are undone together, so a quick second tap does not lose the first.
let pendingUndo=[],undoTimeout=0,undoHovered=false;
const undoBar=byId('undoBar');
function hideUndo() {
  clearTimeout(undoTimeout);
  // Hiding the bar under the mouse skips pointerleave, so the hover flag is cleared here.
  undoHovered=false;
  pendingUndo=[];
  undoBar.hidden=true;
  byId('undoText').textContent='';
}
function scheduleUndoHide(delay) {
  clearTimeout(undoTimeout);
  undoTimeout=setTimeout(()=>{
    if (!undoHovered && !undoBar.matches(':focus-within')) hideUndo();
  },delay);
}
function offerUndo(text,undo,kind='task') {
  pendingUndo.push(Object.assign(undo,{kind}));
  const tasks=pendingUndo.every(item=>item.kind==='task');
  const message=pendingUndo.length>1?t(tasks?'tasksCompleted':'undoMany',{count:pendingUndo.length}):text;
  undoBar.hidden=false;
  requestAnimationFrame(()=>{byId('undoText').textContent=message;});
  scheduleUndoHide(10000);
}
// Only a mouse pointer pauses the bar; a tap can leave :hover set in Android WebView.
undoBar.addEventListener('pointerenter',event=>{undoHovered=event.pointerType==='mouse';});
undoBar.addEventListener('pointerleave',()=>{
  undoHovered=false;
  if (pendingUndo.length) scheduleUndoHide(4000);
});
undoBar.addEventListener('focusout',event=>{
  if (pendingUndo.length && !undoBar.contains(event.relatedTarget)) scheduleUndoHide(4000);
});
function focusTimerAction() {
  byId(byId('toggle').hidden?'quickFive':'toggle').focus({preventScroll:true});
}

function selectedTask() {
  return state.prefs.task?find('todo',state.prefs.task):null;
}
function savePrefs() {store('prefs',state.prefs);}
const nativeSound=name=>isBuiltIn(name)||name==='mute'?name:'chime';
function soundChoice() {
  const name=state.prefs.finish;
  return state.device.platform==='android'?nativeSound(name):name;
}
function timerEffects() {
  const end=state.timer.mode==='running'?state.timer.end:0;
  // A departure countdown ends with the departure alert itself, so no second timer alert is booked,
  // and it does not count as focus so that alert is never held back.
  const leaving=!!state.timer.departure;
  const focused=!leaving && !!selectedTask() && !!end;
  // The browser extension holds the listed sites whenever the timer runs, with or without a task (1.8.1).
  void native('focus',{end:leaving?0:end,hosts:state.prefs.hosts}).catch(()=>{});
  // The words of the end notification (Windows and Android) are passed in the page language.
  void native('timer',{end:leaving?0:end,focused,sound:nativeSound(state.prefs.finish),title:t('timerEndTitle'),
    body:focused?t('timerEndTask',{title:selectedTask().data.title}):t('timerEndBody'),channel:t('timerChannel')}).catch(()=>{});
}
function setTimer(timer) {
  stopFinish();
  const leaving=state.timer.departure?.occurrence;
  if (leaving&&timer.departure?.occurrence!==leaving) dismissDeparture(leaving);
  state.timer=timer;
  store('timer',timer);
  timerEffects();
  syncNoise();
  updateTimer();
  renderFocusRegion();
  if (state.tab==='timer') renderHome();
}
// runSince and worked count the time the timer actually ran, for the note shown after it ends.
function start(seconds) {
  if (seconds<1) return showToast(t('positiveTime'));
  activateSound();
  const now=stamp();
  setTimer({...timerStart(seconds,now),runSince:now,worked:0});
}
function runTime(timer,until) {
  if (!timer.runSince) return timer.worked;
  return (timer.worked??0)+Math.max(0,until-timer.runSince);
}
function finishTimer(end) {
  const timer=state.timer;
  state.timer={...timer,mode:'done',remaining:0,end:0,runSince:0,worked:runTime(timer,end),finishedAt:end};
  store('timer',state.timer);
  // The end of the timer ends the noise, even if it was being set in the sound screen.
  noisePreview=false;
  syncNoise();
  if (state.device.platform!=='android'||!state.device.notifications||!state.device.exact)
    playFinish();
  showToast(t(timer.departure?'leaveNow':'timerEnded'));
  if (state.tab==='timer') renderHome();
  renderFocusRegion();
}
// Departures: the dial counts down to the departure time, which comes from the appointment and is not edited by hand.
const departureWindow=12*3600000;
function departureList(now=stamp()) {
  const {records,events}=effective();
  return departureInstances(events,records,now,0,1);
}
const settled=item=>['done','skip'].includes(item.status);
function nextDeparture(now=stamp()) {
  return departureList(now).find(item=>!settled(item)&&item.start>now&&item.leave-now<=departureWindow)??null;
}
function leavingNow() {return !!state.timer.departure&&state.timer.mode==='running';}
function span(ms) {
  const minutes=Math.max(1,Math.ceil(ms/60000));
  return minutes<60?t('focusedMinutes',{count:minutes}):t('spanHours',{h:Math.floor(minutes/60),m:minutes%60});
}
const countdownLimit=5999000;
function focusing() {return state.timer.mode==='running'&&!!selectedTask()&&!state.timer.departure;}
// A focus timer that the departure replaces is kept paused, so closing the departure can bring it back.
function keptTimer(now) {
  const timer=state.timer;
  if (timer.departure||!['running','paused'].includes(timer.mode)) return timer.departure?timer.previous:undefined;
  if (timer.mode==='paused') return timer;
  const paused=timerPause(timer,now);
  return paused.mode==='paused'?{...paused,worked:runTime(timer,now),runSince:0}:undefined;
}
function departureFields(item) {
  const {occurrence,source,key,title,location,start,arrival,leave,prepare}=item;
  return {occurrence,source,key,title,location,start,arrival,leave,prepare};
}
function startDeparture(item) {
  const now=stamp();
  if (item.leave<=now) return showToast(t('lateNow'));
  activateSound();
  setTimer({mode:'running',duration:item.leave-now,remaining:item.leave-now,end:item.leave,runSince:now,worked:0,
    departure:departureFields(item),previous:keptTimer(now)});
}
// Preparation time switches an idle dial to the departure countdown. A running focus timer is left alone then,
// but once the departure time itself arrives the focus timer is paused and the dial shows the departure.
let reconciling=false;
function reconcileDeparture() {
  const active=state.timer.departure;
  if (!active||reconciling) return;
  reconciling=true;
  try {
    const now=stamp(), fresh=departureList(now).find(entry=>entry.occurrence===active.occurrence);
    if (!fresh||settled(fresh)||fresh.start<=now) {
      endDeparture(true);
      if (!fresh) showToast(t('departureChanged'));
      return;
    }
    if (fresh.leave===active.leave) return;
    if (state.timer.mode==='running') return refreshDepartureTimer();
    // Moved later than its preparation time: close it and let the preparation time switch the dial again.
    if (fresh.prepare>now) {
      endDeparture(true);
      delete state.prefs.departureDismissed[fresh.occurrence];
      return savePrefs();
    }
    if (fresh.leave>now) return startDeparture(fresh);
    state.timer={...state.timer,departure:departureFields(fresh)};
    store('timer',state.timer);
  } finally {reconciling=false;}
}
function checkDepartureStart() {
  if (dialGesture||byId('dialog').open) return;
  reconcileDeparture();
  const timer=state.timer, now=stamp();
  const open=departureList(now).filter(entry=>!settled(entry)&&!state.prefs.departureDismissed?.[entry.occurrence]&&
    timer.departure?.occurrence!==entry.occurrence);
  const idle=['ready','done'].includes(timer.mode);
  const preparing=open.find(entry=>entry.prepare<=now&&now<entry.leave);
  if (idle&&preparing) {
    startDeparture(preparing);
    return showToast(t('prepareNow'));
  }
  const due=open.find(entry=>entry.leave<=now&&now<entry.leave+10*60000&&entry.start>now&&(entry.focus||!focusing()));
  if (!due||timer.departure) return;
  state.timer={mode:'done',duration:Math.max(1000,due.leave-due.prepare),remaining:0,end:0,runSince:0,
    departure:departureFields(due),previous:keptTimer(now),finishedAt:due.leave};
  store('timer',state.timer);
  timerEffects();
  syncNoise();
  // Android already sounds the departure alert itself at this time.
  if (state.device.platform!=='android'||!state.device.notifications||!state.device.exact) playFinish();
  showToast(t('leaveNow'));
  updateTimer();
  renderFocusRegion();
  if (state.tab==='timer') renderHome();
}
function endDeparture(restore) {
  const previous=restore?state.timer.previous:undefined;
  setTimer(previous??emptyTimer(state.prefs.seconds));
}
function dismissDeparture(occurrence) {
  const now=stamp(), kept=Object.entries(state.prefs.departureDismissed??{}).filter(([,at])=>at>now-2*86400000);
  state.prefs.departureDismissed=Object.fromEntries([...kept,[occurrence,now]]);
  savePrefs();
}
function departureLine(item,now) {
  const steps=[['stepPrepare',item.prepare],['stepLeave',item.leave],['stepArrival',item.arrival],['stepStart',item.start]];
  const current=now<item.prepare?-1:now<item.leave?0:now<item.arrival?1:now<item.start?2:3;
  return '<ol class="departure-line" aria-label="'+escape(t('departureFlow'))+'">'+steps.map(([label,at],i)=>
    '<li class="'+(i<current?'past':i===current?'current':'')+'"'+(i===current?' aria-current="step"':'')+'><span>'+escape(t(label))+
    '</span><time>'+escape(timeFormat.format(at))+'</time></li>').join('')+'</ol>';
}
function departureMarkup(now=stamp()) {
  const active=state.timer.departure;
  if (active&&state.timer.mode!=='ready') {
    const late=now>=active.leave;
    const status=late?t('departureLate',{span:span(now-active.leave)})+' · '+(active.arrival>now?
      t('arrivalLeft',{span:span(active.arrival-now)}):t('startLeft',{span:span(Math.max(0,active.start-now))})):t('untilDeparture');
    return '<div class="departure is-active" data-phase="'+(late?'late':'leaving')+'"><p class="departure-title"><span class="departure-status">'+escape(status)+'</span>'+
      '<strong>'+escape(active.title)+'</strong><span>'+escape([t('startsAt',{time:timeFormat.format(active.start)}),active.location].filter(Boolean).join(' · '))+'</span></p>'+
      departureLine(active,now)+'<div class="focus-actions">'+(now>=active.prepare?button('departDone',t('departed'),active.occurrence,'primary'):'')+
      button('departStop',t(active.previous||state.timer.previous?'resumeFocus':'stopDeparture'),active.occurrence,'plain')+'</div></div>';
  }
  const item=nextDeparture(now);
  if (!item) return '';
  const phase=now<item.prepare?'upcoming':now<item.leave?'prepare':'late';
  const status={upcoming:t('timeLeft',{span:span(item.leave-now)}),prepare:t('prepTime',{span:span(item.leave-now)}),
    late:t('departureLate',{span:span(now-item.leave)})+' · '+(item.arrival>now?t('arrivalLeft',{span:span(item.arrival-now)}):t('startLeft',{span:span(item.start-now)}))}[phase];
  const actions=(phase!=='late'&&item.leave-now<=countdownLimit?button('departStart',t('departureTimer'),item.occurrence,phase==='prepare'?'primary':'ghost'):'')+
    (phase!=='upcoming'?button('departDone',t('departed'),item.occurrence,phase==='late'?'primary':'plain'):'');
  return '<div class="departure" data-phase="'+phase+'"><p class="departure-title"><strong>'+escape(t('nextDeparture',{time:timeFormat.format(item.leave)}))+'</strong>'+
    '<span>'+escape(item.title+' · '+t('startsAt',{time:timeFormat.format(item.start)}))+'</span><span class="departure-status">'+escape(status)+'</span></p>'+
    '<div class="focus-actions">'+actions+'</div></div>';
}
function activateSound() {enableAudio();}
// Noise that is switched on plays only while the timer runs, with a stop booked at the timer's end on the audio
// clock (the page may be held back in the background). It can also be heard while it is set in the sound screen
// (noisePreview), until the screen closes or the timer ends.
let noisePreview=false;
function syncNoise() {
  const running=state.timer.mode==='running';
  const previewing=noisePreview&&byId('soundDialog').open;
  for (const kind of ['white','brown'])
    noise(kind,state.prefs[kind+'On']&&(running||previewing),state.prefs[kind+'Vol'],running?state.timer.end:0);
}
function playFinish() {
  // When even the fallback chime cannot play (no audio on this device), there is nothing more to try.
  void finishSound(soundChoice()).catch(()=>true).then(found=>{if (!found) soundMissing();});
}
// The sound dialog is modal, so its messages and its undo are shown inside it rather than on the page behind.
let soundUndo=null;
function soundMessage(text,undo=null) {
  if (!byId('soundDialog').open) return showToast(text);
  soundUndo=undo;
  byId('soundUndo').hidden=!undo;
  byId('soundStatusRow').hidden=false;
  // Filled after the row is shown, so screen readers announce it.
  byId('soundStatus').textContent='';
  requestAnimationFrame(()=>{byId('soundStatus').textContent=text;});
}
function clearSoundMessage() {
  soundUndo=null;
  byId('soundStatusRow').hidden=true;
  byId('soundStatus').textContent='';
}
// A sound that is gone (cleared site data, another profile) turns back into the chime, with a notice.
function soundMissing() {
  state.prefs.finish='chime';
  savePrefs();timerEffects();
  soundMessage(t('soundMissing'));
  void renderSoundOptions();
}
let soundOptionsVersion=0, soundOptionsKey='';
const soundLimits=()=>({mb:SOUND_LIMITS.bytes/1048576,seconds:SOUND_LIMITS.seconds,count:SOUND_LIMITS.count});
async function renderSoundOptions() {
  const version=++soundOptionsVersion;
  const android=state.device.platform==='android';
  soundOptionsKey=state.prefs.locale+'/'+state.device.platform;
  let custom=[], unreadable=false;
  if (!android) {
    try {custom=await listSounds();}
    catch {unreadable=true;}
  }
  if (version!==soundOptionsVersion) return;
  if (android&&!isBuiltIn(state.prefs.finish)&&state.prefs.finish!=='mute') {state.prefs.finish='chime';savePrefs();timerEffects();}
  const chosen=state.prefs.finish;
  if (!unreadable&&chosen.startsWith(CUSTOM_PREFIX)&&!custom.some(sound=>CUSTOM_PREFIX+sound.id===chosen)) return soundMissing();
  // When the saved sounds cannot be read just now, the choice stays and is listed under its group name.
  if (unreadable&&chosen.startsWith(CUSTOM_PREFIX)) custom=[{id:chosen.slice(CUSTOM_PREFIX.length),name:t('customSounds')}];
  const option=(value,label)=>'<option value="'+escape(value)+'">'+escape(label)+'</option>';
  const select=byId('finish');
  select.innerHTML=BUILT_IN_SOUNDS.map(name=>option(name,t('sound_'+name))).join('')+option('mute',t('mute'))+
    (custom.length?'<optgroup label="'+escape(t('customSounds'))+'">'+custom.map(sound=>option(CUSTOM_PREFIX+sound.id,sound.name)).join('')+'</optgroup>':'');
  select.value=chosen;
  byId('soundCustom').hidden=android;
  byId('removeSound').hidden=!chosen.startsWith(CUSTOM_PREFIX);
  byId('soundNote').textContent=android?t('soundAndroid'):t('soundCustomNote',soundLimits());
  if (unreadable) soundMessage(t('soundUnavailable'));
}
async function chooseSoundFile(file) {
  try {
    const sound=await addSound(file);
    state.prefs.finish=CUSTOM_PREFIX+sound.id;
    savePrefs();timerEffects();
    await renderSoundOptions();
    soundMessage(t('soundAdded',{name:sound.name}));
    playFinish();
  } catch (error) {
    soundMessage(error instanceof SoundError?t(error.code,soundLimits()):t('soundStorage'));
  }
}
async function deleteSelectedSound() {
  const value=state.prefs.finish;
  if (!value.startsWith(CUSTOM_PREFIX)) return;
  let removed;
  try {removed=await removeSound(value.slice(CUSTOM_PREFIX.length));}
  catch {return soundMessage(t('soundRemoveFailed'));}
  stopFinish();
  state.prefs.finish='chime';
  savePrefs();timerEffects();
  await renderSoundOptions();
  // Already gone: the chime is chosen and there is nothing to put back.
  if (!removed) return;
  soundMessage(t('soundRemoved',{name:removed.name}),async()=>{
    const back=await restoreSound(removed).then(()=>true,()=>false);
    if (!back) return soundMessage(t('soundStorage'));
    state.prefs.finish=value;
    savePrefs();timerEffects();
    clearSoundMessage();
    await renderSoundOptions();
    byId('finish').focus();
  });
  byId('soundUndo').focus();
}
function colorToken(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}
// A theme chosen in the settings shows at once without being saved (themePreview). Saving keeps it; closing the
// settings, or the dialog turning to another view, goes back to the saved theme.
let themePreview=null;
const shownTheme=()=>themePreview??state.prefs.theme;
function applyTheme() {
  const theme=shownTheme();
  const dark=theme==='dark'||(theme==='system'&&(state.device.systemDark??systemDark.matches));
  document.documentElement.dataset.theme=dark?'dark':'light';
  void native('theme',{dark}).catch(()=>{});
  updateTimer();
}
function endThemePreview() {
  if (themePreview===null) return;
  themePreview=null;
  applyTheme();
}
systemDark.addEventListener('change',()=>{if (shownTheme()==='system') applyTheme();});

function draw(remaining) {
  const canvas=byId('dial');
  const {width,height}=canvas.getBoundingClientRect();
  if (width<1||height<1) return;
  const resolution=devicePixelRatio||1;
  if (canvas.width!==Math.round(width*resolution)||canvas.height!==Math.round(height*resolution)) {
    canvas.width=Math.round(width*resolution); canvas.height=Math.round(height*resolution);
  }
  const ctx=canvas.getContext('2d');
  ctx.setTransform(resolution,0,0,resolution,0,0);
  ctx.clearRect(0,0,width,height);
  ctx.translate(width/2,height/2);
  const rad=width*.465;
  const ring=(radius,fill)=>{
    ctx.beginPath();ctx.arc(0,0,radius,0,Math.PI*2);ctx.fillStyle=fill;ctx.fill();
  };
  const styles=getComputedStyle(document.documentElement);
  const color=key=>styles.getPropertyValue('--dial-'+key).trim();
  const face=state.prefs.face||color('face');
  let tick=color('tick'), major=color('major');
  if (/^#[0-9a-f]{6}$/i.test(state.prefs.face)) {
    const rgb=state.prefs.face.slice(1).match(/../g).map(value=>parseInt(value,16)/255);
    const [r,g,b]=rgb.map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4);
    tick=major=(.2126*r+.7152*g+.0722*b)>.18?'#151a17':'#fffaf0';
  }
  ring(rad,face);
  ctx.strokeStyle=color('edge');ctx.lineWidth=1;
  ctx.beginPath();ctx.arc(0,0,rad,0,Math.PI*2);ctx.stroke();
  ctx.globalAlpha=.52;
  ctx.beginPath();ctx.arc(0,0,rad*.77,0,Math.PI*2);ctx.stroke();
  ctx.globalAlpha=1;
  // A departure longer than an hour uses whole hours on the dial, so the 4 labels stay round numbers.
  const total=state.timer.departure?Math.ceil(Math.max(3600000,state.timer.duration)/3600000)*3600000:Math.max(3600000,state.timer.duration);
  if (remaining>0) {
    ctx.beginPath();ctx.moveTo(0,0);
    ctx.arc(0,0,rad*.77,-Math.PI/2,-Math.PI/2+2*Math.PI*Math.min(1,remaining/total));
    // The departure countdown uses the one orange fill of the design, so it reads differently from a focus timer.
    const leaving=!!state.timer.departure;
    ctx.closePath();ctx.fillStyle=leaving?styles.getPropertyValue('--departure-fill').trim():state.prefs.sector||color('fill');ctx.fill();
    if (!state.prefs.sector&&!leaving) {
      const endAngle=-Math.PI/2+2*Math.PI*Math.min(1,remaining/total);
      ctx.beginPath();
      ctx.moveTo(rad*.52*Math.cos(endAngle),rad*.52*Math.sin(endAngle));
      ctx.lineTo(rad*.77*Math.cos(endAngle),rad*.77*Math.sin(endAngle));
      ctx.strokeStyle=styles.getPropertyValue('--ember').trim();ctx.lineWidth=2;ctx.stroke();
    }
  }
  const phase=width<205?0.7:1;
  for (let i=0;i<60;i++) {
    const angle=i*Math.PI/30-Math.PI/2;
    const strong=i%5===0;
    const reach=rad*(strong?.905:.94);
    ctx.beginPath();
    ctx.moveTo(reach*Math.cos(angle),reach*Math.sin(angle));
    ctx.lineTo(rad*.973*Math.cos(angle),rad*.973*Math.sin(angle));
    ctx.strokeStyle=strong?major:tick;ctx.lineWidth=(strong?1.5:1)*phase;ctx.stroke();
    if (i%15===0) {
      ctx.fillStyle=major;ctx.font='620 '+Math.max(8,width*.025)+'px system-ui';
      ctx.textAlign='center';ctx.textBaseline='middle';
      ctx.fillText(String(Math.round(i*total/3600000)),rad*.838*Math.cos(angle),rad*.838*Math.sin(angle));
    }
  }
  ring(rad*.52,color('center'));
}
function selectedSeconds() {
  return state.timer.mode==='ready'?Math.ceil(state.timer.remaining/1000):state.prefs.seconds;
}
function formatTimer(seconds) {
  return String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
}
function updateDurationControls(locked) {
  const preset=byId('durationPreset'), toggle=byId('toggle'), quick=byId('quickFive');
  const seconds=selectedSeconds();
  const continuing=state.timer.mode==='done'&&!!selectedTask()&&!state.timer.departure;
  const leaving=leavingNow();
  const key=[seconds,state.timer.mode,state.prefs.locale,continuing,leaving].join('/');
  if (preset.dataset.rendered===key) return;
  const restoreStart=!locked && document.activeElement===toggle;
  preset.dataset.rendered=key;
  preset.querySelector('[data-custom]')?.remove();
  if (seconds<300||seconds>5700||seconds%300!==0) {
    const label=seconds%60?formatTimer(seconds):t('presetMinutes',{count:seconds/60});
    const option=new Option(label,String(seconds));
    option.dataset.custom='';
    preset.prepend(option);
  }
  preset.value=String(seconds);
  preset.disabled=locked;
  byId('quickStart').hidden=locked;
  // The spoken name keeps the visible word so voice and screen reader users can find the button.
  quick.textContent=t(continuing?'continueAction':'quickAction');
  const [exact,whole]=continuing?['continueExact','continueQuick']:['startExact','startQuick'];
  quick.setAttribute('aria-label',seconds%60?t(exact,{time:formatTimer(seconds)}):t(whole,{count:seconds/60}));
  // The departure time is a deadline: it has no pause, and the start button returns once it has passed.
  toggle.hidden=!locked||leaving;
  byId('reset').hidden=toggle.hidden;
  toggle.textContent=t(state.timer.mode==='paused'?'resume':'pause');
  if (restoreStart) quick.focus({preventScroll:true});
}
let finishRefreshed=0;
function updateTimer() {
  let remaining=timerRemaining(state.timer,stamp());
  // Use the scheduled end, not the moment it is noticed, so a return from the background shows the real time.
  if (state.timer.mode==='running'&&remaining===0) finishTimer(state.timer.end||stamp());
  if (dialGesture?.timer===state.timer) remaining=dialGesture.seconds*1000;
  const rounded=Math.ceil(remaining/1000);
  const text=formatTimer(rounded);
  byId('time').textContent=text;
  // The spoken name starts with the digits on screen, so the control can be found by what it shows.
  byId('time').setAttribute('aria-label',text+' '+t('remainingEdit'));
  byId('dial').setAttribute('aria-valuenow',String(rounded));
  byId('dial').setAttribute('aria-valuetext',text);
  byId('time').dataset.font=state.prefs.font;
  const leaving=leavingNow();
  byId('timerState').textContent=leaving?t('departureState',{time:timeFormat.format(state.timer.end)}):
    state.timer.mode==='running'?t('runningUntil',{time:timeFormat.format(state.timer.end)}):t(timers[state.timer.mode]);
  byId('clockMode').dataset.mode=state.timer.mode;
  document.documentElement.dataset.departure=leaving?'running':state.timer.departure&&state.timer.mode==='done'?'over':'';
  const heading=t(state.timer.departure?'departureHeading':'focusHeading');
  if (byId('timerTitle').textContent!==heading) byId('timerTitle').textContent=heading;
  const busy=state.timer.mode==='running';
  const locked=busy||state.timer.mode==='paused';
  updateDurationControls(locked);
  // The end note and the departure panel show minutes, so a refresh every 15 seconds keeps them current.
  if (stamp()-finishRefreshed>15000) {
    finishRefreshed=stamp();
    checkDepartureStart();
    renderFocusRegion();
  }
  if (state.tab==='timer') draw(remaining);
}
function timerClick(action) {
  if (leavingNow()&&['toggle','reset','five'].includes(action)) return;
  if (action==='toggle') {
    const now=stamp();
    if (state.timer.mode==='running') {
      const paused=timerPause(state.timer,now);
      // A pause pressed after the end still reports the scheduled end, not the press.
      if (paused.mode==='done') return finishTimer(state.timer.end||now);
      setTimer({...paused,worked:runTime(state.timer,now),runSince:0});
    }
    else if (state.timer.mode==='paused') {
      if (state.timer.remaining<=0) return showToast(t('positiveTime'));
      activateSound();setTimer({...timerResume(state.timer,now),runSince:now});
    }
  }
  if (action==='five' && ['ready','done'].includes(state.timer.mode)) {
    const seconds=selectedSeconds();
    if (!seconds) return showToast(t('positiveTime'));
    start(seconds);
    byId('toggle').focus({preventScroll:true});
  }
  if (action==='reset') setTimer(emptyTimer(state.prefs.seconds));
}
function switchTo(tab) {state.tab=tab;render();window.scrollTo(0,0);}
function button(action,label,id='',type='ghost') {
  return '<button type="button" class="'+type+'" data-action="'+action+'" data-id="'+escape(id)+'">'+escape(label)+'</button>';
}
function empty(text,action='') {return '<article class="panel list-panel"><p class="subtle">'+escape(text)+'</p>'+action+'</article>';}
function pendingError() {
  return state.outbox.filter(x=>x.error).map(x=>'<article class="panel list-panel"><p class="danger">'+escape(x.error)+'</p>'+
    button('discard',t('discard'),x.op,'plain')+'</article>').join('');
}
function renderStatus() {
  const waiting=state.outbox.length+state.pendingActions.length;
  const syncLabel=!state.device.connected?t('local'):state.synced?t('lastSync',{time:longFormat.format(state.synced)}):t('firstSync');
  byId('syncState').textContent=[syncLabel,syncing?t('syncing'):'',waiting?t('syncPending',{count:waiting}):'',
    state.failure||state.snapshot.error||(state.outbox.some(x=>x.error)?t('unsent'):''),
    state.device.reservations?.waiting?t('alarmsPending'):'',state.device.backgroundError?t('syncRetry'):''].filter(Boolean).join(' · ');
}
// Shown until the next start, reset, +1 minute or time change, so an end that went unnoticed can still be read later.
function finishMarkup() {
  const timer=state.timer;
  if (timer.mode!=='done'||timer.departure) return '';
  let summary=t('timerEnded'), when='';
  const seconds=Math.round((timer.worked??0)/1000);
  if (Number.isFinite(timer.worked)&&seconds>=1)
    summary=t('focusedFor',{time:seconds>=60?t('focusedMinutes',{count:Math.round(seconds/60)}):t('focusedSeconds',{count:seconds})});
  if (Number.isFinite(timer.finishedAt)&&timer.finishedAt>0) {
    const now=stamp(), at=timer.finishedAt, ago=Math.floor((now-at)/60000);
    when=t('finishedAt',{time:(dayKey(at)===dayKey(now)?timeFormat:longFormat).format(at)});
    if (ago>=1&&ago<60) when+=' · '+t('minutesAgo',{count:ago});
  }
  return '<div class="finish-note"><strong>'+escape(summary)+'</strong>'+(when?'<span>'+escape(when)+'</span>':'')+'</div>';
}
function renderFocusRegion() {
  let task=selectedTask();
  if (state.prefs.task&&(!task||task.data.done)) {state.prefs.task=null;savePrefs();timerEffects();task=null;}
  const focus=byId('focusContent');
  const finish=finishMarkup(), leave=departureMarkup();
  // While the dial shows a departure, the selected task stays selected but is not shown, to keep one goal in view.
  const showTask=task&&!state.timer.departure;
  const restoreTimerFocus=!showTask && focus.contains(document.activeElement);
  focus.hidden=!showTask&&!finish&&!leave;
  const markup=leave+(showTask?'<div class="task-focus"><strong id="clockTask">'+escape(task.data.title)+'</strong>'+
    (task.data.next?'<p class="subtle">'+escape(t('next')+'　'+task.data.next)+'</p>':'')+
    '<div class="focus-actions">'+button('taskDone',t('completed'),task.id)+button('unfocus',t('clearTask'),'','plain')+'</div></div>':'')+finish;
  updateRegion(focus,markup);
  if (restoreTimerFocus&&!focus.contains(document.activeElement)) focusTimerAction();
}
function renderFocus() {
  renderFocusRegion();
  for (const kind of ['white','brown']) {
    byId(kind+'On').checked=state.prefs[kind+'On'];
    byId(kind+'Vol').value=state.prefs[kind+'Vol'];
    byId(kind+'Vol').disabled=!state.prefs[kind+'On'];
  }
  // The list reads the device database, so it is rebuilt only when the language or device changes,
  // or when the sound dialog opens; rebuilding it on every render would close an open list.
  if (soundOptionsKey!==state.prefs.locale+'/'+state.device.platform&&!byId('soundDialog').open) void renderSoundOptions();
  byId('pin').hidden=state.device.platform!=='windows';
  byId('pin').setAttribute('aria-pressed',!!state.prefs.pinned);
  byId('pin').textContent=t(state.prefs.pinned?'unpin':'pin');
}
function eventCard(event) {
  const key=event.calendar+'/'+event.id;
  const trip=find('trip',key)?.data;
  const enabled=trip?.enabled!==false && trip && event.location && !event.allDay;
  let info='';
  if (enabled) {
    const {arrival,leave,prepare}=departure(event.start,trip.travel,trip.prep);
    const changed=event.location!==trip.location;
    const times=[[t('prepare'),prepare],[t('leave'),leave],[t('arrival'),arrival]]
      .map(([label,at])=>label+' '+longFormat.format(at)).join(' · ');
    const durations=[t('travel')+' '+trip.travel+' '+t('minutes'),t('prepare')+' '+trip.prep+' '+t('minutes')];
    if (leave<stamp()) durations.push(t('late'));
    info='<p class="trip-times">'+escape(times)+'<br>'+escape(durations.join(' · '))+
      (changed?'<br>'+escape(t('destinationChanged')):'')+'</p>';
  }
  const start=event.allDay?t('allDay'):timeFormat.format(new Date(event.start));
  return '<article class="panel list-panel"><div class="row"><div><h2>'+escape(event.title)+'</h2><p class="subtle">'+escape(start+
    (event.allDay?'':' – '+timeFormat.format(new Date(event.end))))+(event.pending?'　<span class="chip">'+escape(t('pending'))+'</span>':'')+'</p>'+
    (event.location?'<p class="subtle">'+escape(event.location)+'</p>':'')+'</div><div class="controls">'+
    (!event.allDay?button('trip',enabled?t('editDeparture'):t('setupDeparture'),key):'')+
    button('event',t('edit'),key)+button('deleteEvent',t('delete'),key,'plain danger')+'</div></div>'+info+'</article>';
}
function taskCard(row) {
  const {data,id}=row;
  return '<article class="panel list-panel"><div class="row"><div><h2>'+escape(data.title)+(data.done?'　<span class="chip">'+escape(t('completed'))+'</span>':'')+
    '</h2>'+(data.next?'<p class="subtle">'+escape(t('next')+'　'+data.next)+'</p>':'')+
    (data.due?'<p class="subtle">'+escape(t('deadline')+'　'+formatDue(data.due))+'</p>':'')+
    '</div><div class="controls">'+(data.done?'':button('focus',t('startFocus'),id,'primary'))+
    button('taskDone',data.done?t('reopen'):t('completed'),id)+button('todo',t('edit'),id)+button('deleteTodo',t('delete'),id,'plain danger')+'</div></div></article>';
}
const isInterval=data=>data.repeat==='interval';
// How often a routine repeats, in the words of the editor's list.
function everyLabel(data) {
  if (isInterval(data)) {
    const minutes=data.every;
    return minutes<60?t('everyMinutes',{count:minutes}):minutes%60?t('everyHoursMinutes',{hours:Math.floor(minutes/60),minutes:minutes%60}):
      t('everyHours',{count:minutes/60});
  }
  if (data.repeat==='days') return t('everyDays',{count:data.every});
  return data.days.length===7?t('everyDay'):data.days.map(weekdayName).join(' · ');
}
const TRASH_ICON='<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/></svg>';
// Start, Pause or Resume share one action, so the keyboard focus stays on the same button after a press.
function intervalControls(id,mode,edit='') {
  const label=t({running:'pause',paused:'resume'}[mode]??'start');
  return button('runToggle',label,id,mode==='running'?'ghost':'primary')+
    (['running','paused'].includes(mode)?button('runReset',t('reset'),id,'plain'):'')+edit+
    '<button type="button" class="plain icon-button" data-action="deleteRoutine" data-id="'+escape(id)+'" aria-label="'+
    escape(t('delete'))+'" title="'+escape(t('delete'))+'">'+TRASH_ICON+'</button>';
}
// The bar and the time left are written by tickRoutines, never here: the markup stays the same between
// state changes, so a redraw (sync, every 15 seconds) does not replace a button while it is pressed.
const runMeter=data=>'<span class="run-meter"><progress max="'+data.every*60000+'" aria-hidden="true"></progress><span data-run-text></span></span>';
// What each shown interval routine looked like when drawn: its state and, while it counts, the next ring.
const shownRuns=new Map();
function showRun(id,data,now) {
  const current=routineState(data,now);
  shownRuns.set(id,current.mode+'@'+(current.next??''));
  return current;
}
function routineCard(row,records) {
  const {data,id}=row;
  if (isInterval(data)) {
    const {mode}=showRun(id,data,stamp());
    const hours=data.auto?' · '+data.time+'–'+data.until:'';
    return '<article class="panel list-panel" data-routine="'+escape(id)+'" data-state="'+mode+'"><div class="row"><div><h2>'+escape(data.title)+
      '</h2><p class="subtle">'+escape(everyLabel(data)+hours)+'</p>'+runMeter(data)+'</div><div class="controls">'+
      intervalControls(id,mode,button('routine',t('edit'),id))+'</div></div></article>';
  }
  const period=zonedDate(stamp(),data.zone,0,data.time);
  const key=id+'/'+period.date;
  const occurrence=records.find(x=>x.kind==='occurrence'&&x.id===key)?.data;
  const actions=routineOnDate(data,period)&&!['done','skip'].includes(occurrence?.status)?
    button('occDone',t('done'),key)+button('occSnooze',t('snooze'),key)+button('occSkip',t('skip'),key):'';
  const label={done:t('done'),skip:t('skipped'),snoozed:t('remindAt',{time:timeFormat.format(occurrence?.until||stamp())})}[occurrence?.status];
  const first=data.repeat==='days'?'　'+t('fromDay',{date:dateFormat.format(new Date(data.date+'T12:00'))}):'';
  return '<article class="panel list-panel"><div class="row"><div><h2>'+escape(data.title)+'</h2><p class="subtle">'+escape(everyLabel(data)+
    '　'+data.time+first+'　'+data.zone)+(label?'　<span class="chip">'+escape(label)+'</span>':'')+'</p></div><div class="controls">'+actions+
    button('routine',t('edit'),id)+button('deleteRoutine',t('delete'),id,'plain danger')+'</div></div></article>';
}
// Writes each shown interval routine's bar and time left. Returns true when a routine no longer looks
// as it was drawn (Start became Pause, the hours ended, the next ring moved on), so the lists need a redraw.
// Rows on the hidden page (home or list) keep their old markup until that page is drawn again; they are skipped.
function paintRoutines(now=stamp()) {
  const rows=[...document.querySelectorAll('[data-routine]')].filter(row=>!row.closest('[hidden]'));
  if (!rows.length) return false;
  const routines=new Map(effective().records.filter(row=>row.kind==='routine').map(row=>[row.id,row.data]));
  let stale=false;
  for (const row of rows) {
    const data=routines.get(row.dataset.routine);
    if (!data||!isInterval(data)) {stale=true;continue;}
    const current=routineState(data,now);
    if (current.mode!==row.dataset.state||current.mode+'@'+(current.next??'')!==shownRuns.get(row.dataset.routine)) stale=true;
    const bar=row.querySelector('progress'), text=row.querySelector('[data-run-text]');
    const left=current.mode==='ready'||current.mode==='waiting'?current.every:current.left;
    if (bar&&Number(bar.value)!==left) bar.value=left;
    const words=current.mode==='waiting'?t('startsFrom',{time:timeFormat.format(current.next)}):
      current.mode==='ready'?'':formatLeft(current.left);
    if (text&&text.textContent!==words) text.textContent=words;
  }
  return stale;
}
// Once a second: about the cost of the clock text, and enough for a countdown shown in seconds.
function tickRoutines() {
  if (paintRoutines()) render();
}
function formatLeft(milliseconds) {
  const seconds=Math.ceil(milliseconds/1000), hours=Math.floor(seconds/3600);
  const rest=String(Math.floor(seconds%3600/60)).padStart(hours?2:1,'0')+':'+String(seconds%60).padStart(2,'0');
  return hours?hours+':'+rest:rest;
}
// Start, Pause, Resume and Reset record the press; every device works out the rings from it (domain.mjs).
function pressRun(id,press) {
  const routine=find('routine',id);
  if (!routine) return;
  const now=stamp(), every=routine.data.every*60000, current=routineState(routine.data,now);
  const run=press==='reset'?{mode:'ready',since:now}:
    current.mode==='running'?{mode:'paused',left:Math.max(1000,Math.min(current.left,every)),since:now}:
    current.mode==='paused'?{mode:'running',anchor:now+current.left-every,since:now}:{mode:'running',anchor:now,since:now};
  enqueue([{kind:'routine',id,patch:{run}}]);
  // Reset removes its own button; keep the keyboard on the row's Start.
  if (press==='reset') document.querySelector((state.tab==='timer'?'#homeLists':'#list')+' [data-action=runToggle][data-id="'+CSS.escape(id)+'"]')?.focus({preventScroll:true});
}
function eventsOnDate(events,selected) {
    const dayBegin=Date.parse(selected+'T00:00'),dayEnd=new Date(dayBegin);
    dayEnd.setDate(dayEnd.getDate()+1);
  return events.filter(x=>x.allDay?x.start<=selected&&x.end>selected:
      Date.parse(x.start)<+dayEnd&&Date.parse(x.end)>dayBegin).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
}
const expandedHome=new Set();
const homeViews={tasks:['todo','manageTodos'],events:['today','manageEvents'],routines:['routine','manageRoutines']};
let listOrigin=null;
const previousMarkup=new WeakMap();
function focusAnchor(element) {
  if (element?.matches('.home-section > header > h2,#dayPicker')) return {heading:element.id};
  if (!element?.dataset.action) return null;
  const section=element.closest('.home-section,#focusContent,#list');
  if (!section) return null;
  return {section:section.getAttribute('aria-labelledby')||section.id,action:element.dataset.action,id:element.dataset.id};
}
function restoreAnchor(anchor) {
  if (!anchor) return;
  if (anchor.heading) {byId(anchor.heading)?.focus({preventScroll:true});return;}
  if (anchor.section==='focusContent' && byId('focusContent').hidden) {
    byId(byId('toggle').hidden?'quickFive':'toggle').focus({preventScroll:true});
    return;
  }
  const section=byId(anchor.section)?.closest('.home-section,#focusContent,#list');
  const controls=[...(section?.querySelectorAll('button')??[])];
  const target=controls.find(btn=>btn.dataset.action===anchor.action&&btn.dataset.id===anchor.id)||
    controls.find(btn=>btn.dataset.id===anchor.id)||controls[0]||byId(anchor.section==='list'?'listTitle':'home-tasks');
  target.focus({preventScroll:true});
}
function updateRegion(element,markup) {
  if (previousMarkup.get(element)===markup) return;
  const anchor=element.contains(document.activeElement)?focusAnchor(document.activeElement):null;
  element.innerHTML=markup;
  previousMarkup.set(element,markup);
  restoreAnchor(anchor);
}
function homeSection(key,label,items,emptyLabel,control='',lead='',links='') {
  const open=expandedHome.has(key);
  const visible=open?items:items.slice(0,3);
  const [view,viewLabel]=homeViews[key];
  const more=items.length>3?'<button type="button" class="plain" data-action="homeExpand" data-id="'+key+'" aria-expanded="'+open+'">'+escape(open?t('fewerItems'):t('moreItems',{count:items.length-3}))+'</button>':'';
  return '<section class="home-section" data-category="'+key+'" aria-labelledby="home-'+key+'"><header><h2 tabindex="-1" id="home-'+key+'">'+escape(t(label))+'</h2>'+control+
    '</header>'+lead+(items.length?'<ul>'+visible.join('')+'</ul>':'<p class="subtle">'+escape(t(emptyLabel))+'</p>')+more+links+button('openList',t(viewLabel),view,'plain list-link')+'</section>';
}
function homeRow(title,editAction,id,meta,actions='',badge='') {
  return '<li><div class="home-item">'+button(editAction,title,id,'item-title')+
    (meta||badge?'<small>'+(badge?'<span class="chip">'+escape(badge)+'</span>'+(meta?' ':''):'')+escape(meta)+'</small>':'')+
    '</div><div class="home-actions">'+actions+'</div></li>';
}
function renderHome() {
  const {records,events}=effective();
  const now=stamp(),today=dayKey(now);
  const tasks=records.filter(row=>row.kind==='todo'&&!row.data.done).sort((a,b)=>
    dueSortKey(a.data.due).localeCompare(dueSortKey(b.data.due))||b.updated-a.updated);
  const active=['running','paused'].includes(state.timer.mode);
  const taskRows=tasks.map(({id,data})=>homeRow(data.title,'todo',id,data.due?formatDue(data.due):'',
    (state.prefs.task===id&&state.timer.mode==='running'?'':button('focus',t('startFocus'),id,'plain'))+button('taskDone',t('completed'),id,'ghost'),
    state.prefs.task===id?t(active?'inFocus':'selectedTask'):''));
  const todaysEvents=eventsOnDate(events,today);
  const ended=event=>!event.allDay&&Date.parse(event.end)<=now;
  todaysEvents.sort((a,b)=>Number(ended(a))-Number(ended(b)));
  // Today's departures sit with today's events: a departure time on the event, and plan rows such as a commute.
  const leaving=new Map(departureInstances(events,records,now,0,0).map(item=>[item.source==='event'?item.key:item.occurrence,item]));
  const departedLabel=item=>item?.status==='done'?t('departedBadge'):item?.status==='skip'?t('skipped'):'';
  const schedule=todaysEvents.map(event=>{
    const key=event.calendar+'/'+event.id, trip=leaving.get(key);
    const times=event.allDay?t('allDay'):timeFormat.format(Date.parse(event.start))+' – '+timeFormat.format(Date.parse(event.end));
    const setup=!find('trip',key)&&event.location&&!event.allDay&&Date.parse(event.start)>now?button('trip',t('setupDeparture'),key,'plain'):'';
    return {at:event.allDay?0:Date.parse(event.start),ended:ended(event),row:homeRow(event.title,'event',key,
      [times,trip?t('leaveAt',{time:timeFormat.format(trip.leave)}):''].filter(Boolean).join(' · '),setup,departedLabel(trip))};
  });
  for (const item of leaving.values()) {
    if (item.source!=='plan'||item.date!==today) continue;
    schedule.push({at:item.start,ended:item.start<=now,row:homeRow(item.title,'departure',item.key,
      t('startsAt',{time:timeFormat.format(item.start)})+' · '+t('leaveAt',{time:timeFormat.format(item.leave)}),
      !settled(item)&&item.start>now?button('departSkip',t('skipToday'),item.occurrence,'plain'):'',departedLabel(item))});
  }
  schedule.sort((a,b)=>Number(a.ended)-Number(b.ended)||a.at-b.at);
  const eventRows=schedule.map(entry=>entry.row);
  const occurrences=new Map(records.filter(row=>row.kind==='occurrence').map(row=>[row.id,row.data]));
  const routines=[];
  for (const {kind,id,data} of records) {
    if (kind!=='routine') continue;
    if (isInterval(data)) {
      // Interval routines are listed every day; they sort by their next ring, the stopped ones last.
      const current=showRun(id,data,now);
      routines.push({time:current.mode==='running'?current.next:Infinity,title:data.title,settled:current.mode!=='running',
        row:'<li data-routine="'+escape(id)+'" data-state="'+current.mode+'"><div class="home-item">'+button('routine',data.title,id,'item-title')+
          '</div><div class="home-actions">'+intervalControls(id,current.mode)+'</div>'+runMeter(data)+'</li>'});
      continue;
    }
    const period=zonedDate(now,data.zone,0,data.time);
    if (!routineOnDate(data,period)||period.value<(data.from??0)) continue;
    const key=id+'/'+period.date;
    const status=occurrences.get(key)?.status;
    const settled=status==='done'||status==='skip';
    const label=settled?t(status==='done'?'done':'skipped'):status==='snoozed'?t('remindAt',{time:timeFormat.format(occurrences.get(key).until)}):'';
    routines.push({time:period.value,title:data.title,settled,row:homeRow(data.title,'routine',id,[timeFormat.format(period.value),label].filter(Boolean).join(' · '),
      settled?'':button('occDone',t('done'),key,'ghost')+button('occSkip',t('skip'),key,'plain'))});
  }
  routines.sort((a,b)=>a.time===b.time?0:a.time-b.time);
  const upcoming=todaysEvents.find(event=>!ended(event));
  const nextRoutine=routines.find(item=>!item.settled);
  byId('glanceTasks').textContent=tasks[0]?.data.title??t('noOpenTasks');
  byId('glanceEvents').textContent=upcoming?(upcoming.allDay?t('allDay'):timeFormat.format(Date.parse(upcoming.start)))+' '+upcoming.title:
    (todaysEvents.length?t('dayCount',{count:todaysEvents.length}):t(state.snapshot.calendar?'noEvents':'setupConnection'));
  byId('glanceRoutines').textContent=nextRoutine?timeFormat.format(nextRoutine.time)+' '+nextRoutine.title:
    (routines.length?t('dayCount',{count:routines.length}):t('noRoutineToday'));
  const connected=!!state.snapshot.calendar;
  const markup=homeSection('tasks','todo',taskRows,'noOpenTasks',button('todo',t('addTask'),'','plain'))+
    homeSection('events','schedule',eventRows,connected?'noEvents':'calendarPrompt',
      button('event',t('addEvent'),'','plain'),'',button('openList',t('manageDepartures'),'departure','plain list-link'))+
    homeSection('routines','todaysRoutines',routines.map(item=>item.row),'noRoutineToday',button('routine',t('addRoutine'),'','plain'));
  updateRegion(byId('homeLists'),markup+pendingError());
}
function renderList() {
  if (state.tab==='timer') return;
  const [title,add]=tabs[state.tab];
  byId('listTitle').textContent=t(title);
  byId('newButton').textContent=t(add);
  byId('newButton').dataset.action=state.tab==='today'?'event':state.tab;
  const {records,events}=effective();
  let content='';
  byId('dateFilter').hidden=state.tab!=='today';
  if (state.tab==='today') {
    const selected=state.date;
    const entries=eventsOnDate(events,selected);
    if (byId('dayPicker').value!==selected) byId('dayPicker').value=selected;
    content=!state.snapshot.calendar?empty(t('calendarPrompt'),button('settings',t('setupConnection'),'','plain')):
      entries.map(eventCard).join('')||empty(t('noEvents'));
  }
  if (state.tab==='todo') content=records.filter(x=>x.kind==='todo').sort((a,b)=>Number(!!a.data.done)-Number(!!b.data.done)||
    dueSortKey(a.data.due).localeCompare(dueSortKey(b.data.due))).map(taskCard).join('')||empty(t('noTasks'));
  if (state.tab==='routine') content=records.filter(x=>x.kind==='routine').map(row=>routineCard(row,records)).join('')||empty(t('noRoutines'));
  if (state.tab==='departure') content=records.filter(x=>x.kind==='departure').sort((a,b)=>a.data.time.localeCompare(b.data.time))
    .map(departureCard).join('')||empty(t('noDepartures'));
  updateRegion(byId('list'),pendingError()+content);
}
function renderNotices() {
  byId('notices').hidden=state.notices.length===0;
  byId('notices').innerHTML=state.notices.map(alarm=>'<div class="row"><div><h2>'+escape(alarm.title)+'</h2><p class="subtle">'+
    escape(alarmHeading(alarm.kind))+'</p></div><div class="controls">'+(alarm.occurrence?
    button('occDone',t('done'),alarm.occurrence)+button('occSnooze',t('snooze'),alarm.occurrence)+button('occSkip',t('skip'),alarm.occurrence):
    button('closeNotice',t('close'),alarm.id))+'</div></div>').join('');
}
function render() {
  const showingTimer=state.tab==='timer';
  byId('timerPage').hidden=!showingTimer;
  byId('listPage').hidden=showingTimer;
  const date=dayFormat.format(new Date());
  byId('date').textContent=date;
  byId('listDate').textContent=date;
  byId('backToTimer').hidden=showingTimer;
  if (showingTimer) renderHome();
  renderFocus();
  renderList();
  renderStatus();
  renderNotices();
  updateTimer();
  paintRoutines();
  fitDial();
}

const field=(label,content)=>'<label class="field">'+escape(label)+content+'</label>';
const input=(name,value='',attributes='')=>'<input name="'+name+'" value="'+escape(value)+'" '+attributes+'>';
const check=(name,label,checked)=>'<label class="check"><input type="checkbox" name="'+name+'" '+(checked?'checked':'')+'> '+escape(label)+'</label>';
const select=(name,options,current)=>'<select name="'+name+'">'+options.map(([value,label])=>
  '<option value="'+escape(value)+'" '+(value===current?'selected':'')+'>'+escape(label)+'</option>').join('')+'</select>';
let onSave,dialogAnchor;
function edit(title,html,save,label=t('save')) {
  endThemePreview();
  const dialog=byId('dialog');
  dialog.dataset.kind='editor';
  byId('dialogTitle').textContent=title;
  byId('fields').innerHTML=html;
  byId('formError').hidden=true;
  byId('formStatus').hidden=true;
  byId('saveButton').textContent=label;
  byId('saveButton').hidden=!save;
  onSave=save;
  if (!dialog.open) {dialogAnchor=focusAnchor(document.activeElement);dialog.showModal();}
}
function reportForm(error) {
  byId('formError').textContent=error.message;
  byId('formError').hidden=false;
}
function confirmDelete(text,operation) {
  edit(t('confirmDelete'),'<p>'+escape(text)+'</p>',()=>enqueue([operation]),t('delete'));
}
function formatDue(due) {
  const {date,time}=splitDue(due);
  return time?longFormat.format(new Date(due)):dateFormat.format(new Date(date+'T12:00'));
}
function updateDeadlineControls() {
  const {duePreset,dueDate,dueTime}=byId('editor').elements;
  if (!duePreset) return;
  const custom=duePreset.value==='custom';
  byId('customDeadline').hidden=!custom;
  dueDate.required=custom;
  byId('deadlineTime').hidden=duePreset.value==='none';
  dueTime.disabled=duePreset.value==='none';
}
function editTask(id) {
  const current=find('todo',id)?.data??{};
  const {date,time}=splitDue(current.due);
  const quick=select('duePreset', [['none',t('noDeadline')],['today',t('today')],['tomorrow',t('tomorrow')],['custom',t('pickDate')]],date?'custom':'none');
  const dateField=field(t('date'),input('dueDate',date,'type="date"'));
  const timeField=field(t('dueTime'),input('dueTime',time,'type="time"'));
  edit(id?t('editTask'):t('addTask'),
    '<div class="task-title">'+field(t('taskName'),input('title',current.title,'required maxlength="240" autofocus autocomplete="off" enterkeyhint="done"'))+'</div>'+
    field(t('optionalDue'),quick)+'<div id="customDeadline">'+dateField+'</div>'+
    '<details class="task-details"'+(current.next||time?' open':'')+'><summary>'+escape(t('details'))+'</summary><div>'+
    field(t('optionalNext'),input('next',current.next,'maxlength="500"'))+
    '<div id="deadlineTime">'+timeField+'</div></div></details>', data=>{
      const title=data.get('title').trim();
      if (!title) throw new Error(t('missingTaskName'));
      const preset=data.get('duePreset');
      const selected=preset==='custom'?data.get('dueDate'):dateForPreset(preset);
      if (preset==='custom'&&!selected) throw new Error(t('missingDueDate'));
      let due;
      try {due=composeDue(selected,data.get('dueTime'),current.due);}
      catch {throw new Error(t('invalidDue'));}
      const patch={title};
      if (due!==(current.due??'')) patch.due=due;
      const next=data.get('next');
      if (next!==(current.next??'')) patch.next=next;
      if (!id) patch.done=false;
      const taskId=id||token();
      if (!id&&state.tab==='timer'&&!selectedTask()&&state.timer.mode==='ready') {
        state.prefs.task=taskId;
        savePrefs();
      }
      enqueue([{kind:'todo',id:taskId,patch}]);
      return id?t('taskUpdated'):t('taskAdded');
    },id?t('save'):t('add'));
  updateDeadlineControls();
  byId('editor').elements.title.focus();
}
// The editor's one list: minutes and hours (a repeating countdown), every day or every few days,
// or chosen weekdays. "Every day" is a weekly routine on all seven days, as before 1.8.0.
function repeatChoice(data) {
  if (!data.title) return 'm60';
  if (isInterval(data)) return 'm'+data.every;
  if (data.repeat==='days') return 'd'+data.every;
  return data.days?.length===7?'d1':'week';
}
function editRoutine(id) {
  const current=find('routine',id)?.data??{};
  const days=current.days?.length?current.days:[1,2,3,4,5];
  const choices=[...INTERVAL_CHOICES.map(minutes=>['m'+minutes,everyLabel({repeat:'interval',every:minutes})]),
    ['d1',t('everyDay')],...[2,3,4,5,6].map(count=>['d'+count,t('everyDays',{count})]),['week',t('everyWeek')]];
  edit(id?t('editRoutine'):t('addRoutine'),field(t('name'),input('title',current.title,'required maxlength="240" autocomplete="off"'))+
    field(t('repeat'),select('every',choices,repeatChoice(current)))+
    '<div id="routineHours"><label class="check switch"><input type="checkbox" role="switch" name="auto" '+(current.auto?'checked':'')+'> '+escape(t('setHours'))+'</label>'+
    '<div class="cols" id="routineWindow">'+field(t('startTime'),input('start',isInterval(current)?current.time:'09:00','type="time"'))+
    field(t('endTime'),input('until',current.until??'21:00','type="time"'))+'</div></div>'+
    '<div id="routineTime">'+field(t('time'),input('time',current.time??'09:00','type="time"'))+'</div>'+
    '<div id="routineDate">'+field(t('firstDay'),input('date',current.date||dayKey(stamp()),'type="date"'))+'</div>'+
    '<fieldset id="routineDays"><legend>'+escape(t('weekdays'))+'</legend>'+Array.from({length:7},(_,i)=>check('day'+i,weekdayName(i),days.includes(i))).join('')+'</fieldset>'+
    check('focus',t('focusNotices'),current.focus!==false),data=>{
      const title=data.get('title').trim(), choice=data.get('every'), now=stamp();
      if (!title) throw new Error(t('nameRequired'));
      const patch={title,zone:current.zone||zone(),focus:data.has('focus'),from:current.from??now};
      if (choice.startsWith('m')) {
        const every=Number(choice.slice(1)), auto=data.has('auto'), time=data.get('start')||'09:00', until=data.get('until')||'21:00';
        if (auto&&until===time) throw new Error(t('sameHours'));
        Object.assign(patch,{repeat:'interval',every,auto,time,until,days:[]});
        // The countdown restarts only when its timing changes; a new name or notice setting leaves it running.
        const timing=['repeat','every','auto','time','until'];
        if (!id||timing.some(key=>patch[key]!==current[key])) {
          // A routine that was another kind may still hold an old start; it comes back stopped.
          const wasInterval=isInterval(current), before=wasInterval?routineState(current,now).mode:'ready';
          patch.run=auto?{mode:'schedule',since:now}:!id||!wasInterval||current.auto?{mode:'ready',since:now}:
            before==='running'?{mode:'running',anchor:now,since:now}:before==='paused'?{mode:'paused',left:every*60000,since:now}:undefined;
          if (!patch.run) delete patch.run;
        }
      } else if (choice.startsWith('d')&&choice!=='d1') {
        Object.assign(patch,{repeat:'days',every:Number(choice.slice(1)),date:data.get('date'),time:data.get('time'),days:[]});
        if (!patch.date||!patch.time) throw new Error(t('routineDayRequired'));
      } else {
        const selected=choice==='d1'?[0,1,2,3,4,5,6]:Array.from({length:7},(_,i)=>i).filter(i=>data.has('day'+i));
        if (!selected.length) throw new Error(t('routineRequired'));
        Object.assign(patch,{repeat:'weekly',time:data.get('time'),days:selected});
        if (!patch.time) throw new Error(t('routineRequired'));
      }
      enqueue([{kind:'routine',id:id||token(),patch}]);
    });
  byId('dialog').dataset.kind='routine';
  updateRoutineFields();
  if (!id) byId('editor').elements.title.focus();
}
// Shows only the fields the chosen repeat needs; hidden fields are not required.
function updateRoutineFields() {
  const form=byId('editor').elements;
  if (!form.every||!form.auto) return;
  const choice=form.every.value, interval=choice.startsWith('m'), hours=interval&&form.auto.checked, everyFew=/^d[2-6]$/.test(choice);
  byId('routineHours').hidden=!interval;
  byId('routineWindow').hidden=!hours;
  byId('routineTime').hidden=interval;
  byId('routineDate').hidden=!everyFew;
  byId('routineDays').hidden=choice!=='week';
  form.start.required=form.until.required=hours;
  form.time.required=!interval;
  form.date.required=everyFew;
}
function findEvent(id) {return effective().events.find(x=>x.calendar+'/'+x.id===id);}
function editEvent(key) {
  if (!state.snapshot.calendar) return settings();
  const event=findEvent(key);
  if (event?.pending) return showToast(t('waitEvent'));
  const allDay=event?.allDay===true;
  const defaultDay=state.tab==='timer'?dayKey(stamp()):state.date;
  const start=event?.start?(allDay?event.start:localInput(event.start)):defaultDay+'T14:00';
  const end=event?.end?(allDay?event.end:localInput(event.end)):defaultDay+'T15:00';
  const inputType=allDay?'type="date" required':'type="datetime-local" required';
  edit(event?t('editEvent'):t('addEvent'),field(t('eventName'),input('title',event?.title,'required maxlength="240"'))+
    '<div class="cols">'+field(allDay?t('startDate'):t('starts'),input('start',start,inputType))+
    field(allDay?t('dayAfterEnd'):t('ends'),input('end',end,inputType))+'</div>'+
    field(t('address'),input('location',event?.location,'maxlength="500"')),data=>{
      const title=data.get('title').trim(),start=new Date(data.get('start')),end=new Date(data.get('end'));
      if (!title||!(end>start)) throw new Error(t('eventRequired'));
      state.date=allDay?data.get('start'):dayKey(+start);
      enqueue([{kind:'event',calendar:event?.calendar??state.snapshot.calendar,id:event?.id??token(),
        etag:event?.etag,create:!event,patch:{title,allDay,start:allDay?data.get('start'):start.toISOString(),
          end:allDay?data.get('end'):end.toISOString(),location:data.get('location').trim(),zone:zone()}}]);
    });
}
// Departure settings show the resulting times while typing, so the effect of each number is visible before saving.
let previewStart=0;
const bufferSelect=current=>select('buffer',BUFFER_CHOICES.map(value=>[String(value),value?t('bufferOption',{count:value}):t('bufferNone')]),String(current??DEFAULT_BUFFER));
const minutesField=(name,label,value,max)=>field(label,input(name,value,'type="number" min="0" max="'+max+'" required inputmode="numeric"'));
const previewBlock=()=>'<section class="departure-preview"><h3>'+escape(t('departurePreview'))+'</h3><div id="departurePreview" aria-live="polite"></div></section>';
function previewPlanStart(form,now) {
  const time=form.time?.value;
  if (!/^\d{2}:\d{2}$/.test(time??'')) return 0;
  if (form.repeat?.value==='once') return form.date?.value?new Date(form.date.value+'T'+time).getTime():0;
  const days=Array.from({length:7},(_,i)=>i).filter(i=>form['day'+i]?.checked);
  for (let offset=0;offset<=7;offset++) {
    const period=zonedDate(now,zone(),offset,time);
    if (days.includes(period.weekday)&&period.value>now) return period.value;
  }
  return 0;
}
function updateDeparturePreview() {
  const box=byId('departurePreview');
  if (!box) return;
  const form=byId('editor').elements, now=stamp();
  const [travel,prep,buffer]=['travel','prep','buffer'].map(name=>Number(form[name]?.value));
  const start=previewStart||previewPlanStart(form,now);
  if (!start||![travel,prep,buffer].every(Number.isFinite)) {box.innerHTML='<p class="subtle">'+escape(t('previewNeedsTime'))+'</p>';return;}
  const times=departure(start,travel,prep,buffer);
  box.innerHTML='<p class="subtle">'+escape(dayFormat.format(start))+'</p>'+departureLine({...times,start},now);
}
function updateRepeatFields() {
  const form=byId('editor').elements;
  if (!form.repeat) return;
  const once=form.repeat.value==='once';
  byId('repeatDays').hidden=once;
  byId('repeatDate').hidden=!once;
  form.date.required=once;
}
// Keeps a running departure countdown on the edited times.
function refreshDepartureTimer() {
  const active=state.timer.departure;
  if (!active||state.timer.mode!=='running') return;
  const fresh=departureList().find(entry=>entry.occurrence===active.occurrence);
  if (!fresh||fresh.leave===state.timer.end) return;
  if (fresh.leave<=stamp()) {state.timer={...state.timer,departure:departureFields(fresh)};return finishTimer(fresh.leave);}
  setTimer({...state.timer,end:fresh.leave,remaining:fresh.leave-stamp(),duration:Math.max(state.timer.duration,fresh.leave-stamp()),departure:departureFields(fresh)});
}
function editTrip(key) {
  const event=findEvent(key);
  if (!event?.location) return showToast(t('addressRequired'));
  const saved=find('trip',key)?.data;
  // A new departure for a place used before starts from that trip's times (same destination text).
  const similar=saved?null:effective().records.filter(row=>row.kind==='trip'&&row.id!==key&&
    row.data.location?.trim()===event.location.trim()).sort((a,b)=>(b.updated??0)-(a.updated??0))[0]?.data;
  const current=saved??similar??{};
  previewStart=Date.parse(event.start);
  edit(t('departureSettings'),'<p class="subtle">'+escape(event.title+' · '+longFormat.format(previewStart))+'<br>'+escape(t('destination')+'　'+event.location)+'</p>'+
    (similar?'<p class="subtle">'+escape(t('reusedTrip'))+'</p>':'')+
    check('enabled',t('departureNotices'),current.enabled!==false)+
    field(t('origin'),input('origin',current.origin,'maxlength="500"'))+
    '<div class="cols">'+minutesField('travel',t('travelMinutes'),current.travel??30,600)+minutesField('prep',t('prepMinutes'),current.prep??15,180)+'</div>'+
    field(t('arrivalBuffer'),bufferSelect(current.buffer))+previewBlock()+
    check('focus',t('focusNotices'),current.focus!==false),data=>{
      enqueue([{kind:'trip',id:key,patch:{origin:data.get('origin'),location:event.location,travel:Number(data.get('travel')),
        prep:Number(data.get('prep')),buffer:Number(data.get('buffer')),enabled:data.has('enabled'),focus:data.has('focus')}}]);
      refreshDepartureTimer();
    });
  byId('dialog').dataset.kind='trip';
  updateDeparturePreview();
}
function editDeparture(id) {
  const current=id?find('departure',id)?.data??{}:{};
  const days=current.days??[1,2,3,4,5];
  previewStart=0;
  edit(id?t('editDeparturePlan'):t('addDeparture'),
    field(t('name'),input('title',current.title,'required maxlength="240" autocomplete="off" placeholder="'+escape(t('defaultDepartureName'))+'"'))+
    '<div class="cols">'+field(t('startTime'),input('time',current.time??'09:00','required type="time"'))+
    field(t('repeat'),select('repeat',[['weekly',t('repeatWeekly')],['once',t('repeatOnce')]],current.date?'once':'weekly'))+'</div>'+
    '<fieldset id="repeatDays"><legend>'+escape(t('weekdays'))+'</legend>'+Array.from({length:7},(_,i)=>check('day'+i,weekdayName(i),days.includes(i))).join('')+'</fieldset>'+
    '<div id="repeatDate">'+field(t('date'),input('date',current.date||dayKey(stamp()),'type="date"'))+'</div>'+
    '<div class="cols">'+minutesField('travel',t('travelMinutes'),current.travel??30,600)+minutesField('prep',t('prepMinutes'),current.prep??15,180)+'</div>'+
    field(t('arrivalBuffer'),bufferSelect(current.buffer))+previewBlock()+
    field(t('destinationOptional'),input('location',current.location,'maxlength="500"'))+
    check('focus',t('focusNotices'),current.focus!==false),data=>{
      const title=data.get('title').trim(), time=data.get('time'), once=data.get('repeat')==='once';
      const selected=Array.from({length:7},(_,i)=>i).filter(i=>data.has('day'+i));
      const date=once?data.get('date'):'';
      if (!title||!time||(once?!date:!selected.length)) throw new Error(t('departureRequired'));
      enqueue([{kind:'departure',id:id||token(),patch:{title,time,days:once?[]:selected,date,zone:current.zone||zone(),
        travel:Number(data.get('travel')),prep:Number(data.get('prep')),buffer:Number(data.get('buffer')),
        location:data.get('location').trim(),focus:data.has('focus')}}]);
      refreshDepartureTimer();
      return id?t('departureUpdated'):t('departureAdded');
    });
  byId('dialog').dataset.kind='departure';
  updateRepeatFields();
  updateDeparturePreview();
  if (!id) byId('editor').elements.title.focus();
}
function departureCard({id,data}) {
  const base=new Date('2000-01-03T'+data.time).getTime();
  const times=departure(base,data.travel,data.prep,data.buffer??DEFAULT_BUFFER);
  const schedule=data.date?dateFormat.format(new Date(data.date+'T12:00')):data.days.map(weekdayName).join(' · ');
  return '<article class="panel list-panel"><div class="row"><div><h2>'+escape(data.title)+'</h2><p class="subtle">'+
    escape(schedule+'　'+t('startsAt',{time:timeFormat.format(base)})+' · '+t('leaveAt',{time:timeFormat.format(times.leave)}))+'</p><p class="subtle">'+
    escape([t('planDetail',{travel:data.travel,prep:data.prep,buffer:data.buffer??DEFAULT_BUFFER}),data.location].filter(Boolean).join(' · '))+'</p></div>'+
    '<div class="controls">'+button('departure',t('edit'),id)+button('deleteDeparture',t('delete'),id,'plain danger')+'</div></div></article>';
}
function editAppearance() {
  edit(t('customize'),'<div class="cols">'+field(t('dialFace'),input('face',state.prefs.face||colorToken('--dial-face'),'type="color"'))+
    field(t('sector'),input('sector',state.prefs.sector||colorToken('--dial-fill'),'type="color"'))+'</div>'+
    field(t('numberFont'),select('font',[['system',t('standard')],['mono',t('mono')],['serif',t('serif')]],state.prefs.font))+
    field(t('dialStep'),select('dialStep',DIAL_STEPS.map(step=>[String(step),step===60?t('stepMinute'):t('stepSeconds',{count:step})]),String(dialStep())))+
    button('resetDialColors',t('resetColors'),'','plain'),data=>{
      for (const [name,css] of [['face','--dial-face'],['sector','--dial-fill']]) {
        if (state.prefs[name] || data.get(name)!==colorToken(css)) state.prefs[name]=data.get(name);
      }
      state.prefs.font=data.get('font');
      const step=Number(data.get('dialStep'));
      if (DIAL_STEPS.includes(step)) state.prefs.dialStep=step;
      savePrefs();render();
    });
}
// 1.8.0 removed the "For later" note. A note kept on this device becomes To Do tasks once, one per line, so nothing
// written there is lost; a line longer than a task name (240 characters) becomes several tasks. Earlier versions
// always kept the note as text. The note is dropped only after the tasks are saved, so a failed save keeps it.
function moveNoteToTasks() {
  if (!('memo' in state.prefs)) return;
  const note=typeof state.prefs.memo==='string'?state.prefs.memo:'';
  const titles=[];
  for (const line of note.split('\n').map(text=>text.trim()).filter(Boolean)) {
    for (let rest=line; rest;) {
      let title=rest.slice(0,240);
      if (/[\uD800-\uDBFF]$/.test(title)&&title.length>1) title=title.slice(0,-1);
      titles.push(title.trim());
      rest=rest.slice(title.length).trim();
    }
  }
  if (titles.length) enqueue(titles.map(title=>({kind:'todo',id:token(),patch:{title,done:false}})));
  delete state.prefs.memo;
  savePrefs();
  if (titles.length) showToast(t('noteMoved',{count:titles.length}));
}
function completeTask(id) {
  const row=find('todo',id);
  if (!row) return;
  const completing=!row.data.done;
  const wasSelected=state.prefs.task===id;
  if (wasSelected) {state.prefs.task=null;savePrefs();timerEffects();}
  enqueue([{kind:'todo',id,patch:{done:completing}}]);
  if (!completing) return;
  offerUndo(t('taskCompleted',{title:row.data.title}),()=>{
    if (!find('todo',id)) return showToast(t('undoMissing'));
    enqueue([{kind:'todo',id,patch:{done:false}}]);
    const after=find('todo',id);
    if (!after||after.data.done) return showToast(t('undoFailed'));
    if (wasSelected&&!state.prefs.task) {state.prefs.task=id;savePrefs();timerEffects();render();}
    const target=document.querySelector('#homeLists [data-action=taskDone][data-id="'+CSS.escape(id)+'"],#list [data-action=taskDone][data-id="'+CSS.escape(id)+'"]');
    if (target) target.focus({preventScroll:true}); else focusTimerAction();
  });
}
async function settings(withCalendars=false) {
  await refreshDevice();
  if (withCalendars && state.device.connected) state.calendarOptions=(await api('calendars')).calendars;
  const android=state.device.platform==='android';
  const windows=state.device.platform==='windows';
  const notice=android?'<h2>'+escape(t('androidNotices'))+'</h2><p data-android-status>'+escape(androidStatus(state.device))+'</p>'+
    '<div class="controls">'+button('notificationPermission',t('notificationSettings'))+button('exactPermission',t('alarmSettings'))+button('testNotice',t('testNotice'))+'</div>':'';
  const options=state.calendarOptions.map(x=>[x.id,x.title]);
  const syncControls=state.device.connected?
    '<p class="subtle">'+escape(t('connected')+' · '+t(state.snapshot.calendar?'calendarSelected':'calendarMissing'))+'</p>'+
    '<div class="controls">'+button('loadCalendars',t('calendarList'))+button('syncNow',t('syncNow'))+button('mcpKeys',t('mcpSettings'))+button('logout',t('signOut'))+'</div>'+
    (options.length?field(t('sharedCalendar'),select('calendar', [['',t('choose')],...options],state.snapshot.calendar)):''):
    field(t('server'),input('origin',state.device.origin,'type="url" placeholder="https://…" aria-describedby="syncHelp"'))+
    '<div class="controls">'+button('login',t('google'),'','primary')+'</div>'+
    '<p class="subtle">'+escape(t('googleHelp'))+'</p>'+
    (state.auth?'<p class="subtle">'+escape(t('loginContinue'))+'</p>':'');
  // The browser extension is set up once: the app registers itself with Chrome and Edge, the person loads the folder.
  const link=state.device.extension??{};
  const focus=windows?'<h2>'+escape(t('browserHeading'))+'</h2><p class="subtle" id="browserHelp">'+escape(t('browserHelp'))+'</p>'+
    field(t('sites'),'<textarea name="hosts" rows="3" placeholder="example.com" aria-describedby="browserHelp">'+escape(state.prefs.hosts.join('\n'))+'</textarea>')+
    '<p class="subtle" data-extension-status role="status">'+escape(extensionStatus(link))+'</p>'+
    '<details class="extension-steps"'+(link.seen?'':' open')+'><summary>'+escape(t('extensionSteps'))+'</summary>'+
    '<ol><li>'+escape(t('extensionStep1'))+'<div class="controls">'+button('extensionFolder',t('extensionFolder'))+'</div></li>'+
    '<li>'+escape(t('extensionStep2'))+'<div class="controls">'+button('extensionPage',t('openChrome'),'chrome')+button('extensionPage',t('openEdge'),'edge')+'</div></li>'+
    '<li>'+escape(t('extensionStep3'))+'</li></ol>'+
    '<div class="controls" data-extension-remove'+(link.registered?'':' hidden')+'>'+button('extensionRemove',t('extensionRemove'),'','plain')+'</div></details>':'';
  const theme=field(t('theme'),select('theme',[['system',t('system')],['light',t('light')],['dark',t('dark')]],state.prefs.theme));
  const language=field(t('language'),select('locale',locales,state.prefs.locale));
  const syncIntro=state.device.connected?'':'<p class="subtle" id="syncHelp">'+escape(t('syncHelp'))+'</p>';
  edit(t('settings'),'<div class="cols">'+theme+language+'</div><h2>'+escape(t('syncHeading'))+'</h2>'+syncIntro+syncControls+notice+focus,async data=>{
    if (windows) {
      const values=data.get('hosts').split(/\s+/).filter(Boolean);
      const hosts=values.map(value=>value.toLowerCase().replace(/^https?:\/\//,'').replace(/\/$/,''));
      if (hosts.some(value=>!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(value))) throw new Error(t('invalidHost'));
      state.prefs.hosts=[...new Set(hosts)];
      savePrefs();timerEffects();
    }
    if (data.get('calendar') && data.get('calendar')!==state.snapshot.calendar) {
      if (state.outbox.some(x=>x.kind==='event')) throw new Error(t('waitCalendar'));
      accept(await api('calendar',{id:data.get('calendar')}));
      render();
    }
    themePreview=null;
    state.prefs.theme=data.get('theme');
    const locale=data.get('locale');
    if (supportsLocale(locale)) state.prefs.locale=locale;
    savePrefs();
    applyLocale();
    applyTheme();
    render();
  });
  byId('dialog').dataset.kind='settings';
}
const mcpScopes={
  'tasks:read':'mcpReadTasks','tasks:write':'mcpWriteTasks','calendar:read':'mcpReadCalendar'
};
function mcpUrlField() {
  return field(t('mcpEndpoint'),input('mcpUrl',state.device.origin+'/mcp','id="mcpUrl" readonly'))+
    '<div class="controls">'+button('mcpCopy',t('mcpCopy'),'mcpUrl')+'</div>';
}
async function mcpKeys() {
  const {keys}=await api('mcp/keys');
  const rows=keys.map(key=>'<li class="row"><div><strong>'+escape(key.label)+'</strong><p class="subtle">'+
    escape(key.scopes.map(scope=>t(mcpScopes[scope])).join(' · '))+'</p><p class="subtle">'+
    escape(t('mcpExpires',{date:dateFormat.format(key.expires)}))+'</p></div>'+
    button('mcpRevoke',t('mcpRevoke'),key.id,'plain danger')+'</li>').join('');
  edit(t('mcpSettings'),mcpUrlField()+'<p class="subtle">'+escape(t('mcpLifetime'))+'</p>'+
    (rows?'<ul class="mcp-keys">'+rows+'</ul>':'<p class="subtle">'+escape(t('mcpNoKeys'))+'</p>')+
    '<div class="controls">'+button('settings',t('settings'),'','plain')+button('mcpIssue',t('mcpIssue'),'','primary')+'</div>',null);
}
function editMcpIssue() {
  const dialog=byId('dialog');
  const options=Object.entries(mcpScopes).map(([scope,label])=>check('scope:'+scope,t(label),scope==='tasks:read')).join('');
  edit(t('mcpIssue'),field(t('mcpLabel'),input('label','','maxlength="80" required autofocus placeholder="Codex"'))+
    '<fieldset><legend>'+escape(t('mcpPermissions'))+'</legend>'+options+'</fieldset>',async data=>{
      const scopes=Object.keys(mcpScopes).filter(scope=>data.has('scope:'+scope));
      if (!scopes.length) throw new Error(t('mcpChooseScope'));
      const issued=await api('mcp/keys',{action:'create',label:data.get('label').trim(),scopes,timeZone:zone()});
      if (!dialog.open||dialog.dataset.kind!=='mcp-issue') return;
      edit(t('mcpIssued'),mcpUrlField()+
        field(t('mcpKey'),input('mcpToken',issued.token,'id="mcpToken" readonly autocomplete="off" spellcheck="false"'))+
        '<p class="subtle">'+escape(t('mcpShownOnce'))+'</p><div class="controls">'+
        button('mcpKeys',t('mcpKeyList'),'','plain')+button('mcpCopy',t('mcpCopy'),'mcpToken','primary')+'</div>',null);
      dialog.dataset.kind='mcp-issued';
    },t('mcpIssue'));
  dialog.dataset.kind='mcp-issue';
}
function confirmMcpRevoke(id) {
  edit(t('mcpRevoke'),'<p>'+escape(t('mcpRevokeConfirm'))+'</p>',async()=>{
    await api('mcp/keys',{action:'revoke',id});
    await mcpKeys();
    return t('mcpRevoked');
  },t('mcpRevoke'));
}
async function copyMcpField(id) {
  const field=['mcpUrl','mcpToken'].includes(id)&&byId(id);
  if (!field) return;
  try {
    await native('copyText',{text:field.value,sensitive:id==='mcpToken'});
    showToast(t('mcpCopied'));
  } catch {
    field.focus();
    field.select();
    showToast(t('mcpManualCopy'));
  }
}
function androidStatus(device) {
  const schedule=device.reservations??{};
  return [t('notificationState',{status:t(device.notifications?'allowed':'disallowed')}),
    t('alarmState',{status:t(device.exact?'available':'disallowed')}),
    t('pushState',{status:t(device.push?'registered':'unregistered')}),
    t('scheduledCount',{count:schedule.count??0}),
    schedule.next?t('nextAlarm',{time:longFormat.format(schedule.next)}):'',
    schedule.received?t('lastApplied',{time:longFormat.format(schedule.received)}):''].filter(Boolean).join(' · ');
}
// The Windows app reports some failures as message keys (for example extensionFolderMissing).
function nativeMessage(error) {
  throw new Error(/^[a-zA-Z]+$/.test(error.message)&&t(error.message)!==error.message?t(error.message):error.message);
}
function extensionStatus(link) {
  if (link.seen) return t('extensionSeen',{time:new Intl.DateTimeFormat(state.prefs.locale,{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(link.seen)});
  return t(link.registered?'extensionWaiting':'extensionNotYet');
}
function showExtensionLink(link) {
  const status=byId('fields').querySelector('[data-extension-status]');
  if (status) status.textContent=extensionStatus(link);
  const remove=byId('fields').querySelector('[data-extension-remove]');
  if (remove) remove.hidden=!link.registered;
}
async function login() {
  const origin=byId('editor').elements.origin?.value;
  if (!origin) throw new Error(t('serverRequired'));
  await native('origin',{origin});
  const handshake=await api('auth/start',{});
  state.auth=handshake;
  await settings();
  const deadline=stamp()+600000;
  async function poll() {
    if (state.auth!==handshake || stamp()>deadline) return;
    try {
      const result=await api('auth/poll',handshake);
      if (result.connected) {
        state.auth=null;
        await refreshDevice();
        await sync();
        if (byId('dialog').dataset.kind==='settings'&&byId('dialog').open) await settings(true);
        showToast(t('googleConnected'));
        return;
      }
      setTimeout(poll,1800);
    } catch (error) {state.auth=null;showToast(error.message);}
  }
  setTimeout(poll,800);
}
async function action(name,id) {
  switch(name) {
    case 'toggle':case 'five':case 'reset': return timerClick(name);
    case 'appearance':return editAppearance();
    case 'resetDialColors':state.prefs.face='';state.prefs.sector='';savePrefs();updateTimer();return editAppearance();
    case 'preview':return finishPlaying()?stopFinish():playFinish();
    case 'close':return byId('dialog').close();
    case 'sound':
      void renderSoundOptions();
      byId('soundDialog').showModal();
      document.querySelector('[data-action=sound]').setAttribute('aria-expanded','true');
      return;
    case 'closeSound':return byId('soundDialog').close();
    case 'addSound':return byId('soundFile').click();
    case 'removeSound':return deleteSelectedSound();
    case 'soundUndo':return soundUndo?.();
    case 'openList':
      if (!Object.hasOwn(tabs,id)) return;
      listOrigin=id;
      switchTo(id);
      byId('listTitle').focus({preventScroll:true});
      return;
    case 'backToTimer':
      switchTo('timer');
      document.querySelector('[data-action=openList][data-id="'+listOrigin+'"]')?.focus();
      return;
    case 'homeJump': {
      const heading=byId('home-'+id);
      heading?.focus({preventScroll:true});
      heading?.scrollIntoView({block:'start'});
      return;
    }
    case 'homeExpand':
      if (expandedHome.has(id)) expandedHome.delete(id); else expandedHome.add(id);
      renderHome();
      byId('homeLists').querySelector('[data-action="homeExpand"][data-id="'+id+'"]')?.focus({preventScroll:true});
      return;
    case 'dateToday':state.date=dayKey(stamp());return render();
    case 'settings':return settings();
    case 'mcpKeys':return mcpKeys();
    case 'mcpIssue':return editMcpIssue();
    case 'mcpRevoke':return confirmMcpRevoke(id);
    case 'mcpCopy':return copyMcpField(id);
    case 'login':return login();
    case 'extensionFolder': {
      const link=await native('extensionFolder').catch(nativeMessage);
      showExtensionLink(link);
      return showToast(t('extensionReady'));
    }
    case 'extensionPage': {
      const result=await native('extensionPage',{browser:id});
      if (!result?.opened) showToast(t('browserMissing',{name:id==='edge'?'Edge':'Chrome'}));
      return;
    }
    case 'extensionRemove': {
      const link=await native('extensionRemove').catch(nativeMessage);
      showExtensionLink(link);
      return showToast(t('extensionRemoved'));
    }
    case 'loadCalendars':return settings(true);
    case 'syncNow':await sync(true);return showToast(state.failure||state.snapshot.error||t('synced'));
    case 'notificationPermission':case 'exactPermission':return native(name);
    case 'testNotice':await native(name);return showToast(t('testScheduled'));
    case 'pin': {
      const result=await native('pin',{enabled:!state.prefs.pinned});
      state.prefs.pinned=result.pinned;savePrefs();return renderFocus();
    }
    case 'logout':
      if (state.outbox.length||state.pendingActions.length) throw new Error(t('waitSignOut'));
      await api('auth/logout',{});
      state.snapshot=blank;store('snapshot',blank);
      state.calendarOptions=[];state.prefs.task=null;savePrefs();timerEffects();
      await settings();return render();
    case 'event':return editEvent(id);
    case 'trip':return editTrip(id);
    case 'todo':return editTask(id);
    case 'routine':return editRoutine(id);
    case 'deleteEvent': {
      const event=findEvent(id);
      if (!event||event.pending) return showToast(t('syncEventFirst'));
      return confirmDelete(event.title,{kind:'event',id:event.id,calendar:event.calendar,etag:event.etag,remove:true});
    }
    case 'deleteTodo':return confirmDelete(find('todo',id).data.title,{kind:'todo',id,remove:true});
    case 'deleteRoutine':return confirmDelete(find('routine',id).data.title,{kind:'routine',id,remove:true});
    case 'runToggle':return pressRun(id,'toggle');
    case 'runReset':return pressRun(id,'reset');
    case 'taskDone':return completeTask(id);
    case 'undo': {
      const undos=pendingUndo.slice().reverse();
      hideUndo();
      for (const undo of undos) undo();
      return;
    }
    case 'departStart': {
      const item=departureList().find(entry=>entry.occurrence===id);
      if (!item) return showToast(t('departureMissing'));
      startDeparture(item);
      return state.tab==='timer'?undefined:switchTo('timer');
    }
    case 'departDone': {
      // Settled for both devices and not reversible (mergeRecord), so the button only appears from preparation time.
      const item=state.timer.departure?.occurrence===id?state.timer.departure:departureList().find(entry=>entry.occurrence===id);
      enqueue([{kind:'occurrence',id,patch:{status:'done'}}]);
      // A focus timer paused for the departure comes back paused. enqueue's reconcileDeparture normally does this
      // already, as the occurrence is now settled; this line keeps the same result if it did not close the countdown.
      if (state.timer.departure?.occurrence===id) endDeparture(true);
      return showToast(item?t('departedToast',{time:timeFormat.format(item.arrival)}):t('departedShort'));
    }
    case 'departStop':
      dismissDeparture(id);
      if (state.timer.departure?.occurrence===id) endDeparture(true);
      return render();
    case 'departSkip': {
      const item=departureList().find(entry=>entry.occurrence===id);
      if (!item) return;
      return edit(t('skipDepartureTitle'),'<p>'+escape(t('skipDepartureBody',{title:item.title}))+'</p>',()=>{
        enqueue([{kind:'occurrence',id,patch:{status:'skip'}}]);
        if (state.timer.departure?.occurrence===id) endDeparture(true);
      },t('skipToday'));
    }
    case 'departure':return editDeparture(id);
    case 'deleteDeparture':return confirmDelete(find('departure',id).data.title,{kind:'departure',id,remove:true});
    case 'focus':
      state.prefs.task=id;savePrefs();
      if (state.timer.mode==='running') timerEffects();
      else if (state.timer.mode==='paused') timerClick('toggle');
      else start(selectedSeconds());
      return state.tab==='timer'?render():switchTo('timer');
    case 'unfocus':
      state.prefs.task=null;savePrefs();timerEffects();return render();
    case 'occDone':case 'occSkip':case 'occSnooze': {
      const status={occDone:'done',occSkip:'skip',occSnooze:'snoozed'}[name];
      const patch=status==='snoozed'?{status,until:stamp()+600000}:{status};
      state.notices=state.notices.filter(x=>x.occurrence!==id);
      enqueue([{kind:'occurrence',id,patch}]);
      // Settled routines cannot be reopened (mergeRecord), so these confirm without an undo.
      const routine=find('routine',id.slice(0,id.lastIndexOf('/')));
      if (routine) showToast(t({done:'routineDoneToast',skip:'routineSkippedToast',snoozed:'routineSnoozedToast'}[status],
        {title:routine.data.title,time:timeFormat.format(patch.until??stamp())}));
      return;
    }
    case 'closeNotice':state.notices=state.notices.filter(x=>x.id!==id);return renderNotices();
    case 'discard':
      state.outbox=state.outbox.filter(x=>x.op!==id);store('outbox',state.outbox);render();return updateLocalAlarms();
  }
}

document.addEventListener('click',async event=>{
  const target=event.target.closest('button');
  if (!target) return;
  if (!target.dataset.action) return;
  if (byId('dialog').open) {
    byId('formError').hidden=true;
    byId('formStatus').hidden=true;
  }
  try {await action(target.dataset.action,target.dataset.id??'');}
  catch (error) {if (byId('dialog').open) reportForm(error); else showToast(error.message);}
});
byId('soundFile').addEventListener('change',event=>{
  const file=event.target.files?.[0];
  event.target.value='';
  if (file) void chooseSoundFile(file);
});
byId('soundDialog').addEventListener('close',()=>{
  clearSoundMessage();
  stopFinish();
  noisePreview=false;
  syncNoise();
  const trigger=document.querySelector('[data-action=sound]');
  trigger.setAttribute('aria-expanded','false');
  trigger.focus({preventScroll:true});
});
byId('durationPreset').addEventListener('change',event=>{
  const seconds=Number(event.target.value);
  if (['ready','done'].includes(state.timer.mode) && Number.isInteger(seconds) && seconds>=1 && seconds<=5999)
    setRemainingSeconds(seconds);
});
byId('editor').addEventListener('change',event=>{
  if (event.target.name==='theme'&&byId('dialog').dataset.kind==='settings'&&['system','light','dark'].includes(event.target.value)) {
    themePreview=event.target.value;
    applyTheme();
  }
  if (event.target.name==='duePreset') updateDeadlineControls();
  if (event.target.name==='repeat') updateRepeatFields();
  if (['every','auto'].includes(event.target.name)) updateRoutineFields();
});
byId('editor').addEventListener('input',()=>updateDeparturePreview());
byId('dialog').addEventListener('close',()=>{
  endThemePreview();
  restoreAnchor(dialogAnchor);dialogAnchor=null;
  if (byId('dialog').dataset.kind==='mcp-issued') byId('fields').replaceChildren();
});
byId('editor').addEventListener('submit',async event=>{
  event.preventDefault();
  if (!onSave) return;
  byId('formError').hidden=true;
  byId('saveButton').disabled=true;
  try {
    const save=onSave;
    const message=await save(new FormData(event.currentTarget));
    if (onSave===save) byId('dialog').close();
    if (message) showToast(message);
  }
  catch (error) {reportForm(error);}
  finally {byId('saveButton').disabled=false;}
});
const dialSlider=byId('dialSize');
let dialSizeEdited=false;
function applyDialSize() {
  const size=dialSlider.valueAsNumber+'%';
  document.documentElement.style.setProperty('--dial-scale',String(dialSlider.valueAsNumber/100));
  byId('dialScale').value=size;
  dialSlider.setAttribute('aria-valuetext',size);
}
// The dial follows the window and never runs past its bottom. Its size is the chosen share of the smaller of the
// width beside or below the controls and the height left for it (--dial-room). In a landscape window the controls
// stand beside the dial, so it takes the window's height; in a portrait window they sit above it, so it takes the width.
// The To Do lists go beside the timer only when that leaves the dial the full height; otherwise they go below it.
const landscape=matchMedia('(orientation:landscape)');
// Width of a classic scroll bar (0 where scroll bars overlay the page, as on Android).
let scrollBar;
function scrollBarWidth() {
  if (scrollBar===undefined) {
    const probe=document.createElement('div');
    Object.assign(probe.style,{position:'absolute',visibility:'hidden',overflow:'scroll',width:'100px',height:'100px'});
    document.body.append(probe);
    scrollBar=probe.offsetWidth-probe.clientWidth;
    probe.remove();
  }
  return scrollBar;
}
function fitDial() {
  const space=document.querySelector('.dial-space'), panel=space.closest('.clock-panel'), grid=panel.parentElement;
  if (byId('timerPage').hidden||byId('timeEdit')) return;
  const root=document.documentElement, style=getComputedStyle(panel), px=value=>parseFloat(value)||0;
  const below=px(style.paddingBottom)+px(style.borderBottomWidth)+12;
  let layout='stack', side=0;
  if (landscape.matches) {
    // Both measures leave out what the choice itself changes (the summary row above the panel), so it cannot flip back
    // and forth. The width counts a scroll bar as always there, so adding a task that makes the page scroll does not
    // move the lists below the timer in a window that has not changed.
    side=px(style.paddingLeft)+px(style.paddingRight)+px(style.borderLeftWidth)+px(style.borderRightWidth)+
      panel.querySelector('.clock-rail').offsetWidth+px(style.columnGap);
    const heading=document.querySelector('#timerPage .heading'), gridStyle=getComputedStyle(grid);
    const top=heading.getBoundingClientRect().bottom+scrollY+px(getComputedStyle(heading).marginBottom)+px(style.paddingTop)+px(style.borderTopWidth);
    const missingBar=Math.max(0,scrollBarWidth()-(innerWidth-root.clientWidth));
    const wide=grid.clientWidth-missingBar-px(gridStyle.columnGap)-px(gridStyle.getPropertyValue('--lists-min'))-side;
    layout=wide>=innerHeight-top-below?'side':'rail';
  }
  if (root.dataset.clock!==layout) root.dataset.clock=layout;
  const room=Math.max(144,Math.floor(innerHeight-(space.getBoundingClientRect().top+scrollY)-below));
  if (root.style.getPropertyValue('--dial-room')!==room+'px') root.style.setProperty('--dial-room',room+'px');
  // Beside the lists, the timer column is as wide as the dial at its chosen size plus the controls.
  if (layout==='side') root.style.setProperty('--clock-side',side+'px');
  else root.style.removeProperty('--clock-side');
}
const fitWatch=new ResizeObserver(()=>fitDial());
for (const part of [byId('focusContent'),document.querySelector('.clock-rail'),document.querySelector('#timerPage .heading')]) fitWatch.observe(part);
addEventListener('resize',fitDial);
dialSlider.value=Number.isFinite(state.prefs.dialSize)?state.prefs.dialSize:defaults.dialSize;
applyDialSize();
dialSlider.addEventListener('input',()=>{
  dialSizeEdited=true;
  applyDialSize();
  state.prefs.dialSize=dialSlider.valueAsNumber;
  savePrefs();
  updateTimer();
});
dialSlider.addEventListener('change',()=>{
  if (window.TodoAndroid) void native('dialSize',dialSlider.valueAsNumber).catch(error=>showToast(error.message));
});
const dial=byId('dial');
function dialAt(event) {
  const bounds=dial.getBoundingClientRect();
  return {x:event.clientX-bounds.left-bounds.width/2,y:event.clientY-bounds.top-bounds.height/2,radius:bounds.width*.465};
}
dial.addEventListener('pointerdown',event=>{
  if (!event.isPrimary || event.button!==0 || dialGesture || leavingNow()) return;
  const {x,y,radius}=dialAt(event);
  if (Math.hypot(x,y)<radius*.3||Math.hypot(x,y)>radius+5) return;
  const fullScale=Math.max(3600,state.timer.duration/1000);
  const seconds=dialValue(x,y,fullScale);
  dialGesture={pointer:event.pointerId,timer:state.timer,fullScale,seconds,
    from:{x:event.clientX,y:event.clientY,seconds},turned:false};
  dial.setPointerCapture(event.pointerId);
  updateTimer();
});
function previewDial(event) {
  if (dialGesture?.pointer!==event.pointerId) return;
  const {x,y,radius}=dialAt(event);
  if (Math.hypot(x,y)>radius*.25) dialGesture.seconds=dialValue(x,y,dialGesture.fullScale);
  const {from}=dialGesture;
  if (Math.hypot(event.clientX-from.x,event.clientY-from.y)>=8||dialGesture.seconds!==from.seconds) dialGesture.turned=true;
  updateTimer();
}
dial.addEventListener('pointermove',previewDial);
dial.addEventListener('pointerup',event=>{
  if (dialGesture?.pointer!==event.pointerId) return;
  previewDial(event);
  const {seconds,timer,turned}=dialGesture;
  dialGesture=null;
  if (timer!==state.timer) return updateTimer();
  if (turned&&seconds>=1&&['ready','done'].includes(timer.mode)) return startFromDial(seconds);
  if (!turned&&['running','paused'].includes(timer.mode)) return updateTimer();
  setRemainingSeconds(seconds);
});
// The undo returns to the idle dial with the time it had before, which also clears the focus and end alerts.
function startFromDial(seconds) {
  const before=state.prefs.seconds;
  state.prefs.seconds=seconds;
  savePrefs();
  start(seconds);
  offerUndo(t('dialStarted',{time:formatTimer(seconds)}),()=>{
    if (state.timer.mode!=='running'||state.timer.departure) return showToast(t('undoMissing'));
    state.prefs.seconds=before;
    savePrefs();
    setTimer(emptyTimer(before));
    focusTimerAction();
  },'dial');
}
const dialStep=()=>DIAL_STEPS.includes(state.prefs.dialStep)?state.prefs.dialStep:DEFAULT_DIAL_STEP;
// The angle is read to the second on the scale the dial shows, then rounded to the chosen step.
function dialValue(x,y,fullScale) {
  const step=dialStep();
  const raw=dialSeconds(x,y,fullScale,Math.round(fullScale));
  return Math.min(5999,Math.max(step,Math.round(raw/step)*step));
}
// The digits in the middle of the dial can be typed over; there is no label for it, it is there for those who find it.
// Minutes and seconds are separate fields around a fixed colon. Two digits in the minutes move on to the seconds.
// Enter on a waiting timer also starts it, like letting go of the dial.
function editTime(event) {
  if (leavingNow()||byId('timeEdit')) return;
  const shown=byId('time');
  const [minutesShown,secondsShown]=shown.textContent.split(':');
  const box=document.createElement('span');
  box.id='timeEdit';
  box.className='time time-edit';
  box.setAttribute('role','group');
  box.setAttribute('aria-label',t('remaining'));
  // Pressing the colon or the space around the fields keeps the focus in them.
  box.addEventListener('mousedown',press=>{if (!(press.target instanceof HTMLInputElement)) press.preventDefault();});
  box.dataset.font=state.prefs.font;
  const part=(id,value,label)=>{
    const field=document.createElement('input');
    Object.assign(field,{id,className:'time-part',value,inputMode:'numeric',autocomplete:'off',spellcheck:false,maxLength:2});
    field.setAttribute('aria-label',label);
    return field;
  };
  const minutes=part('editMinutes',minutesShown,t('minutes')), seconds=part('editSeconds',secondsShown,t('seconds'));
  const colon=document.createElement('span');
  colon.textContent=':';
  colon.setAttribute('aria-hidden','true');
  box.append(minutes,colon,seconds);
  let done=false;
  const finish=(apply,startIt)=>{
    if (done) return;
    const changed=minutes.value.trim()!==minutesShown||seconds.value.trim()!==secondsShown;
    const total=changed?parseTimeParts(minutes.value,seconds.value):selectedSecondsShown();
    if (apply&&startIt&&!total) {showToast(t('timeInvalid'));minutes.select();return;}
    if (apply&&changed&&!total) showToast(t('timeInvalid'));
    done=true;
    box.remove();
    shown.hidden=false;
    fitDial();
    // An unchanged field does not reset a running timer to the moment it was opened.
    if (apply&&total&&!leavingNow()) {
      const idle=['ready','done'].includes(state.timer.mode);
      if (changed) setRemainingSeconds(total);
      if (startIt&&idle) timerClick('five');
    }
    if (!byId('toggle').hidden||startIt) focusTimerAction(); else shown.focus({preventScroll:true});
  };
  for (const field of [minutes,seconds]) {
    field.addEventListener('focus',()=>field.select());
    field.addEventListener('keydown',key=>{
      if (key.isComposing) return;
      if (key.key==='Enter') {key.preventDefault();finish(true,true);}
      if (key.key==='Escape') {key.preventDefault();key.stopPropagation();finish(false,false);}
    });
    // Leaving both fields keeps the typed time without starting.
    field.addEventListener('blur',leave=>{if (!box.contains(leave.relatedTarget)) finish(true,false);});
  }
  // Not while an input method is still composing (for example full-width digits), only once the digits are in.
  const moveOn=()=>{if (minutes.value.length>=2&&document.activeElement===minutes) seconds.focus();};
  minutes.addEventListener('input',typed=>{if (!typed.isComposing) moveOn();});
  minutes.addEventListener('compositionend',moveOn);
  // A click on the right half of the digits starts on the seconds.
  const bounds=shown.getBoundingClientRect();
  shown.hidden=true;
  shown.after(box);
  const onSeconds=event?.clientX!==undefined&&bounds&&event.clientX>bounds.left+bounds.width/2;
  (onSeconds?seconds:minutes).focus({preventScroll:true});
}
// The time on the dial as it was before typing, for an Enter that changes nothing.
const selectedSecondsShown=()=>Math.ceil(timerRemaining(state.timer,stamp())/1000);
byId('time').addEventListener('click',editTime);
byId('time').addEventListener('keydown',event=>{
  if (event.key==='Enter'||event.key===' ') {event.preventDefault();editTime(null);}
});
function setRemainingSeconds(seconds) {
  const timer=state.timer;
  if (leavingNow()) return updateTimer();
  if (timer.mode==='running'||timer.mode==='paused') {
    const remaining=seconds*1000;
    setTimer({...timer,remaining,duration:Math.max(timer.duration,remaining),
      end:timer.mode==='running'?stamp()+remaining:0});
  } else {
    state.prefs.seconds=seconds;
    savePrefs();
    setTimer(emptyTimer(seconds));
  }
}
dial.addEventListener('keydown',event=>{
  if (dialGesture || leavingNow() || event.ctrlKey || event.altKey || event.metaKey) return;
  if (event.key==='Enter'&&['ready','done'].includes(state.timer.mode)) {
    event.preventDefault();
    return timerClick('five');
  }
  const step=event.shiftKey?60:1;
  const delta={ArrowUp:step,ArrowRight:step,ArrowDown:-step,ArrowLeft:-step,PageUp:60,PageDown:-60}[event.key];
  if (delta===undefined && event.key!=='Home' && event.key!=='End') return;
  event.preventDefault();
  const current=Math.ceil(timerRemaining(state.timer,stamp())/1000);
  const next=event.key==='Home'?1:event.key==='End'?5999:current+delta;
  setRemainingSeconds(Math.max(1,Math.min(5999,next)));
});
function cancelDial(event) {
  if (dialGesture?.pointer!==event.pointerId) return;
  dialGesture=null;
  updateTimer();
}
dial.addEventListener('pointercancel',cancelDial);
dial.addEventListener('lostpointercapture',cancelDial);
new ResizeObserver(()=>updateTimer()).observe(byId('dial'));
document.addEventListener('input',event=>{
  const id=event.target.id;
  if (id==='dayPicker') {state.date=event.target.value||dayKey(stamp());render();}
  if (id==='finish') {
    state.prefs.finish=event.target.value;savePrefs();timerEffects();
    byId('removeSound').hidden=!state.prefs.finish.startsWith(CUSTOM_PREFIX);
    // A sound chosen in the list plays at once ("mute" just stops the one that plays). Only a person's choice
    // fires input; the list being rebuilt, "undo" and a change of language set the value without playing.
    playFinish();
  }
  if (/^(white|brown)(On|Vol)$/.test(id)) {
    state.prefs[id]=id.endsWith('On')?event.target.checked:Number(event.target.value);
    const kind=id.slice(0,-(id.endsWith('On')?2:3));
    byId(kind+'Vol').disabled=!state.prefs[kind+'On'];
    // Set in the sound screen, the noise can be heard there even when no timer runs.
    noisePreview=true;
    activateSound();syncNoise();savePrefs();
  }
});
function alarmHeading(kind) {
  return t(({prepare:'prepareNow',leave:'leaveNow',late:'lateNow',routine:'routineNow'})[kind]);
}
// An interval routine's alarm ends in its ring time (routine/<id>/<milliseconds>); a day routine's ends in a date.
const intervalAlarm=id=>/^routine\/.+\/\d+$/.test(id);
function windowsAlerts() {
  if (state.device.platform==='android') return;
  const now=stamp(), focus=focusing();
  const plan=localAlarmPlan();
  let fired=false;
  for (const alarm of plan) {
    if (alarm.at>now || state.windowFired[alarm.id]===alarm.at) continue;
    state.windowFired[alarm.id]=alarm.at;
    fired=true;
    if (focus&&!alarm.focus) continue;
    if (intervalAlarm(alarm.id)) {
      // A plain notice, like the timer's end: the routine's name and a short line, no buttons.
      void native('notify',{title:alarm.title,body:t('intervalNow')}).catch(()=>{});
      continue;
    }
    const head=alarmHeading(alarm.kind);
    state.notices.push(alarm);
    renderNotices();
    void native('notify',{title:head,body:alarm.title,occurrence:alarm.occurrence}).catch(()=>{});
  }
  if (!fired) return;
  // Interval alarms are planned only from a minute ago, so after a day their marks are not needed;
  // the others stay 45 days, because a late departure notice can be planned at a past time.
  for (const [id,at] of Object.entries(state.windowFired))
    if (at<now-(intervalAlarm(id)?86400000:45*86400000)) delete state.windowFired[id];
  store('windowFired',state.windowFired);
}
async function resume() {
  await refreshDevice();
  if (shownTheme()==='system') applyTheme();
  updateTimer();
  checkDepartureStart();
  updateLocalAlarms();
  if (byId('dialog').open&&byId('dialog').dataset.kind==='settings'&&state.device.platform==='android') {
    const next=await native('status').catch(()=>null);
    if (next) {
      const text=byId('fields').querySelector('[data-android-status]');
      if (text) text.textContent=androidStatus(next);
    }
  }
  render();
  void sync();
}
window.addEventListener('todoResume',resume);
window.addEventListener('todoRoutine',event=>void action(event.detail.action,event.detail.id));
document.addEventListener('visibilitychange',()=>{if (!document.hidden) void resume();});
setInterval(()=>updateTimer(),200);
setInterval(tickRoutines,1000);
setInterval(windowsAlerts,8000);
setInterval(()=>{if (state.tab==='timer'&&!state.device.connected) renderHome();void sync();},15000);
setInterval(()=>{if (!state.device.connected) updateLocalAlarms();},180000);
applyLocale();
await refreshDevice();
if (!dialSizeEdited&&Number.isInteger(state.device.dialSize)) {
  dialSlider.value=state.device.dialSize;
  state.prefs.dialSize=dialSlider.valueAsNumber;
  applyDialSize();
} else if (!dialSizeEdited && state.device.platform==='android' && Number.isInteger(load('prefs',{}).dialSize)) {
  void native('dialSize',dialSlider.valueAsNumber).catch(error=>showToast(error.message));
}
applyTheme();
if (state.prefs.pinned&&state.device.platform==='windows') await native('pin',{enabled:true});
updateTimer();
timerEffects();
// A timer still running from before the page was loaded again (Android may rebuild the app) brings its noise back.
// Browsers hold audio until the page is first touched; see wakeAudio.
syncNoise();
// On the first touch or key press that lets audio out, the noise is started afresh, so it is heard and its stop at
// the timer's end is booked again on the audio clock, which does not move while audio is held. Browsers count a
// mouse button going down, a finger lifting (pointerup or touchend) and most keys; a finger going down does not.
// The watch ends only once audio really runs, so a touch that does not count is not used up.
const wakeEvents=['pointerdown','pointerup','touchend','keydown'];
let audioAwake=false;
function wakeAudio(event) {
  if (audioAwake) return;
  if (event.type==='pointerdown'&&event.pointerType!=='mouse') return;
  if (event.type==='pointerup'&&event.pointerType==='mouse') return;
  void resumeAudio().then(running=>{
    if (!running||audioAwake) return;
    audioAwake=true;
    for (const type of wakeEvents) document.removeEventListener(type,wakeAudio,{capture:true});
    for (const kind of ['white','brown']) noise(kind,false);
    syncNoise();
  });
}
for (const type of wakeEvents) document.addEventListener(type,wakeAudio,{capture:true});
render();
moveNoteToTasks();
updateLocalAlarms();
void sync();
