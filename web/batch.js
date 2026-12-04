import { t } from './i18n.js';
import { BATCH_LIMITS, acceptFiles, safeOutputName, createBatchArchive } from './core/batch.js';

const $ = id => document.getElementById(id);

// Only one source bitmap is decoded at a time. Cards retain a small PNG, not
// full-sized decoded originals or independently playing animation elements.
async function thumbnail(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const factor = Math.min(1, 128 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * factor));
    const height = Math.max(1, Math.round(bitmap.height * factor));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = false;
    context.drawImage(bitmap, 0, 0, width, height);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally { bitmap.close(); }
}

// Encoded results only: decoded image/frame buffers stay in the worker. Count
// every retained buffer (including diagnostics), with shared buffers counted once.
function retainedBytes(value, seen = new Set()) {
  if (ArrayBuffer.isView(value)) return retainedBytes(value.buffer, seen);
  if (value instanceof ArrayBuffer) {
    if (seen.has(value)) return 0;
    seen.add(value); return value.byteLength;
  }
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value).reduce((sum, child) => sum + retainedBytes(child, seen), 0);
}

const colorOptions = ['colors', 'palette', 'color_mode', 'no_semitransparent'];
function settingsKey(settings, omitColors = false) {
  const value = { ...settings, config: { ...settings?.config } };
  if (omitColors) for (const key of colorOptions) delete value.config[key];
  return JSON.stringify(value, (_, child) => child && typeof child === 'object' && !Array.isArray(child)
    ? Object.fromEntries(Object.keys(child).sort().map(key => [key, child[key]])) : child);
}

/** Coordinates files and their UI; all pixel processing uses the existing worker. */
export class BatchQueue {
  constructor(actions) {
    this.actions = actions;
    this.items = []; this.active = false; this.selected = null;
    this.running = false; this.packing = false; this.version = 0;
    this.runningSingle = false; this.planned = []; this.thumbnailTask = null;
    this.downloadUrl = null;
    $('batch-clear').onclick = () => this.clear();
    $('batch-download').onclick = () => this.downloadAll();
  }
  get locked() { return this.running || this.packing; }
  get hasGif() { return this.items.some(item => item.animation || /\.gif$/i.test(item.file.name) || item.file.type === 'image/gif' || item.data?.type === 'animation'); }
  get completed() { return this.items.filter(item => item.state === 'done'); }
  get current() { return Math.max(1, this.items.findIndex(item => item.state === 'running') + 1); }

  add(files) {
    if (this.actions.isBusy()) return;
    const { accepted, rejected } = acceptFiles(files, this.items.map(item => item.file));
    if (accepted.length) {
      this.active = true;
      const additions = accepted.map(file => ({ file, state: 'pending', data: null, error: '', name: '' }));
      this.items.push(...additions);
      this.select(additions[0]);
    }
    this.render();
    if (rejected.length) {
      const key = rejected.some(item => item.reason === 'limit') ? 'batchLimit'
        : rejected.some(item => item.reason === 'largeFile') ? 'largeFile' : 'batchInvalid';
      this.actions.status(key, 'error');
    }
  }
  select(item) {
    if (this.actions.isBusy() || !this.items.includes(item)) return;
    this.selected = item;
    this.actions.select(item);
    this.render();
  }
  remove(item) {
    if (this.actions.isBusy()) return;
    this.releaseThumbnail(item);
    this.items = this.items.filter(entry => entry !== item);
    if (!this.items.length) { this.clear(); return; }
    if (this.selected === item) this.select(this.items[0]);
    this.render();
  }
  clear() {
    if (this.actions.isBusy()) return;
    for (const item of this.items) this.releaseThumbnail(item);
    this.items = []; this.selected = null; this.active = false;
    this.releaseDownload(); this.actions.clear(); this.render();
  }
  invalidate({ colorsOnly = false, only = null } = {}) {
    if (!this.active || this.locked) return;
    if (only && !this.items.includes(only)) return;
    for (const item of only ? [only] : this.items) this.invalidateItem(item, colorsOnly);
    this.releaseDownload(); this.render();
  }
  invalidateItem(item, colorsOnly = false) {
    item.recolorNeeded = colorsOnly && item.data?.type === 'result';
    item.state = 'pending'; item.error = '';
    if (!item.recolorNeeded) item.data = null;
  }
  releaseThumbnail(item) {
    if (item.thumbnailUrl) URL.revokeObjectURL(item.thumbnailUrl);
    item.thumbnailUrl = null; item.thumbnailReference = null;
    item.thumbnailImage = null; item.thumbnailState = null;
  }
  renderThumbnail(item) {
    const restored = item.state === 'done' && item.data;
    const reference = restored ? (item.data.gif || item.data.native) : item.file;
    if (reference !== item.thumbnailReference) {
      this.releaseThumbnail(item);
      item.thumbnailReference = reference; item.thumbnailState = 'waiting';
      item.thumbnailMime = restored && item.data.type === 'animation' ? 'image/gif' : 'image/png';
    }
    const frame = document.createElement('span'); frame.className = 'batch-thumbnail-frame';
    const image = document.createElement('img'); image.className = 'batch-thumbnail';
    image.alt = ''; image.draggable = false; image.decoding = 'async'; image.loading = 'lazy';
    image.hidden = !item.thumbnailUrl;
    if (item.thumbnailUrl) image.src = item.thumbnailUrl;
    item.thumbnailImage = image; frame.append(image); return frame;
  }
  queueThumbnails() {
    if (this.thumbnailTask || this.locked || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return;
    const item = this.items.find(entry => entry.thumbnailState === 'waiting');
    if (!item) return;
    const reference = item.thumbnailReference;
    item.thumbnailState = 'loading';
    const source = reference instanceof Blob ? reference : new Blob([reference], { type: item.thumbnailMime });
    this.thumbnailTask = thumbnail(source).then(blob => {
      if (!this.items.includes(item) || item.thumbnailReference !== reference) return;
      item.thumbnailState = 'ready'; item.thumbnailUrl = URL.createObjectURL(blob);
      item.thumbnailImage.src = item.thumbnailUrl; item.thumbnailImage.hidden = false;
    }).catch(() => {
      // A damaged/unsupported file can still be selected and report its normal
      // processing error. A failed thumbnail never stops the image queue.
      if (item.thumbnailReference === reference) item.thumbnailState = 'failed';
    }).finally(() => {
      this.thumbnailTask = null; this.queueThumbnails();
    });
  }
  render() {
    $('batch-panel').hidden = !this.active;
    if (!this.active) return;
    const locked = this.actions.isBusy(), done = this.completed.length;
    const failed = this.items.filter(item => item.state === 'failed').length;
    $('batch-summary').textContent = t('batchSummary', { done, total: this.items.length, failed });
    $('batch-progress').max = Math.max(1, this.items.length);
    $('batch-progress').value = this.items.filter(item => ['done', 'failed', 'cancelled'].includes(item.state)).length;
    for (const id of ['batch-add', 'batch-clear']) $(id).disabled = locked;
    $('batch-download').disabled = locked || !done;
    const rows = this.items.map(item => {
      const row = document.createElement('li'); row.className = 'batch-item'; row.dataset.state = item.state;
      row.setAttribute('aria-current', String(item === this.selected));
      const select = document.createElement('button'); select.type = 'button'; select.className = 'batch-select';
      select.disabled = locked; select.title = t('batchView'); select.onclick = () => this.select(item);
      const name = document.createElement('span'); name.className = 'batch-name'; name.textContent = item.file.name;
      const status = document.createElement('span'); status.className = 'batch-status';
      const stateKey = { pending: 'batchPending', running: 'batchRunning', done: 'batchDone', failed: 'batchFailed', cancelled: 'batchCancelled' }[item.state];
      let details = t(stateKey);
      if (item.data && item.state === 'done') {
        const meta = item.data.meta, gif = item.data.type === 'animation';
        const size = gif ? [meta.width, meta.height] : meta.grid.output_size.map(value => value * this.actions.scale());
        details += ` · ${size.join(' × ')} · ${gif ? 'GIF' : 'PNG'}`;
        if (gif) details += ` · ${t('animationFrames', { count: meta.frames })}`;
      }
      status.textContent = item.error ? `${details} · ${item.error}` : details;
      select.append(this.renderThumbnail(item), name, status);
      const download = document.createElement('button'); download.type = 'button'; download.className = 'batch-item-download';
      download.textContent = t('batchDownloadItem'); download.disabled = locked || item.state !== 'done';
      download.onclick = () => this.downloadOne(item);
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'batch-item-remove';
      remove.textContent = '×'; remove.title = t('batchRemove'); remove.setAttribute('aria-label', `${t('batchRemove')}: ${item.file.name}`);
      remove.disabled = locked; remove.onclick = () => this.remove(item);
      const actions = document.createElement('div'); actions.className = 'batch-item-actions';
      actions.append(download, remove); row.append(select, actions); return row;
    });
    $('batch-list').replaceChildren(...rows);
    this.queueThumbnails();
  }
  async start(settings, { only = null } = {}) {
    if (this.actions.isBusy() || !this.items.length) return;
    if (only && !this.items.includes(only)) return;
    // Each result keeps the settings that produced it. Processing one file does
    // not invalidate its neighbours; processing all updates only outdated or
    // unfinished entries. An explicit all-run with nothing outdated reruns all.
    const allComplete = this.completed.length === this.items.length;
    let changed = false;
    for (const item of only ? [only] : this.items) {
      if (!item.data || settingsKey(item.settings) === settingsKey(settings)) continue;
      changed = true;
      this.invalidateItem(item, settingsKey(item.settings, true) === settingsKey(settings, true));
    }
    if (!only && allComplete && !changed) this.invalidate();
    const version = ++this.version, usedNames = new Set(this.items.filter(item => item.name).map(item => item.name));
    this.running = true; this.runningSingle = !!only;
    this.planned = only ? [only] : this.items.filter(item => item.state !== 'done');
    let bytes = this.items.reduce((sum, item) => sum + retainedBytes(item.data), 0);
    this.actions.lock();
    for (const item of this.planned) {
      if (version !== this.version) break;
      item.state = 'running'; item.error = ''; this.selected = item;
      this.actions.select(item); this.render();
      try {
        const previousSize = retainedBytes(item.data);
        const data = item.recolorNeeded ? await this.actions.recolor(item.data, settings)
          : await this.actions.process(item.file, settings);
        if (version !== this.version) break;
        const size = retainedBytes(data);
        if (bytes - previousSize + size > BATCH_LIMITS.maxResultBytes) throw new Error(t('batchResultLimit'));
        bytes += size - previousSize; item.data = data; item.state = 'done'; item.recolorNeeded = false;
        item.settings = structuredClone(settings);
        if (!item.name) item.name = safeOutputName(item.file.name, data.type === 'animation' ? 'gif' : 'png', usedNames);
        item.data.meta.name = item.name;
        this.actions.select(item);
      } catch (error) {
        if (version !== this.version) break;
        bytes -= retainedBytes(item.data); item.data = null; item.recolorNeeded = false;
        item.state = 'failed'; item.error = error.message;
      }
      this.render();
    }
    if (version !== this.version) return;
    const single = this.runningSingle;
    this.running = this.runningSingle = false; this.planned = [];
    this.actions.unlock(); this.render();
    if (single) this.actions.status(only.state === 'done' ? 'batchCurrentDone' : 'batchCurrentFailed',
      only.state === 'done' ? '' : 'error', { name: only.file.name, detail: only.error });
    else this.actions.status('batchFinished', '', { done: this.completed.length,
      failed: this.items.filter(item => item.state === 'failed').length });
  }
  cancel() {
    if (!this.locked) return;
    this.version++;
    if (this.running) for (const item of this.planned) {
      if (['running', 'pending'].includes(item.state)) item.state = 'cancelled';
    }
    this.running = this.packing = this.runningSingle = false; this.planned = [];
    this.render();
  }
  releaseDownload() {
    if (this.downloadUrl) URL.revokeObjectURL(this.downloadUrl);
    this.downloadUrl = null;
  }
  save(bytes, name, mime) {
    this.releaseDownload();
    this.downloadUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const link = document.createElement('a'); link.href = this.downloadUrl; link.download = name;
    document.body.append(link); link.click(); link.remove();
    // Desktop adapters fetch the blob asynchronously; release it on the next
    // download or queue clear, not immediately after the click.
  }
  async exported(item, scale) {
    return item.data.type === 'animation' ? item.data.gif
      : scale === 1 ? item.data.native : this.actions.export(item.data.native, scale);
  }
  async downloadOne(item) {
    if (this.actions.isBusy() || item.state !== 'done') return;
    if (item.data.type === 'animation' && this.actions.downloadAnimation) {
      await this.actions.downloadAnimation(item); return;
    }
    const version = ++this.version;
    this.packing = true; this.actions.lock();
    try {
      const bytes = await this.exported(item, this.actions.scale());
      if (version === this.version) this.save(bytes, item.name, item.data.type === 'animation' ? 'image/gif' : 'image/png');
    } catch (error) { if (version === this.version) this.actions.status('failed', 'error', { detail: error.message }); }
    finally { if (version === this.version) { this.packing = false; this.actions.unlock(); this.render(); } }
  }
  async downloadAll() {
    if (this.actions.isBusy() || !this.completed.length) return;
    const version = ++this.version, entries = [], scale = this.actions.scale();
    this.packing = true; this.actions.lock(); this.actions.status('batchExporting', 'busy');
    try {
      let bytes = 0;
      for (const item of this.completed) {
        const output = await this.exported(item, scale);
        if (version !== this.version) return;
        bytes += output.byteLength + (item.data.debugZip?.byteLength || 0);
        if (bytes > BATCH_LIMITS.maxArchiveBytes) throw new Error(t('batchArchiveLimit'));
        entries.push({ name: item.name, bytes: output, debugZip: item.data.debugZip });
      }
      // Give the progress label a frame to paint before calculating ZIP checksums.
      await new Promise(resolve => setTimeout(resolve, 0));
      if (version !== this.version) return;
      this.save(createBatchArchive(entries), 'RealPixelArt.zip', 'application/zip');
      this.actions.status('batchExported');
    } catch (error) {
      if (version === this.version) this.actions.status('failed', 'error', {
        detail: error.code === 'batch_archive_limit' ? t('batchArchiveLimit') : error.message });
    } finally { if (version === this.version) { this.packing = false; this.actions.unlock(); this.render(); } }
  }
}
