const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {once}=require('node:events');
const {readFile}=require('node:fs/promises');
const {join}=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH||'../dist/tooling/node_modules/playwright-core');

async function checkTimerChoices(page) {
  const group=page.locator('.quick-start');
  const preset=group.locator('#durationPreset');
  const quick=group.locator('#quickFive');
  const timer=()=>page.evaluate(()=>JSON.parse(localStorage.timer));
  const minuteOptions=await preset.locator('option').evaluateAll(items=>items
    .map(item=>({minutes:Number(item.textContent.match(/^\s*(\d+)\s*分\s*$/)?.[1]),value:item.value}))
    .filter(item=>Number.isInteger(item.minutes)));
  assert.deepEqual(minuteOptions.map(item=>item.minutes),Array.from({length:19},(_,i)=>(i+1)*5));
  assert.equal(await preset.inputValue(),minuteOptions[0].value);
  const selectBox=await preset.boundingBox(), buttonBox=await quick.boundingBox();
  assert.ok(selectBox.x+selectBox.width<=buttonBox.x+1);
  assert.ok(Math.abs(selectBox.y+selectBox.height/2-buttonBox.y-buttonBox.height/2)<Math.min(selectBox.height,buttonBox.height)/2);
  assert.equal(await group.locator('input').count(),0);
  // 1.8.0 keeps only the dial, the duration list and the start button: no minute and second fields, no +1 minute, no hint.
  assert.equal(await page.locator('#minutes,#seconds,#add,#dialHint,#timeForm').count(),0);
  const toggle=page.locator('#toggle');
  const reset=page.locator('#reset');
  assert.ok(await reset.isHidden());
  const canvas=page.locator('#dial');
  assert.ok(await toggle.isHidden());
  assert.equal(await page.locator('#time').textContent(),'05:00');
  await quick.click();
  assert.equal((await timer()).duration,300000);
  assert.equal((await timer()).mode,'running');
  assert.ok(await toggle.isVisible());
  assert.ok(await group.isHidden());
  // Reset sits beside pause with the same button size.
  assert.ok(await reset.isVisible());
  const [toggleBox,resetBox]=[await toggle.boundingBox(),await reset.boundingBox()];
  assert.equal(Math.round(toggleBox.height),Math.round(resetBox.height));
  assert.ok(Math.abs(toggleBox.y-resetBox.y)<2&&resetBox.x>toggleBox.x);
  const initialEnd=(await timer()).end;
  await canvas.press('Shift+ArrowUp');
  assert.ok(Math.abs((await timer()).end-initialEnd-60000)<1100);
  assert.equal((await timer()).mode,'running');
  await page.locator('#reset').click();
  await canvas.press('End');
  assert.equal(await page.locator('#time').textContent(),'99:59');
  await canvas.press('Home');
  await canvas.press('ArrowRight');
  assert.equal(await canvas.getAttribute('aria-valuenow'),'2');
  for (let i=0;i<22;i++) await canvas.press('Shift+ArrowUp');
  for (let i=0;i<15;i++) await canvas.press('ArrowUp');
  assert.equal(await page.locator('#time').textContent(),'22:17');
  assert.match(await preset.locator('option:checked').textContent(),/22.*17/);
  await quick.click();
  assert.equal((await timer()).duration,1337000);
  await page.locator('#reset').click();

  await preset.selectOption(minuteOptions.find(item=>item.minutes===35).value);
  assert.equal((await timer()).mode,'ready');
  assert.equal(await page.locator('#time').textContent(),'35:00');
  await page.reload();
  assert.equal(await preset.locator('option:checked').textContent(),'35分');
  await quick.click();
  assert.equal((await timer()).duration,35*60000);
  await toggle.click();
  assert.equal((await timer()).mode,'paused');
  assert.ok(await toggle.isVisible());
  assert.ok(await group.isHidden());

  const before=(await timer()).remaining;
  await canvas.press('ArrowRight');
  assert.equal((await timer()).mode,'paused');
  assert.equal((await timer()).remaining,(Math.ceil(before/1000)+1)*1000);
  async function setDial(seconds) {
    await canvas.scrollIntoViewIfNeeded();
    const box=await canvas.boundingBox();
    const angle=2*Math.PI*seconds/3600;
    await page.mouse.click(box.x+box.width*(.5+.38*Math.sin(angle)),
      box.y+box.height*(.5-.38*Math.cos(angle)));
  }
  async function dragDial(from,to) {
    await canvas.scrollIntoViewIfNeeded();
    const box=await canvas.boundingBox();
    const point=seconds=>{const angle=2*Math.PI*seconds/3600;return [box.x+box.width*(.5+.38*Math.sin(angle)),box.y+box.height*(.5-.38*Math.cos(angle))];};
    await page.mouse.move(...point(from));
    await page.mouse.down();
    await page.mouse.move(...point(to),{steps:5});
    await page.mouse.up();
  }
  // While paused, a touch that does not turn the dial changes nothing; turning it snaps to whole minutes.
  const held=(await timer()).remaining;
  await setDial(795);
  assert.equal((await timer()).remaining,held);
  await dragDial(700,795);
  const paused=await timer();
  assert.equal(paused.mode,'paused');
  assert.equal(paused.remaining,780000);
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.prefs).seconds),35*60);
  await page.locator('#reset').click();
  assert.equal(await page.locator('#time').textContent(),'35:00');
  await setDial(13*60);
  assert.equal(await page.locator('#time').textContent(),'13:00');
  assert.equal((await timer()).mode,'ready');
  assert.match(await preset.locator('option:checked').textContent(),/13/);
  await quick.click();
  assert.equal((await timer()).duration,13*60000);
  await page.locator('#reset').click();
  await preset.selectOption(minuteOptions[0].value);
}

async function checkSavedTimers(browser,url) {
  const seconds=22*60+17;
  for (const mode of ['ready','paused','running']) {
    const page=await browser.newPage();
    const remaining=(mode==='ready'?seconds:171)*1000;
    const timer={mode,duration:seconds*1000,remaining,end:mode==='running'?Date.now()+remaining:0};
    await page.addInitScript(({seconds,timer})=>{
      localStorage.setItem('prefs',JSON.stringify({seconds}));
      localStorage.setItem('timer',JSON.stringify(timer));
    },{seconds,timer});
    await page.goto(url);
    const toggle=page.locator('#toggle');
    const quick=page.locator('#quickFive');
    assert.equal(await page.locator('#clockMode').getAttribute('data-mode'),mode);
    if (mode==='ready') {
      assert.ok(await toggle.isHidden());
      assert.equal(await page.locator('#time').textContent(),'22:17');
      assert.match(await page.locator('#durationPreset option:checked').textContent(),/22.*17/);
      await quick.click();
      assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).duration),timer.duration);
    } else {
      assert.ok(await toggle.isVisible());
      assert.ok(await quick.isHidden());
      if (mode==='running') {
        assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),timer.end);
        const [minutes,secs]=(await page.locator('#time').textContent()).split(':').map(Number);
        assert.ok(Math.abs((minutes*60+secs)*1000-(timer.end-Date.now()))<2000);
      } else {
        assert.equal(await page.locator('#time').textContent(),'02:51');
        await toggle.click();
      }
    }
    await page.locator('#reset').click();
    assert.equal(await page.locator('#time').textContent(),'22:17');
    await page.close();
  }
}

// The end note must keep the scheduled end, also when the app was in the background at that moment.
async function checkFinishNote(browser,url) {
  const page=await browser.newPage({timezoneId:'Asia/Tokyo'});
  const now=Date.now();
  await page.addInitScript(({now})=>{
    if (sessionStorage.seeded) return;
    sessionStorage.seeded='1';
    localStorage.setItem('prefs',JSON.stringify({seconds:2}));
    localStorage.setItem('timer',JSON.stringify({mode:'running',duration:300000,remaining:300000,
      end:now-120000,runSince:now-420000,worked:0}));
  },{now});
  await page.goto(url);
  const timer=()=>page.evaluate(()=>JSON.parse(localStorage.timer));
  assert.equal((await timer()).mode,'done');
  assert.equal((await timer()).finishedAt,now-120000);
  const note=page.locator('#focusContent .finish-note');
  assert.ok(await note.isVisible());
  assert.match(await note.textContent(),/5分集中しました/);
  assert.match(await note.textContent(),/2分前/);
  assert.equal(await note.getAttribute('role'),null);
  assert.equal(await page.locator('#durationPreset').inputValue(),'2');
  await page.locator('#quickFive').click();
  const started=await timer();
  assert.equal(started.duration,2000);
  assert.ok(await note.isHidden());
  await page.waitForFunction(()=>JSON.parse(localStorage.timer).mode==='done',null,{timeout:5000});
  const finished=await timer();
  assert.equal(finished.finishedAt,started.end);
  assert.equal(finished.worked,2000);
  assert.match(await note.textContent(),/2秒集中しました/);
  await page.locator('#dial').press('Enter');
  assert.equal((await timer()).mode,'running');
  assert.ok(await page.locator('#toggle').evaluate(el=>el===document.activeElement));
  await page.locator('#reset').click();
  assert.ok(await page.locator('#focusContent').isHidden());
  await page.close();
  // Timers saved by 1.5.x have no runSince, worked or finishedAt.
  for (const [saved,pattern] of [[{mode:'done',duration:300000,remaining:0,end:0},/^タイマーが終了しました。$/],
    [{mode:'running',duration:300000,remaining:300000,end:now-60000},/^タイマーが終了しました。.*1分前$/]]) {
    const old=await browser.newPage({timezoneId:'Asia/Tokyo'});
    await old.addInitScript(saved=>localStorage.setItem('timer',JSON.stringify(saved)),saved);
    await old.goto(url);
    assert.match(await old.locator('#focusContent .finish-note').textContent(),pattern);
    await old.close();
  }
}

// Departures: the dial switches at preparation time, locks the deadline, and keeps a paused focus timer for later.
function tokyoClock(ms) {
  const text=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(ms);
  return {date:text.slice(0,10),time:text.slice(11,16)};
}
async function departurePage(browser,url,{ahead,travel,prep,buffer,locale='ja',width=1120,height=820,timer,focus=true}) {
  const page=await browser.newPage({viewport:{width,height},timezoneId:'Asia/Tokyo'});
  page.setDefaultTimeout(5000);
  const start=Date.now()+ahead*60000, {date,time}=tokyoClock(start);
  const records=[{kind:'departure',id:'p1',data:{title:'出勤',time,days:[],date,zone:'Asia/Tokyo',travel,prep,buffer,location:'会社',focus}},
    {kind:'todo',id:'t1',data:{title:'企画書',done:false}}];
  await page.addInitScript(({records,locale,timer})=>{
    if (sessionStorage.seeded) return;
    sessionStorage.seeded='1';
    localStorage.setItem('snapshot',JSON.stringify({revision:1,calendar:'',events:[],records}));
    localStorage.setItem('prefs',JSON.stringify({locale,seconds:1500,task:timer?'t1':null}));
    if (timer) localStorage.setItem('timer',JSON.stringify(timer));
  },{records,locale,timer});
  await page.goto(url);
  const startAt=Date.parse(date+'T'+time+':00+09:00');
  return {page,leave:startAt-(buffer+travel)*60000,prepare:startAt-(buffer+travel+prep)*60000};
}
async function checkDepartures(browser,url) {
  const timer=page=>page.evaluate(()=>JSON.parse(localStorage.timer));
  // Preparation already started: an idle dial switches to the countdown, which ends at the departure time.
  let {page,leave}=await departurePage(browser,url,{ahead:12,travel:0,prep:12,buffer:0});
  await page.waitForFunction(()=>JSON.parse(localStorage.timer||'{}').departure);
  assert.equal((await timer(page)).end,leave);
  assert.equal(await page.locator('html').getAttribute('data-departure'),'running');
  assert.equal(await page.locator('#timerTitle').textContent(),'出発の準備');
  assert.ok(await page.locator('.duration-bar').isHidden());
  assert.match(await page.locator('#focusContent .departure-line').textContent(),/準備.*出発.*到着目標.*開始/);
  await page.locator('#dial').press('ArrowUp');
  assert.equal((await timer(page)).end,leave);
  // Closing the countdown keeps the alerts but stops the automatic switch for this departure.
  await page.locator('#focusContent').getByRole('button',{name:'計時を閉じる'}).click();
  assert.equal((await timer(page)).mode,'ready');
  await page.evaluate(()=>window.dispatchEvent(new Event('todoResume')));
  assert.equal((await timer(page)).departure,undefined);
  assert.match(await page.locator('#focusContent .departure').textContent(),/準備の時間です/);
  await page.locator('#focusContent').getByRole('button',{name:'出発タイマー'}).click();
  assert.equal((await timer(page)).end,leave);
  await page.locator('#focusContent').getByRole('button',{name:'出発した'}).click();
  assert.equal((await timer(page)).departure,undefined);
  assert.match(await page.locator('#toast').textContent(),/いってらっしゃい/);
  const settled=await page.evaluate(()=>JSON.parse(localStorage.outbox).find(op=>op.kind==='occurrence'));
  assert.deepEqual(settled.patch,{status:'done'});
  assert.ok(await page.locator('#focusContent .departure').count()===0);
  await page.close();

  // At the departure time a running focus timer is paused and comes back when the departure view is closed.
  const now=Date.now();
  ({page}=await departurePage(browser,url,{ahead:30,travel:32,prep:5,buffer:0,
    timer:{mode:'running',duration:1500000,remaining:1500000,end:now+1200000,runSince:now-300000,worked:0}}));
  await page.waitForFunction(()=>JSON.parse(localStorage.timer).departure);
  const late=await timer(page);
  assert.equal(late.mode,'done');
  assert.equal(late.previous.mode,'paused');
  assert.match(await page.locator('#focusContent .departure').textContent(),/出発時刻を.*過ぎています/);
  await page.locator('#focusContent').getByRole('button',{name:'計時を閉じて集中に戻る'}).click();
  const back=await timer(page);
  assert.equal(back.mode,'paused');
  assert.ok(Math.abs(back.remaining-1200000)<3000);
  assert.equal(await page.locator('#clockTask').textContent(),'企画書');
  await page.close();

  // "Departed" also brings back the paused focus timer, so the task is waiting on return.
  const away=Date.now();
  ({page}=await departurePage(browser,url,{ahead:30,travel:32,prep:5,buffer:0,
    timer:{mode:'running',duration:1500000,remaining:1500000,end:away+1200000,runSince:away-300000,worked:0}}));
  await page.waitForFunction(()=>JSON.parse(localStorage.timer).departure);
  await page.locator('#focusContent').getByRole('button',{name:'出発した'}).click();
  const resumed=await timer(page);
  assert.equal(resumed.departure,undefined);
  assert.equal(resumed.mode,'paused');
  assert.ok(Math.abs(resumed.remaining-1200000)<3000);
  assert.equal(await page.locator('#clockTask').textContent(),'企画書');
  assert.match(await page.locator('#toast').textContent(),/いってらっしゃい/);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.outbox).find(op=>op.kind==='occurrence').patch),{status:'done'});
  await page.close();

  // Leaving the departure view by starting a focus timer counts as closing it: no pull back afterwards.
  ({page}=await departurePage(browser,url,{ahead:30,travel:32,prep:5,buffer:0}));
  await page.waitForFunction(()=>JSON.parse(localStorage.timer||'{}').departure);
  await page.locator('#quickFive').click();
  await page.evaluate(()=>window.dispatchEvent(new Event('todoResume')));
  assert.equal((await timer(page)).departure,undefined);
  assert.equal((await timer(page)).mode,'running');
  await page.close();

  // A departure set not to interrupt focus leaves a running focus timer alone at the departure time.
  const quiet=Date.now();
  ({page}=await departurePage(browser,url,{ahead:30,travel:32,prep:5,buffer:0,focus:false,
    timer:{mode:'running',duration:1500000,remaining:1500000,end:quiet+1200000,runSince:quiet-300000,worked:0}}));
  await page.evaluate(()=>window.dispatchEvent(new Event('todoResume')));
  assert.equal((await timer(page)).departure,undefined);
  assert.equal((await timer(page)).mode,'running');
  await page.close();

  // A "departed" record that arrives from the other device closes a running countdown.
  ({page}=await departurePage(browser,url,{ahead:12,travel:0,prep:12,buffer:0}));
  await page.waitForFunction(()=>JSON.parse(localStorage.timer||'{}').departure);
  await page.evaluate(()=>{
    const occurrence=JSON.parse(localStorage.timer).departure.occurrence;
    localStorage.setItem('outbox',JSON.stringify([{op:'x',at:Date.now(),kind:'occurrence',id:occurrence,patch:{status:'done'}}]));
  });
  await page.reload();
  await page.waitForFunction(()=>!JSON.parse(localStorage.timer).departure);
  await page.close();

  // The 4-step line fits a 320 px phone in Spanish, the longest of the six languages.
  ({page}=await departurePage(browser,url,{ahead:12,travel:0,prep:12,buffer:0,locale:'es',width:320,height:650}));
  await page.waitForFunction(()=>JSON.parse(localStorage.timer||'{}').departure);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.close();

  // A new plan shows its times while typing, before it is saved.
  ({page}=await departurePage(browser,url,{ahead:600,travel:30,prep:10,buffer:30}));
  await page.locator('[data-action=openList][data-id=departure]').click();
  await page.locator('#newButton').click();
  await page.locator('#editor [name=title]').fill('通院');
  await page.locator('#editor [name=time]').fill('23:59');
  for (const day of [0,1,2,3,4,5,6]) await page.locator('#editor [name=day'+day+']').check();
  await page.locator('#editor [name=travel]').fill('40');
  await page.locator('#editor [name=prep]').fill('20');
  await page.locator('#editor [name=buffer]').selectOption('45');
  assert.match(await page.locator('#departurePreview').textContent(),/22:14.*22:34.*23:14.*23:59/);
  await page.locator('#saveButton').click();
  await page.locator('#list').getByText('通院').waitFor();
  assert.match(await page.locator('#list').textContent(),/出発 22:34/);
  await page.close();
}

// 1.8.0 removed the "For later" note: a kept note becomes To Do tasks once, one per line, and a long line is not cut short.
async function checkNoteMoved(browser,url) {
  const page=await browser.newPage();
  const lines=['長'.repeat(250),'','牛乳を買う','  田中さんに返信  '];
  await page.addInitScript(memo=>{
    if (!sessionStorage.seeded) {sessionStorage.seeded='1';localStorage.setItem('prefs',JSON.stringify({memo,finish:'mute'}));}
  },lines.join('\n'));
  await page.goto(url);
  await page.locator('#toast').filter({hasText:'4件のタスク'}).waitFor();
  const titles=()=>page.evaluate(()=>JSON.parse(localStorage.outbox).map(op=>op.patch.title));
  assert.deepEqual(await titles(),['長'.repeat(240),'長'.repeat(10),'牛乳を買う','田中さんに返信']);
  const prefs=await page.evaluate(()=>JSON.parse(localStorage.prefs));
  assert.equal('memo' in prefs,false);
  assert.equal(prefs.finish,'mute');
  await page.locator('[data-category=tasks]').getByText('牛乳を買う').waitFor();
  assert.equal(await page.locator('[data-action=memo],.later-note').count(),0);
  await page.reload();
  assert.equal((await titles()).length,4);
  await page.close();
}

// Routines that repeat every few minutes or hours: added in the dialog, then Start, Pause, Resume,
// Reset and the trash button on the row, with a countdown bar; and the fields of the other repeats.
async function checkIntervalRoutines(browser,url) {
  for (const width of [390,1120]) {
    const page=await browser.newPage({viewport:{width,height:820},timezoneId:'Asia/Tokyo'});
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const now=Date.now();
    // "ストレッチ" rings two seconds after the page opens (10 minutes, started almost 10 minutes ago).
    await page.addInitScript(({now})=>{
      if (sessionStorage.seeded) return;
      sessionStorage.seeded='1';
      localStorage.setItem('snapshot',JSON.stringify({revision:1,calendar:'',events:[],records:[{kind:'routine',id:'stretch',
        data:{title:'ストレッチ',repeat:'interval',every:10,time:'09:00',until:'21:00',days:[],zone:'Asia/Tokyo',focus:true,from:now-3600000,
          run:{mode:'running',anchor:now-600000+2500,since:now-600000+2500}}}]}));
    },{now});
    await page.goto(url);
    const home=page.locator('[data-category=routines]');
    const form=page.locator('#editor');
    await home.getByRole('button',{name:'ルーチンを追加'}).click();
    // A new routine starts as "every hour", by hand: only the name and the repeat are asked.
    assert.equal(await form.locator('[name=every]').inputValue(),'m60');
    assert.equal(await form.locator('[name=auto]').isChecked(),false);
    assert.equal(await form.locator('[name=auto]').getAttribute('role'),'switch');
    for (const part of ['#routineWindow','#routineTime','#routineDate','#routineDays']) assert.ok(await page.locator(part).isHidden(),part);
    const options=await form.locator('[name=every] option').allTextContents();
    assert.deepEqual(options.slice(0,7),['10分ごと','15分ごと','20分ごと','30分ごと','45分ごと','1時間ごと','1時間30分ごと']);
    assert.deepEqual(options.slice(-3),['5日ごと','6日ごと','毎週（曜日を選ぶ）']);
    await form.locator('[name=auto]').check();
    assert.ok(await page.locator('#routineWindow').isVisible());
    await form.locator('[name=title]').fill('水を飲む');
    await form.locator('[name=start]').fill('09:00');
    await form.locator('[name=until]').fill('09:00');
    await page.locator('#saveButton').click();
    assert.match(await page.locator('#formError').textContent(),/開始と終了は別の時刻/);
    await form.locator('[name=auto]').uncheck();
    await form.locator('[name=every]').selectOption('m30');
    await page.locator('#saveButton').click();
    await page.locator('#dialog').waitFor({state:'hidden'});
    const added=await page.evaluate(()=>JSON.parse(localStorage.outbox).at(-1).patch);
    assert.equal(added.repeat,'interval');
    assert.equal(added.every,30);
    assert.equal(added.auto,false);
    assert.deepEqual(added.days,[]);
    assert.equal(added.run.mode,'ready');

    const row=home.locator('li[data-routine]').filter({hasText:'水を飲む'});
    const toggle=row.locator('[data-action=runToggle]');
    const actions=()=>row.locator('.home-actions button').evaluateAll(buttons=>buttons.map(button=>button.dataset.action));
    const meter=()=>row.locator('progress').evaluate(bar=>({value:bar.value,max:bar.max}));
    const shown=state=>page.waitForFunction(([title,state])=>[...document.querySelectorAll('li[data-routine]')]
      .find(row=>row.textContent.includes(title))?.dataset.state===state,['水を飲む',state]);
    await shown('ready');
    assert.deepEqual(await actions(),['runToggle','deleteRoutine']);
    assert.equal(await toggle.textContent(),'開始');
    assert.equal(await row.locator('[data-action=deleteRoutine]').getAttribute('aria-label'),'削除');
    assert.equal((await meter()).value,1800000);
    await toggle.click();
    await shown('running');
    assert.equal(await toggle.textContent(),'一時停止');
    assert.ok(await toggle.evaluate(button=>button===document.activeElement),'focus stays on the start button');
    assert.deepEqual(await actions(),['runToggle','runReset','deleteRoutine']);
    assert.equal((await meter()).max,1800000);
    await page.waitForFunction(()=>/^(29|30):\d{2}$/.test([...document.querySelectorAll('li[data-routine]')]
      .find(row=>row.textContent.includes('水を飲む'))?.querySelector('[data-run-text]').textContent));
    const counting=(await meter()).value;
    await page.waitForTimeout(1300);
    assert.ok((await meter()).value<counting,'the bar counts down');
    await toggle.click();
    await shown('paused');
    assert.equal(await toggle.textContent(),'再開');
    const left=(await meter()).value;
    await page.waitForTimeout(1300);
    assert.equal((await meter()).value,left,'a paused bar stays');
    await toggle.click();
    await shown('running');
    await row.locator('[data-action=runReset]').click();
    await shown('ready');
    assert.equal(await toggle.textContent(),'開始');
    assert.ok(await toggle.evaluate(button=>button===document.activeElement),'focus moves to Start after Reset');
    const presses=await page.evaluate(()=>JSON.parse(localStorage.outbox).filter(op=>op.patch.run).map(op=>op.patch.run.mode));
    assert.deepEqual(presses,['ready','running','paused','running','ready']);

    // Renaming leaves the countdown alone; changing the interval restarts it.
    await toggle.click();
    await shown('running');
    await row.getByRole('button',{name:'水を飲む'}).click();
    await form.locator('[name=title]').fill('水を一杯');
    await page.locator('#saveButton').click();
    assert.equal('run' in await page.evaluate(()=>JSON.parse(localStorage.outbox).at(-1).patch),false);
    const renamed=home.locator('li[data-routine]').filter({hasText:'水を一杯'});
    await renamed.getByRole('button',{name:'水を一杯'}).click();
    await form.locator('[name=every]').selectOption('m45');
    await page.locator('#saveButton').click();
    const restarted=await page.evaluate(()=>JSON.parse(localStorage.outbox).at(-1).patch.run);
    assert.equal(restarted.mode,'running');
    assert.equal(restarted.anchor,restarted.since);
    // Made weekly and back: the old start must not come back as a running countdown.
    await renamed.getByRole('button',{name:'水を一杯'}).click();
    await form.locator('[name=every]').selectOption('week');
    // A routine made today shows today only from its time on, so the time is set late enough at any hour of the run.
    await form.locator('[name=time]').fill('23:59');
    await page.locator('#saveButton').click();
    await home.getByRole('button',{name:'水を一杯'}).click();
    await form.locator('[name=every]').selectOption('m30');
    await page.locator('#saveButton').click();
    assert.equal((await page.evaluate(()=>JSON.parse(localStorage.outbox).at(-1).patch.run)).mode,'ready');

    // The seeded routine rings: a plain notice (no in-page notice with buttons), then the next countdown.
    const ring=now+2500;
    await page.waitForFunction(id=>JSON.parse(localStorage.windowFired??'{}')[id]!==undefined,'routine/stretch/'+ring,{timeout:12000});
    assert.ok(await page.locator('#notices').isHidden());
    await page.waitForFunction(()=>/^[89]:\d{2}$/.test(document.querySelector('li[data-routine="stretch"] [data-run-text]')?.textContent??''));

    // Started on the list page: the hidden home rows must not redraw the page every second.
    await home.locator('[data-action=openList][data-id=routine]').click();
    await page.locator('#list [data-routine]').filter({hasText:'水を一杯'}).locator('[data-action=runToggle]').click();
    await page.waitForFunction(()=>[...document.querySelectorAll('#list [data-routine]')].find(card=>card.textContent.includes('水を一杯'))?.dataset.state==='running');
    const redraws=await page.evaluate(()=>new Promise(done=>{
      let count=0;
      const watch=new MutationObserver(()=>count++);
      watch.observe(document.getElementById('listDate'),{childList:true,characterData:true,subtree:true});
      setTimeout(()=>{watch.disconnect();done(count);},3000);
    }));
    assert.equal(redraws,0,'no redraw while nothing changes');
    await page.locator('#backToTimer').click();

    // Every few days asks for a time and a first day; weekly asks for the days.
    await home.getByRole('button',{name:'ルーチンを追加'}).click();
    await form.locator('[name=every]').selectOption('d3');
    for (const [part,visible] of [['#routineHours',false],['#routineTime',true],['#routineDate',true],['#routineDays',false]])
      assert.equal(await page.locator(part).isVisible(),visible,'every 3 days: '+part);
    await form.locator('[name=every]').selectOption('week');
    for (const [part,visible] of [['#routineTime',true],['#routineDate',false],['#routineDays',true]])
      assert.equal(await page.locator(part).isVisible(),visible,'weekly: '+part);
    await form.locator('[name=every]').selectOption('d1');
    await form.locator('[name=title]').fill('薬を飲む');
    await page.locator('#saveButton').click();
    const daily=await page.evaluate(()=>JSON.parse(localStorage.outbox).at(-1).patch);
    assert.equal(daily.repeat,'weekly');
    assert.deepEqual(daily.days,[0,1,2,3,4,5,6]);

    // The trash button asks first, then removes the routine.
    await home.locator('li[data-routine="stretch"] [data-action=deleteRoutine]').click();
    await page.locator('#saveButton').click();
    await home.locator('li[data-routine="stretch"]').waitFor({state:'detached'});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.deepEqual(errors,[]);
    await page.close();
  }
}

async function checkWorkspaceEntries(page) {
  assert.equal(await page.locator('.topbar [data-tab],.focus-panel').count(),0);
  for (const tab of ['todo','today','routine']) {
    const entry=page.locator('[data-action=openList][data-id='+tab+']');
    await entry.click();
    assert.ok(await page.locator('#listPage').isVisible());
    assert.ok(await page.locator('#newButton').isVisible());
    if (tab==='today') {
      const date=page.locator('#dayPicker');
      const originalDateInput=await date.elementHandle();
      await date.focus();
      await date.fill('2030-04-12');
      assert.equal(await date.inputValue(),'2030-04-12');
      assert.ok(await originalDateInput.evaluate(input=>input.isConnected));
      await originalDateInput.dispose();
      assert.ok(await date.evaluate(el=>el===document.activeElement));
    }
    await page.locator('#backToTimer').click();
    assert.ok(await page.locator('#timerPage').isVisible());
    assert.ok(await entry.evaluate(el=>el===document.activeElement));
  }
  const sound=page.locator('[data-action=sound]');
  await sound.click();
  assert.ok(await page.locator('#soundDialog').isVisible());
  await page.locator('#finish').selectOption('mute');
  await page.keyboard.press('Escape');
  assert.ok(await sound.evaluate(el=>el===document.activeElement));
  await page.reload();
  await sound.click();
  assert.equal(await page.locator('#finish').inputValue(),'mute');
  await page.keyboard.press('Escape');
}

// Near the width where the lists move beside the timer, a page that starts to scroll (for example after adding
// tasks) keeps the same layout. Headless Chromium hides scroll bars unless told not to, so this check has its own browser.
async function checkScrollBarLayout(url) {
  const browser=await chromium.launch({executablePath:process.env.TEST_CHROME_BIN,headless:true,ignoreDefaultArgs:['--hide-scrollbars']});
  try {
    const page=await browser.newPage({viewport:{width:1300,height:763}});
    await page.addInitScript(()=>{
      const records=Array.from({length:30},(_,i)=>({kind:'todo',id:'t'+i,data:{title:'タスク'+i}}));
      localStorage.setItem('snapshot',JSON.stringify({revision:1,calendar:'test',events:[],records}));
    });
    await page.goto(url);
    await page.locator('[data-category=tasks] [data-action=homeExpand]').click();
    assert.ok(await page.evaluate(()=>innerWidth-document.documentElement.clientWidth>0),'this browser shows scroll bars');
    const seen=new Set();
    for (let w=1300; w<=1420; w+=3) {
      await page.setViewportSize({width:w,height:763});
      const modes=await page.evaluate(async()=>{
        const frames=()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        await frames();
        const root=document.documentElement, shown=root.dataset.clock;
        root.style.overflow='hidden'; dispatchEvent(new Event('resize')); await frames();
        const hidden=root.dataset.clock;
        root.style.overflow=''; dispatchEvent(new Event('resize')); await frames();
        return [shown,hidden,root.dataset.clock];
      });
      assert.ok(modes.every(mode=>mode===modes[0]),'the same layout with and without a scroll bar at '+w+' x 763: '+modes);
      seen.add(modes[0]);
    }
    assert.deepEqual([...seen].sort(),['rail','side'],'the widths checked include the change of layout');
  } finally {await browser.close();}
}

// A short sine tone as a WAV file, for adding a sound of one's own.
function toneWav(seconds=.3,rate=8000) {
  const count=Math.round(seconds*rate), data=Buffer.alloc(44+count*2);
  data.write('RIFF',0);data.writeUInt32LE(36+count*2,4);data.write('WAVE',8);data.write('fmt ',12);
  data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);data.writeUInt32LE(rate,24);
  data.writeUInt32LE(rate*2,28);data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(count*2,40);
  for (let i=0;i<count;i++) data.writeInt16LE(Math.round(Math.sin(2*Math.PI*660*i/rate)*8000),44+i*2);
  return data;
}
// End sounds: six built-in sounds, sounds of one's own on Windows and in the browser, none added on Android.
async function checkSounds(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(url);
  await page.locator('[data-action=sound]').first().click();
  // Noise is off on a new device, and its volume slider is greyed until it is switched on.
  assert.equal(await page.locator('#whiteOn').isChecked(),false);
  assert.equal(await page.locator('#brownOn').isChecked(),false);
  assert.ok(await page.locator('#whiteVol').isDisabled());
  await page.locator('#whiteOn').check();
  assert.ok(await page.locator('#whiteVol').isEnabled());
  await page.locator('#whiteOn').uncheck();
  const finish=page.locator('#finish');
  assert.deepEqual(await finish.locator('option').evaluateAll(items=>items.map(item=>item.value)),
    ['chime','bell','marimba','digital','gong','harp','mute']);
  assert.deepEqual(await page.evaluate(async()=>Promise.all(['chime','gong'].map(async name=>(await fetch('sounds/'+name+'.wav')).headers.get('content-type')))),['audio/wav','audio/wav']);
  await finish.selectOption('gong');
  assert.equal(JSON.parse(await page.evaluate(()=>localStorage.prefs)).finish,'gong');
  assert.ok(await page.locator('#removeSound').isHidden());
  await page.locator('#soundFile').setInputFiles({name:'my-bell.wav',mimeType:'audio/wav',buffer:toneWav()});
  await page.waitForFunction(()=>JSON.parse(localStorage.prefs).finish.startsWith('custom:'));
  assert.equal(await finish.locator('optgroup option').textContent(),'my-bell');
  assert.equal(await finish.inputValue(),JSON.parse(await page.evaluate(()=>localStorage.prefs)).finish);
  await page.locator('#soundStatus').filter({hasText:'my-bell'}).waitFor();
  await page.locator('#removeSound').click();
  await page.waitForFunction(()=>JSON.parse(localStorage.prefs).finish==='chime');
  assert.equal(await finish.locator('optgroup option').count(),0);
  await page.locator('#soundStatus').filter({hasText:'my-bell'}).waitFor();
  assert.ok(await page.locator('#soundUndo').evaluate(el=>el===document.activeElement));
  await page.locator('#soundDialog').getByRole('button',{name:'元に戻す'}).click();
  await page.waitForFunction(()=>JSON.parse(localStorage.prefs).finish.startsWith('custom:'));
  await finish.locator('optgroup option').waitFor({state:'attached'});
  // A file over the size limit is refused with a message.
  await page.locator('#soundFile').setInputFiles({name:'long.wav',mimeType:'audio/wav',buffer:Buffer.alloc(2*1024*1024+1)});
  await page.locator('#soundStatus').filter({hasText:'2 MB'}).waitFor();
  // A chosen sound that is gone turns back into the chime with a notice.
  await page.evaluate(()=>indexedDB.deleteDatabase('todo-timer-sounds'));
  await page.reload();
  await page.waitForFunction(()=>JSON.parse(localStorage.prefs).finish==='chime');
  assert.deepEqual(errors,[]);
  await page.close();
  // On Android only the built-in sounds can be chosen, because the notification plays them with the screen off.
  const phone=await browser.newPage({viewport:{width:390,height:820}});
  await phone.addInitScript(()=>{
    localStorage.setItem('prefs',JSON.stringify({finish:'custom:gone'}));
    window.TodoAndroid={send(raw) {
      const call=JSON.parse(raw);
      const result=call.name==='status'?{platform:'android',notifications:true,exact:true}:{};
      setTimeout(()=>window.todoNativeReply({id:call.id,result}));
    }};
  });
  await phone.goto(url);
  await phone.locator('[data-action=sound]').first().click();
  assert.ok(await phone.locator('#soundCustom').isHidden());
  assert.match(await phone.locator('#soundNote').textContent(),/スマホの終了音は内蔵の音/);
  await phone.waitForFunction(()=>JSON.parse(localStorage.prefs).finish==='chime');
  await phone.close();
}
// Records, before the page loads, which sound buffers start, are told to stop (at: a stop booked for a later time on
// the audio clock) and actually end, by their length in samples.
function recordAudio() {
  window.audioLog=[];
  const {start,stop}=AudioBufferSourceNode.prototype;
  AudioBufferSourceNode.prototype.start=function(...args) {
    const length=this.buffer?.length??0;
    audioLog.push({start:length});
    this.addEventListener('ended',()=>audioLog.push({ended:length}));
    return start.apply(this,args);
  };
  AudioBufferSourceNode.prototype.stop=function(...args) {
    audioLog.push({stop:this.buffer?.length??0,at:args.length?args[0]:null});
    return stop.apply(this,args);
  };
}
// Sample counts of the built-in sounds and of the noise as this page decodes them, at the same rate as the app.
function soundLengths(page) {
  return page.evaluate(async names=>{
    const context=new AudioContext(), lengths={};
    for (const name of names) lengths[name]=(await context.decodeAudioData(await (await fetch('sounds/'+name+'.wav')).arrayBuffer())).length;
    lengths.noise=context.sampleRate*4;
    await context.close();
    return lengths;
  },['chime','bell','marimba','digital','gong','harp']);
}
const audioLog=page=>page.evaluate(()=>audioLog);
const starts=async page=>(await audioLog(page)).filter(entry=>'start' in entry).map(entry=>entry.start);
const clearAudio=page=>page.evaluate(()=>{audioLog.length=0;});
const waitStart=(page,length)=>page.waitForFunction(length=>audioLog.some(entry=>entry.start===length),length);
const waitStop=(page,length)=>page.waitForFunction(length=>audioLog.some(entry=>entry.stop===length&&entry.at===null),length);
const waitEnded=(page,length)=>page.waitForFunction(length=>audioLog.some(entry=>entry.ended===length),length);
// Gives sounds that are still loading time to finish, before checking that nothing more started.
const settle=page=>page.evaluate(()=>new Promise(done=>setTimeout(done,300)));
// Two choices in the list in one go, so the second comes while the first sound still loads.
const chooseTwice=(page,first,second)=>page.evaluate(values=>{
  const select=document.getElementById('finish');
  for (const value of values) {select.value=value;select.dispatchEvent(new Event('input',{bubbles:true}));}
},[first,second]);
// 1.8.1: choosing an end sound in the list plays it at once. The preview button is unchanged: it plays the chosen
// sound, or stops it while it plays.
async function checkSoundChoicePlays(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(recordAudio);
  await page.goto(url);
  const lengths=await soundLengths(page);
  assert.equal(new Set(Object.values(lengths)).size,7,'each sound and the noise can be told apart by length');
  await page.locator('[data-action=sound]').first().click();
  const finish=page.locator('#finish');
  const chosen=()=>page.evaluate(()=>JSON.parse(localStorage.prefs).finish);
  await finish.selectOption('bell');
  await waitStart(page,lengths.bell);
  assert.equal(await chosen(),'bell');
  // Another choice stops the sound that plays and plays the new one.
  await clearAudio(page);
  await finish.selectOption('gong');
  await waitStart(page,lengths.gong);
  assert.ok((await audioLog(page)).some(entry=>entry.stop===lengths.bell));
  // "Mute" stops it and plays nothing.
  await clearAudio(page);
  await finish.selectOption('mute');
  await waitStop(page,lengths.gong);
  await settle(page);
  assert.deepEqual(await starts(page),[]);
  // Right after a choice the preview button stops the sound; pressed again it plays the chosen sound.
  await finish.selectOption('bell');
  await waitStart(page,lengths.bell);
  await clearAudio(page);
  const preview=page.locator('[data-action=preview]');
  await preview.click();
  await waitStop(page,lengths.bell);
  assert.deepEqual(await starts(page),[]);
  await preview.click();
  await waitStart(page,lengths.bell);
  // A second choice made while the first sound loads wins. The gong is loaded already, so without that check its
  // start would come after "mute".
  await clearAudio(page);
  await chooseTwice(page,'gong','mute');
  await settle(page);
  assert.deepEqual(await starts(page),[]);
  assert.equal(await chosen(),'mute');
  // A sound of one's own plays when chosen, and also gives way to a second choice.
  await clearAudio(page);
  await page.locator('#soundFile').setInputFiles({name:'my-tone.wav',mimeType:'audio/wav',buffer:toneWav()});
  const known=Object.values(lengths);
  await page.waitForFunction(known=>audioLog.some(entry=>'start' in entry&&!known.includes(entry.start)),known);
  const own=await chosen(), ownLength=(await starts(page)).find(length=>!known.includes(length));
  assert.ok(own.startsWith('custom:'));
  await finish.selectOption('chime');
  await waitStart(page,lengths.chime);
  await clearAudio(page);
  await finish.selectOption(own);
  await waitStart(page,ownLength);
  await clearAudio(page);
  await chooseTwice(page,own,'bell');
  await waitStart(page,lengths.bell);
  await settle(page);
  assert.deepEqual(await starts(page),[lengths.bell]);
  // A sound of one's own that is gone, chosen just before another sound, neither plays the chime nor replaces
  // the later choice.
  await page.reload();
  await page.locator('[data-action=sound]').first().click();
  await finish.locator('optgroup option').waitFor({state:'attached'});
  await page.evaluate(()=>new Promise((done,fail)=>{
    const open=indexedDB.open('todo-timer-sounds',1);
    open.onsuccess=()=>{
      const transaction=open.result.transaction('sounds','readwrite');
      transaction.objectStore('sounds').clear();
      transaction.oncomplete=()=>{open.result.close();done();};
      transaction.onerror=()=>fail(transaction.error);
    };
    open.onerror=()=>fail(open.error);
  }));
  await chooseTwice(page,own,'bell');
  await waitStart(page,lengths.bell);
  await settle(page);
  assert.deepEqual(await starts(page),[lengths.bell]);
  assert.equal(await chosen(),'bell');
  assert.deepEqual(errors,[]);
  await page.close();
  // On Android the list holds only the built-in sounds, and a choice plays the same way.
  const phone=await browser.newPage({viewport:{width:390,height:820}});
  await phone.addInitScript(recordAudio);
  await phone.addInitScript(()=>{
    window.TodoAndroid={send(raw) {
      const call=JSON.parse(raw);
      const result=call.name==='status'?{platform:'android',notifications:true,exact:true}:{};
      setTimeout(()=>window.todoNativeReply({id:call.id,result}));
    }};
  });
  await phone.goto(url);
  await phone.locator('[data-action=sound]').first().click();
  await phone.locator('#finish').selectOption('harp');
  await waitStart(phone,lengths.harp);
  await phone.close();
}
// 1.8.1: noise that is switched on plays only while the timer runs. It stops on pause, on reset and at the end, and
// comes back when the timer resumes. In the sound screen it can be heard while being set, until the screen closes.
async function checkNoiseFollowsTimer(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820},hasTouch:true});
  page.setDefaultTimeout(6000);
  await page.addInitScript(recordAudio);
  // Switched on in an earlier run of the app.
  await page.addInitScript(()=>{
    if (sessionStorage.seeded) return;
    sessionStorage.seeded='1';
    localStorage.setItem('prefs',JSON.stringify({whiteOn:true,whiteVol:60}));
  });
  await page.goto(url);
  const {noise}=await soundLengths(page);
  const noiseStarts=async()=>(await starts(page)).filter(length=>length===noise).length;
  const timer=()=>page.evaluate(()=>JSON.parse(localStorage.timer||'{"mode":"ready"}'));
  // Nothing runs: no noise, also not when the sound screen only opens.
  await settle(page);
  assert.equal(await noiseStarts(),0);
  await page.locator('[data-action=sound]').first().click();
  assert.ok(await page.locator('#whiteOn').isChecked());
  await settle(page);
  assert.equal(await noiseStarts(),0);
  // Set in the sound screen, it can be heard; closing the screen stops it.
  await page.locator('#whiteOn').uncheck();
  await page.locator('#whiteOn').check();
  await waitStart(page,noise);
  await clearAudio(page);
  await page.keyboard.press('Escape');
  await waitEnded(page,noise);
  // The timer starts it, with a stop booked on the audio clock at the timer's end (in case the page is held back).
  await clearAudio(page);
  await page.locator('#quickFive').click();
  await waitStart(page,noise);
  const booked=await page.evaluate(length=>audioLog.find(entry=>entry.stop===length&&entry.at!==null),noise);
  assert.ok(booked,'a stop is booked at the end');
  // Pause stops it, resume brings it back, reset stops it.
  await clearAudio(page);
  await page.locator('#toggle').click();
  await waitEnded(page,noise);
  assert.equal((await timer()).mode,'paused');
  await clearAudio(page);
  await page.locator('#toggle').click();
  await waitStart(page,noise);
  // A running timer brought back by reloading the page brings its noise back too. The browser holds the audio until
  // the page is touched again; the first tap of a finger anywhere starts the noise afresh, with its end booked again.
  await page.reload();
  await waitStart(page,noise);
  await clearAudio(page);
  const corner=await page.locator('#timerPage').boundingBox();
  await page.touchscreen.tap(corner.x+2,corner.y+2);
  await waitStart(page,noise);
  assert.ok(await page.evaluate(length=>audioLog.some(entry=>entry.stop===length&&entry.at!==null),noise),'the end is booked again');
  await clearAudio(page);
  await page.locator('#reset').click();
  await waitEnded(page,noise);
  // A short timer: the noise ends with it.
  await page.locator('#time').click({position:{x:5,y:5}});
  await page.locator('#editMinutes').fill('0');
  await page.locator('#editSeconds').fill('2');
  await clearAudio(page);
  await page.locator('#editSeconds').press('Enter');
  await waitStart(page,noise);
  await page.waitForFunction(()=>JSON.parse(localStorage.timer).mode==='done');
  await waitEnded(page,noise);
  await settle(page);
  assert.equal(await noiseStarts(),1,'nothing starts it again after the end');
  await page.close();
}
// 1.8.1: the browser extension holds the listed sites whenever the timer runs, also without a task chosen.
async function checkSiteHoldWithoutTask(browser,url) {
  const page=await browser.newPage({viewport:{width:390,height:820}});
  page.setDefaultTimeout(5000);
  await page.addInitScript(()=>{
    localStorage.setItem('prefs',JSON.stringify({hosts:['example.com']}));
    window.focusCalls=[];
    window.TodoAndroid={send(raw) {
      const call=JSON.parse(raw);
      if (call.name==='focus') focusCalls.push(call.value);
      const result=call.name==='status'?{platform:'android',notifications:true,exact:true}:{};
      setTimeout(()=>window.todoNativeReply({id:call.id,result}));
    }};
  });
  await page.goto(url);
  await page.locator('#quickFive').click();
  await page.waitForFunction(()=>focusCalls.at(-1)?.end>Date.now());
  assert.deepEqual(await page.evaluate(()=>focusCalls.at(-1).hosts),['example.com']);
  await page.locator('#toggle').click();
  await page.waitForFunction(()=>focusCalls.at(-1)?.end===0);
  await page.close();
}
// 1.8.1: a theme chosen in the settings shows at once. Saving keeps it; closing without saving brings back the saved one.
async function checkThemePreview(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820},colorScheme:'light'});
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const shown=value=>page.waitForFunction(value=>document.documentElement.dataset.theme===value,value);
  const saved=()=>page.evaluate(()=>JSON.parse(localStorage.prefs||'{}').theme??'system');
  const theme=page.locator('[name=theme]');
  const open=()=>page.locator('.topbar [data-action=settings]').click();
  await shown('light');
  await open();
  await theme.selectOption('dark');
  await shown('dark');
  assert.equal(await saved(),'system');
  await page.locator('#editor [data-action=close]').click();
  await shown('light');
  await open();
  await theme.selectOption('dark');
  await shown('dark');
  await page.keyboard.press('Escape');
  await shown('light');
  await open();
  await theme.selectOption('dark');
  await page.locator('#saveButton').click();
  await shown('dark');
  assert.equal(await saved(),'dark');
  await open();
  assert.equal(await theme.inputValue(),'dark');
  await theme.selectOption('light');
  await shown('light');
  // A previewed "match the system" follows the system's setting.
  await theme.selectOption('system');
  await shown('light');
  await page.emulateMedia({colorScheme:'dark'});
  await shown('dark');
  await page.emulateMedia({colorScheme:'light'});
  await shown('light');
  await page.locator('#editor [data-action=close]').click();
  await shown('dark');
  assert.equal(await saved(),'dark');
  await page.close();
  // Android colours its bars from the theme too: the preview reaches it, and closing puts the saved theme back.
  // The phone is connected to a sync server here, so the settings can also turn into another view (AI connections).
  const phone=await browser.newPage({viewport:{width:390,height:820},colorScheme:'light'});
  await phone.addInitScript(()=>{
    window.themeCalls=[];
    window.TodoAndroid={send(raw) {
      const call=JSON.parse(raw);
      if (call.name==='theme') themeCalls.push(call.value.dark);
      const reply={id:call.id,result:{}};
      if (call.name==='status') reply.result={platform:'android',notifications:true,exact:true,connected:true,origin:'https://sync.test'};
      else if (call.name==='api') {
        if (call.value.route==='mcp/keys') reply.result={keys:[]};
        else {delete reply.result;reply.error='offline';}
      }
      setTimeout(()=>window.todoNativeReply(reply));
    }};
  });
  await phone.goto(url);
  const phoneShown=value=>phone.waitForFunction(value=>document.documentElement.dataset.theme===value,value);
  await phone.locator('.topbar [data-action=settings]').click();
  await phone.locator('[name=theme]').selectOption('dark');
  await phone.waitForFunction(()=>themeCalls.at(-1)===true);
  await phoneShown('dark');
  await phone.locator('#editor [data-action=close]').click();
  await phone.waitForFunction(()=>themeCalls.at(-1)===false);
  await phoneShown('light');
  // Turning from the settings to another view ends the preview as well.
  await phone.locator('.topbar [data-action=settings]').click();
  await phone.locator('[name=theme]').selectOption('dark');
  await phoneShown('dark');
  await phone.locator('#editor [data-action=mcpKeys]').click();
  await phone.locator('#dialogTitle').filter({hasText:'MCP'}).waitFor();
  await phoneShown('light');
  assert.equal(await phone.evaluate(()=>themeCalls.at(-1)),false);
  await phone.close();
}
// Turning the idle dial and letting go starts the timer; a tap only sets the time, and the start can be undone.
async function checkDialStart(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820}});
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const timer=()=>page.evaluate(()=>JSON.parse(localStorage.timer||'{"mode":"ready"}'));
  const canvas=page.locator('#dial');
  await canvas.scrollIntoViewIfNeeded();
  const box=await canvas.boundingBox();
  const at=(x,y)=>({x:box.x+box.width*x,y:box.y+box.height*y});
  const right=at(.86,.5), bottom=at(.5,.86);
  await page.mouse.click(right.x,right.y);
  assert.equal((await timer()).mode,'ready');
  assert.equal(await page.locator('#time').textContent(),'15:00');
  await page.mouse.move(right.x,right.y);
  await page.mouse.down();
  await page.mouse.move(bottom.x,bottom.y,{steps:6});
  await page.mouse.up();
  const started=await timer();
  assert.equal(started.mode,'running');
  assert.equal(started.duration,1800000);
  await page.locator('#undoText').filter({hasText:'30:00'}).waitFor();
  await page.locator('#undoBar').getByRole('button',{name:'元に戻す'}).click();
  const undone=await timer();
  assert.equal(undone.mode,'ready');
  assert.equal(undone.remaining,900000);
  await canvas.press('Enter');
  assert.equal((await timer()).mode,'running');
  await page.locator('#reset').click();
  await page.close();
  // A touch that is cancelled (the page scrolls instead) does not start the timer.
  const phone=await browser.newPage({viewport:{width:390,height:820},hasTouch:true});
  await phone.goto(url);
  const dial=phone.locator('#dial');
  await dial.scrollIntoViewIfNeeded();
  const area=await dial.boundingBox();
  const touch=await phone.context().newCDPSession(phone);
  await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:area.x+area.width*.86,y:area.y+area.height*.5}]});
  await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:area.x+area.width*.5,y:area.y+area.height*.86}]});
  await touch.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
  await touch.detach();
  assert.equal((await phone.evaluate(()=>JSON.parse(localStorage.timer||'{"mode":"ready"}'))).mode,'ready');
  await phone.close();
}
// The dial digits can be typed over (no label; Enter starts a waiting timer), and the drag step can be finer.
async function checkTypedTimeAndStep(browser,url) {
  const page=await browser.newPage({viewport:{width:1120,height:820}});
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const timer=()=>page.evaluate(()=>JSON.parse(localStorage.timer||'{"mode":"ready"}'));
  const time=page.locator('#time');
  const minutes=page.locator('#editMinutes'), seconds=page.locator('#editSeconds');
  const focused=locator=>locator.evaluate(el=>el===document.activeElement);
  // The left half of the digits opens on the minutes, the right half on the seconds, around a fixed colon.
  let digits=await time.boundingBox();
  await page.mouse.click(digits.x+digits.width*.25,digits.y+digits.height/2);
  assert.ok(await focused(minutes));
  assert.equal(await page.locator('#timeEdit').textContent(),':');
  await minutes.press('Escape');
  assert.equal(await minutes.count(),0);
  digits=await time.boundingBox();
  await page.mouse.click(digits.x+digits.width*.8,digits.y+digits.height/2);
  assert.ok(await focused(seconds));
  await seconds.press('Escape');
  // Typing two digits in the minutes moves on to the seconds.
  await time.click({position:{x:5,y:5}});
  await page.keyboard.type('12');
  assert.ok(await focused(seconds));
  await page.keyboard.type('99');
  await page.keyboard.press('Enter');
  await page.locator('#toast').filter({hasText:'0〜59'}).waitFor();
  assert.equal(await minutes.count(),1);
  await seconds.fill('30');
  await seconds.press('Enter');
  const started=await timer();
  assert.equal(started.mode,'running');
  assert.equal(started.duration,750000);
  // While running, a typed time changes what is left and the timer keeps going; an unchanged field changes nothing.
  await time.click({position:{x:5,y:5}});
  await minutes.press('Enter');
  assert.ok(Math.abs((await timer()).end-started.end)<50);
  await time.click({position:{x:5,y:5}});
  await minutes.fill('2');
  await page.locator('#editSeconds').fill('00');
  await page.locator('#editSeconds').press('Enter');
  const changed=await timer();
  assert.equal(changed.mode,'running');
  assert.ok(Math.abs(changed.end-Date.now()-120000)<2000);
  await page.locator('#reset').click();
  // Typing then leaving the fields only sets the time; full-width digits work.
  await time.press('Enter');
  assert.ok(await focused(minutes));
  await minutes.fill('４５');
  await page.locator('#durationPreset').focus();
  assert.equal((await timer()).mode,'ready');
  // Only the minutes changed; the seconds kept what the dial showed (30 from the last time typed).
  assert.equal(await time.textContent(),'45:30');
  // A one-second step lets the drag land between minutes.
  await page.getByRole('button',{name:'盤面の設定'}).click();
  await page.locator('[name=dialStep]').selectOption('1');
  await page.locator('#saveButton').click();
  await page.waitForFunction(()=>!document.querySelector('#dialog').open);
  assert.equal(JSON.parse(await page.evaluate(()=>localStorage.prefs)).dialStep,1);
  const canvas=page.locator('#dial');
  const box=await canvas.boundingBox();
  const angle=2*Math.PI*795/3600;
  await page.mouse.click(box.x+box.width*(.5+.38*Math.sin(angle)),box.y+box.height*(.5-.38*Math.cos(angle)));
  const set=await timer();
  assert.equal(set.mode,'ready');
  assert.ok(Math.abs(set.remaining/1000-795)<8);
  await page.close();
}
async function main() {
  const assets=createServer(async(req,res)=>{
    const name=req.url==='/'?'index.html':req.url.slice(1);
    if (!/^(sounds\/)?[a-z0-9.-]+$/.test(name)) return res.writeHead(404).end();
    try {
      const content=await readFile(join(__dirname,'../ui',name));
      const type=name.endsWith('.mjs')?'text/javascript':name.endsWith('.css')?'text/css':
        name.endsWith('.svg')?'image/svg+xml':name.endsWith('.wav')?'audio/wav':'text/html';
      res.writeHead(200,{'Content-Type':type}).end(content);
    } catch {res.writeHead(404).end();}
  });
  assets.listen(0,'127.0.0.1');
  await once(assets,'listening');
  let browser;
  try {
    browser=await chromium.launch({executablePath:process.env.TEST_CHROME_BIN,headless:true});
    await checkSavedTimers(browser,'http://127.0.0.1:'+assets.address().port);
    await checkFinishNote(browser,'http://127.0.0.1:'+assets.address().port);
    await checkNoteMoved(browser,'http://127.0.0.1:'+assets.address().port);
    await checkIntervalRoutines(browser,'http://127.0.0.1:'+assets.address().port);
    await checkDepartures(browser,'http://127.0.0.1:'+assets.address().port);
    await checkSounds(browser,'http://127.0.0.1:'+assets.address().port);
    await checkSoundChoicePlays(browser,'http://127.0.0.1:'+assets.address().port);
    await checkNoiseFollowsTimer(browser,'http://127.0.0.1:'+assets.address().port);
    await checkSiteHoldWithoutTask(browser,'http://127.0.0.1:'+assets.address().port);
    await checkThemePreview(browser,'http://127.0.0.1:'+assets.address().port);
    await checkDialStart(browser,'http://127.0.0.1:'+assets.address().port);
    await checkTypedTimeAndStep(browser,'http://127.0.0.1:'+assets.address().port);
    await checkScrollBarLayout('http://127.0.0.1:'+assets.address().port);
    for (const width of [390,1120]) {
      const page=await browser.newPage({viewport:{width,height:820},deviceScaleFactor:width===1120?1.5:1,timezoneId:'Asia/Tokyo'});
      page.setDefaultTimeout(5000);
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.addInitScript(()=>{
        const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(Date.now());
        const events=[{id:'meeting',calendar:'test',title:'制作会議',start:day+'T14:00:00+09:00',end:day+'T15:00:00+09:00'}];
        const records=['資料を送る','下書き','返信','買い物'].map((title,i)=>({kind:'todo',id:String(i),data:{title}}));
        for(const title of ['ストレッチ','片づけ']) records.push({kind:'routine',id:title,data:{title,days:[0,1,2,3,4,5,6],time:'09:00',zone:'Asia/Tokyo',from:0}});
        localStorage.setItem('snapshot',JSON.stringify({revision:1,calendar:'test',events,records}));
      });
      await page.goto('http://127.0.0.1:'+assets.address().port);
      const brand=page.locator('img.brand-mark');
      assert.equal(await brand.getAttribute('src'),'app-icon.svg');
      assert.ok(await brand.evaluate(image=>image.complete&&image.naturalWidth>0));
      assert.equal(await page.locator('link[rel="icon"]').getAttribute('href'),'app-icon.svg');
      await checkTimerChoices(page);
      await checkWorkspaceEntries(page);
      const slider=page.locator('#dialSize');
      // The page fits the dial when the window's resize event arrives, so measure two frames later.
      const settled=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      const diameter=async()=>{await settled();return page.locator('#dial').evaluate(el=>el.getBoundingClientRect().width);};
      await page.setViewportSize({width:850,height:1000});
      const narrow=await diameter();
      await page.setViewportSize({width:1300,height:1000});
      assert.ok(await diameter()>narrow);
      if (width===1120) {
        // Landscape: the controls stand beside the dial, so it fills the height left in the window and grows with it;
        // the lists sit beside the timer only when that keeps the full height. Portrait: the dial takes the width.
        // Either way the whole timer panel stays on screen (maximised: 4K at 150 %, 1080p, a 1366 x 768 laptop).
        const layout=()=>page.evaluate(()=>{
          const box=selector=>document.querySelector(selector).getBoundingClientRect();
          const panel=box('.clock-panel'), lists=box('#homeLists'), style=getComputedStyle(document.querySelector('.clock-panel'));
          return {dial:box('#dial').width,height:innerHeight,beside:lists.left>=panel.right,below:lists.top>=panel.bottom,
            inner:document.querySelector('.clock-panel').clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)};
        });
        const sizes={};
        for (const [w,h] of [[1452,763],[1452,1030],[1920,969],[2560,1271],[1366,657],[1119,763],[915,412],[1000,1000],[1010,1000],[480,800]]) {
          await page.setViewportSize({width:w,height:h});
          await page.waitForFunction(()=>document.querySelector('.clock-panel').getBoundingClientRect().bottom<=innerHeight+1,null,{timeout:2000})
            .catch(()=>assert.fail('timer panel runs off the screen at '+w+' x '+h));
          await settled();
          sizes[w+'x'+h]=await layout();
        }
        console.log('90% dial diameters:',Object.fromEntries(Object.entries(sizes).map(([size,{dial}])=>[size,Math.round(dial)])));
        assert.ok(sizes['1452x1030'].dial>sizes['1452x763'].dial*1.15,'a taller landscape window gives a larger dial');
        for (const size of ['1452x763','1920x969','2560x1271','1366x657']) {
          assert.ok(sizes[size].dial>=sizes[size].height*.6,'the dial follows the height at '+size);
          assert.ok(sizes[size].beside,'the lists sit beside the timer at '+size);
        }
        assert.ok(sizes['1119x763'].below,'the lists move below when beside them the dial would lose height');
        assert.ok(sizes['1119x763'].dial>=sizes['1119x763'].height*.55,'with the lists below, the dial still follows the height');
        // Going back and forth leaves the same layout at the same window size.
        await page.setViewportSize({width:1452,height:763}); await settled();
        const before=await layout();
        for (const [w,h] of [[1119,763],[480,800],[1452,763]]) {await page.setViewportSize({width:w,height:h}); await settled();}
        assert.deepEqual(await layout(),before);
        assert.ok(sizes['1010x1000'].dial>=sizes['1000x1000'].dial*.95,'turning landscape does not shrink the dial');
        assert.ok(Math.abs(sizes['480x800'].dial-sizes['480x800'].inner*.9)<2,'a portrait window gives the dial its width');
        await page.setViewportSize({width:2560,height:1369});
        await page.waitForFunction(()=>{
          const dial=document.querySelector('#dial');
          return dial.width===Math.round(dial.clientWidth*devicePixelRatio) ||
            dial.width===Math.round(dial.getBoundingClientRect().width*devicePixelRatio);
        });
        assert.ok(await page.locator('#quickFive').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
        assert.ok(await page.locator('#dial').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
        if (process.env.WORKSPACE_PREVIEW_DIR) await page.screenshot({
          path:join(process.env.WORKSPACE_PREVIEW_DIR,'workspace-1.8.0-maximized.png'),scale:'css'
        });
      }
      await slider.press('Home');
      const small=await diameter();
      await slider.press('End');
      assert.ok(await diameter()>small*1.9);
      await page.reload();
      assert.equal(await slider.inputValue(),'100');
      for(const [w,h] of [[420,515],[320,650],[1100,460],[1280,720],[1366,700],[1439,760]]){
        await page.setViewportSize({width:w,height:h});
        const bottom=await page.locator('#quickFive').evaluate(el=>el.getBoundingClientRect().bottom);
        assert.ok(bottom<=h,'Start button bottom '+bottom+' at '+w+' x '+h);
      }
      await page.setViewportSize({width,height:820});
      const home=page.locator('#homeLists');
      const addTask=home.locator('[data-category=tasks] header button');
      const title=page.locator('#editor [name=title]');
      const colors=()=>home.locator('.home-section h2').evaluateAll(headings=>headings.map(h=>getComputedStyle(h,'::before').backgroundColor));
      async function checkSurfaces(){
        const palette=await home.locator('.home-section header').evaluateAll(headers=>
          headers.map(h=>[getComputedStyle(h).backgroundColor,getComputedStyle(h.closest('section')).backgroundColor]));
        assert.ok(palette.every(([header,card])=>header===card&&header===palette[0][0]));
      }
      await checkSurfaces();
      assert.equal(new Set(await colors()).size,3);
      assert.equal(await page.locator('#timerPage [data-action=todo][data-id=""]').count(),1);
      async function createTask(text,next) {
        await addTask.click();
        assert.ok(await title.evaluate(input=>input===document.activeElement));
        await title.fill(text);
        if (next) {
          await page.locator('#editor .task-details summary').click();
          await page.getByLabel('次の一手').fill(next);
        }
        await title.press('Enter');
        await page.waitForFunction(()=>!document.querySelector('#dialog').open);
        await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-category=tasks] header button'));
      }
      await home.getByText('制作会議').waitFor();
      await home.getByText('ストレッチ').waitFor();
      if (process.env.WORKSPACE_PREVIEW_DIR) await page.screenshot({
        path:join(process.env.WORKSPACE_PREVIEW_DIR,'workspace-1.8.0-'+width+'.png'),fullPage:true
      });
      await home.getByRole('button',{name:'残り1件を表示'}).click();
      await home.getByText('買い物').waitFor();
      await createTask('仕上げを確認','見積書を開く');
      if (width===390) {
        await page.locator('#glanceEvents').click();
        assert.equal(await page.evaluate(()=>document.activeElement.id),'home-events');
        assert.ok(await page.locator('#timerPage').isVisible());
      }
      const task=home.locator('li').filter({hasText:'仕上げを確認'});
      await task.getByRole('button',{name:'集中を開始'}).click();
      await page.locator('#reset').click();
      await page.locator('#quickFive').click();
      assert.equal((await page.evaluate(()=>JSON.parse(localStorage.timer))).duration,300000);
      const deadline=await page.evaluate(()=>JSON.parse(localStorage.timer).end);
      assert.match(await page.locator('.clock-panel #focusContent').textContent(),/見積書を開く/);
      assert.ok(await page.locator('#focusContent [data-action=unfocus]').isVisible());
      await slider.press('ArrowLeft');
      assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),deadline);
      await createTask('あとで電話');
      assert.equal(await page.locator('#clockTask').textContent(),'仕上げを確認');
      assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),deadline);
      const canvas=page.locator('#dial');
      await canvas.scrollIntoViewIfNeeded();
      const box=await canvas.boundingBox();
      const at=(x,y)=>({x:box.x+box.width*x,y:box.y+box.height*y});
      const right=at(.86,.5), bottom=at(.5,.86);
      await page.evaluate(()=>{
        window.timerCalls=[];
        window.TodoAndroid={send(raw) {
          const call=JSON.parse(raw);
          if (['timer','focus'].includes(call.name)) window.timerCalls.push(call);
          window.todoNativeReply({id:call.id,result:{}});
        }};
      });
      if (width===390) {
        const touch=await page.context().newCDPSession(page);
        await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[right]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[bottom]});
        assert.equal(await page.locator('#time').textContent(),'30:00');
        await touch.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
        assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),deadline);
        // A tap alone leaves a running timer as it is; turning the dial and letting go changes it.
        await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[bottom]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),deadline);
        await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[right]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[bottom]});
        await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        await touch.detach();
      } else {
        await page.mouse.move(right.x,right.y);
        await page.mouse.down();
        await page.mouse.move(bottom.x,bottom.y,{steps:6});
        assert.equal(await page.locator('#time').textContent(),'30:00');
        assert.equal(await page.evaluate(()=>JSON.parse(localStorage.timer).end),deadline);
        await page.mouse.up();
      }
      const adjusted=await page.evaluate(()=>{
        delete window.TodoAndroid;
        return {timer:JSON.parse(localStorage.timer),now:Date.now(),calls:window.timerCalls};
      });
      assert.equal(adjusted.timer.mode,'running');
      assert.ok(Math.abs(adjusted.timer.end-adjusted.now-1800000)<2000);
      for (const name of ['timer','focus']) {
        assert.deepEqual(adjusted.calls.filter(c=>c.name===name).map(c=>c.value.end),[adjusted.timer.end]);
      }
      assert.equal(await page.locator('#clockTask').textContent(),'仕上げを確認');
      await task.getByRole('button',{name:'仕上げを確認'}).click();
      await page.locator('[name=duePreset]').selectOption('tomorrow');
      await page.locator('#saveButton').click();
      assert.match(await task.textContent(),/集中中/);
      await page.locator('.clock-panel #focusContent [data-action=taskDone]').click();
      assert.equal(await task.count(),0);
      await page.locator('#undoText').filter({hasText:'仕上げを確認'}).waitFor();
      await page.locator('#undoBar').getByRole('button',{name:'元に戻す'}).click();
      assert.ok(await page.locator('#undoBar').isHidden());
      assert.equal(await page.locator('#clockTask').textContent(),'仕上げを確認');
      assert.ok(await task.locator('[data-action=taskDone]').evaluate(el=>el===document.activeElement));
      await page.locator('.clock-panel #focusContent [data-action=taskDone]').click();
      assert.equal(await task.count(),0);
      assert.ok(await page.locator('#focusContent').isHidden());
      for(const [title,action] of [['片づけ','今日はスキップ'],['ストレッチ','済み']]){
        const row=home.locator('li').filter({hasText:title});
        await row.getByRole('button',{name:action,exact:true}).click();
        assert.equal(await row.locator('[data-action=occDone]').count(),0);
        assert.match(await page.locator('#toast').textContent(),new RegExp(title));
      }
      await createTask('請求書を確認');
      await home.getByRole('button',{name:'請求書を確認',exact:true}).waitFor();
      for (const title of ['請求書を確認','資料を送る']) await home.locator('li').filter({hasText:title}).getByRole('button',{name:'完了',exact:true}).click();
      await page.locator('#undoText').filter({hasText:'2件のタスクを完了しました。'}).waitFor();
      await page.locator('#undoBar').getByRole('button',{name:'元に戻す'}).click();
      for (const title of ['請求書を確認','資料を送る']) await home.getByRole('button',{name:title,exact:true}).waitFor();
      if (width===1120) {
        // After a mouse click on undo, the next bar must still hide on its own.
        await home.locator('li').filter({hasText:'請求書を確認'}).getByRole('button',{name:'完了',exact:true}).click();
        await page.locator('#undoText').filter({hasText:'請求書を確認'}).waitFor();
        await page.locator('#undoBar').waitFor({state:'hidden',timeout:12000});
      }
      await home.getByRole('button',{name:'予定を追加'}).click();
      await page.locator('#editor [name=title]').fill('校正');
      await page.locator('#saveButton').click();
      await home.getByText('校正',{exact:true}).waitFor();
      await home.getByRole('button',{name:'ルーチンを追加'}).click();
      await page.locator('#editor [name=title]').fill('明日の準備');
      await page.locator('#saveButton').click();
      assert.ok(await page.locator('#timerPage').isVisible());
      await addTask.click();
      await title.fill('入力途中');
      await page.evaluate(()=>window.dispatchEvent(new Event('todoResume')));
      assert.equal(await title.inputValue(),'入力途中');
      await page.locator('#editor [data-action=close]').click();
      for (const testWidth of [320,420,768,1440]) {
        await page.setViewportSize({width:testWidth,height:710});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      }
      await page.setViewportSize({width:320,height:650});
      for(const locale of ['en','zh-Hant','zh-Hans','ko','es','ja']){
        await page.locator('.topbar [data-action=settings]').click();
        await page.locator('[name=locale]').selectOption(locale);
        await page.locator('[name=theme]').selectOption('dark');
        await page.locator('#saveButton').click();
        assert.equal(await page.locator('html').getAttribute('lang'),locale);
        assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.equal(await page.locator('#clockMode').getAttribute('data-mode'),'running');
        assert.match(await page.locator('#timerState').textContent(),/\d{2}:\d{2}/);
        assert.equal(new Set(await colors()).size,3);
        await checkSurfaces();
        if (locale==='ja'&&process.env.WORKSPACE_PREVIEW_DIR) {
          await page.setViewportSize({width,height:820});
          await page.locator('#toast').waitFor({state:'hidden'});
          await page.screenshot({path:join(process.env.WORKSPACE_PREVIEW_DIR,'workspace-1.8.0-dark-'+width+'.png'),fullPage:true});
        }
      }
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('Timer workspace flows passed at desktop and mobile widths.');
  } finally {await browser?.close();assets.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
