const protocolFailure=/\bHttp2\b[\s\S]*\bReset\(StreamId\([1-9]\d*\), PROTOCOL_ERROR, Library\)/;
const closedError=()=>new Error('The workspace connection is closed.');
function isProtocolFailure(error) {
  // A returned HTTP response (including a denial) is never a protocol trigger.
  if([error?.status,error?.statusCode].some(status=>Number.isInteger(status)&&status>=100&&status<=599))return false;
  return protocolFailure.test(typeof error?.message==='string'?error.message:String(error));
}

// Keep origin-specific HTTP/2 compatibility separate from relay reconnection.
// Only a rejected, bodyless read can be retried; response streams and submitted
// requests are never replayed. The normal client's WebSockets remain untouched.
export class HttpCompatibleTransport {
  constructor(primary,createHttp1) {
    this.primary=primary;
    this.createHttp1=createHttp1;
    this.http1=null;
    this.pending=null;
    this.origins=new Set();
    this.closed=false;
    this.stopped=new AbortController();
    this.disposed=new WeakSet();
  }
  get ready(){return !this.closed&&this.primary.ready;}
  meta(...args){return this.primary.meta?.(...args);}
  connect(...args){
    this.assertOpen();
    return this.primary.connect(...args);
  }
  assertOpen(signal) {
    if(this.closed)throw closedError();
    if(signal?.aborted)throw signal.reason;
  }
  combinedSignal(signal) {
    return signal?AbortSignal.any([signal,this.stopped.signal]):this.stopped.signal;
  }
  async wait(operation,signal,discardResponse=false) {
    this.assertOpen(signal);
    let onAbort;
    const aborted=new Promise((_resolve,reject)=>{
      onAbort=()=>reject(signal.reason);
      signal.addEventListener('abort',onAbort,{once:true});
      if(signal.aborted)onAbort();
    });
    // Some WASM clients ignore cancellation. Release a late response body rather
    // than leaving a hidden stream downloading after the caller has stopped.
    if(discardResponse)operation.then(response=>{
      if(signal.aborted)try{response?.body?.cancel?.()?.catch?.(()=>{});}catch{}
    },()=>{});
    try{return await Promise.race([operation,aborted]);}
    finally{signal.removeEventListener('abort',onAbort);}
  }
  async fallback(signal) {
    this.assertOpen(signal);
    if(this.http1)return this.http1;
    if(!this.pending){
      const pending=Promise.resolve().then(()=>{
        this.assertOpen();
        return this.createHttp1();
      }).then(client=>{
        if(this.closed){this.dispose(client);throw closedError();}
        this.http1=client;
        return client;
      }).finally(()=>{if(this.pending===pending)this.pending=null;});
      this.pending=pending;
    }
    return this.wait(this.pending,signal);
  }
  send(client,remote,method,body,headers,signal) {
    this.assertOpen(signal);
    const operation=Promise.resolve().then(()=>{
      this.assertOpen(signal);
      return client.request(remote,method,body,headers,signal);
    });
    return this.wait(operation,signal,true);
  }
  async request(remote,method,body,headers,signal) {
    this.assertOpen(signal);
    const combined=this.combinedSignal(signal);
    const origin=typeof remote==='string'?new URL(remote).origin:remote.origin;
    if(origin&&this.origins.has(origin)){
      const client=await this.fallback(combined);
      return this.send(client,remote,method,body,headers,combined);
    }
    try{
      return await this.send(this.primary,remote,method,body,headers,combined);
    }catch(error){
      this.assertOpen(combined);
      if(!origin||body!=null||!['GET','HEAD'].includes(String(method).toUpperCase())||!isProtocolFailure(error))throw error;
      const client=await this.fallback(combined);
      const response=await this.send(client,remote,method,body,headers,combined);
      this.assertOpen(combined);
      // Receiving HTTP headers confirms the protocol works, even for denials.
      this.origins.add(origin);
      if(this.origins.size>64)this.origins.delete(this.origins.values().next().value);
      return response;
    }
  }
  dispose(client) {
    if(!client||(typeof client!=='object'&&typeof client!=='function')||this.disposed.has(client))return;
    this.disposed.add(client);
    try{
      if(typeof client.close==='function')client.close();
      else if(typeof client.client?.free==='function')client.client.free();
      else client.session?.close?.();
    }catch{}
  }
  close() {
    if(this.closed)return;
    this.closed=true;
    this.stopped.abort(closedError());
    this.origins.clear();
    this.dispose(this.primary);
    this.dispose(this.http1);
  }
}
