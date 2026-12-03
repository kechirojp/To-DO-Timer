const back=document.getElementById('back');
const open=document.getElementById('open');
let destination;
try {
  const url=new URL(location.hash.slice(1));
  if (url.protocol==='https:'||url.protocol==='http:') destination=url;
} catch {}
document.getElementById('site').textContent=destination?.hostname??'';
if (destination) {
  const end=Date.now()+5000;
  const clock=setInterval(()=>{
    const remaining=Math.ceil((end-Date.now())/1000);
    if (remaining>0) return open.textContent='開く（'+remaining+'秒）';
    open.disabled=false;
    open.textContent='開く';
    clearInterval(clock);
  },200);
}
open.addEventListener('click',async()=>{
  if (open.disabled || !destination) return;
  open.disabled=true;
  const response=await chrome.runtime.sendMessage({type:'continue',url:destination.href}).catch(()=>null);
  if (!response?.ok) {
    document.getElementById('error').hidden=false;
    open.disabled=false;
  }
});
back.addEventListener('click',async()=>{
  const tab=await chrome.tabs.getCurrent();
  try {await chrome.tabs.goBack(tab.id);}
  catch {await chrome.tabs.update(tab.id,{url:'about:blank'});}
});
