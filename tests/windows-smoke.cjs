const assert = require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {chromium}=require(process.env.PLAYWRIGHT_CORE_PATH || '../dist/tooling/node_modules/playwright-core');

function topMost() {
  const command=[
    "Add-Type 'using System; using System.Runtime.InteropServices; public class TimerWindowCheck { [DllImport(\"user32.dll\")] public static extern int GetWindowLong(IntPtr h, int n); [DllImport(\"user32.dll\")] public static extern IntPtr GetWindow(IntPtr h, uint c); [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h, IntPtr z, int x, int y, int w, int l, uint f); }'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$p=Get-Process | Where-Object { $_.ProcessName -eq 'To DO Timer' -and $_.MainWindowTitle -eq 'To DO Timer' } | Select-Object -First 1",
    "if (!$p) {exit 3}",
    "$pinned=([TimerWindowCheck]::GetWindowLong($p.MainWindowHandle,-20) -band 8) -ne 0",
    "$other=[Windows.Forms.Form]::new(); $other.Text='To DO Timer test peer'; $other.Show(); $other.Activate()",
    "$null=[TimerWindowCheck]::SetWindowPos($other.Handle,[IntPtr]::Zero,0,0,0,0,0x13)",
    "[Windows.Forms.Application]::DoEvents()",
    "$above=$false; $cursor=$other.Handle; for($n=0; $n -lt 512; $n++){ $cursor=[TimerWindowCheck]::GetWindow($cursor,3); if ($cursor -eq $p.MainWindowHandle) {$above=$true; break}; if($cursor -eq [IntPtr]::Zero){break} }",
    "$other.Close(); if($pinned -and !$above){exit 4}; Write-Output $pinned"
  ].join('; ');
  const result=spawnSync('powershell.exe',['-NoProfile','-Command',command],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trim()==='True';
}
// Windows may ignore "always on top" for a window in the background, and a click sent through the debugging
// port does not bring the app forward, so the app is brought to the front first, as a person's click would.
function bringToFront() {
  const command=["Add-Type 'using System; using System.Runtime.InteropServices; public class TimerFront { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e); }'",
    "$p=Get-Process | Where-Object { $_.ProcessName -eq 'To DO Timer' -and $_.MainWindowTitle -eq 'To DO Timer' } | Select-Object -First 1",
    "[TimerFront]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [TimerFront]::keybd_event(0x12,0,2,[UIntPtr]::Zero)",
    "$null=[TimerFront]::SetForegroundWindow($p.MainWindowHandle)"].join('; ');
  spawnSync('powershell.exe',['-NoProfile','-Command',command],{encoding:'utf8'});
}
(async()=>{
  const browser=await chromium.connectOverCDP('http://127.0.0.1:'+(process.env.TODO_CDP_PORT||9569));
  const context=browser.contexts()[0];
  const page=context.pages().find(item=>item.url()==='https://todo-timer.invalid/index.html');
  assert.ok(page);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  try {
    await page.evaluate(()=>localStorage.clear());
    await page.reload();
    await page.locator('#pin').waitFor();
    const nativeViewport=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
    const measure=async(width,height)=>{
      await page.setViewportSize({width,height});
      await page.waitForFunction(expected=>innerWidth===expected,width);
      return page.evaluate(()=>{
        const action=document.querySelector('.quick-start').hidden?'#toggle':'#quickFive';
        return {dial:document.querySelector('#dial').getBoundingClientRect().width,
          bottom:document.querySelector(action).getBoundingClientRect().bottom,
          overflow:document.documentElement.scrollWidth>innerWidth};
      });
    };
    const large=await measure(1360,900);
    await page.screenshot({path:'dist/windows-timer-light.png'});
    const small=await measure(420,515);
    const phone=await measure(320,650);
    const short=await measure(1100,460);
    for (const size of [large,small,phone,short]) assert.equal(size.overflow,false);
    assert.ok(large.dial>small.dial&&large.dial>short.dial);
    assert.ok(small.bottom<=515&&phone.bottom<=650&&short.bottom<=460);
    await page.setViewportSize(nativeViewport);
    assert.equal(await page.locator('#time').textContent(),'05:00');
    assert.equal(await page.locator('.quick-start input').count(),0);
    assert.equal(await page.locator('#minutes,#seconds,#add,#dialHint').count(),0);
    const move=async minutes=>{
      const canvas=page.locator('#dial');
      await canvas.scrollIntoViewIfNeeded();
      const box=await canvas.boundingBox();
      const angle=minutes*Math.PI/30;
      await page.mouse.click(box.x+box.width/2+box.width*.38*Math.sin(angle),box.y+box.height/2-box.height*.38*Math.cos(angle));
    };
    await move(5); assert.equal(await page.locator('#time').textContent(),'05:00');
    await move(25); assert.equal(await page.locator('#time').textContent(),'25:00');
    await page.locator('#dial').press('Home');
    for (let i=0;i<5;i++) await page.locator('#dial').press('ArrowUp');
    assert.equal(await page.locator('#time').textContent(),'00:06');
    assert.ok(await page.locator('#toggle').isHidden());
    await page.locator('#quickFive').click();
    await page.locator('[data-action=openList][data-id=today]').click();
    await page.waitForTimeout(2250);
    await page.locator('#backToTimer').click();
    assert.match(await page.locator('#time').textContent(),/^00:0[234]$/);
    await page.locator('#toggle').click();
    const paused=await page.locator('#time').textContent();
    await page.waitForTimeout(1250);
    assert.equal(await page.locator('#time').textContent(),paused);
    await page.locator('#toggle').click();
    await page.waitForTimeout(1400);
    assert.notEqual(await page.locator('#time').textContent(),paused);
    await page.locator('#reset').click();
    assert.equal(await page.locator('#time').textContent(),'00:06');
    bringToFront();
    await page.locator('#pin').click();
    await page.waitForFunction(()=>document.querySelector('#pin').getAttribute('aria-pressed')==='true');
    assert.equal(topMost(),true);
    await page.locator('#pin').click();
    await page.waitForFunction(()=>document.querySelector('#pin').getAttribute('aria-pressed')==='false');
    assert.equal(topMost(),false);
    await page.getByRole('button',{name:'盤面の設定'}).click();
    await page.locator('[name=font]').selectOption('mono');
    await page.locator('[name=sector]').fill('#1b7664');
    await page.getByRole('button',{name:'保存',exact:true}).click();
    await page.locator('[data-action=sound]').click();
    await page.locator('#finish').selectOption('mute');
    await page.locator('#whiteOn').check();
    await page.locator('#brownOn').check();
    await page.locator('#whiteVol').fill('25');
    await page.locator('#brownVol').fill('68');
    await page.keyboard.press('Escape');
    await page.locator('[data-action=openList][data-id=todo]').click();
    await page.getByRole('button',{name:'タスクを追加'}).click();
    assert.equal(await page.locator('#editor input:visible').count(),1);
    const title=page.getByLabel('タスク名');
    assert.equal(await title.evaluate(input=>input===document.activeElement),true);
    assert.equal(await page.locator('[name=duePreset]').inputValue(),'none');
    await title.fill('クイック追加');
    await title.press('Enter');
    await page.getByText('クイック追加',{exact:true}).waitFor();
    await page.getByRole('button',{name:'タスクを追加'}).click();
    await title.fill('テスト作業');
    await page.locator('[name=duePreset]').selectOption('custom');
    await page.locator('[name=dueDate]').fill('2026-12-15');
    await page.getByText('詳細を追加',{exact:true}).click();
    await page.getByLabel('次の一手').fill('資料を開く');
    await page.getByRole('button',{name:'追加',exact:true}).click();
    const task=page.locator('.list-panel').filter({has:page.getByRole('heading',{name:'テスト作業'})});
    assert.match(await task.textContent(),/2026.*12.*15/);
    await task.getByRole('button',{name:'集中を開始'}).click();
    assert.match(await page.locator('.clock-panel #focusContent').textContent(),/資料を開く/);
    await page.locator('#reset').click();
    await page.locator('#durationPreset').selectOption({label:'5分'});
    await page.locator('#quickFive').click();
    assert.equal(await page.locator('#time').textContent(),'05:00');
    await page.locator('#reset').click();
    await page.locator('#durationPreset').selectOption({label:'35分'});
    assert.equal(await page.locator('#time').textContent(),'35:00');
    await page.locator('.quick-start #quickFive').click();
    assert.equal(await page.locator('#time').textContent(),'35:00');
    assert.equal(await page.locator('#clockTask').textContent(),'テスト作業');
    await page.reload();
    assert.equal(await page.locator('#time').getAttribute('data-font'),'mono');
    assert.equal(await page.locator('#finish').inputValue(),'mute');
    assert.equal(await page.locator('#whiteVol').inputValue(),'25');
    assert.equal(await page.locator('#brownVol').inputValue(),'68');
    await page.locator('.topbar [data-action=settings]').click();
    await page.locator('[name=theme]').selectOption('dark');
    await page.locator('#saveButton').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await page.reload();
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await measure(1360,900);
    await page.screenshot({path:'dist/windows-timer-dark.png'});
    for (const [locale,label] of [['en','Focus'],['zh-Hant','專注工作'],['zh-Hans','专注工作'],['ko','작업에 집중'],['es','Concentración'],['ja','作業に集中']]) {
      await page.locator('.topbar [data-action=settings]').click();
      await page.locator('[name=locale]').selectOption(locale);
      await page.locator('#saveButton').click();
      assert.equal(await page.locator('html').getAttribute('lang'),locale);
      assert.equal(await page.locator('#timerTitle').textContent(),label);
      if (locale==='es') {
        assert.equal((await measure(320,650)).overflow,false);
        await page.locator('[data-action=openList][data-id=todo]').click();
        await page.locator('#newButton').click();
        assert.equal(await page.locator('#dialog').evaluate(dialog=>dialog.scrollWidth>dialog.clientWidth),false);
        await page.locator('#editor [data-action=close]').click();
        await page.locator('#backToTimer').click();
        await measure(1360,900);
      }
    }
    await page.setViewportSize(nativeViewport);
    assert.deepEqual(errors,[]);
    console.log('Windows WebView2: dial, time selection, delay, pause/resume/reset, native pin, settings, noise controls and tasks passed.');
  } finally {
    await page.evaluate(()=>localStorage.clear());
    await page.reload();
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
