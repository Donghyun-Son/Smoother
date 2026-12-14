'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./helpers/text.cjs');
const t = text();
const read = name => readFileSync(join(__dirname, '..', 'engine', name), 'utf8');

// Minimal, synthetic ONNX interfaces. These exercise the import checks and
// transport only. The model files and a GPU are not needed by these tests.
function varint(value) {
  const bytes = [];
  while (value >= 128) { bytes.push(128 | (value & 127)); value >>>= 7; }
  return Buffer.from([...bytes, value]);
}
function field(n, ...values) {
  const data = Buffer.concat(values);
  return Buffer.concat([varint(n * 8 + 2), varint(data.length), data]);
}
function graph(backbone, {width = 960, height = 544, external = false, type = 10, large = false} = {}) {
  const io = (direction, name, dims) => field(direction, field(1, Buffer.from(name)),
    field(2, field(1, Buffer.from([8, type]), field(2, ...dims.map(d => field(1, Buffer.from([8]), varint(d)))))));
  const features = ['b4_mot_ps', 'b4_app_ps', 'b5_mot_ps', 'b5_app_ps'].map((name, i) => {
    const scale = i < 2 ? 2 : 4;
    return io(backbone ? 12 : 11, name, [2, 8 * scale, height / scale, width / scale]);
  });
  const node = field(1, field(4, Buffer.from('Conv')));
  const weight = field(5, external ? field(13, Buffer.from('external')) : field(9, Buffer.alloc(large ? 1024 * 1024 : 8, 170)));
  return field(7, node, weight, io(11, 'imgs_pad', [2, 3, height, width]), ...features,
    ...backbone ? [] : [io(11, 'timestep', [1, 1, 1, 1]), io(12, 'flow', [1, 8, height, width]),
      io(12, 'mask', [1, 4, height, width])]);
}
function high(options) {
  return ['flow', 'backbone'].map(role => new File([graph(role === 'backbone', options)],
    'vfg_ema32_' + role + '_960x544_fp16.onnx'));
}

function setup({legacy = false, sender = {id: 'smoother', tab: {id: 1}}, installType = 'development', packaged = {}} = {}) {
  const records = new Map(), reads = [], revisions = [], chunks = [], fetched = [];
  // Files in the extension package, by path. Chrome fails a fetch of one that is missing.
  async function fetch(url) {
    const path = url.replace('chrome-extension://smoother/', '');
    fetched.push(path);
    if (!Object.hasOwn(packaged, path)) throw TypeError('Failed to fetch');
    const body = new Blob([packaged[path]]);
    return {ok: true, blob: async () => body, json: async () => JSON.parse(await body.text())};
  }
  const indexedDB = {open() {
    const request = {result: {close() {}, transaction() {
      const draft = new Map(records);
      const tx = {
        abort() { tx.aborted = true; },
        objectStore: () => ({
          put(value, key) { draft.set(key, value); return {}; },
          get(key) { reads.push(key); return {result: draft.get(key)}; },
          delete(key) { draft.delete(key); return {}; }
        })
      };
      queueMicrotask(() => {
        if (tx.aborted) return tx.onabort();
        records.clear();
        draft.forEach((v, k) => records.set(k, v));
        tx.oncomplete();
      });
      return tx;
    }}};
    queueMicrotask(() => request.onsuccess());
    return request;
  }};
  function event() {
    let listener;
    return {addListener(fn) { listener = fn; }, fire(value) { listener?.(value); }};
  }
  const runtime = {id: 'smoother', onConnect: event(), connect({name}) {
    let closed = false;
    const disconnect = () => {
      if (closed) return;
      closed = true;
      queueMicrotask(() => { host.onDisconnect.fire(); client.onDisconnect.fire(); });
    };
    const endpoint = send => ({name, sender, disconnect, onMessage: event(), onDisconnect: event(),
      postMessage(value) {
        if (closed) return;
        queueMicrotask(() => send(JSON.parse(JSON.stringify(value))));
      }});
    const host = endpoint(value => {
      if (typeof value === 'string') chunks.push(value.length);
      client.onMessage.fire(value);
    });
    const client = endpoint(value => host.onMessage.fire(value));
    // Chrome closes the channel of a page entering the back/forward cache with an error, and
    // logs it as unchecked unless the store reads it. Returns whether the store did.
    runtime.evict = () => {
      closed = true;
      let read = false;
      Object.defineProperty(runtime, 'lastError', {configurable: true, get() {
        read = true;
        return {message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.'};
      }});
      try { host.onDisconnect.fire(); } finally { delete runtime.lastError; }
      client.onDisconnect.fire();
      return read;
    };
    runtime.onConnect.fire(host);
    return client;
  }};
  runtime.getURL = path => 'chrome-extension://smoother/' + path;
  const scope = {chrome: {runtime, storage: {local: {async set({vfgRevision}) { revisions.push(vfgRevision); }}},
    management: {async getSelf() { return {installType}; }}},
    indexedDB, crypto, Blob, File, fetch, TextDecoder, btoa, atob, setTimeout, clearTimeout, SmootherText: t};
  if (legacy) runInNewContext('delete Uint8Array.prototype.toBase64; delete Uint8Array.prototype.setFromBase64;', scope);
  runInNewContext(read('model-store.js'), scope);
  runInNewContext(read('model-client.js'), scope);
  scope.SmootherModelStore.register();
  return {records, reads, revisions, chunks, fetched, runtime, store: scope.SmootherModelStore, client: scope.SmootherModelClient};
}

test('a page entering the back/forward cache ends a transfer without an unchecked error', async () => {
  const {store, client, runtime} = setup();
  await store.install('vfg-high', high());
  const loading = assert.rejects(client.load('vfg-high'), {message: t('vfgStoreFailed')});
  assert(runtime.evict(), 'the disconnect listener must read runtime.lastError');
  await loading;
});

test('missing and deleted models report a recoverable missing code, with separate revision events', async () => {
  const {store, client, revisions, reads} = setup();
  await assert.rejects(client.load('vfg-small'), {code: 'missing'});
  await store.install('vfg-high', high());
  reads.length = 0;
  const listed = await store.list();
  assert.deepEqual({...listed['vfg-high']}, {width: 960, height: 544});
  assert.deepEqual(reads, ['vfg-small-info', 'vfg-high-info']);
  await store.remove('vfg-high');
  assert.equal(new Set(revisions).size, 2);
  assert.deepEqual(Object.keys(await store.list()), []);
  await assert.rejects(client.load('vfg-high'), {code: 'missing'});
});

test('reject corrupt or mismatched files before touching an installed model', async () => {
  const {store, records, revisions} = setup();
  await store.install('vfg-high', high());
  const previous = records.get('vfg-high');
  const [flow, backbone] = high();
  for (const files of [[backbone], [flow, flow], [new File([flow], flow.name.replace('960', '992')), backbone],
    [new File([Buffer.from([58, 255])], flow.name), backbone], high({external: true}), high({type: 1}),
    high({width: 640}), [{name: flow.name, size: 300 * 1024 * 1024}, backbone]]) {
    await assert.rejects(store.install('vfg-high', files), {message: t('vfgHighFilesInvalid')});
  }
  const bin = new File([new Uint8Array(2438448)], 'vfg-small.bin');
  const json = new File([new Uint8Array(52231)], 'vfg-small.json');
  await assert.rejects(store.install('vfg-small', [json, bin]), {message: t('vfgSmallFilesInvalid')});
  assert.equal(revisions.length, 1);
  assert.equal(records.get('vfg-high'), previous);
});

for (const legacy of [false, true]) {
  test('bounded JSON transfer preserves graph pairs and Small metadata' + (legacy ? ' on Chrome 125' : ''), async () => {
    const {store, client, chunks, records} = setup({legacy});
    const files = high({large: true});
    await store.install('vfg-high', files);
    const data = await client.load('vfg-high');
    assert.equal(data.width, 960);
    assert.equal(data.height, 544);
    assert.deepEqual(Buffer.from(data.backbone), Buffer.from(await files[1].arrayBuffer()));
    assert.deepEqual(Buffer.from(data.flow), Buffer.from(await files[0].arrayBuffer()));
    assert.equal(chunks.length, 4);
    assert(Math.max(...chunks) <= 1024 * 1024);
    records.set('vfg-small', {info: true, parts: [new Blob(['abcd']), new Blob(['{"model":"small"}'])]});
    const small = await client.load('vfg-small');
    assert.equal(Buffer.from(small.bytes).toString(), 'abcd');
    assert.equal(small.manifest.model, 'small');
  });
}

test('the worker never reads model bytes for other extensions, invalid tabs or unknown IDs', async () => {
  for (const sender of [{id: 'another', tab: {id: 5}}, {id: 'smoother'}, {id: 'smoother', tab: {id: -1}}]) {
    const {client, reads} = setup({sender});
    await assert.rejects(client.load('vfg-small'));
    assert.deepEqual(reads, []);
  }
  const {client, reads} = setup();
  await assert.rejects(client.load('vfg-small-info'));
  assert.deepEqual(reads, []);
});

// Results come from the store's own realm, so compare them as plain data.
const plain = value => JSON.parse(JSON.stringify(value));

async function localModels(index, files = []) {
  const packaged = {'local-models/models.json': JSON.stringify(index)};
  for (const file of files) packaged['local-models/' + file.name] = Buffer.from(await file.arrayBuffer());
  return packaged;
}

test('an unpacked install imports the models in local-models through the import checks', async () => {
  const [flow, backbone] = high();
  const packaged = await localModels({
    'vfg-small': ['vfg-small.bin', 'vfg-small.json'],
    'vfg-high': [backbone.name, flow.name]
  }, [flow, backbone, new File(['not the pinned weights'], 'vfg-small.bin'), new File(['{}'], 'vfg-small.json')]);
  const {store, records, revisions, fetched} = setup({packaged});
  assert.deepEqual(plain(await store.installLocal()), [
    {id: 'vfg-small', error: t('vfgSmallFilesInvalid')},
    {id: 'vfg-high'}
  ]);
  assert.equal(records.get('vfg-small'), undefined);
  assert.deepEqual({...(await store.list())['vfg-high']}, {width: 960, height: 544});
  assert.equal(revisions.length, 1);
  // An installed model is kept, so the next install only reads the index and the failed model.
  fetched.length = 0;
  assert.deepEqual(plain(await store.installLocal()).map(result => result.id), ['vfg-small']);
  assert(!fetched.some(path => path.includes('ema32')));
});

test('local-models is read only by unpacked installs, and a missing or bad entry changes nothing', async () => {
  const [flow, backbone] = high();
  const packaged = await localModels({'vfg-high': [backbone.name, flow.name]}, [flow, backbone]);
  const packed = setup({installType: 'normal', packaged});
  assert.deepEqual(plain(await packed.store.installLocal()), []);
  assert.deepEqual(packed.fetched, []);

  const missing = setup();
  assert.deepEqual(plain(await missing.store.installLocal()), []);
  assert.deepEqual(missing.fetched, ['local-models/models.json']);

  for (const names of [['../manifest.json', flow.name], [backbone.name], 'vfg_ema32', [backbone.name, 'absent.onnx']]) {
    const bad = setup({packaged: {...packaged, 'local-models/models.json': JSON.stringify({'vfg-high': names})}});
    const [result] = await bad.store.installLocal();
    assert.equal(result.id, 'vfg-high');
    assert(result.error);
    assert.deepEqual(Object.keys(await bad.store.list()), []);
    assert(!bad.fetched.includes('local-models/../manifest.json'));
  }
});
