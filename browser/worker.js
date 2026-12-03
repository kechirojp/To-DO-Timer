const host = 'jp.todotimer.focus';
const api = chrome.declarativeNetRequest;
const watchId = 1;
let port;
let ruleTail = Promise.resolve();

function replaceWatch(state) {
  ruleTail=ruleTail.catch(()=>{}).then(async()=>{
    const domains=Array.isArray(state.hosts)?state.hosts:[];
    const active=domains.length && state.end>Date.now();
    if (active) await chrome.alarms.create('focus-end',{when:state.end});
    else await chrome.alarms.clear('focus-end');
    const addRules=active?[{
      id:watchId,
      priority:1,
      action:{type:'redirect',redirect:{regexSubstitution:chrome.runtime.getURL('hold.html')+'#\\0'}},
      condition:{regexFilter:'^https?://.*',requestDomains:domains,resourceTypes:['main_frame']}
    }]:[];
    await api.updateSessionRules({removeRuleIds:[watchId],addRules});
  });
  return ruleTail;
}
function connect() {
  if (port) return;
  const link=chrome.runtime.connectNative(host);
  port=link;
  link.onMessage.addListener(state=>void replaceWatch(state));
  link.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError;
    if (port===link) port=null;
    void replaceWatch({});
    void chrome.alarms.create('focus-connect',{delayInMinutes:0.5});
  });
  link.postMessage({watch:true});
}
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.onAlarm.addListener(alarm=>{
  if (alarm.name==='focus-end') void replaceWatch({});
  if (alarm.name==='focus-connect') connect();
});
const permit = id => id+100;
function removePermit(tab) {
  void api.updateSessionRules({removeRuleIds:[permit(tab)]});
}
chrome.webNavigation.onCommitted.addListener(details=>{
  if (details.frameId===0 && /^https?:/.test(details.url)) removePermit(details.tabId);
});
chrome.tabs.onRemoved.addListener(removePermit);
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if (message?.type!=='continue'||sender.url?.split('#')[0]!==chrome.runtime.getURL('hold.html')||sender.tab?.id==null) return;
  let url;
  try {url=new URL(message.url);} catch {return;}
  if (!['http:','https:'].includes(url.protocol)) return;
  const tab=sender.tab.id;
  void (async()=>{
    try {
      await api.updateSessionRules({removeRuleIds:[permit(tab)],addRules:[{
        id:permit(tab), priority:2, action:{type:'allow'},
        condition:{tabIds:[tab],requestDomains:[url.hostname],resourceTypes:['main_frame']}
      }]});
      await chrome.tabs.update(tab,{url:url.href});
      respond({ok:true});
    } catch {removePermit(tab);respond({ok:false});}
  })();
  return true;
});
connect();
