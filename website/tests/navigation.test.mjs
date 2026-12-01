import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { normalizeAddress, resolveRemoteUrl } from '../public/url.mjs';
import { appUrl, controllerPaths } from '../public/runtime.mjs';
import { RelayTransport } from '../public/relay-transport.mjs';
import { HttpCompatibleTransport } from '../public/http-compatible-transport.mjs';
import { createBrowserTabs } from '../public/browser-tabs.mjs';
import { tabDocument } from './fixtures/tab-dom.mjs';

const [appSource, coreSource] = await Promise.all([
  readFile(new URL('../public/app.js', import.meta.url), 'utf8'),
  readFile(new URL('../node_modules/@mercuryworkshop/scramjet/dist/scramjet.js', import.meta.url), 'utf8'),
]);

// Execute the actual application hooks with the pinned core's Tap implementation.
// Browser rendering and network I/O remain isolated deterministic fixtures.
async function workspaceFixture(t,options={}) {
  const {document:browserDocument,element,elements}=tabDocument();
  const timers = new Set();
  const windowListeners = new Map();
  const workerListeners = new Map();
  const replacements = [];
  const opened = [];
  const historyUpdates = [];
  const navigationRecords = [];
  const controllers = [];
  const transports = [];
  let transportFailure;
  const lookup=browserDocument.getElementById;
  browserDocument.getElementById=id=>lookup(id)||element(id);
  class ProbeSocket {
    constructor() {
      queueMicrotask(() => this.onmessage?.({ data: new Uint8Array([3]).buffer }));
    }
    close() {}
  }
  class Transport {
    constructor(options) { this.options = options; transports.push(this); }
    async init() { if (transportFailure) throw transportFailure; }
    async request() { return { status: 200 }; }
  }
  const context = vm.createContext({
    console, URL, URLSearchParams, Headers, Request, Response, Blob,
    EventTarget, Event, MessageEvent, TextEncoder, TextDecoder, ReadableStream,
    atob, btoa, performance, WebSocket: ProbeSocket,
    fetch: async () => { throw new Error('Unexpected network request in isolated test'); },
    Window: class {}, WorkerGlobalScope: class {},
    navigator: { userAgent: 'Isolated application test', serviceWorker: { addEventListener: (name, cb) => workerListeners.set(name, cb) } },
    document: browserDocument,
    location: { href: options.href || 'https://majorand.github.io/Canvas/workspace.html', replace: url => replacements.push(url) },
    history: { replaceState(_state,_title,url){historyUpdates.push(url);} },
    open:(...args)=>{opened.push(args);return null;},
    setTimeout(callback, delay) {
      const timer = setTimeout(callback, delay);
      timer.unref(); timers.add(timer); return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
    setInterval: () => 1, clearInterval() {},
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    normalizeAddress, resolveRemoteUrl, RelayTransport,HttpCompatibleTransport,createBrowserTabs,
    createHttp1Transport:async()=>{throw new Error('HTTP1 fallback must not start for an ordinary successful navigation');},
    appUrl: file => appUrl(file, 'https://majorand.github.io/Canvas/runtime.mjs?v=test-revision'),
    controllerPaths,
    prepareWorker: async () => ({ active: {} }),
    accountApi: async () => ({}),
    recordNavigation:url=>navigationRecords.push(url), startPresence() {},initWorkspaceWindows(){},
    authorizedRelayUrl: async () => 'wss://relay.example/api/wisp/?ticket=test&transport=/',
    clearMember() { throw new Error('Reconnect must not clear the member session'); },
    signOut() {},
    signInUrl: () => new URL('https://majorand.github.io/Canvas/access.html'),
    EpoxyTransport: { default: Transport },
  });
  context.self = context; context.window = context; context.top = context;
  vm.runInContext(coreSource, context, { filename: 'pinned-scramjet.js' });
  const { Tap } = context.$scramjet;
  class Controller {
    constructor(options) { this.transport = options.transport; this.replacements = [];this.frames=[];controllers.push(this); }
    async wait() {}
    createFrame(element) {
      this.frame = {
        element,
        hooks: { init: Tap.create(), fetch: Tap.create(), error: Tap.create() },
        go(url) { this.destination = url; },
        reload() { this.reloads = (this.reloads || 0) + 1; },
      };
      this.frames.push(this.frame);return this.frame;
    }
    setTransport(next) { this.transport = next; this.replacements.push(next); }
  }
  context.$scramjetController = { Controller };
  vm.runInContext(appSource.replace(/^import .*;\r?\n/gm, ''), context, { filename: 'workspace-app.js' });
  if(options.initialize!==false){
    await context.navigate('https://example.com/');
    assert.equal(controllers.length,1,'workspace initialization must succeed');
  }else for(let i=0;i<3;i++)await new Promise(resolve=>setImmediate(resolve));
  t.after(() => { for (const timer of timers) clearTimeout(timer); });
  return {
    context, elements, element, controllers, transports, Tap, workerListeners, replacements,opened,historyUpdates,navigationRecords,
    frame: controllers[0]?.frame,tabs:vm.runInContext('browserTabs',context),
    setTransportFailure(error) { transportFailure = error; },
  };
}

test('remote navigation resolves YouTube paths, queries, fragments, and URL objects', () => {
  const base = 'https://www.youtube.com/watch?v=original';
  for (const [input, expected] of [
    ['/results?search_query=space', 'https://www.youtube.com/results?search_query=space'],
    ['/watch?v=next&list=playlist', 'https://www.youtube.com/watch?v=next&list=playlist'],
    ['?v=replaced', 'https://www.youtube.com/watch?v=replaced'],
    ['#comments', 'https://www.youtube.com/watch?v=original#comments'],
    [new URL('https://example.com/path'), 'https://example.com/path'],
  ]) assert.equal(resolveRemoteUrl(input, base)?.href, expected);
  for (const input of ['javascript:alert(1)', 'data:text/html,test', 'file:///test', 'https://user:password@example.com/']) {
    assert.equal(resolveRemoteUrl(input, base), null);
  }
  assert.equal(resolveRemoteUrl('/relative'), null);
  assert.equal(resolveRemoteUrl('https://['), null);
});

test('ordinary website navigation hooks accept relative paths without throwing or corrupting the address', async t => {
  const fixture = await workspaceFixture(t);
  const { frame, Tap, element } = fixture;
  const remoteDocument = { addEventListener() {} };
  const client = { url: new URL('https://example.com/'), hooks: { lifecycle: Tap.create() } };
  await Tap.dispatch(frame.hooks.init.post, { isTopLevel: true, client, window: { document: remoteDocument } }, {});
  await Tap.dispatch(client.hooks.lifecycle.navigate, {}, { url: '/results?search_query=space&themeRefresh=1' });
  assert.equal(element('address').value, 'https://example.com/results?search_query=space&themeRefresh=1');
  assert.equal(element('open-original').href, element('address').value);
  assert.equal(element('page-state').textContent, 'example.com');
  client.url = new URL(element('address').value);
  await Tap.dispatch(client.hooks.lifecycle.navigate, {}, { url: '/watch?v=next' });
  assert.equal(element('address').value, 'https://example.com/watch?v=next');
});

test('escaped document links reopen the Pages workspace after the upstream cache hook', async t => {
  const { frame, Tap, context } = await workspaceFixture(t);
  const remote = new URL('https://example.com/watch?v=next&list=one');
  Tap.tap(frame.hooks.fetch.intercept, (_context, props) => {
    props.response = { status: 200, body: 'cached document' };
  }, new context.$scramjet.Plugin('scramjet-http-cache'));
  const props = {};
  await Tap.dispatch(frame.hooks.fetch.intercept, { parsed: { destination: 'document', url: remote } }, props);
  assert.equal(props.response.status, 302);
  const target = new URL(props.response.headers.get('location'));
  assert.equal(target.pathname, '/Canvas/workspace.html');
  assert.equal(target.searchParams.get('goto'), remote.href);
  assert.equal(target.searchParams.get('v'), 'test-revision');
  for (const destination of ['iframe', 'script', 'video']) {
    const untouched = {};
    // Remove the fixture cache callback; it should only influence the document assertion above.
    const isolated = await workspaceFixture(t);
    await isolated.Tap.dispatch(isolated.frame.hooks.fetch.intercept, { parsed: { destination, url: remote } }, untouched);
    assert.equal(untouched.response, undefined);
  }
});

test('denied media requests show guidance while preserving the HTTP response and stream', async t => {
  const { frame, Tap, element } = await workspaceFixture(t);
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.close(); } });
  const response = { status: 429, body, rawHeaders: [['Retry-After', '60']] };
  const props = { response };
  await Tap.dispatch(frame.hooks.fetch.preresponse, { parsed: { destination: '', url: new URL('https://r1.googlevideo.com/videoplayback') } }, props);
  assert.equal(props.response, response);
  assert.equal(body.locked, false);
  assert.match(element('notice').textContent,/A media request was rate limited.*video or audio may be unavailable/);
  assert.equal(element('notice').hidden, false);
  element('notice').textContent = '';
  await Tap.dispatch(frame.hooks.fetch.preresponse, { parsed: { destination: 'image', url: new URL('https://example.com/missing.png') } }, { response: { status: 403 } });
  assert.equal(element('notice').textContent, '', 'unrelated image failures should not become a page access warning');
  await Tap.dispatch(frame.hooks.fetch.preresponse, { parsed: { destination: 'iframe', isIframe: true, url: new URL('https://ads.example/') } }, { response: { status: 403 } });
  assert.equal(element('notice').textContent, '', 'a blocked advertisement should not become a page access warning');
  await Tap.dispatch(frame.hooks.fetch.preresponse, { parsed: { destination: 'iframe', url: new URL('https://example.com/') } }, { response: { status: 403 } });
  assert.match(element('notice').textContent, /denied access.*Open original/);
});

test('Reconnect replaces the transport and preserves the controller and member session', async t => {
  const { controllers, transports, element, frame } = await workspaceFixture(t);
  const previous = controllers[0].transport;
  await element('reconnect').listeners.get('click')();
  assert.equal(controllers.length, 1);
  assert.equal(transports.length, 2);
  assert.notEqual(controllers[0].transport, previous);
  assert.equal(controllers[0].replacements.length, 1);
  assert.equal(frame.reloads, 1);
  assert.equal(element('reconnect').disabled, false);
});

test('a failed Reconnect preserves the working transport and re-enables retry', async t => {
  const { controllers, element, frame, setTransportFailure } = await workspaceFixture(t);
  const previous = controllers[0].transport;
  setTransportFailure(new Error('Connection unavailable'));
  await element('reconnect').listeners.get('click')();
  assert.equal(controllers[0].transport, previous);
  assert.equal(controllers[0].replacements.length, 0);
  assert.equal(frame.reloads, undefined);
  assert.equal(element('reconnect').disabled, false);
  assert.match(element('notice').textContent, /Connection unavailable/);
  assert.equal(element('connection').textContent, 'Relay unavailable');
});

test('an activated worker update reloads the shell once with the website address preserved', async t => {
  const { workerListeners, replacements } = await workspaceFixture(t);
  workerListeners.get('controllerchange')(); workerListeners.get('controllerchange')();
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].pathname, '/Canvas/workspace.html');
  assert.equal(replacements[0].searchParams.get('goto'), 'https://example.com/');
  assert.equal(replacements[0].searchParams.get('v'), 'test-revision');
});

test('website tabs retain independent frames and ignore background navigation in the active address bar',async t=>{
  const {tabs,context,controllers,Tap,element}=await workspaceFixture(t);
  const first=tabs.active,firstFrame=first.frame;
  const second=tabs.add();await context.navigate('https://example.com/',second);
  const secondFrame=second.frame;
  assert.notEqual(firstFrame,secondFrame);assert.equal(controllers.length,1);assert.equal(controllers[0].frames.length,2);
  const client={url:new URL('https://www.wikipedia.org/'),hooks:{lifecycle:Tap.create()}};
  const remoteDocument={title:'Background video',addEventListener(){}};
  await Tap.dispatch(firstFrame.hooks.init.post,{isTopLevel:true,client,window:{document:remoteDocument}},{});
  await Tap.dispatch(client.hooks.lifecycle.navigate,{}, {url:'/watch?v=next'});
  assert.equal(element('address').value,'https://example.com/');assert.equal(tabs.active,second);
  assert.equal(first.url,'https://www.wikipedia.org/watch?v=next');assert.equal(first.title,'Background video');
  tabs.select(first.id);assert.equal(element('address').value,first.url);assert.equal(first.frame,firstFrame);
  tabs.select(second.id);assert.equal(element('address').value,'https://example.com/');assert.equal(second.frame,secondFrame);
  await Tap.dispatch(firstFrame.hooks.fetch.preresponse,{parsed:{destination:'document',url:new URL('https://example.com/')}},{response:{status:403}});
  assert.equal(element('notice').hidden,true);tabs.select(first.id);assert.match(element('notice').textContent,/denied access/);
});

test('closing tabs disposes their frames, preserves the remaining page, and leaves a usable new tab',async t=>{
  const {tabs,context,controllers,element}=await workspaceFixture(t);
  const first=tabs.active,firstFrame=first.frame;
  const second=tabs.add();await context.navigate('https://example.com/',second);
  tabs.close(first.id);assert.equal(tabs.active,second);assert.equal(controllers[0].frames.length,1);assert.ok(!controllers[0].frames.includes(firstFrame));assert.equal(first.element.src,'about:blank');assert.equal(first.element.removed,true);
  tabs.close(second.id);assert.equal(tabs.all.length,1);assert.equal(tabs.active.url,'');assert.equal(element('workspace').hidden,true);assert.equal(controllers[0].frames.length,0);
  await context.navigate('https://www.wikipedia.org/');assert.equal(controllers.length,1);assert.equal(controllers[0].frames.length,1);assert.equal(element('address').value,'https://www.wikipedia.org/');
});

test('closing a tab during pending navigation never creates a detached proxy frame',async t=>{
  const {tabs,context,controllers}=await workspaceFixture(t);
  const tab=tabs.add();const pending=context.navigate('https://example.com/',tab);tabs.close(tab.id);await pending;
  assert.equal(controllers[0].frames.length,1);assert.equal(tab.frame,null);assert.equal(tabs.all.length,1);
});

test('relay reconnect from a new tab preserves the shared controller and loaded background tabs',async t=>{
  const {tabs,context,controllers,element}=await workspaceFixture(t);
  const first=tabs.active,originalFrame=first.frame;
  tabs.add();await element('reconnect').listeners.get('click')();
  await context.navigate('https://example.com/');
  assert.equal(controllers.length,1);assert.equal(first.frame,originalFrame);assert.equal(originalFrame.reloads,undefined);assert.equal(controllers[0].frames.length,2);
});


test('YouTube watch, shorts, searches, and short links use ordinary proxy navigation without rewriting destinations',async t=>{
  const f=await workspaceFixture(t),first=f.tabs.active,firstFrame=first.frame;
  const other=f.tabs.add();await f.context.navigate('https://www.wikipedia.org/',other);const otherFrame=other.frame;f.tabs.select(first.id);
  const destinations=[
    ['www.youtube.com/watch?v=M7lc1UVf-VE&t=45#comments','https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45#comments'],
    ['https://youtube.com/shorts/M7lc1UVf-VE?feature=share#details','https://youtube.com/shorts/M7lc1UVf-VE?feature=share#details'],
    ['youtu.be/M7lc1UVf-VE?t=45&list=one#comments','https://youtu.be/M7lc1UVf-VE?t=45&list=one#comments'],
    ['https://www.youtube.com/results?search_query=space+science','https://www.youtube.com/results?search_query=space+science'],
    ['http://music.youtube.com/watch?v=M7lc1UVf-VE&list=one','http://music.youtube.com/watch?v=M7lc1UVf-VE&list=one'],
  ];
  for(const [input,url] of destinations){
    assert.equal(normalizeAddress(input),url);await f.context.navigate(input);
    assert.equal(first.frame,firstFrame);assert.equal(firstFrame.destination,url);assert.equal(first.url,url);assert.equal(f.element('address').value,url);assert.equal(f.element('open-original').href,url);assert.equal(f.element('workspace').hidden,false);assert.equal(f.element('go').disabled,false);assert.equal(first.warning,'');
    assert.equal(f.navigationRecords.at(-1),url);assert.equal(f.opened.length,0);assert.equal(f.controllers.length,1);assert.equal(f.controllers[0].frames.length,2);assert.equal(f.tabs.active,first);assert.equal(other.frame,otherFrame);assert.equal(other.url,'https://www.wikipedia.org/');
  }
  f.element('address').value='https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90#comments';let prevented=false;
  f.element('address-form').listeners.get('submit')({isTrusted:true,preventDefault(){prevented=true;}});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(prevented,true);assert.equal(firstFrame.destination,f.element('address').value);assert.equal(first.url,'https://www.youtube.com/watch?v=M7lc1UVf-VE&t=90#comments');assert.equal(f.opened.length,0);assert.equal(first.frame,firstFrame);
});

test('YouTube links follow normal page lifecycle and generic escaped-link routing',async t=>{
  const f=await workspaceFixture(t),tab=f.tabs.active,frame=tab.frame,listeners=new Map();
  const client={url:new URL('https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45#comments'),hooks:{lifecycle:f.Tap.create()}};
  const remoteDocument={title:'YouTube',addEventListener:(name,listener)=>listeners.set(name,listener),removeEventListener:(name,listener)=>{if(listeners.get(name)===listener)listeners.delete(name);}};
  await f.Tap.dispatch(frame.hooks.init.post,{isTopLevel:true,client,window:{document:remoteDocument}},{});
  assert.equal(tab.url,client.url.href);assert.equal(tab.frame,frame);assert.equal(f.element('page-state').textContent,'www.youtube.com');assert.equal(f.element('address').value,client.url.href);
  let prevented=false,stopped=false;listeners.get('click')?.({isTrusted:true,button:0,target:{closest:()=>({href:'/shorts/M7lc1UVf-VE?feature=share#details'})},preventDefault(){prevented=true;},stopImmediatePropagation(){stopped=true;}});
  assert.equal(prevented,false);assert.equal(stopped,false);
  await f.Tap.dispatch(client.hooks.lifecycle.navigate,{}, {url:'/shorts/M7lc1UVf-VE?feature=share#details'});
  assert.equal(tab.url,'https://www.youtube.com/shorts/M7lc1UVf-VE?feature=share#details');assert.equal(f.element('address').value,tab.url);assert.equal(f.element('open-original').href,tab.url);
  client.url=new URL(tab.url);await f.Tap.dispatch(client.hooks.lifecycle.navigate,{}, {url:'?feature=next#comments'});
  assert.equal(tab.url,'https://www.youtube.com/shorts/M7lc1UVf-VE?feature=next#comments');assert.equal(f.opened.length,0);
  const remote=new URL('https://youtu.be/M7lc1UVf-VE?t=90#comments'),documentProps={};
  await f.Tap.dispatch(frame.hooks.fetch.intercept,{parsed:{destination:'document',url:remote}},documentProps);
  assert.equal(documentProps.response.status,302);const target=new URL(documentProps.response.headers.get('location'));assert.equal(target.pathname,'/Canvas/workspace.html');assert.equal(target.searchParams.get('goto'),remote.href);assert.equal(target.searchParams.get('v'),'test-revision');
  for(const parsed of [{destination:'iframe',isIframe:false},{destination:'iframe',isIframe:true},{destination:'script',isIframe:false},{destination:'video',isIframe:false}]){
    const props={};await f.Tap.dispatch(frame.hooks.fetch.intercept,{parsed:{...parsed,url:new URL('https://www.youtube.com/embed/M7lc1UVf-VE')}},props);assert.equal(props.response,undefined);
  }
  assert.equal(f.opened.length,0);assert.equal(tab.frame,frame);assert.equal(f.controllers[0].frames.length,1);
});

test('an initial YouTube workspace URL loads its normal proxy frame and preserves query and fragment',async t=>{
  const url='https://youtu.be/M7lc1UVf-VE?t=45&list=one#comments';
  const f=await workspaceFixture(t,{href:'https://majorand.github.io/Canvas/workspace.html?goto='+encodeURIComponent(url),initialize:false});
  assert.equal(f.controllers.length,1);assert.equal(f.controllers[0].frames.length,1);assert.equal(f.tabs.active.frame,f.frame);assert.equal(f.frame.destination,url);assert.equal(f.tabs.active.url,url);assert.equal(f.element('address').value,url);assert.equal(f.element('open-original').href,url);assert.equal(f.element('workspace').hidden,false);assert.equal(f.element('go').disabled,false);assert.equal(f.opened.length,0);assert.equal(f.element('notice').hidden,true);
});

test('background YouTube navigation updates only its existing tab and frame',async t=>{
  const f=await workspaceFixture(t),first=f.tabs.active,firstFrame=first.frame;
  const other=f.tabs.add();await f.context.navigate('https://www.wikipedia.org/',other);const otherFrame=other.frame;
  const client={url:new URL('https://www.youtube.com/watch?v=M7lc1UVf-VE'),hooks:{lifecycle:f.Tap.create()}};
  await f.Tap.dispatch(firstFrame.hooks.init.post,{isTopLevel:true,client,window:{document:{title:'Video title',addEventListener(){}}}},{});
  await f.Tap.dispatch(client.hooks.lifecycle.navigate,{}, {url:'/watch?v=M7lc1UVf-VE&t=45#comments'});
  assert.equal(first.url,'https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45#comments');assert.equal(first.frame,firstFrame);assert.equal(first.title,'Video title');assert.equal(first.warning,'');assert.equal(f.tabs.active,other);assert.equal(other.frame,otherFrame);assert.equal(f.element('address').value,'https://www.wikipedia.org/');assert.equal(f.opened.length,0);
  f.tabs.select(first.id);assert.equal(f.element('address').value,first.url);assert.equal(f.element('open-original').href,first.url);assert.equal(first.frame,firstFrame);assert.equal(f.controllers[0].frames.length,2);
});
