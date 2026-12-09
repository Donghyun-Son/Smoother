'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {runInNewContext} = require('node:vm');
const {text} = require('./text.cjs');

const output = readFileSync(join(__dirname, '..', 'native-output.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const description = Uint8Array.of(1, 66, 224, 42, 255, 225, 0, 4, 103, 66, 224, 42, 1, 0, 2, 104, 206);
const payload = index => Uint8Array.from({length: 5 + index}, (_, i) => (index * 16 + i) & 255);

// Compatibility output with an encoder that returns one known chunk for each frame, and a
// source buffer that records what the muxer appends.
async function sink({webm = false, stuck = false} = {}) {
  const appended = [], errors = [];
  let media, encodedFrames = 0;
  class Source extends EventTarget {
    static isTypeSupported(mime) { return mime.includes('webm') === webm; }
    constructor() { super(); this.readyState = 'closed'; media = this; }
    addSourceBuffer(mime) {
      this.mime = mime;
      return Object.assign(new EventTarget(), {
        updating: false, buffered: {length: 0},
        appendBuffer(bytes) {
          appended.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          this.updating = true;
          if (!stuck) queueMicrotask(() => { this.updating = false; this.dispatchEvent(new Event('updateend')); });
        },
        abort() { this.updating = false; }
      });
    }
    endOfStream() { this.readyState = 'ended'; }
  }
  class Encoder {
    static async isConfigSupported() { return {supported: true}; }
    constructor(init) { this.init = init; this.encodeQueueSize = 0; this.state = 'unconfigured'; }
    configure(config) { this.config = config; this.state = 'configured'; }
    encode(frame, {keyFrame}) {
      const bytes = payload(encodedFrames++);
      const chunk = {timestamp: frame.timestamp, type: keyFrame ? 'key' : 'delta', byteLength: bytes.length,
        copyTo(target) { target.set(bytes); }};
      const metadata = keyFrame ? {decoderConfig: {description: description.buffer,
        colorSpace: {primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false}}} : {};
      queueMicrotask(() => this.init.output(chunk, metadata));
    }
    close() { this.state = 'closed'; }
  }
  const video = Object.assign(new EventTarget(), {
    currentTime: 0,
    async play() {}, pause() {}, getAttribute(name) { return this[name]; }, removeAttribute(name) { delete this[name]; },
    load() {
      if (this.src) queueMicrotask(() => { media.readyState = 'open'; media.dispatchEvent(new Event('sourceopen')); });
    },
    getVideoPlaybackQuality: () => ({droppedVideoFrames: 0, totalVideoFrames: 0})
  });
  const context = {
    MediaSource: Source, VideoEncoder: Encoder, AbortController, performance, setTimeout, clearTimeout,
    SmootherText: text(),
    VideoFrame: class { constructor(_, init) { Object.assign(this, init); } close() {} },
    OffscreenCanvas: class {
      constructor(width, height) { Object.assign(this, {width, height}); }
      getContext() { return {canvas: this, drawImage() {}}; }
    },
    HTMLMediaElement: {HAVE_FUTURE_DATA: 3},
    URL: {createObjectURL: () => 'blob:test', revokeObjectURL() {}}
  };
  runInNewContext(output, context);
  const out = await context.YTRifeNativeOutput.create({video, width: 640, height: 360, fps: 60,
    onError: error => errors.push(error)});
  return {
    out, appended, errors, mime: () => media.mime,
    // Write frames 1/60 s apart, starting at five seconds of media time.
    async write(count, from = 0) {
      for (let i = from; i < from + count; i++) {
        assert(out.write({}, 5000000 + i * 16667, 16667));
        await settle();
      }
    }
  };
}

// The boxes of an ISO BMFF buffer, as [type, body] pairs.
function boxes(bytes) {
  const list = [];
  for (let at = 0; at < bytes.length;) {
    const size = bytes.readUInt32BE(at);
    assert(size >= 8 && at + size <= bytes.length, 'box sizes should add up');
    list.push([bytes.toString('latin1', at + 4, at + 8), bytes.subarray(at + 8, at + size)]);
    at += size;
  }
  return list;
}
const child = (bytes, type) => boxes(bytes).find(([name]) => name === type)[1];

test('H.264 output is one fragment for each sample, timed from the first frame', async () => {
  const s = await sink();
  await s.write(62);
  assert.equal(s.mime(), 'video/mp4; codecs="avc1.42e02a"');
  assert.deepEqual(s.errors, []);
  // A sample is written once the next one gives its duration.
  assert.equal(s.appended.length, 1 + 61);

  const init = s.appended[0];
  assert.deepEqual(boxes(init).map(([type]) => type), ['ftyp', 'moov']);
  const track = child(child(init, 'moov'), 'trak');
  const header = child(track, 'tkhd');
  assert.deepEqual([header.readUInt32BE(header.length - 8), header.readUInt32BE(header.length - 4)], [640 << 16, 360 << 16]);
  const table = child(child(child(track, 'mdia'), 'minf'), 'stbl');
  // stsd: version and flags, entry count, then the avc1 sample entry with its 78 bytes of fields.
  const entry = child(child(table, 'stsd').subarray(8), 'avc1');
  assert.deepEqual([entry.readUInt16BE(24), entry.readUInt16BE(26)], [640, 360]);
  assert.deepEqual([...child(entry.subarray(78), 'avcC')], [...description]);
  assert.deepEqual([...child(entry.subarray(78), 'colr')], [...Buffer.from('nclx'), 0, 1, 0, 1, 0, 1, 0]);

  for (const [index, fragment] of s.appended.slice(1).entries()) {
    const [[first, moof], [second, data]] = boxes(fragment);
    assert.deepEqual([first, second], ['moof', 'mdat']);
    assert.deepEqual([...data], [...payload(index)]);
    assert.equal(child(moof, 'mfhd').readUInt32BE(4), index + 1);
    const traf = child(moof, 'traf');
    assert.equal(child(traf, 'tfdt').readBigUInt64BE(4), BigInt(index * 16667));
    const run = child(traf, 'trun');
    // One sample: where its data starts, counted from the moof box, then duration, size and flags.
    assert.equal(run.readUInt32BE(4), 1);
    assert.equal(run.readUInt32BE(8), moof.length + 8 + 8);
    assert.equal(run.readUInt32BE(12), 16667);
    assert.equal(run.readUInt32BE(16), data.length);
    // A key frame starts the stream and each further second of it.
    assert.equal(run.readUInt32BE(20), index % 60 === 0 ? 0x02000000 : 0x01010000);
  }
  s.out.close();
});

// The elements of an EBML buffer as [id, body] pairs. A size of all ones runs to the end.
function elements(bytes) {
  const list = [];
  for (let at = 0; at < bytes.length;) {
    let idLength = 1;
    while (!(bytes[at] & (0x80 >> (idLength - 1)))) idLength++;
    const id = bytes.readUIntBE(at, idLength);
    at += idLength;
    let sizeLength = 1;
    while (!(bytes[at] & (0x80 >> (sizeLength - 1)))) sizeLength++;
    let size = bytes[at] & (0xff >> sizeLength), unknown = size === (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i++) { size = size * 256 + bytes[at + i]; unknown &&= bytes[at + i] === 255; }
    at += sizeLength;
    const end = unknown ? bytes.length : at + size;
    assert(end <= bytes.length, 'element sizes should add up');
    list.push([id, bytes.subarray(at, end)]);
    at = end;
  }
  return list;
}
const element = (bytes, id) => elements(bytes).find(([name]) => name === id)?.[1];
const number = bytes => bytes.readUIntBE(0, bytes.length);

test('without an H.264 encoder the output is VP8 in WebM, one cluster for each sample', async () => {
  const s = await sink({webm: true});
  await s.write(62);
  assert.equal(s.mime(), 'video/webm; codecs="vp8"');
  assert.deepEqual(s.errors, []);
  assert.equal(s.appended.length, 1 + 61);

  const [[headerId, header], [segmentId, segment]] = elements(s.appended[0]);
  assert.deepEqual([headerId, segmentId], [0x1a45dfa3, 0x18538067]);
  assert.equal(element(header, 0x4282).toString(), 'webm');
  // Timestamps count microseconds: a timestamp scale of 1000 ns.
  assert.equal(number(element(element(segment, 0x1549a966), 0x2ad7b1)), 1000);
  const track = element(element(segment, 0x1654ae6b), 0xae);
  assert.equal(element(track, 0x86).toString(), 'V_VP8');
  const picture = element(track, 0xe0);
  assert.deepEqual([number(element(picture, 0xb0)), number(element(picture, 0xba))], [640, 360]);

  for (const [index, bytes] of s.appended.slice(1).entries()) {
    const [[id, cluster]] = elements(bytes);
    assert.equal(id, 0x1f43b675);
    assert.equal(number(element(cluster, 0xe7)), index * 16667);
    const group = element(cluster, 0xa0);
    // A block: track 1, no offset from the cluster's time, no flags, then the frame.
    assert.deepEqual([...element(group, 0xa1)], [0x81, 0, 0, 0, ...payload(index)]);
    assert.equal(number(element(group, 0x9b)), 16667);
    // Only a frame that depends on another one refers to it, by a negative offset.
    const reference = element(group, 0xfb);
    if (index % 60 === 0) assert.equal(reference, undefined);
    else assert.equal(reference.readInt32BE(0), -16667);
  }
  s.out.close();
});

test('a source buffer that stops accepting data holds back further frames', async () => {
  const s = await sink({stuck: true});
  let accepted = 0;
  for (let i = 0; i < 130; i++) {
    if (s.out.write({}, 5000000 + i * 16667, 16667)) accepted++;
    await settle();
  }
  // The first append never completes. Samples wait up to a bound, then frames are refused.
  assert.equal(s.appended.length, 1);
  assert(accepted > 20 && accepted < 40, `${accepted} frames accepted`);
  assert.equal(s.out.stats().dropped, 130 - accepted);
  assert.equal(s.out.canWrite(), false);
  assert.deepEqual(s.errors, []);
  s.out.close();
});
