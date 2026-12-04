import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { BatchQueue } from '../batch.js';
import { BATCH_LIMITS } from '../core/batch.js';
import { unzipStored } from '../core/tools.js';

// The queue needs only basic DOM nodes. Pixel decoding and the real browser
// remain covered separately; here worker replies are independently controlled.
class Element {
  constructor(tag = 'div') { this.tagName = tag; this.dataset = {}; this.children = []; this.attributes = {}; }
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  click() { this.onclick?.(); }
  remove() {}
}
const originalDocument = globalThis.document;
after(() => { if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument; });

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const file = (name) => ({ name, size: 64, type: /\.gif$/i.test(name) ? 'image/gif' : 'image/png' });
function png(bytes = new Uint8Array([1, 2]).buffer) {
  return { type: 'result', native: bytes, base: bytes, output: bytes, meta: { grid: { output_size: [4, 3] } } };
}
function gif() {
  return { type: 'animation', gif: new Uint8Array([3, 4]).buffer, meta: { width: 4, height: 3, frames: 2 } };
}

function harness(overrides = {}) {
  const nodes = new Map(), events = [], saved = [];
  globalThis.document = {
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); },
    createElement(tag) { return new Element(tag); }, body: new Element('body'),
  };
  let busy = false, scale = 1;
  const actions = {
    isBusy: () => busy,
    lock() { busy = true; events.push(['lock']); },
    unlock() { busy = false; events.push(['unlock']); },
    scale: () => scale,
    select(item) { events.push(['select', item.file.name, item.state]); },
    clear() { events.push(['clear']); },
    status(...values) { events.push(['status', ...values]); },
    async process() { return png(); },
    async export(bytes, requestedScale) { events.push(['export', requestedScale]); return bytes; },
    ...overrides,
  };
  const queue = new BatchQueue(actions);
  queue.save = (bytes, name, mime) => saved.push({ bytes, name, mime });
  return { queue, actions, events, saved, nodes, setScale(value) { scale = value; } };
}

test('batch starts only one job at a time, continues after an error, and keeps independent results', async () => {
  const replies = [deferred(), deferred(), deferred()], calls = [];
  const h = harness({ process(input, settings) { calls.push([input.name, settings]); return replies[calls.length - 1].promise; } });
  const settings = { config: { sampling: 'center' }, debug: true };
  h.queue.add([file('first.jpg'), file('broken.png'), file('walk.gif')]);
  const run = h.queue.start(settings);
  assert.deepEqual(calls.map(call => call[0]), ['first.jpg']);
  assert.deepEqual(h.queue.items.map(item => item.state), ['running', 'pending', 'pending']);
  assert.equal(h.nodes.get('batch-download').disabled, true);
  replies[0].resolve(png()); await tick();
  assert.deepEqual(calls.map(call => call[0]), ['first.jpg', 'broken.png']);
  assert.equal(h.queue.items[0].data.meta.name, 'first.png');
  replies[1].reject(new Error('Invalid PNG')); await tick();
  assert.deepEqual(calls.map(call => call[0]), ['first.jpg', 'broken.png', 'walk.gif']);
  replies[2].resolve(gif()); await run;
  assert.ok(calls.every(call => call[1] === settings));
  assert.deepEqual(h.queue.items.map(item => item.state), ['done', 'failed', 'done']);
  assert.equal(h.queue.items[1].error, 'Invalid PNG');
  assert.deepEqual(h.queue.completed.map(item => item.name), ['first.png', 'walk.gif']);
  assert.equal(h.nodes.get('batch-download').disabled, false);
  assert.equal(h.nodes.get('batch-progress').value, 3);
  assert.deepEqual(h.events.at(-1), ['status', 'batchFinished', '', { done: 2, failed: 1 }]);
});

test('batch locks additions/removals while running and gives duplicate inputs unique download names', async () => {
  const pending = deferred();
  let count = 0;
  const h = harness({ process() { return ++count === 1 ? pending.promise : Promise.resolve(png()); } });
  h.queue.add([file('Sprite.jpg'), file('sprite.png')]);
  const first = h.queue.items[0], run = h.queue.start({});
  h.queue.add([file('ignored.png')]); h.queue.remove(first); h.queue.clear();
  assert.equal(h.queue.items.length, 2);
  pending.resolve(png()); await run;
  assert.deepEqual(h.queue.completed.map(item => item.name), ['Sprite.png', 'sprite (2).png']);
  await h.queue.downloadOne(h.queue.items[1]);
  assert.equal(h.saved[0].name, 'sprite (2).png');
  assert.equal(h.saved[0].mime, 'image/png');
});

test('cancelling rejects the in-flight adapter request without losing completed downloads', async () => {
  const pending = deferred(); let calls = 0;
  const h = harness({ process() { return ++calls === 1 ? Promise.resolve(png()) : pending.promise; } });
  h.queue.add([file('finished.png'), file('running.png'), file('waiting.png')]);
  const run = h.queue.start({}); await tick();
  assert.equal(calls, 2);
  h.queue.cancel();
  pending.reject(new Error('Cancelled by user')); h.actions.unlock();
  await run;
  assert.equal(calls, 2, 'cancelled queue must not start the next file');
  assert.deepEqual(h.queue.items.map(item => item.state), ['done', 'cancelled', 'cancelled']);
  assert.equal(h.queue.locked, false);
  assert.ok(!h.events.some(event => event[1] === 'batchFinished'));
  await h.queue.downloadOne(h.queue.items[0]);
  assert.equal(h.saved[0].name, 'finished.png');
  assert.deepEqual([...new Uint8Array(h.saved[0].bytes)], [1, 2]);
});

test('a late result after cancellation cannot overwrite a new queue run', async () => {
  const oldReply = deferred(), newReply = deferred(); let calls = 0;
  const h = harness({ process() { return ++calls === 1 ? oldReply.promise : newReply.promise; } });
  h.queue.add([file('sprite.png')]);
  const oldRun = h.queue.start({});
  h.queue.cancel(); h.actions.unlock();
  const newRun = h.queue.start({});
  const fresh = png(new Uint8Array([99]).buffer);
  newReply.resolve(fresh); await newRun;
  oldReply.resolve(png(new Uint8Array([1]).buffer)); await oldRun;
  assert.equal(h.queue.items[0].data, fresh);
  assert.equal(h.queue.items[0].state, 'done');
  assert.equal(h.events.filter(event => event[1] === 'batchFinished').length, 1);
});

test('settings invalidation removes stale downloads while adding files preserves previous results', async () => {
  const h = harness(); h.queue.add([file('first.png')]); await h.queue.start({});
  const first = h.queue.items[0], result = first.data;
  h.queue.add([file('next.png')]);
  assert.equal(first.state, 'done'); assert.equal(first.data, result);
  h.queue.invalidate();
  assert.ok(h.queue.items.every(item => item.state === 'pending' && item.data === null));
  assert.equal(h.nodes.get('batch-download').disabled, true);
  await h.queue.downloadOne(first); await h.queue.downloadAll();
  assert.equal(h.saved.length, 0);
});

test('result memory gate counts shared buffers once, includes diagnostics, and continues after overflow', async () => {
  const firstBytes = new ArrayBuffer(BATCH_LIMITS.maxResultBytes / 2);
  const secondBytes = new ArrayBuffer(BATCH_LIMITS.maxResultBytes / 2);
  const results = [png(firstBytes), { ...png(secondBytes), debugZip: new ArrayBuffer(1) }, png()];
  const h = harness({ async process() { return results.shift(); } });
  h.queue.add([file('shared.png'), file('too-large.png'), file('small.png')]);
  await h.queue.start({});
  assert.deepEqual(h.queue.items.map(item => item.state), ['done', 'failed', 'done']);
  assert.ok(h.queue.items[1].error.includes('128'));
  assert.equal(h.queue.items[1].data, null);
  assert.equal(h.queue.items[0].data.native, firstBytes);
});

test('download-all exports static images at the current scale and keeps GIF bytes and diagnostics', async () => {
  const replies = [png(), gif()]; replies[0].debugZip = new Uint8Array([8, 9]).buffer;
  const h = harness({ async process() { return replies.shift(); },
    async export(bytes, scale) { assert.equal(scale, 3); return new Uint8Array([6, 7]).buffer; } });
  h.queue.add([file('sprite.jpg'), file('walk.gif')]); await h.queue.start({}); h.setScale(3);
  await h.queue.downloadAll();
  assert.equal(h.saved[0].name, 'RealPixelArt.zip');
  assert.equal(h.saved[0].mime, 'application/zip');
  const contents = unzipStored(h.saved[0].bytes);
  assert.deepEqual(Object.keys(contents), ['sprite.png', 'debug/sprite.zip', 'walk.gif']);
  assert.deepEqual([...contents['sprite.png']], [6, 7]);
  assert.deepEqual([...contents['walk.gif']], [3, 4]);
  assert.deepEqual([...contents['debug/sprite.zip']], [8, 9]);
  assert.equal(h.queue.completed.length, 2);
});

test('cancelled export ignores late bytes and leaves results available for another download', async () => {
  const pending = deferred();
  const h = harness({ export() { return pending.promise; } });
  h.queue.add([file('sprite.png')]); await h.queue.start({}); h.setScale(2);
  const download = h.queue.downloadAll();
  h.queue.cancel(); h.actions.unlock(); pending.resolve(new Uint8Array([5]).buffer); await download;
  assert.equal(h.saved.length, 0); assert.equal(h.queue.completed.length, 1);
  h.setScale(1); await h.queue.downloadOne(h.queue.items[0]);
  assert.equal(h.saved.length, 1); assert.equal(h.saved[0].name, 'sprite.png');
});

test('removing the selected file selects the remaining result, then clearing releases the queue', async () => {
  const h = harness(); h.queue.add([file('a.png'), file('b.png')]); await h.queue.start({});
  const first = h.queue.items[0]; h.queue.remove(h.queue.selected);
  assert.equal(h.queue.selected, first); assert.equal(h.queue.completed.length, 1);
  h.queue.clear();
  assert.equal(h.queue.active, false); assert.equal(h.queue.selected, null); assert.deepEqual(h.queue.items, []);
  assert.equal(h.nodes.get('batch-panel').hidden, true);
});

test('resuming a stopped batch retries unfinished work and preserves earlier result names and bytes', async () => {
  const stopped = deferred(), calls = [];
  const h = harness({ process(input) {
    calls.push(input.name);
    return calls.length === 2 ? stopped.promise : Promise.resolve(png(new Uint8Array([calls.length]).buffer));
  } });
  h.queue.add([file('sprite.jpg'), file('sprite.png'), file('last.png')]);
  const interrupted = h.queue.start({}); await tick();
  const first = h.queue.items[0].data;
  h.queue.cancel(); h.actions.unlock(); stopped.reject(new Error('Stopped')); await interrupted;
  await h.queue.start({});
  assert.deepEqual(calls, ['sprite.jpg', 'sprite.png', 'sprite.png', 'last.png']);
  assert.equal(h.queue.items[0].data, first);
  assert.deepEqual(h.queue.completed.map(item => item.name), ['sprite.png', 'sprite (2).png', 'last.png']);
  assert.equal(h.queue.completed.length, 3);
});

test('adding files processes only additions, while Generate all on a completed queue reruns every file', async () => {
  const calls = [];
  const h = harness({ async process(input) { calls.push(input.name); return png(); } });
  h.queue.add([file('first.png')]); await h.queue.start({});
  const existing = h.queue.items[0].data;
  h.queue.add([file('second.png')]); await h.queue.start({});
  assert.deepEqual(calls, ['first.png', 'second.png']);
  assert.equal(h.queue.items[0].data, existing);
  await h.queue.start({});
  assert.deepEqual(calls, ['first.png', 'second.png', 'first.png', 'second.png']);
  assert.notEqual(h.queue.items[0].data, existing);
});

test('color-only changes reuse the restored static grid and base pixels, while GIFs are regenerated', async () => {
  const calls = [], recolors = [];
  const h = harness({
    async process(input) { calls.push(input.name); return input.name.endsWith('.gif') ? gif() : png(); },
    async recolor(data, settings) {
      recolors.push([data, settings]);
      return { ...data, native: new Uint8Array([settings.config.colors]).buffer, meta: { ...data.meta } };
    },
  });
  h.queue.add([file('sprite.png'), file('walk.gif')]); await h.queue.start({ config: {} });
  const original = h.queue.items[0].data, originalGif = h.queue.items[1].data;
  h.queue.invalidate({ colorsOnly: true });
  assert.equal(h.queue.items[0].data, original);
  assert.equal(h.queue.items[0].recolorNeeded, true);
  assert.equal(h.queue.items[1].data, null);
  assert.equal(h.nodes.get('batch-download').disabled, true);
  const settings = { config: { colors: 4 } };
  await h.queue.start(settings);
  assert.deepEqual(calls, ['sprite.png', 'walk.gif', 'walk.gif']);
  assert.equal(recolors.length, 1); assert.equal(recolors[0][0], original); assert.equal(recolors[0][1], settings);
  assert.equal(h.queue.items[0].data.meta.grid, original.meta.grid);
  assert.equal(h.queue.items[0].data.base, original.base);
  assert.notEqual(h.queue.items[1].data, originalGif);
  assert.deepEqual(h.queue.completed.map(item => item.name), ['sprite.png', 'walk.gif']);
  h.queue.invalidate({ colorsOnly: true }); await h.queue.start({ config: { colors: 8 } });
  assert.equal(recolors[1][0].base, original.base, 'repeated color edits retain the original unquantized pixels');
  h.queue.invalidate(); await h.queue.start({ config: { sampling: 'median' } });
  assert.deepEqual(calls.slice(-2), ['sprite.png', 'walk.gif'], 'grid/sampling changes still use full processing');
  assert.equal(recolors.length, 2);
});

test('color replacement budget includes other pending caches without counting the replaced result twice', async () => {
  const firstBytes = new ArrayBuffer(64 * 1024 * 1024), secondBytes = new ArrayBuffer(63 * 1024 * 1024);
  const outputs = [png(firstBytes), png(secondBytes)]; let recolors = 0;
  const h = harness({ async process() { return outputs.shift(); }, async recolor(data) {
    recolors++;
    return recolors === 1 ? { ...data } : { ...data, debugZip: new ArrayBuffer(2 * 1024 * 1024) };
  } });
  h.queue.add([file('first.png'), file('second.png')]); await h.queue.start({});
  h.queue.invalidate({ colorsOnly: true }); await h.queue.start({ config: { colors: 2 } });
  assert.deepEqual(h.queue.items.map(item => item.state), ['done', 'failed']);
  assert.equal(h.queue.items[0].data.native, firstBytes, 'replacing a same-size result must fit');
  assert.ok(h.queue.items[1].error.includes('128'));
  assert.equal(h.queue.items[1].data, null);
});

test('processing the current item leaves every other result and pending item untouched', async () => {
  const calls = [];
  const h = harness({ async process(input) { calls.push(input.name); return png(); } });
  h.queue.add([file('sprite.jpg'), file('sprite.png'), file('waiting.png')]);
  const first = h.queue.items[0], second = h.queue.items[1], waiting = h.queue.items[2];
  await h.queue.start({}, { only: first });
  const saved = first.data;
  await h.queue.start({}, { only: second });
  const name = second.name;
  await h.queue.start({}, { only: second });
  assert.deepEqual(calls, ['sprite.jpg', 'sprite.png', 'sprite.png']);
  assert.equal(first.data, saved); assert.equal(first.name, 'sprite.png');
  assert.equal(second.name, name); assert.equal(name, 'sprite (2).png');
  assert.equal(waiting.state, 'pending'); assert.equal(waiting.data, null);
  assert.equal(h.queue.selected, second); assert.equal(h.queue.runningSingle, false);
  assert.deepEqual(h.events.at(-1), ['status', 'batchCurrentDone', '', { name: 'sprite.png', detail: '' }]);
});

test('single-item cancellation does not mark unrelated pending entries as cancelled', async () => {
  const reply = deferred(), h = harness({ process() { return reply.promise; } });
  h.queue.add([file('left.png'), file('current.png'), file('right.png')]);
  const run = h.queue.start({}, { only: h.queue.items[1] });
  assert.equal(h.queue.runningSingle, true);
  h.queue.cancel(); h.actions.unlock(); reply.reject(new Error('Cancelled'));
  await run;
  assert.deepEqual(h.queue.items.map(item => item.state), ['pending', 'cancelled', 'pending']);
  assert.equal(h.queue.runningSingle, false);
});

test('single-item settings changes preserve neighbours, then all-processing updates only outdated results', async () => {
  const calls = [], h = harness({ async process(input, settings) { calls.push([input.name, settings.config.target_size]); return png(); } });
  const before = { config: { target_size: [4, 3] }, debug: false };
  const after = { config: { target_size: [3, 2] }, debug: false };
  h.queue.add([file('a.png'), file('b.png'), file('c.png')]); await h.queue.start(before);
  const [a, b, c] = h.queue.items, originalA = a.data, originalC = c.data;
  h.queue.invalidate({ only: b });
  assert.equal(a.state, 'done'); assert.equal(a.data, originalA);
  assert.equal(c.state, 'done'); assert.equal(c.data, originalC);
  await h.queue.start(after, { only: b }); const updatedB = b.data;
  assert.deepEqual(calls.slice(3).map(item => item[0]), ['b.png']);
  await h.queue.start(after);
  assert.deepEqual(calls.slice(4).map(item => item[0]), ['a.png', 'c.png']);
  assert.equal(b.data, updatedB); assert.deepEqual(a.settings, after); assert.deepEqual(c.settings, after);
  assert.notEqual(a.settings, after, 'snapshots must not share mutable UI configuration');
});

test('all-processing reconciles color-only settings with cached pixels including unchanged neighbours', async () => {
  const processed = [], recolored = [];
  const h = harness({ async process(input) { processed.push(input.name); return input.name.endsWith('.gif') ? gif() : png(); },
    async recolor(data, settings) { recolored.push([data.meta.name, settings.config.colors]); return { ...data, native: new Uint8Array([settings.config.colors]).buffer, meta: { ...data.meta } }; } });
  const first = { config: { sampling: 'center', colors: 16 }, debug: false };
  const second = { config: { colors: 8, sampling: 'center' }, debug: false }; // Property order is immaterial.
  h.queue.add([file('one.png'), file('two.png'), file('walk.gif')]); await h.queue.start(first);
  const [one, two] = h.queue.items, originalTwo = two.data;
  h.queue.invalidate({ colorsOnly: true, only: one }); await h.queue.start(second, { only: one });
  assert.equal(two.data, originalTwo); assert.equal(two.state, 'done');
  await h.queue.start(second);
  assert.deepEqual(processed, ['one.png', 'two.png', 'walk.gif', 'walk.gif']);
  assert.deepEqual(recolored, [['one.png', 8], ['two.png', 8]]);
  assert.equal(two.data.base, originalTwo.base);
});

test('GIF card download delegates to the frame chooser while ZIP keeps the full animation', async () => {
  const chosen = [];
  const h = harness({ async process() { return gif(); }, async downloadAnimation(item) { chosen.push(item); assert.equal(h.queue.packing, false); } });
  h.queue.add([file('walk.gif')]); await h.queue.start({});
  const item = h.queue.items[0]; await h.queue.downloadOne(item);
  assert.deepEqual(chosen, [item]); assert.equal(h.saved.length, 0);
  await h.queue.downloadAll();
  assert.deepEqual([...unzipStored(h.saved[0].bytes)['walk.gif']], [3, 4]);
});

test('a pending recolor is rebuilt if a later change requires a different grid', async () => {
  const calls = [];
  const h = harness({
    async process(input, settings) { calls.push([input.name, settings.config.target_size]); return png(); },
    async recolor() { assert.fail('a color cache from another grid cannot be reused'); },
  });
  const before = { config: { target_size: [4, 3], colors: 16 } };
  const after = { config: { target_size: [3, 2], colors: 8 } };
  h.queue.add([file('a.png'), file('b.png')]); await h.queue.start(before);
  const [a, b] = h.queue.items;
  h.queue.invalidate({ colorsOnly: true, only: a });
  h.queue.invalidate({ only: b });
  await h.queue.start(after);
  assert.deepEqual(calls, [['a.png', [4, 3]], ['b.png', [4, 3]], ['a.png', [3, 2]], ['b.png', [3, 2]]]);
  assert.deepEqual(a.settings, after); assert.deepEqual(b.settings, after);
});

test('thumbnails decode one bitmap at a time, cache bounded previews and release replaced URLs', async () => {
  const previousBitmap = globalThis.createImageBitmap, previousCanvas = globalThis.OffscreenCanvas;
  const make = URL.createObjectURL, revoke = URL.revokeObjectURL;
  const live = new Set(), sizes = []; let active = 0, maximum = 0, closed = 0, decodes = 0;
  try {
    URL.createObjectURL = () => { const url = `blob:thumb-${decodes}`; live.add(url); return url; };
    URL.revokeObjectURL = url => live.delete(url);
    globalThis.createImageBitmap = async () => {
      decodes++; maximum = Math.max(maximum, ++active);
      await tick();
      return { width: 1024, height: 512, close() { active--; closed++; } };
    };
    globalThis.OffscreenCanvas = class {
      constructor(width, height) { sizes.push([width, height]); }
      getContext() { return { drawImage() {} }; }
      async convertToBlob() { return new Blob([new Uint8Array([1])], { type: 'image/png' }); }
    };
    const h = harness(); h.queue.add([file('a.png'), file('b.png')]);
    while (h.queue.thumbnailTask) await h.queue.thumbnailTask;
    assert.equal(maximum, 1); assert.equal(decodes, 2); assert.equal(closed, 2);
    assert.deepEqual(sizes, [[128, 64], [128, 64]]); assert.equal(live.size, 2);
    h.queue.render(); h.queue.render(); assert.equal(decodes, 2, 'rerendering must reuse thumbnails');
    const secondUrl = h.queue.items[1].thumbnailUrl;
    await h.queue.start({}, { only: h.queue.items[0] });
    while (h.queue.thumbnailTask) await h.queue.thumbnailTask;
    assert.equal(decodes, 3); assert.equal(live.size, 2); assert.ok(live.has(secondUrl));
    h.queue.remove(h.queue.items[1]); assert.equal(live.size, 1);
    h.queue.clear(); assert.equal(live.size, 0);
  } finally {
    if (previousBitmap === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = previousBitmap;
    if (previousCanvas === undefined) delete globalThis.OffscreenCanvas; else globalThis.OffscreenCanvas = previousCanvas;
    URL.createObjectURL = make; URL.revokeObjectURL = revoke;
  }
});

test('clearing the queue during a thumbnail decode drops the late preview and closes the bitmap', async () => {
  const previousBitmap = globalThis.createImageBitmap, previousCanvas = globalThis.OffscreenCanvas;
  const reply = deferred(); let closed = false;
  try {
    globalThis.createImageBitmap = () => reply.promise;
    globalThis.OffscreenCanvas = class {
      getContext() { return { drawImage() {} }; }
      async convertToBlob() { return new Blob([new Uint8Array([1])]); }
    };
    const h = harness(); h.queue.add([file('removed.png')]);
    const item = h.queue.items[0], task = h.queue.thumbnailTask;
    h.queue.clear();
    reply.resolve({ width: 4, height: 3, close() { closed = true; } }); await task;
    assert.equal(closed, true); assert.equal(item.thumbnailUrl, null); assert.equal(h.queue.thumbnailTask, null);
  } finally {
    if (previousBitmap === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = previousBitmap;
    if (previousCanvas === undefined) delete globalThis.OffscreenCanvas; else globalThis.OffscreenCanvas = previousCanvas;
  }
});
