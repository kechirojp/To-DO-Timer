let context;
const playing=new Map();
function engine() {
  context??=new AudioContext();
  if (context.state==='suspended') void context.resume();
  return context;
}
export function enableAudio() {engine();}
export function noise(kind, enabled, volume) {
  const current=playing.get(kind);
  if (!enabled) {
    if (current) {
      current.source.stop();
      current.gain.disconnect();
      playing.delete(kind);
    }
    return;
  }
  const audio=engine();
  if (current) {
    current.gain.gain.setTargetAtTime(volume/100*0.28,audio.currentTime,.04);
    return;
  }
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
  source.start();
  playing.set(kind,{source,gain});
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
let current=null;
export const finishPlaying=()=>!!current;
export function stopFinish() {
  try {current?.stop();} catch {}
  current=null;
}
function play(buffer,level=1) {
  stopFinish();
  const audio=engine();
  const source=audio.createBufferSource();
  const gain=audio.createGain();
  source.buffer=buffer;
  gain.gain.value=level;
  source.connect(gain).connect(audio.destination);
  source.onended=()=>{if (current===source) current=null;};
  current=source;
  source.start();
}
// Resolves to false only when a custom sound is gone. If it cannot be read just now, the chime plays
// instead and the choice is kept.
export async function finishSound(name) {
  if (name==='mute') return true;
  if (name?.startsWith(CUSTOM_PREFIX)) {
    let sound;
    try {sound=await customSound(name.slice(CUSTOM_PREFIX.length));}
    catch {
      await finishSound('chime');
      return true;
    }
    if (!sound) {
      await finishSound('chime');
      return false;
    }
    play(sound.buffer,sound.gain);
    return true;
  }
  try {play(await builtIn(isBuiltIn(name)?name:'chime'));}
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
