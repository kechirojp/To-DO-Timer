const waiting=new Map();
let sequence=0;
function complete(reply) {
  const call=waiting.get(reply.id);
  if (!call) return;
  waiting.delete(reply.id);
  clearTimeout(call.timeout);
  if (reply.error) {
    const error=new Error(reply.error);
    error.status=reply.status??0;
    call.reject(error);
  } else call.resolve(reply.result);
}
window.todoNativeReply=complete;
window.chrome?.webview?.addEventListener('message',event=>complete(event.data));

export function native(name,value) {
  const windows=window.chrome?.webview;
  const android=window.TodoAndroid;
  if (!windows&&!android) {
    if (name==='status') return Promise.resolve({platform:'preview'});
    if (['timer','localPlan','focus','notify'].includes(name)) return Promise.resolve();
    return Promise.reject(new Error('この操作は端末のアプリで使用できます。'));
  }
  return new Promise((resolve,reject)=>{
    const id=++sequence;
    const timeout=setTimeout(()=>{waiting.delete(id);reject(new Error('端末から応答がありません。'));},90000);
    waiting.set(id,{resolve,reject,timeout});
    const message={id,name,value};
    if (windows) windows.postMessage(message);
    else android.send(JSON.stringify(message));
  });
}
export const api=(route,body)=>native('api',{route,body});
