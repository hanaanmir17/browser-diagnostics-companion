'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

// Classic scripts share one global scope in the browser, so these are run in
// one context (rather than loaded with require) to catch name clashes.
function runScripts(context, files) {
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
}

function loadBackground() {
  const listeners = {};
  const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const store = {};
  const pause = () => new Promise((resolve) => setImmediate(resolve));

  const context = vm.createContext({
    importScripts: (...files) => runScripts(context, files),
    chrome: {
      storage: {
        session: {
          get: async (key) => { await pause(); return { [key]: structuredClone(store[key]) }; },
          set: async (items) => { await pause(); Object.assign(store, structuredClone(items)); },
          remove: async (key) => { await pause(); delete store[key]; },
        },
      },
      tabs: {
        get: async () => ({ url: 'https://example.com/', title: 'Example' }),
        onRemoved: event('removed'),
      },
      runtime: { onMessage: event('message') },
      webRequest: { onCompleted: event('completed'), onErrorOccurred: event('failed') },
      webNavigation: { onBeforeNavigate: event('navigate'), onCommitted: event('committed') },
    },
  });
  context.self = context;
  runScripts(context, ['background.js']);

  const ask = (type) =>
    new Promise((resolve) => listeners.message({ type, tabId: 1 }, {}, resolve));
  return { listeners, store, ask };
}

const request = (i) => ({
  tabId: 1, url: `https://example.com/${i}`, method: 'GET', statusCode: 404, timeStamp: i,
});

test('popup.html scripts load together without name clashes', () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const files = [...html.matchAll(/<script src="(lib\/[^"]+)"/g)].map((match) => match[1]);
  const context = vm.createContext({});
  context.self = context;
  runScripts(context, files);
  assert.equal(files.length, 3);
  assert.equal(typeof context.BDC.compileReport, 'function');
  assert.equal(typeof context.BDC.getStatusClass, 'function');
});

test('requests that finish at the same time are all recorded', async () => {
  const { listeners, ask } = loadBackground();
  for (let i = 0; i < 20; i += 1) listeners.completed(request(i));
  const { data, badges } = await ask('get-diagnostics');
  assert.equal(data.requests.length, 20);
  assert.equal(badges.failedRequestCount, 20);
});

test('a new navigation clears only what came before it', async () => {
  const { listeners, ask } = loadBackground();
  listeners.completed(request(1));
  listeners.navigate({ frameId: 0, tabId: 1 });
  listeners.committed({ frameId: 0, tabId: 1 });
  listeners.completed(request(2));
  const { data } = await ask('get-diagnostics');
  assert.deepEqual(Array.from(data.requests, (r) => r.url), ['https://example.com/2']);
  assert.equal(data.tab.title, 'Example');
});

test('closing a tab removes its data even while requests are finishing', async () => {
  const { listeners, store, ask } = loadBackground();
  listeners.completed(request(1));
  listeners.removed(1);
  await ask('get-diagnostics');
  assert.deepEqual(Object.keys(store), []);
});
