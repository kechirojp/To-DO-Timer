import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {BUILT_IN_SOUNDS} from '../ui/audio.mjs';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');

// The end sounds are listed in four places: the files, the page, the Android allow list and the two project files.
test('built-in end sounds match the files, both apps and the Android allow list', ()=>{
  const files=readdirSync(new URL('../ui/sounds/',import.meta.url)).filter(name=>name.endsWith('.wav')).map(name=>name.slice(0,-4)).sort();
  assert.deepEqual([...BUILT_IN_SOUNDS].sort(),files);
  for (const name of files) assert.match(name,/^[a-z0-9_]+$/,'Android raw resource names allow only a-z, 0-9 and _');
  const windows=read('platform/windows/TodoTimer.Windows.csproj');
  assert.match(windows,/<Content Include="\.\.\/\.\.\/ui\/sounds\/\*\.wav" Link="ui\/sounds\/%\(Filename\)%\(Extension\)"/);
  // The settings open this folder for the person to load the extension, so it ships with the Windows app.
  assert.match(windows,/<Content Include="\.\.\/\.\.\/browser\/\*" Link="browser\/%\(Filename\)%\(Extension\)"/);
  const android=read('platform/android/TodoTimer.Android.csproj');
  assert.match(android,/<AndroidAsset Include="\.\.\/\.\.\/ui\/sounds\/\*\.wav" Link="ui\/sounds\/%\(Filename\)%\(Extension\)"/);
  assert.match(android,/<AndroidResource Include="\.\.\/\.\.\/ui\/sounds\/\*\.wav" Link="Resources\/raw\/timer_%\(Filename\)%\(Extension\)"/);
  const activity=read('platform/android/MainActivity.cs');
  const served=[...activity.matchAll(/"\/sounds\/([a-z0-9_]+)\.wav"/g)].map(match=>match[1]).sort();
  assert.deepEqual(served,files);
  const reminders=read('platform/android/Reminders.cs');
  const channels=reminders.match(/Sounds=\[([^\]]+)\]/)[1].match(/"([a-z0-9_]+)"/g).map(name=>name.slice(1,-1)).sort();
  assert.deepEqual(channels,files);
});

test('the extension ID in the Windows app matches the key in the extension manifest', async ()=>{
  const {createHash}=await import('node:crypto');
  const manifest=JSON.parse(read('browser/manifest.json'));
  const digest=createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest('hex').slice(0,32);
  const id=[...digest].map(digit=>String.fromCharCode(97+parseInt(digit,16))).join('');
  assert.match(read('platform/windows/ExtensionLink.cs'),new RegExp('Id="'+id+'"'));
  assert.match(read('browser/README.md'),new RegExp(id));
});
