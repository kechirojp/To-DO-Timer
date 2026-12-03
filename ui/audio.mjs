let context;
const playing=new Map();
function engine() {
  context??=new AudioContext();
  if (context.state==='suspended') void context.resume();
  return context;
}
export function enableAudio() {engine();}
// Asks the browser to let audio out (call it inside a touch or key handler) and tells whether it now runs.
export async function resumeAudio() {
  const audio=engine();
  if (audio.state!=='running') {
    try {await audio.resume();} catch {}
  }
  return audio.state==='running';
}
function stopNoise(kind,current) {
  try {current.source.stop();} catch {}
  current.gain.disconnect();
  playing.delete(kind);
}
// until (milliseconds since 1970, or 0 for no end) books a stop on the audio clock, so the noise ends with the timer
// even when the page's own timers are held back in the background. A new end starts the noise afresh.
export function noise(kind, enabled, volume, until=0) {
  const current=playing.get(kind);
  if (!enabled) {
    if (current) stopNoise(kind,current);
    return;
  }
  const audio=engine();
  if (current&&current.until===until) {
    current.gain.gain.setTargetAtTime(volume/100*0.28,audio.currentTime,.04);
    return;
  }
  if (current) stopNoise(kind,current);
  if (until&&until<=Date.now()) return;
  const buffer=audio.createBuffer(1,audio.sampleRate*4,audio.sampleRate);
  const samples=buffer.getChannelData(0);
  let last=0;
  for (let i=0;i<samples.length;i++) {
    const white=Math.random()*2-1;
    if (kind==='brown') last=(last+0.022*white)/1.022;
    samples[i]=kind==='brown'?last*3.6:white;
  }
  const source=audio.createBufferSource();
  const gain=audio.createGain();
  source.buffer=buffer;
  source.loop=true;
  gain.gain.value=volume/100*0.28;
  source.connect(gain).connect(audio.destination);
  source.onended=()=>{
    if (playing.get(kind)?.source!==source) return;
    gain.disconnect();
    playing.delete(kind);
  };
  source.start();
  if (until) source.stop(audio.currentTime+(until-Date.now())/1000);
  playing.set(kind,{source,gain,until});
}

// Built-in end sounds are WAV files in ui/sounds, made by tools/render-sounds.mjs.
// Android uses the same files as notification channel sounds, so the names must stay in step with
// platform/android (TodoTimer.Android.csproj, MainActivity.cs) and tests/assets.test.mjs checks that.
export const BUILT_IN_SOUNDS=['chime','bell','marimba','digital','gong','harp'];
export const CUSTOM_PREFIX='custom:';
export const isBuiltIn=name=>BUILT_IN_SOUNDS.includes(name);
const decoded=new Map();
function builtIn(name) {
  if (!decoded.has(name)) {
    const loading=fetch('sounds/'+name+'.wav').then(response=>{
      if (!response.ok) throw new Error('sound '+response.status);
      return response.arrayBuffer();
    }).then(bytes=>engine().decodeAudioData(bytes));
    loading.catch(()=>decoded.delete(name));
    decoded.set(name,loading);
  }
  return decoded.get(name);
}
// The short synthesised chime is only a fallback when a sound file cannot be loaded.
function fallbackChime() {
  const audio=engine();
  const base=audio.currentTime;
  [523,659,784].forEach((frequency,index)=>{
    const oscillator=audio.createOscillator();
    const gain=audio.createGain();
    const time=base+index*.145;
    oscillator.frequency.value=frequency;
    gain.gain.setValueAtTime(.001,time);
    gain.gain.exponentialRampToValueAtTime(.21,time+.025);
    gain.gain.exponentialRampToValueAtTime(.001,time+.32);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(time);
    oscillator.stop(time+.34);
  });
}
// Only one end sound plays at a time, and it can be stopped (an added sound may last 30 seconds).
// Each request to play takes a new number. Stopping, or a newer request, makes the older numbers stale, so a sound
// that was still loading (choosing in the list quickly, or "mute" right after a sound) never starts late.
let current=null, generation=0, loading=null;
export const finishPlaying=()=>!!current||loading===generation;
export function stopFinish() {
  generation++;
  halt();
}
function halt() {
  try {current?.stop();} catch {}
  current=null;
}
function play(buffer,level=1) {
  halt();
  const audio=engine();
  const source=audio.createBufferSource();
  const gain=audio.createGain();
  source.buffer=buffer;
  gain.gain.value=level;
  source.connect(gain).connect(audio.destination);
  source.onended=()=>{if (current===source) current=null;};
  // Counted as playing only once it has started, so a start that fails leaves nothing to stop.
  source.start();
  current=source;
}
// Stops the sound that plays, then plays this one. Resolves to false only when a custom sound is gone and this is
// still the latest request. If it cannot be read just now, the chime plays instead and the choice is kept.
export async function finishSound(name) {
  stopFinish();
  const mine=generation;
  if (name==='mute') return true;
  loading=mine;
  try {return await playSound(name,mine);}
  finally {if (loading===mine) loading=null;}
}
// Every wait is followed by a check that no stop or newer request came meanwhile; only then does anything play.
async function playSound(name,mine) {
  if (name?.startsWith(CUSTOM_PREFIX)) {
    let sound;
    try {sound=await customSound(name.slice(CUSTOM_PREFIX.length));}
    catch {
      if (mine===generation) await playSound('chime',mine);
      return true;
    }
    if (mine!==generation) return true;
    if (!sound) {
      await playSound('chime',mine);
      return mine!==generation;
    }
    try {play(sound.buffer,sound.gain);}
    catch {await playSound('chime',mine);}
    return true;
  }
  let buffer;
  try {buffer=await builtIn(isBuiltIn(name)?name:'chime');}
  catch {
    if (mine===generation) fallbackChime();
    return true;
  }
  if (mine!==generation) return true;
  // If the file cannot be played (the audio fails to start), the short synthesised chime still marks the end.
  try {play(buffer);}
  catch {fallbackChime();}
  return true;
}

// Sounds the person adds are kept on this device only (IndexedDB, the browser's database), never synced.
export const SOUND_LIMITS={bytes:2*1024*1024,seconds:30,count:10};
const customDecoded=new Map();
export class SoundError extends Error {
  constructor(code) {super(code);this.code=code;}
}
function database() {
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open('todo-timer-sounds',1);
    open.onupgradeneeded=()=>open.result.createObjectStore('sounds',{keyPath:'id'});
    open.onsuccess=()=>resolve(open.result);
    open.onerror=()=>reject(open.error);
  });
}
async function withSounds(mode,action) {
  const db=await database();
  return new Promise((resolve,reject)=>{
    try {
      const transaction=db.transaction('sounds',mode);
      const request=action(transaction.objectStore('sounds'));
      transaction.oncomplete=()=>{db.close();resolve(request?.result);};
      transaction.onerror=transaction.onabort=()=>{db.close();reject(transaction.error);};
    } catch (error) {
      db.close();
      reject(error);
    }
  });
}
// Throws when the database cannot be read, so a passing failure is not taken for "no sounds".
export async function listSounds() {
  const rows=await withSounds('readonly',store=>store.getAll());
  return rows.map(({id,name})=>({id,name})).sort((a,b)=>a.name.localeCompare(b.name));
}
async function customSound(id) {
  if (!customDecoded.has(id)) {
    const loading=withSounds('readonly',store=>store.get(id)).then(async row=>{
      if (!row) return null;
      return {buffer:await engine().decodeAudioData(row.bytes.slice(0)),gain:row.gain};
    });
    loading.then(value=>{if (!value) customDecoded.delete(id);},()=>customDecoded.delete(id));
    customDecoded.set(id,loading);
  }
  return customDecoded.get(id);
}
export async function addSound(file) {
  if (file.size>SOUND_LIMITS.bytes) throw new SoundError('soundTooLarge');
  if ((await listSounds()).length>=SOUND_LIMITS.count) throw new SoundError('soundLimit');
  const bytes=await file.arrayBuffer();
  let buffer;
  try {buffer=await engine().decodeAudioData(bytes.slice(0));}
  catch {throw new SoundError('soundUnreadable');}
  if (buffer.duration>SOUND_LIMITS.seconds) throw new SoundError('soundTooLong');
  let peak=0;
  for (let channel=0;channel<buffer.numberOfChannels;channel++) {
    const samples=buffer.getChannelData(channel);
    for (let i=0;i<samples.length;i++) peak=Math.max(peak,Math.abs(samples[i]));
  }
  // Bring every added sound to about the loudness of the built-in ones, at most four times louder.
  const gain=peak>0?Math.min(4,.7/peak):1;
  const name=(file.name.replace(/\.[^.]+$/,'').trim()||'sound').slice(0,40);
  const sound={id:crypto.randomUUID(),name,bytes,gain};
  try {await withSounds('readwrite',store=>store.add(sound));}
  catch {throw new SoundError('soundStorage');}
  customDecoded.set(sound.id,Promise.resolve({buffer,gain}));
  void navigator.storage?.persist?.().catch(()=>{});
  return {id:sound.id,name};
}
// Returns the removed sound so that the undo bar can put it back.
export async function removeSound(id) {
  const row=await withSounds('readonly',store=>store.get(id));
  if (!row) return null;
  customDecoded.delete(id);
  await withSounds('readwrite',store=>store.delete(id));
  return row;
}
export async function restoreSound(row) {
  await withSounds('readwrite',store=>store.put(row));
}
