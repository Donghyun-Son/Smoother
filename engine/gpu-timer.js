// GPU timing of the work behind each interpolated frame. The engines' own sums are for the
// benchmark only (tests/benchmark-probe.js sets globalThis.SmootherProfiling before an engine is
// created); playback's GPU-resident path times every render it starts, to know how far ahead
// to start the next one.
(() => {
  'use strict';
  const enabled = () => globalThis.SmootherProfiling === true;

  // On Metal, empty compute passes in separate submissions can leave both timestamps
  // at zero. Profiling captures this way can also lose the device. Check shared devices
  // as well as adapters, since ONNX Runtime requests its own features.
  function canTime(gpu) {
    const info = gpu.info ?? gpu.adapterInfo;
    return gpu.features?.has('timestamp-query') && info?.vendor !== 'apple' &&
      !info?.architecture?.startsWith('metal-') && globalThis.navigator?.userAgentData?.platform !== 'macOS';
  }

  function features(adapter, required) {
    return canTime(adapter) ? [...required, 'timestamp-query'] : required;
  }

  // Sums the CPU time up to the final submit, the wait from that submit until the queue is
  // done, and, with timestamp queries, the GPU span from the first command to the last. An
  // empty pass at either end brackets the work in between, uploads included. Spans that
  // overlap a pending readback are skipped rather than allocating more buffers.
  // With {always: true} it times whether profiling or not, and onSample(ms) receives each GPU span.
  function create(device, {always = false, onSample} = {}) {
    if (!always && !enabled()) return null;
    const totals = {count: 0, encodeMs: 0, waitMs: 0, gpuCount: 0, gpuMs: 0};
    const slots = 4;
    const reads = [];
    let querySet = null, resolve = null, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      querySet?.destroy();
      resolve?.destroy();
      for (const read of reads) read.buffer.destroy();
    }
    try {
      if (canTime(device)) {
        querySet = device.createQuerySet({type: 'timestamp', count: 2 * slots});
        // Each resolve has to start on a 256-byte boundary.
        resolve = device.createBuffer({size: 256 * slots, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
        for (let i = 0; i < slots; i++) {
          reads.push({busy: false,
            buffer: device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST})});
        }
      }
    } catch (error) {
      close();
      throw error;
    }
    let next = 0;
    function mark(encoder, index, end) {
      const writes = end ? {querySet, endOfPassWriteIndex: index} : {querySet, beginningOfPassWriteIndex: index};
      encoder.beginComputePass({timestampWrites: writes}).end();
    }
    return {
      close,
      start() {
        if (closed) return null;
        const call = {started: performance.now(), submitted: null, slot: -1, finished: false};
        if (querySet && !reads[next].busy) {
          call.slot = next;
          const encoder = device.createCommandEncoder();
          mark(encoder, 2 * call.slot, false);
          device.queue.submit([encoder.finish()]);
          reads[call.slot].busy = true;
          next = (next + 1) % slots;
        }
        return call;
      },
      // Close the span in the encoder of the final submit.
      stop(call, encoder) {
        if (closed || call.slot < 0) return;
        mark(encoder, 2 * call.slot + 1, true);
        encoder.resolveQuerySet(querySet, 2 * call.slot, 2, resolve, 256 * call.slot);
        encoder.copyBufferToBuffer(resolve, 256 * call.slot, reads[call.slot].buffer, 0, 16);
      },
      submitted(call) { call.submitted = performance.now(); },
      done(call, fallbackMs) {
        if (closed) return;
        const now = performance.now();
        call.finished = true;
        totals.count++;
        totals.encodeMs += call.submitted - call.started;
        totals.waitMs += now - call.submitted;
        if (call.slot < 0) return;
        const read = reads[call.slot];
        read.buffer.mapAsync(GPUMapMode.READ).then(() => {
          if (closed) return;
          const [begin, end] = new BigUint64Array(read.buffer.getMappedRange());
          read.buffer.unmap();
          read.busy = false;
          if (end > begin) {
            const ms = Number(end - begin) / 1e6;
            totals.gpuCount++;
            totals.gpuMs += ms;
            onSample?.(ms);
          } else if (fallbackMs != null) onSample?.(fallbackMs);
        }, () => {
          read.busy = false;
          if (!closed && fallbackMs != null) onSample?.(fallbackMs);
        });
      },
      // A call that never reached done() leaves no readback pending.
      failed(call) {
        if (call?.slot >= 0 && !call.finished) reads[call.slot].busy = false;
      },
      totals: () => ({...totals}),
    };
  }

  globalThis.SmootherGpuTimer = Object.freeze({features, create});
})();
