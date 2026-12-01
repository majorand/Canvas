import test from 'node:test';
import assert from 'node:assert/strict';
import {HttpCompatibleTransport} from '../public/http-compatible-transport.mjs';

const reset=()=>new Error('hyper::Error(Http2, Error { kind: Reset(StreamId(3), PROTOCOL_ERROR, Library) })');
const tick=async()=>{for(let i=0;i<3;i++)await new Promise(resolve=>setImmediate(resolve));};
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const response={status:200,body:null};
function transport(send=async()=>response) {
  const calls=[],connections=[],metadata={kind:'primary'},socket={kind:'existing websocket'};let closed=0;
  return {calls,connections,metadata,socket,get closed(){return closed;},ready:true,
    async request(...args){calls.push(args);return send(...args);},
    connect(...args){connections.push(args);return socket;},meta(){return metadata;},close(){closed++;}};
}
function fixture({primarySend=async()=>{throw reset();},http1Send=async()=>response,create}={}) {
  const primary=transport(primarySend),http1=transport(http1Send);let created=0;
  const compatible=new HttpCompatibleTransport(primary,async()=>{created++;return create?create(http1):http1;});
  return {primary,http1,compatible,get created(){return created;}};
}
const request=(client,url='https://www.youtube.com/watch?v=M7lc1UVf-VE',method='GET',body=null,headers=[],signal)=>client.request(new URL(url),method,body,headers,signal);
async function promptly(promise) {
  let timer;try{return await Promise.race([promise,new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('Cancellation did not settle promptly')),1000);})]);}finally{clearTimeout(timer);}
}

test('only a thrown HTTP2 protocol reset retries a bodyless read once using HTTP1',async()=>{
  for(const method of ['GET','HEAD','get']){
    const f=fixture(),remote=new URL('https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45#comments'),headers=[['Range','bytes=0-1023']],abort=new AbortController();
    assert.equal(await f.compatible.request(remote,method,null,headers,abort.signal),response);
    assert.equal(f.primary.calls.length,1);assert.equal(f.http1.calls.length,1);assert.equal(f.created,1);
    assert.equal(f.http1.calls[0][0],remote);assert.equal(f.http1.calls[0][1],method);assert.equal(f.http1.calls[0][2],null);assert.equal(f.http1.calls[0][3],headers);assert.equal(f.http1.calls[0][4],f.primary.calls[0][4]);const reason=new DOMException('Caller stopped','AbortError');abort.abort(reason);assert.equal(f.http1.calls[0][4].aborted,true);assert.equal(f.http1.calls[0][4].reason,reason);
    assert.equal(f.primary.closed,0,'protocol fallback must retain the primary client and its existing connections');f.compatible.close();assert.equal(f.primary.closed,1);assert.equal(f.http1.closed,1);
  }
});

test('HTTP denials and already streaming responses never trigger protocol fallback or consume bodies',async()=>{
  for(const status of [200,403,429]){
    const body=new ReadableStream({start(controller){controller.enqueue(new Uint8Array([1,2]));controller.close();}}),original={status,body};
    const f=fixture({primarySend:async()=>original});assert.equal(await request(f.compatible),original);assert.equal(body.locked,false);assert.equal(f.created,0);assert.equal(f.primary.calls.length,1);f.compatible.close();
  }
  const streamingError=reset(),body=new ReadableStream({start(controller){controller.error(streamingError);}}),original={status:200,body};
  const f=fixture({primarySend:async()=>original});assert.equal(await request(f.compatible),original);assert.equal(f.created,0);assert.equal(body.locked,false);await assert.rejects(body.getReader().read(),error=>error===streamingError);assert.equal(f.created,0);assert.equal(f.primary.calls.length,1);f.compatible.close();
});

test('forms, body-bearing reads, aborts, TLS errors, timeouts and incomplete protocol errors are not replayed',async()=>{
  for(const [method,body] of [['POST','important form'],['PUT','update'],['DELETE',null],['PATCH',null],['GET','read with body'],['HEAD',new Uint8Array([1])]]){
    const error=reset(),f=fixture({primarySend:async()=>{throw error;}});await assert.rejects(request(f.compatible,undefined,method,body),value=>value===error);assert.equal(f.primary.calls.length,1);assert.equal(f.created,0);f.compatible.close();
  }
  for(const error of [new DOMException('User stopped loading','AbortError'),new DOMException('The response timed out','TimeoutError'),new Error('TLS certificate validation failed'),new Error('Socket closed'),new Error('Http2 PROTOCOL_ERROR Library'),new Error('Http2 Reset INTERNAL_ERROR Library'),new Error('Http2 Reset PROTOCOL_ERROR'),new Error('Library PROTOCOL_ERROR Reset Http2'),new Error('http2 reset protocol_error library'),new Error('Http20 Reset(StreamId(3), PROTOCOL_ERROR, Library)'),new Error('Http2 Reset(StreamId(0), PROTOCOL_ERROR, Library)'),new Error('Http2 Reset(StreamId(3), Library, PROTOCOL_ERROR)'),Object.assign(reset(),{status:403}),Object.assign(reset(),{statusCode:429})]){
    const f=fixture({primarySend:async()=>{throw error;}});await assert.rejects(request(f.compatible),value=>value===error);assert.equal(f.created,0);assert.equal(f.primary.calls.length,1);f.compatible.close();
  }
  const abort=new AbortController(),reason=new DOMException('User stopped loading','AbortError');abort.abort(reason);const f=fixture();await assert.rejects(request(f.compatible,undefined,'GET',null,[],abort.signal),value=>value===reason);assert.equal(f.primary.calls.length,0);assert.equal(f.created,0);f.compatible.close();
});

test('parallel protocol failures share a lazy HTTP1 client without replacing primary metadata or WebSockets',async()=>{
  const pending=deferred(),f=fixture({create:()=>pending.promise}),signals=[new AbortController(),new AbortController()];
  assert.equal(await f.compatible.meta(),f.primary.metadata);assert.equal(f.compatible.ready,true);assert.equal(f.compatible.connect('wss://www.youtube.com/socket',['one']),f.primary.socket);
  assert.equal(f.created,0);const first=request(f.compatible,'https://one.example/a','GET',null,[],signals[0].signal),second=request(f.compatible,'https://two.example/b','HEAD',null,[],signals[1].signal);await tick();assert.equal(f.created,1);assert.equal(f.http1.calls.length,0);pending.resolve(f.http1);
  assert.deepEqual(await Promise.all([first,second]),[response,response]);assert.equal(f.created,1);assert.equal(f.primary.calls.length,2);assert.equal(f.http1.calls.length,2);assert.equal(f.primary.closed,0);
  assert.equal(f.compatible.connect('wss://one.example/socket'),f.primary.socket);assert.equal(f.primary.connections.length,2);f.compatible.close();f.compatible.close();assert.equal(f.primary.closed,1);assert.equal(f.http1.closed,1);
});

test('successful HTTP1 origins retain ordinary one-send methods and remain scoped by origin',async()=>{
  const f=fixture();await request(f.compatible,'https://one.example/first');const primaryCount=f.primary.calls.length,http1Count=f.http1.calls.length;
  const headers=[['Content-Type','application/x-www-form-urlencoded']];assert.equal(await request(f.compatible,'https://one.example/form','POST','message=once',headers),response);assert.equal(f.primary.calls.length,primaryCount);assert.equal(f.http1.calls.length,http1Count+1);assert.equal(f.http1.calls.at(-1)[2],'message=once');assert.equal(f.http1.calls.at(-1)[3],headers);
  await request(f.compatible,'https://one.example:8443/other');await request(f.compatible,'http://one.example/other');assert.equal(f.primary.calls.length,primaryCount+2);assert.equal(f.created,1);f.compatible.close();
});

test('failed HTTP1 reads do not remember an origin or trigger a second fallback replay',async()=>{
  const failure=new Error('HTTP1 connection failed'),f=fixture({http1Send:async()=>{throw failure;}});await assert.rejects(request(f.compatible,'https://one.example/first'),value=>value===failure);assert.equal(f.primary.calls.length,1);assert.equal(f.http1.calls.length,1);
  await assert.rejects(request(f.compatible,'https://one.example/form','POST','message=once'),/PROTOCOL_ERROR/);assert.equal(f.primary.calls.length,2);assert.equal(f.http1.calls.length,1);assert.equal(f.created,1);f.compatible.close();
});

test('origin preferences remain bounded to 64 entries with FIFO eviction',async()=>{
  const f=fixture();for(let i=0;i<65;i++)await request(f.compatible,'https://origin'+i+'.example/read');assert.equal(f.primary.calls.length,65);assert.equal(f.created,1);
  await request(f.compatible,'https://origin1.example/form','POST','once');assert.equal(f.primary.calls.length,65);
  await request(f.compatible,'https://origin0.example/read-again');assert.equal(f.primary.calls.length,66,'the oldest origin must return through the primary path after eviction');
  await assert.rejects(request(f.compatible,'https://origin1.example/form','POST','once'),/PROTOCOL_ERROR/);assert.equal(f.primary.calls.length,67,'re-inserting the old origin must evict the next oldest one');f.compatible.close();
});

test('caller cancellation during lazy initialization settles promptly without sending a fallback request',async()=>{
  const pending=deferred(),f=fixture({create:()=>pending.promise}),abort=new AbortController(),reason=new DOMException('User stopped waiting','AbortError');
  const waiting=request(f.compatible,undefined,'GET',null,[],abort.signal);await tick();assert.equal(f.created,1);abort.abort(reason);await promptly(assert.rejects(waiting,error=>error===reason));assert.equal(f.http1.calls.length,0);
  pending.resolve(f.http1);await tick();assert.equal(f.http1.calls.length,0);assert.equal(f.primary.closed,0);f.compatible.close();assert.equal(f.http1.closed,1);
});

test('closing during lazy initialization rejects promptly and disposes the late client exactly once',async()=>{
  const pending=deferred(),f=fixture({create:()=>pending.promise}),waiting=request(f.compatible);await tick();assert.equal(f.created,1);f.compatible.close();await promptly(assert.rejects(waiting,/closed/i));assert.equal(f.primary.closed,1);assert.equal(f.http1.calls.length,0);
  pending.resolve(f.http1);await tick();assert.equal(f.http1.closed,1);assert.equal(f.http1.calls.length,0);f.compatible.close();assert.equal(f.http1.closed,1);await assert.rejects(request(f.compatible),/closed/i);
});


test('a failed mutation on a remembered HTTP1 origin is sent once and never replayed on either client',async()=>{
  const failure=new Error('Form connection failed'),f=fixture({http1Send:async(_remote,method)=>{if(method==='POST')throw failure;return response;}});
  await request(f.compatible,'https://one.example/read');await assert.rejects(request(f.compatible,'https://one.example/form','POST','message=once'),error=>error===failure);
  assert.equal(f.primary.calls.length,1);assert.equal(f.http1.calls.length,2);assert.equal(f.created,1);f.compatible.close();
});


test('late fallback response bodies are cancelled after caller abort or closing the wrapper',async()=>{
  for(const closing of [false,true]){
    const pending=deferred(),f=fixture({http1Send:()=>pending.promise}),abort=new AbortController(),reason=new DOMException('Caller stopped','AbortError');let cancelled=0;
    const waiting=request(f.compatible,undefined,'GET',null,[],abort.signal);await tick();assert.equal(f.http1.calls.length,1);
    closing?f.compatible.close():abort.abort(reason);await promptly(assert.rejects(waiting,closing?/closed/i:error=>error===reason));
    pending.resolve({status:200,body:{cancel(){cancelled++;return Promise.resolve();}}});await tick();assert.equal(cancelled,1);assert.equal(f.primary.calls.length,1);assert.equal(f.http1.calls.length,1);f.compatible.close();assert.equal(f.primary.closed,1);assert.equal(f.http1.closed,1);
  }
});
