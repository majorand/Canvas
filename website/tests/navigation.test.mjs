import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { normalizeAddress, resolveRemoteUrl } from '../public/url.mjs';
import { appUrl, controllerPaths } from '../public/runtime.mjs';
import { RelayTransport } from '../public/relay-transport.mjs';
import { createBrowserTabs } from '../public/browser-tabs.mjs';
import { tabDocument } from './fixtures/tab-dom.mjs';
import { youtubeDestination } from '../public/youtube-url.mjs';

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
    open:(...args)=>{opened.push(args);if(options.openError)throw options.openError;return null;},
    setTimeout(callback, delay) {
      const timer = setTimeout(callback, delay);
      timer.unref(); timers.add(timer); return timer;
    },
    clearTimeout(timer) { clearTimeout(timer); timers.delete(timer); },
    setInterval: () => 1, clearInterval() {},
    addEventListener: (name, callback) => windowListeners.set(name, callback),
    normalizeAddress, resolveRemoteUrl, RelayTransport,createBrowserTabs,youtubeDestination,
    appUrl: file => appUrl(file, 'https://majorand.github.io/Canvas/runtime.mjs?v=test-revision'),
    controllerPaths,
    prepareWorker: async () => ({ active: {} }),
    accountApi: async () => ({}),
    recordNavigation() {}, startPresence() {},initWorkspaceWindows(){},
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
    context, elements, element, controllers, transports, Tap, workerListeners, replacements,opened,historyUpdates,hasTimer:timer=>timers.has(timer),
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
  assert.match(element('notice').textContent, /limiting requests.*Wait before retrying/);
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


const directLink=fixture=>fixture.element('notice').children.find(node=>node.id==='youtube-direct-link');

test('explicit address submission opens official YouTube separately and preserves all workspace tabs',async t=>{
  const f=await workspaceFixture(t),first=f.tabs.active,firstFrame=first.frame;
  const other=f.tabs.add();await f.context.navigate('https://www.wikipedia.org/',other);f.tabs.select(first.id);
  const previous=firstFrame.destination,timer=first.timer,historyCount=f.historyUpdates.length;f.element('address').value='https://youtu.be/M7lc1UVf-VE?t=45';
  let prevented=false;f.element('address-form').listeners.get('submit')({isTrusted:true,preventDefault(){prevented=true;}});
  assert.equal(prevented,true);assert.deepEqual(f.opened,[['https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45','_blank','noopener,noreferrer']]);
  assert.equal(first.frame,firstFrame);assert.equal(firstFrame.destination,previous);assert.equal(first.timer,timer);assert.equal(f.hasTimer(timer),true,'explicit external navigation must preserve the active page loading timer');assert.equal(f.historyUpdates.length,historyCount,'opening an external page must preserve workspace history');assert.equal(first.url,'https://example.com/');assert.equal(f.tabs.all.length,2);assert.equal(f.tabs.active,first);assert.equal(other.url,'https://www.wikipedia.org/');assert.equal(f.controllers[0].frames.length,2);
  assert.equal(f.element('address').value,first.url);assert.equal(f.element('go').disabled,false);
  const link=directLink(f);assert.ok(link,'a normal clickable fallback remains when noopener returns null');assert.equal(link.href,f.opened[0][0]);assert.equal(link.target,'_blank');assert.equal(link.rel,'noopener noreferrer');assert.match(f.element('notice').textContent,/separate tab/);
});

test('only an ordinary trusted YouTube page click opens an external tab',async t=>{
  const f=await workspaceFixture(t),listeners=new Map(),tab=f.tabs.active,frame=tab.frame;
  const client={url:new URL('https://example.com/'),hooks:{lifecycle:f.Tap.create()}};
  const remoteDocument={addEventListener:(name,callback)=>listeners.set(name,callback),removeEventListener:(name,callback)=>{if(listeners.get(name)===callback)listeners.delete(name);}};
  await f.Tap.dispatch(frame.hooks.init.post,{isTopLevel:true,client,window:{document:remoteDocument}},{});
  const click=changes=>{
    let prevented=false,stopped=false;
    const link={href:'https://www.google.com/url?q='+encodeURIComponent('https://youtu.be/M7lc1UVf-VE?t=45'),hasAttribute:()=>false};
    const event={isTrusted:true,button:0,target:{closest:()=>link},preventDefault(){prevented=true;},stopImmediatePropagation(){stopped=true;},...changes};
    listeners.get('click')(event);return {prevented,stopped};
  };
  for(const change of [{button:1},{ctrlKey:true},{metaKey:true},{shiftKey:true},{altKey:true},{isTrusted:false},{defaultPrevented:true},{target:{closest:()=>({href:'https://youtube.com/',hasAttribute:()=>true})}},{target:{closest:()=>({href:'https://example.com/next'})}}]){
    assert.deepEqual(click(change),{prevented:false,stopped:false});assert.equal(f.opened.length,0);
  }
  assert.deepEqual(click(),{prevented:true,stopped:true});assert.deepEqual(f.opened,[['https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45','_blank','noopener,noreferrer']]);
  assert.equal(tab.frame,frame);assert.equal(tab.url,'https://example.com/');assert.equal(frame.destination,'https://example.com/');
  const staleClick=listeners.get('click');f.tabs.close(tab.id);const count=f.opened.length;
  assert.equal(listeners.has('click'),false);staleClick({isTrusted:true,button:0,target:{closest:()=>({href:'https://youtube.com/'})},preventDefault(){throw new Error('Closed frame must ignore stale clicks');}});assert.equal(f.opened.length,count);
});

test('automatic navigation, committed documents, and redirects offer a direct link without popups or retired frames',async t=>{
  const f=await workspaceFixture(t),first=f.tabs.active,firstFrame=first.frame;
  await f.context.navigate('https://youtu.be/M7lc1UVf-VE');assert.equal(f.opened.length,0);assert.equal(directLink(f).href,'https://www.youtube.com/watch?v=M7lc1UVf-VE');assert.equal(first.url,'https://example.com/');
  const other=f.tabs.add();await f.context.navigate('https://www.wikipedia.org/',other);const otherFrame=other.frame;
  const client={url:new URL('https://www.youtube.com/'),hooks:{lifecycle:f.Tap.create()}};
  await f.Tap.dispatch(firstFrame.hooks.init.post,{isTopLevel:true,client,window:{document:{title:'YouTube',addEventListener(){},removeEventListener(){}}}},{});
  await f.Tap.dispatch(client.hooks.lifecycle.navigate,{}, {url:'/watch?v=M7lc1UVf-VE'});
  const intercepted={};await f.Tap.dispatch(firstFrame.hooks.fetch.intercept,{parsed:{destination:'iframe',isIframe:false,url:new URL('https://www.youtube.com/watch?v=M7lc1UVf-VE')}},intercepted);
  assert.equal(intercepted.response.status,204);assert.equal(f.opened.length,0);assert.equal(first.frame,firstFrame);assert.equal(first.url,'https://example.com/');assert.equal(f.controllers[0].frames.length,2);
  assert.equal(f.tabs.active,other);assert.equal(other.frame,otherFrame);assert.equal(f.element('address').value,'https://www.wikipedia.org/');assert.equal(f.element('notice').hidden,true);
  f.tabs.select(first.id);assert.equal(directLink(f).href,'https://www.youtube.com/watch?v=M7lc1UVf-VE');assert.match(f.element('notice').textContent,/Open.*directly on YouTube/);
  for(const parsed of [{destination:'iframe',isIframe:true},{destination:'script',isIframe:false},{destination:'video',isIframe:false}]){
    const props={};await f.Tap.dispatch(firstFrame.hooks.fetch.intercept,{parsed:{...parsed,url:new URL('https://www.youtube.com/embed/M7lc1UVf-VE')}},props);assert.equal(props.response,undefined);assert.equal(f.opened.length,0);
  }
  await f.context.navigate('https://example.com/next',first);assert.equal(directLink(f),undefined);assert.equal(first.directUrl,'');assert.equal(first.warning,'');assert.equal(first.frame,firstFrame);
});

test('an initial YouTube workspace URL supplies an explicit link instead of creating a popup or proxy frame',async t=>{
  const href='https://majorand.github.io/Canvas/workspace.html?goto='+encodeURIComponent('https://youtu.be/M7lc1UVf-VE?t=45');
  const f=await workspaceFixture(t,{href,initialize:false});assert.equal(f.opened.length,0);assert.equal(f.controllers.length,0);assert.equal(f.tabs.active.frame,null);assert.equal(f.tabs.active.url,'');assert.equal(f.element('workspace').hidden,true);
  const link=directLink(f);assert.ok(link);assert.equal(link.href,'https://www.youtube.com/watch?v=M7lc1UVf-VE&t=45');assert.equal(link.target,'_blank');assert.equal(link.rel,'noopener noreferrer');
});

test('a browser rejecting external window creation still leaves a usable official YouTube link',async t=>{
  const f=await workspaceFixture(t,{openError:new Error('Browser refused a new window')});await f.context.navigate('https://www.youtube.com/results?search_query=space',f.tabs.active,{userInitiated:true});
  assert.equal(f.opened.length,1);assert.equal(directLink(f).href,'https://www.youtube.com/results?search_query=space');assert.equal(f.tabs.active.url,'https://example.com/');assert.equal(f.element('go').disabled,false);
});
