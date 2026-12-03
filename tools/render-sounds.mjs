// Renders the built-in end sounds to 16-bit mono WAV files.
// Usage: node tools/render-sounds.mjs ui/sounds  (rewrites the WAV files; the names must match BUILT_IN_SOUNDS in ui/audio.mjs)
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const rate=22050;
const tau=Math.PI*2;
// Each voice: start time (s), frequency (Hz), length (s), peak, wave, decay time constant (s)
const sounds={
  chime:()=>[523,659,784].map((f,i)=>({at:i*.15,f,len:.6,peak:.5,wave:'sine',decay:.16})),
  bell:()=>[880,1174,880].map((f,i)=>({at:i*.15,f,len:.7,peak:.42,wave:'triangle',decay:.18})),
  marimba:()=>[784,988,1175,1568].map((f,i)=>({at:i*.12,f,len:.5,peak:.5,wave:'marimba',decay:.09})),
  digital:()=>[0,.14,.28,.62,.76,.90].map(at=>({at,f:2093,len:.09,peak:.26,wave:'square',decay:10})),
  gong:()=>[[98,1],[147,.55],[196,.5],[247,.35],[311,.28],[415,.2]].map(([f,g])=>({at:0,f,len:2.6,peak:.42*g,wave:'sine',decay:.9})),
  harp:()=>[262,330,392,523,659,784,1047].map((f,i)=>({at:i*.075,f,len:1.1,peak:.34,wave:'pluck',decay:.32})),
};
function wave(kind,phase) {
  const s=Math.sin(phase);
  if (kind==='triangle') return 2/Math.PI*Math.asin(s);
  if (kind==='square') return Math.tanh(4*s)*.8;
  if (kind==='marimba') return s+.35*Math.sin(phase*3.9);
  if (kind==='pluck') return s+.4*Math.sin(phase*2)+.15*Math.sin(phase*3);
  return s;
}
function render(voices) {
  const total=Math.max(...voices.map(v=>v.at+v.len))+.05;
  const samples=new Float32Array(Math.ceil(total*rate));
  for (const v of voices) {
    const start=Math.round(v.at*rate), count=Math.round(v.len*rate);
    for (let i=0;i<count&&start+i<samples.length;i++) {
      const t=i/rate;
      const attack=Math.min(1,t/.008);
      const release=Math.min(1,(v.len-t)/.03);
      samples[start+i]+=v.peak*attack*release*Math.exp(-t/v.decay)*wave(v.wave,tau*v.f*t);
    }
  }
  const peak=Math.max(...samples.map(Math.abs));
  const scale=peak>0?.7/peak:1;
  const data=Buffer.alloc(44+samples.length*2);
  data.write('RIFF',0);data.writeUInt32LE(36+samples.length*2,4);data.write('WAVE',8);
  data.write('fmt ',12);data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
  data.writeUInt32LE(rate,24);data.writeUInt32LE(rate*2,28);data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);
  data.write('data',36);data.writeUInt32LE(samples.length*2,40);
  samples.forEach((x,i)=>data.writeInt16LE(Math.round(Math.max(-1,Math.min(1,x*scale))*32767),44+i*2));
  return data;
}
const folder=process.argv[2];
if (!folder) throw new Error('Pass the output folder.');
mkdirSync(folder,{recursive:true});
for (const [name,voices] of Object.entries(sounds)) {
  const file=join(folder,name+'.wav');
  writeFileSync(file,render(voices()));
  console.log(file);
}
