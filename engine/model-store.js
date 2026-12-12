// Imported by the extension's model page and service worker only. Neither the
// database nor its contents are exposed as web-accessible extension resources.
(() => {
  'use strict';
  const t = SmootherText;
  const small = 'vfg-small', high = 'vfg-high';
  const validId = id => id === small || id === high;
  const MiB = 1024 * 1024;

  // webgpu-vsr 563dcb6593d49c1f13968091d3d5e85baece30ec. Pin both files:
  // validating only the binary would let a mismatched manifest change its layout.
  const smallFiles = [
    ['vfg-small.bin', 2438448, 'e3424616d92913f5f30c624aa1cc9cf57f2200cd0699a4027ea4a5321763366d'],
    ['vfg-small.json', 52231, '2e4bf380917aa2db38c5407f4afed113cb5a29e5c023c506799b71e0e301a970']
  ];
  async function readSmall(files) {
    const parts = [];
    for (const [name, size, hash] of smallFiles) {
      const file = files.find(item => item.name === name);
      if (file?.size !== size) throw Error();
      const bytes = await file.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') !== hash) throw Error();
      parts.push(new Blob([bytes]));
    }
    return {parts, info: true};
  }

  // Inspect the ONNX ModelProto interface before replacing a working model.
  // Walk only the selected fields, skipping weights by their encoded length.
  // Inference still validates the actual graph and operation support at load.
  function* fields(data, wanted) {
    let pos = 0;
    function integer() {
      let value = 0;
      for (let shift = 0; shift < 70 && pos < data.length; shift += 7) {
        const b = data[pos++];
        value += (b & 127) * 2 ** shift;
        if (!(b & 128)) return value;
      }
      throw Error();
    }
    while (pos < data.length) {
      const tag = integer(), number = tag >>> 3, type = tag & 7;
      if (!number || tag > 0xffffffff) throw Error();
      const use = wanted.includes(number);
      let value;
      if (type === 0) value = integer();
      else {
        const size = type === 2 ? integer() : type === 1 ? 8 : type === 5 ? 4 : -1;
        if (size < 0 || pos + size > data.length) throw Error();
        if (use && type === 2) value = data.subarray(pos, pos + size);
        pos += size;
      }
      if (use) {
        if (value === undefined) throw Error();
        yield [number, value];
      }
    }
  }
  function one(data, field) {
    let result;
    for (const [, value] of fields(data, [field])) {
      if (result !== undefined) throw Error();
      result = value;
    }
    if (result === undefined) throw Error();
    return result;
  }
  function checkGraph(bytes, backbone, width, height) {
    const model = new Uint8Array(bytes), graph = one(model, 7);
    const inputs = {imgs_pad: [2, 3, height, width]};
    const features = {
      b4_mot_ps: [2, 16, height / 2, width / 2], b4_app_ps: [2, 16, height / 2, width / 2],
      b5_mot_ps: [2, 32, height / 4, width / 4], b5_app_ps: [2, 32, height / 4, width / 4]
    };
    if (!backbone) Object.assign(inputs, features, {timestep: [1, 1, 1, 1]});
    const outputs = backbone ? features : {flow: [1, 8, height, width], mask: [1, 4, height, width]};
    let nodes = 0, weights = 0;
    const decoder = new TextDecoder('utf-8', {fatal: true});
    for (const [tag, entry] of fields(graph, [1, 5, 11, 12])) {
      if (tag === 1) { nodes++; continue; }
      if (tag === 5) {
        // Only self-contained tensors. Never resolve external file references.
        for (const [field, value] of fields(entry, [13, 14])) {
          if (field === 13 || value !== 0) throw Error();
        }
        weights++;
        continue;
      }
      const expected = tag === 11 ? inputs : outputs;
      const name = decoder.decode(one(entry, 1));
      const tensor = one(one(entry, 2), 1);
      if (!Object.hasOwn(expected, name) || one(tensor, 1) !== 10) throw Error(); // FLOAT16
      let axis = 0;
      for (const [, dim] of fields(one(tensor, 2), [1])) {
        if (one(dim, 1) !== expected[name][axis++]) throw Error();
      }
      if (axis !== 4) throw Error();
      delete expected[name];
    }
    if (!nodes || !weights || Object.keys(inputs).length || Object.keys(outputs).length) throw Error();
  }
  async function readHigh(files) {
    const match = files.map(file => /^vfg_ema32_backbone_([1-9]\d{1,3})x([1-9]\d{1,3})_fp16\.onnx$/.exec(file.name)).find(Boolean);
    if (!match) throw Error();
    const width = +match[1], height = +match[2];
    if (width % 32 || height % 32 || width > 8192 || height > 8192 || width * height > 4096 * 2160 ||
        files.some(file => !file.size || file.size > 256 * MiB) || files[0].size + files[1].size > 384 * MiB) throw Error();
    const parts = [];
    for (const name of [match[0], match[0].replace('_backbone_', '_flow_')]) {
      const file = files.find(item => item.name === name);
      if (!file) throw Error();
      const bytes = await file.arrayBuffer();
      checkGraph(bytes, name === match[0], width, height);
      parts.push(new Blob([bytes]));
    }
    return {parts, info: {width, height}};
  }

  // Keep the two parts in one transaction. Listing installed models only reads
  // tiny metadata records and never loads a graph into the popup or model page.
  async function database(mode, run) {
    try {
      return await new Promise((resolve, reject) => {
        const open = indexedDB.open('smoother-models', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('models');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          let tx;
          try {
            tx = db.transaction('models', mode);
            tx.onabort = () => reject(tx.error);
            const requests = run(tx.objectStore('models'));
            tx.oncomplete = () => resolve(requests.map(request => request.result));
          } catch (error) {
            tx?.abort();
            reject(error);
          }
          finally { db.close(); }
        };
      });
    } catch { throw Error(t('vfgStoreFailed')); }
  }
  async function list() {
    const ids = [small, high];
    const records = await database('readonly', store => ids.map(id => store.get(id + '-info')));
    return Object.fromEntries(ids.map((id, i) => [id, records[i]]).filter(([, info]) => info));
  }
  async function update(id, model) {
    if (!validId(id)) throw Error(t('vfgStoreFailed'));
    await database('readwrite', store => model
      ? [store.put(model, id), store.put(model.info, id + '-info')]
      : [store.delete(id), store.delete(id + '-info')]);
    // Notify open tabs only after the data and its metadata commit together.
    await chrome.storage.local.set({vfgRevision: crypto.randomUUID()}).catch(() => { throw Error(t('vfgStoreFailed')); });
  }
  async function install(id, files) {
    let model;
    try {
      if (!validId(id) || files.length !== 2) throw Error();
      model = await (id === small ? readSmall(Array.from(files)) : readHigh(Array.from(files)));
    } catch { throw Error(t(id === high ? 'vfgHighFilesInvalid' : 'vfgSmallFilesInvalid')); }
    await update(id, model);
  }

  // Unpacked installs only. The models listed in local-models/models.json, such as
  // {"vfg-small": ["vfg-small.bin", "vfg-small.json"]}, go through the same checks as an import.
  // Git ignores that folder and tools/package.sh leaves it out, so the files stay on the computer
  // that has them. A model already in the store is kept, so one removed on the model page stays
  // removed until the extension is installed or reloaded again.
  async function installLocal() {
    if ((await chrome.management.getSelf()).installType !== 'development') return [];
    const url = name => chrome.runtime.getURL('local-models/' + name);
    let index;
    try { index = await (await fetch(url('models.json'))).json(); } catch { return []; }
    const installed = await list();
    const results = [];
    for (const id of [small, high]) {
      const names = index?.[id];
      if (names === undefined || installed[id]) continue;
      try {
        if (!Array.isArray(names) || names.length !== 2 ||
            !names.every(name => typeof name === 'string' && /^[\w.-]+$/.test(name))) throw Error(t('vfgStoreFailed'));
        const files = await Promise.all(names.map(async name => {
          const response = await fetch(url(name));
          if (!response.ok) throw Error(t('vfgStoreFailed'));
          return new File([await response.blob()], name);
        }));
        await install(id, files);
        results.push({id});
      } catch (error) {
        results.push({id, error: error.message});
      }
    }
    return results;
  }

  // Chrome 125 port messages are JSON. One chunk per acknowledgement keeps
  // peak transient memory bounded even if the tab slows down during a transfer.
  function base64(bytes) {
    if (bytes.toBase64) return bytes.toBase64();
    let binary = '';
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(binary);
  }
  function serve(port) {
    if (port.name !== 'smoother-vfg-model') return;
    const tabId = port.sender?.tab?.id;
    if (port.sender?.id !== chrome.runtime.id || !Number.isInteger(tabId) || tabId < 0) return port.disconnect();
    let record, part = 0, offset = 0, busy = false, closed = false;
    port.onDisconnect.addListener(() => {
      // A page entering the back/forward cache closes its port with an error.
      void chrome.runtime.lastError;
      closed = true;
      record = null;
    });
    port.onMessage.addListener(async message => {
      if (closed || busy) return port.disconnect();
      busy = true;
      try {
        if (!record) {
          if (!validId(message?.id)) return port.disconnect();
          [record] = await database('readonly', store => [store.get(message.id)]);
          if (closed) return;
          if (!record) return port.postMessage({missing: true});
          port.postMessage({sizes: record.parts.map(blob => blob.size), info: record.info});
        } else {
          if (message !== 'next' || part >= record.parts.length) return port.disconnect();
          const blob = record.parts[part];
          const bytes = await blob.slice(offset, offset + 768 * 1024).arrayBuffer();
          if (closed) return;
          offset += bytes.byteLength;
          if (offset === blob.size) { part++; offset = 0; }
          port.postMessage(base64(new Uint8Array(bytes)));
        }
      } catch { if (!closed) port.disconnect(); }
      finally { busy = false; }
    });
  }
  globalThis.SmootherModelStore = Object.freeze({
    list, install, installLocal, remove: id => update(id), register: () => chrome.runtime.onConnect.addListener(serve)
  });
})();
