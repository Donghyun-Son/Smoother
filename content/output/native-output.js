// A video-only live MSE feed. One encoded sample per fragment keeps seek/reset
// cheap and avoids a GOP of additional delay. Audio stays with the source video.
(() => {
  "use strict";
  const t = SmootherText;
  // A failure that trying again cannot change, so playback does not retry it.
  const permanent = message => Object.assign(new Error(message), { permanent: true });

  const ascii = text => Uint8Array.from(text, ch => ch.charCodeAt(0));
  const empty = size => new Uint8Array(size);
  const u16 = n => Uint8Array.of(n >>> 8, n);
  const u32 = n => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
  const u64 = n => join(u32(Math.floor(n / 4294967296)), u32(n));

  function join(...parts) {
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
      // The encoder's chunk copies its payload directly into the final fragment.
      if (ArrayBuffer.isView(part)) bytes.set(part, at);
      else part.copyTo(bytes.subarray(at, at + part.byteLength));
      at += part.byteLength;
    }
    return bytes;
  }

  function box(type, ...parts) {
    const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
    return join(u32(size), ascii(type), ...parts);
  }

  function fullBox(type, version, flags, ...parts) {
    return box(type, Uint8Array.of(version, flags >>> 16, flags >>> 8, flags), ...parts);
  }

  const matrix = join(u32(65536), u32(0), u32(0), u32(0), u32(65536),
    u32(0), u32(0), u32(0), u32(0x40000000));
  const clock = 1000000; // WebCodecs timestamps and MP4 ticks are both microseconds.

  // A canvas generally produces full-range sRGB; decoded video often uses limited
  // range. WebCodecs supplies the encoder's actual matrix/range separately from avcC.
  const primaries = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
  const transfers = { bt709: 1, smpte170m: 6, linear: 8, "iec61966-2-1": 13,
    "bt2020-10": 14, "bt2020-12": 15, smpte2084: 16, "arib-std-b67": 18 };
  const matrices = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, "bt2020-ncl": 9 };

  function avcInit(width, height, description, colorSpace = {}) {
    const ftyp = box("ftyp", ascii("iso6"), u32(1), ascii("iso6isomavc1mp41"));
    const mvhd = fullBox("mvhd", 0, 0, empty(8), u32(clock), u32(0), u32(65536),
      u16(256), empty(10), matrix, empty(24), u32(2));
    const tkhd = fullBox("tkhd", 0, 7, empty(8), u32(1), empty(16), empty(8),
      matrix, u32(width * 65536), u32(height * 65536));
    const mdhd = fullBox("mdhd", 0, 0, empty(8), u32(clock), u32(0), u16(0x55c4), u16(0));
    const hdlr = fullBox("hdlr", 0, 0, u32(0), ascii("vide"), empty(12), ascii("Video\0"));
    const color = box("colr", ascii("nclx"), u16(primaries[colorSpace.primaries] ?? 2),
      u16(transfers[colorSpace.transfer] ?? 2), u16(matrices[colorSpace.matrix] ?? 2),
      Uint8Array.of(colorSpace.fullRange ? 128 : 0));
    const sample = box("avc1", empty(6), u16(1), empty(16), u16(width), u16(height),
      u32(0x00480000), u32(0x00480000), u32(0), u16(1), empty(32),
      u16(24), u16(0xffff), box("avcC", description), color);
    const stbl = box("stbl", fullBox("stsd", 0, 0, u32(1), sample),
      fullBox("stts", 0, 0, u32(0)), fullBox("stsc", 0, 0, u32(0)),
      fullBox("stsz", 0, 0, u32(0), u32(0)), fullBox("stco", 0, 0, u32(0)));
    const url = fullBox("url ", 0, 1);
    const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), url));
    const minf = box("minf", fullBox("vmhd", 0, 1, empty(8)), dinf, stbl);
    const trak = box("trak", tkhd, box("mdia", mdhd, hdlr, minf));
    const mvex = box("mvex", fullBox("trex", 0, 0, u32(1), u32(1), empty(12)));
    return join(ftyp, box("moov", mvhd, trak, mvex));
  }

  function avcFragment(chunk, duration, sequence) {
    const mfhd = fullBox("mfhd", 0, 0, u32(sequence));
    const tfhd = fullBox("tfhd", 0, 0x020000, u32(1)); // default-base-is-moof
    const tfdt = fullBox("tfdt", 1, 0, u64(chunk.timestamp));
    const sampleFlags = chunk.type === "key" ? 0x02000000 : 0x01010000;
    // trun has a data offset, duration, size, flags; length is always 32 bytes.
    const moofSize = 8 + mfhd.length + 8 + tfhd.length + tfdt.length + 32;
    const trun = fullBox("trun", 0, 0x000701, u32(1), u32(moofSize + 8),
      u32(duration), u32(chunk.byteLength), u32(sampleFlags));
    const moof = box("moof", mfhd, box("traf", tfhd, tfdt, trun));
    return join(moof, u32(8 + chunk.byteLength), ascii("mdat"), chunk);
  }

  // WebM/VP8 fallback for systems without an AVC encoder. Each cluster starts
  // at the sample's absolute timestamp, so signed relative block time is zero.
  function uint(n) {
    const bytes = [];
    do {
      bytes.unshift(n % 256);
      n = Math.floor(n / 256);
    } while (n > 0);
    return Uint8Array.from(bytes);
  }

  function vint(size) {
    let length = 1;
    while (size >= 2 ** (7 * length) - 1) length++;
    const bytes = new Uint8Array(length);
    for (let i = length - 1; i >= 0; i--) {
      bytes[i] = size % 256;
      size = Math.floor(size / 256);
    }
    bytes[0] |= 1 << (8 - length);
    return bytes;
  }

  function ebml(id, ...parts) {
    return join(uint(id), vint(parts.reduce((sum, part) => sum + part.length, 0)), ...parts);
  }

  function vp8Init(width, height, fps, colorSpace = {}) {
    const header = ebml(0x1a45dfa3, ebml(0x4286, uint(1)), ebml(0x42f7, uint(1)),
      ebml(0x42f2, uint(4)), ebml(0x42f3, uint(8)), ebml(0x4282, ascii("webm")),
      ebml(0x4287, uint(4)), ebml(0x4285, uint(2)));
    const info = ebml(0x1549a966, ebml(0x2ad7b1, uint(1000)),
      ebml(0x4d80, ascii("YTRife")), ebml(0x5741, ascii("YTRife")));
    const color = ebml(0x55b0, ebml(0x55b1, uint(matrices[colorSpace.matrix] ?? 2)),
      ebml(0x55b9, uint(colorSpace.fullRange == null ? 0 : colorSpace.fullRange ? 2 : 1)),
      ebml(0x55ba, uint(transfers[colorSpace.transfer] ?? 2)),
      ebml(0x55bb, uint(primaries[colorSpace.primaries] ?? 2)));
    const track = ebml(0xae, ebml(0xd7, uint(1)), ebml(0x73c5, uint(1)),
      ebml(0x83, uint(1)), ebml(0x86, ascii("V_VP8")),
      ebml(0x23e383, uint(Math.round(1e9 / fps))),
      ebml(0xe0, ebml(0xb0, uint(width)), ebml(0xba, uint(height)), color));
    return join(header, uint(0x18538067), Uint8Array.of(0x01, 255, 255, 255, 255, 255, 255, 255),
      info, ebml(0x1654ae6b, track));
  }

  function vp8Cluster(chunk, duration, previousTime) {
    const time = ebml(0xe7, uint(chunk.timestamp));
    const block = join(uint(0xa1), vint(4 + chunk.byteLength), Uint8Array.of(0x81, 0, 0, 0));
    const blockDuration = ebml(0x9b, uint(duration));
    const reference = chunk.type === "key" ? empty(0) : ebml(0xfb, u32(previousTime - chunk.timestamp));
    const groupSize = block.length + chunk.byteLength + blockDuration.length + reference.length;
    const groupHeader = join(uint(0xa0), vint(groupSize));
    const clusterSize = time.length + groupHeader.length + groupSize;
    return join(uint(0x1f43b675), vint(clusterSize), time, groupHeader, block, chunk, blockDuration, reference);
  }

  async function chooseCodec(width, height, fps) {
    const bitrate = Math.min(80000000, Math.max(3000000, Math.round(width * height * fps * 0.20)));
    // Constrained-baseline AVC forbids B-frames: decode and presentation times match.
    const mb = Math.ceil(width / 16) * Math.ceil(height / 16);
    const level = mb <= 8704 && mb * fps <= 522240 ? "2a" : "34";
    const avc = "avc1.42e0" + level;
    for (const [codec, mime, hw] of [
      [avc, 'video/mp4; codecs="' + avc + '"', "prefer-hardware"],
      [avc, 'video/mp4; codecs="' + avc + '"', "no-preference"],
      ["vp8", 'video/webm; codecs="vp8"', "no-preference"]
    ]) {
      if (!MediaSource.isTypeSupported(mime)) continue;
      const config = { codec, width, height, framerate: fps, bitrate, latencyMode: "realtime", hardwareAcceleration: hw };
      if (codec === avc) config.avc = { format: "avc" };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, mime };
      } catch { /* An optional codec may be unavailable in this build. */ }
    }
    throw permanent(t("encoderUnavailable"));
  }

  function supportsDirect() {
    return globalThis.NativeRifeDirectOutput?.supported() === true;
  }

  function supportsCanvas() {
    return globalThis.NativeRifeCanvasOutput?.supported() === true;
  }

  async function create(options) {
    const {video, width, height, fps, outputMode, signal} = options;
    signal?.throwIfAborted();
    if (!video || !Number.isInteger(width) || !Number.isInteger(height) ||
        width < 2 || height < 2 || !Number.isFinite(fps) || fps < 1 || fps > 240) {
      throw permanent(t("outputConfigInvalid"));
    }
    let outputFallback = null;
    if (outputMode === "lowLatency") {
      if (supportsDirect()) {
        try { return NativeRifeDirectOutput.create(options); }
        catch (error) {
          signal?.throwIfAborted();
          outputFallback = t("fallbackDirectFailed", error.message);
        }
      } else {
        outputFallback = t("fallbackDirectUnsupported");
      }
    } else if (outputMode === "canvasVideo") {
      // A missing canvas or an engine without GPU-resident frames falls back to the encoder.
      if (supportsCanvas() && options.canvas && options.frames) {
        try { return NativeRifeCanvasOutput.create(options); }
        catch (error) {
          signal?.throwIfAborted();
          outputFallback = t("fallbackCanvasFailed", error.message);
        }
      } else {
        outputFallback = t("fallbackCanvasUnsupported");
      }
    }
    return createMse(options, outputFallback);
  }

  async function createMse({video, width, height, fps, playbackRate = 1, onError, signal}, outputFallback) {
    if (!globalThis.MediaSource || !globalThis.VideoEncoder || !globalThis.VideoFrame) {
      throw permanent(t("webcodecsUnavailable"));
    }
    const { config, mime } = await chooseCodec(width, height, fps);
    signal?.throwIfAborted();
    // Both playback surfaces already produce full-range sRGB VideoFrames.
    // Retimestamp those frames without a second full-resolution canvas copy.
    let conversion;
    function inputForEncoder(image) {
      if (image instanceof VideoFrame && image.displayWidth === width && image.displayHeight === height) {
        const color = image.colorSpace;
        if (color.matrix === "rgb" && color.fullRange && color.primaries === "bt709" &&
            color.transfer === "iec61966-2-1") return image;
      }
      if (!conversion) {
        conversion = new OffscreenCanvas(width, height).getContext("2d", { alpha: false, colorSpace: "srgb" });
        if (!conversion) throw new Error(t("encodingSurfaceFailed"));
      }
      conversion.drawImage(image, 0, 0, width, height);
      return conversion.canvas;
    }
    const source = new MediaSource();
    const url = URL.createObjectURL(source);
    const listeners = new AbortController();
    const listen = (el, name, fn) => el.addEventListener(name, fn, { signal: listeners.signal });
    let encoder, buffer, closed = false;
    let queuedBytes = 0, submitted = 0, dropped = 0, sequence = 0;
    let firstTime = null, lastInput = -1, lastKey = -Infinity, previousTime = 0;
    let pending = null, init = null, lastTrim = 0, lastCatchup = 0;
    // The <video> plays its own timeline at the source's rate, times a little more while too much
    // is buffered ahead of it.
    let rate = playbackRate, catchup = 1;
    const queue = [];
    const isAvc = config.codec.startsWith("avc1");
    // Chromium's AVC decoder needs more preroll than its VP8 decoder. Seeking
    // into the last few samples repeatedly causes stalls even with perfect input.
    const targetLead = (isAvc ? 10 : 2) / fps + 0.04;

    function close() {
      if (closed) return;
      closed = true;
      listeners.abort();
      signal?.removeEventListener("abort", close);
      if (encoder && encoder.state !== "closed") encoder.close();
      pending = null;
      if (conversion) conversion.canvas.width = conversion.canvas.height = 1;
      queue.length = 0;
      if (source.readyState === "open") {
        try {
          if (buffer?.updating) buffer.abort();
          source.endOfStream();
        } catch { /* MSE may already be detached. */ }
      }
      if (video.getAttribute("src") === url) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      URL.revokeObjectURL(url);
    }

    function fail(error) {
      if (closed) return;
      close();
      onError?.(error instanceof Error ? error : new Error(String(error)));
    }

    function pump() {
      if (closed || !buffer || buffer.updating || source.readyState !== "open") return;
      try {
        // Only prune well behind the playhead. One keyframe is requested per second.
        const time = video.currentTime;
        if (time - lastTrim > 4) {
          const ranges = buffer.buffered;
          if (ranges.length && ranges.start(0) < time - 3.5) {
            lastTrim = time;
            buffer.remove(0, time - 3);
            return;
          }
        }
        if (queue.length) {
          const bytes = queue.shift();
          queuedBytes -= bytes.byteLength;
          buffer.appendBuffer(bytes);
        }
      } catch (error) { fail(error); }
    }

    function enqueue(bytes) {
      queuedBytes += bytes.byteLength;
      if (queue.length >= 120 || queuedBytes > 32 * 1024 * 1024) {
        // No fault that passes: playback.js keeps the original for this video.
        throw Object.assign(new Error(t("outputOverrun")), { original: true });
      }
      queue.push(bytes);
      pump();
    }

    function receive(chunk, metadata) {
      if (closed) return;
      try {
        const previous = pending;
        pending = chunk;
        if (previous) {
          const duration = chunk.timestamp - previous.timestamp;
          if (duration <= 0) throw new Error(t("encoderReordered"));
          if (isAvc) enqueue(avcFragment(previous, duration, ++sequence));
          else {
            enqueue(vp8Cluster(previous, duration, previousTime));
            previousTime = previous.timestamp;
          }
          if (closed) return;
        }
        const description = metadata.decoderConfig?.description;
        if (!init || (isAvc && description)) {
          const spec = description && new Uint8Array(description);
          if (isAvc && !spec?.length) throw new Error(t("avcConfigMissing"));
          if (!init || spec.length !== init.length || !spec.every((x, i) => x === init[i])) {
            init = isAvc ? spec.slice() : new Uint8Array(0);
            const colors = metadata.decoderConfig?.colorSpace ?? {};
            enqueue(isAvc ? avcInit(width, height, init, colors) : vp8Init(width, height, fps, colors));
          }
        }
      } catch (error) { fail(error); }
    }

    function canWrite() {
      return !closed && encoder.encodeQueueSize < 6 && queue.length <= 24;
    }

    function follow() {
      const speed = Math.min(16, rate * catchup);
      if (video.playbackRate !== speed) video.playbackRate = speed;
    }

    // The buffered lead and its limits count media time, as the samples do, so they hold at any
    // rate; only the pace of the <video> changes, at once and with the catch-up it had.
    function setPlaybackRate(next) {
      if (!(next > 0) || !Number.isFinite(next)) throw new RangeError(`Invalid playback rate: ${next}`);
      if (next === rate || closed) return;
      rate = next;
      video.defaultPlaybackRate = rate;
      follow();
    }

    function write(image, timestampUs, durationUs = Math.round(clock / fps)) {
      if (closed || !Number.isFinite(timestampUs) || !(durationUs > 0)) return false;
      const time = Math.round(timestampUs);
      if (time <= lastInput || !canWrite()) {
        dropped++;
        return false;
      }
      let frame;
      try {
        if (firstTime === null) firstTime = time;
        const relative = time - firstTime;
        frame = new VideoFrame(inputForEncoder(image), {
          timestamp: relative, duration: Math.round(durationUs), alpha: "discard"
        });
        const keyFrame = relative - lastKey >= clock;
        encoder.encode(frame, { keyFrame });
        if (keyFrame) lastKey = relative;
        lastInput = time;
        submitted++;
        return true;
      } catch (error) {
        fail(error);
        return false;
      } finally { frame?.close(); }
    }

    try {
      // sourceopen is fired only after the attached <video> starts loading the blob.
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(t("outputInitTimeout"))), 5000);
        const open = () => finish();
        const cancel = () => finish(new DOMException("Cancelled", "AbortError"));
        function finish(error) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          source.removeEventListener("sourceopen", open);
          error ? reject(error) : resolve();
        }
        source.addEventListener("sourceopen", open, { once: true });
        signal?.addEventListener("abort", cancel, { once: true });
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.defaultPlaybackRate = playbackRate;
        video.src = url;
        video.load();
      });
      signal?.throwIfAborted();
      buffer = source.addSourceBuffer(mime);
      source.duration = Infinity;
      listen(buffer, "error", () => fail(new Error(t("decodeFailed"))));
      listen(video, "error", () => fail(new Error(video.error?.message || t("playbackError"))));
      listen(buffer, "updateend", () => {
        if (closed) return;
        const ranges = video.seeking ? null : buffer.buffered;
        if (ranges?.length) {
          const end = ranges.end(ranges.length - 1);
          const lead = end - video.currentTime;
          if (lead > Math.max(0.8, targetLead + 0.4) && performance.now() - lastCatchup > 1500) {
            lastCatchup = performance.now();
            video.currentTime = Math.max(ranges.start(ranges.length - 1), end - targetLead);
          } else if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
            // Relative to the source's playback clock, consume excess buffered video
            // gradually; repeated seeks force the AVC decoder to preroll again.
            catchup = lead > targetLead + 0.10 ? 1.06 : lead > targetLead + 0.05 ? 1.02 : 1;
            follow();
          }
        }
        pump();
      });
      encoder = new VideoEncoder({ output: receive, error: fail });
      encoder.configure(config);
      video.play().catch(fail);
      signal?.addEventListener("abort", close, { once: true });
    } catch (error) {
      close();
      throw error;
    }
    function stats() {
      const quality = video.getVideoPlaybackQuality();
      return {
        outputMode: "compatibility", outputFallback, codec: config.codec, submitted, dropped,
        presented: Math.max(0, quality.totalVideoFrames - quality.droppedVideoFrames),
        firstTimestampUs: firstTime
      };
    }
    return { canWrite, write, stats, close, setPlaybackRate };
  }

  globalThis.YTRifeNativeOutput = Object.freeze({create, supportsDirect, supportsCanvas});
})();
