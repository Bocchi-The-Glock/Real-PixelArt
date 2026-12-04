import { t, translate, setLanguage, language, preference } from './i18n.js';
import { BatchQueue } from './batch.js';
import { acceptFiles } from './core/batch.js';
import { readAnimationMetadata } from './core/animation-metadata.js';
import { GifDialog } from './gif-dialog.js';

const $ = id => document.getElementById(id);
let file = null, worker = null, busy = false, operation = '', generation = 0, defaults = null;
let engine = { state: 'idle', key: 'starting', detail: '' };
let result = null, stale = false, urls = [], originalUrl = null, downloadUrl = null, previewUnavailable = false;
let palettes = [], colorTimer = null, colorDirty = false;
let frameCount = null; // Frames in the imported animation; null for a still image.
let fileRevision = 0;
const animationMetadata = new WeakMap();
let gifDialog = null;
let jobTimer = null;
let batch = null, batchJob = null;
const isBusy = () => busy || !!batch?.locked;
const previews = { original: { animated: false, paused: false, canvas: null }, result: { animated: false, paused: false, canvas: null } };
let colorCount = null, colorMaximum = 512, colorRevision = 0, pendingColorRevision = 0;
const colorMinimumStop = 200; // Short, distinct stops for Unlimited and 2.
const views = { original: { factor: null, x: 0, y: 0 }, result: { factor: null, x: 0, y: 0 } };
let status = { key: 'selectImage', kind: '', values: {} };
let theme = preference('realpixelart-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

function renderTheme() {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#101112' : '#f6f7f5';
  $('theme-toggle').title = t(theme === 'dark' ? 'day' : 'night');
  $('theme-toggle').setAttribute('aria-label', $('theme-toggle').title);
  $('theme-toggle').setAttribute('aria-pressed', String(theme === 'dark'));
  $('language-toggle').title = language === 'zh' ? 'Switch to English' : '切换中文';
  $('language-toggle').setAttribute('aria-label', $('language-toggle').title);
  $('language-label').textContent = language === 'zh' ? 'EN' : '中';
}
function renderState() {
  $('run').textContent = batch?.active
    ? t(batch.running && !batch.runningSingle ? 'batchGenerating' : 'processAll',
      { current: batch.current, total: batch.items.length })
    : t(busy && operation === 'process' ? 'generating' : 'generate');
  $('run-current').hidden = !batch?.active;
  $('run-current').textContent = t(batch?.runningSingle ? 'processingCurrent' : 'processCurrent');
  $('run-current').disabled = isBusy() || !batch?.selected || !defaults;
  $('original-label').textContent = file?.name || t('noFile');
  $('original-placeholder').querySelector('strong').textContent = t(previewUnavailable ? 'previewLater' : 'choose');
  $('scale-value').textContent = `${$('scale').value}×`;
  if (result) {
    if (result.kind === 'animation') {
      $('result-size').textContent = `${result.meta.width} × ${result.meta.height}`;
    } else {
      const [width, height] = result.meta.grid.output_size, scale = Number($('scale').value);
      $('result-size').textContent = `${width} × ${height}` + (scale === 1 ? '' : ` (${width * scale} × ${height * scale})`);
    }
  } else $('result-size').textContent = '—';
  $('download').textContent = t('download');
  $('download').title = t(result?.kind === 'animation' ? 'downloadFramePng' : 'download');
  $('download-gif').disabled = isBusy() || !result || stale || colorDirty;
  $('download-gif').setAttribute('aria-disabled', String($('download-gif').disabled));
  $('color-help').textContent = t(batch?.active ? 'batchSettingsHint' : animationEnabled() ? 'animationColorHelp' : 'colorHelp');
  renderFrame();
  renderPlayback();
  renderColorLimit();
  let visibleStatus = status;
  if (engine.state === 'loading' && status.kind !== 'error') visibleStatus = { key: engine.key, kind: 'busy' };
  else if (engine.state === 'error' && !busy && status.kind !== 'error') visibleStatus = { key: 'engineFailed', kind: 'error', values: { detail: engine.detail } };
  else if (engine.state === 'ready' && ['selectImage', 'ready'].includes(status.key)) visibleStatus = { key: 'engineReady', kind: '' };
  $('status').textContent = t(visibleStatus.key, visibleStatus.values);
  $('status').dataset.engineState = engine.state;
  $('status').parentElement.className = `status-strip ${visibleStatus.kind}`;
  $('status-icon').textContent = visibleStatus.kind === 'busy' ? '◌' : visibleStatus.kind === 'error' ? '!' : '○';
  if (result?.meta.grid.native_preserved && visibleStatus.key === 'done') $('status').textContent = t('nativePreserved');
  if (result?.meta.grid.stylized && visibleStatus.key === 'done') $('status').textContent = t('stylized');
  if (result?.meta.grid.estimated && visibleStatus.key === 'done') $('status').textContent = t('estimatedGrid');
  const active = $('diagnostic-tabs').querySelector('.active');
  if (active) $('diagnostic-image').alt = t(active.dataset.i18n);
  for (const option of $('palette').options) {
    const item = palettes.find(p => p.id === option.value);
    if (item) option.textContent = t('paletteName', { brand: item.brand, size: item.nominal_size });
  }
  const library = palettes.find(p => p.id === $('palette').value);
  $('palette-note').hidden = !$('use-palette').checked || !library || library.nominal_size === library.unique_colors;
  if (library) $('palette-note').textContent = t('paletteNote', { nominal: library.nominal_size, actual: library.unique_colors });
  const colorInfo = result?.meta.color_processing;
  $('color-summary').textContent = colorInfo?.applied ? t('colorCount', {
    count: colorInfo.output_colors, seconds: (result.colorSeconds ?? result.meta.timings.palette).toFixed(2) }) : '';
  renderTheme();
  batch?.render();
}
function setStatus(key, kind = '', values = {}) {
  status = { key, kind, values };
  renderState();
}
function setBusy(value, kind = '') {
  clearTimeout(jobTimer);
  busy = value; operation = kind;
  if (value) {
    const id = generation;
    jobTimer = setTimeout(() => {
      if (!busy || id !== generation) return;
      generation++; worker?.terminate(); worker = null;
      engine = { state: 'idle', key: 'starting', detail: '' };
      if (batchJob) { finishBatchJob(null, new Error(t('processingTimeout'))); return; }
      setBusy(false); setStatus('processingTimeout', 'error');
    }, 300000);
  }
  const locked = isBusy();
  $('settings-fields').disabled = locked;
  $('color-fields').disabled = locked && kind !== 'recolor';
  $('run').disabled = locked || !file || !defaults;
  $('upload').disabled = locked;
  $('original-stage').setAttribute('aria-disabled', String(locked));
  $('original-stage').classList.remove('dragover');
  $('sample').disabled = locked; $('clear-file').disabled = locked;
  $('cancel').hidden = !locked;
  $('scale').disabled = batch?.locked || (value && kind === 'export');
  $('download').disabled = locked || !result || stale || colorDirty;
  $('download').setAttribute('aria-disabled', String($('download').disabled));
  $('download-debug').hidden = !result?.meta.debug || stale || colorDirty || locked;
  renderState();
}
function invalidate(options) {
  clearTimeout(colorTimer);
  // Settings are used by the next requested operation. Editing the selected
  // image must not discard already completed results for other files.
  if (batch?.active) batch.invalidate({ ...options, only: batch.selected });
  if (!result) return;
  stale = true; $('download-debug').hidden = true; $('diagnostics').hidden = true;
  setBusy(false); setStatus('staleStatus');
}
function clearResult() {
  clearTimeout(colorTimer); colorDirty = false;
  clearPlayback('result');
  for (const url of urls) URL.revokeObjectURL(url);
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  urls = []; downloadUrl = null; result = null; stale = false;
  $('result-image').removeAttribute('src'); $('result-image').hidden = true;
  $('result-placeholder').hidden = false; $('result-summary').hidden = true;
  $('diagnostics').hidden = true; $('download-debug').hidden = true;
  $('diagnostic-tabs').replaceChildren(); $('diagnostic-image').removeAttribute('src');
  $('download-debug').removeAttribute('href'); $('result-size').textContent = '—';
  Object.assign(views.result, { factor: null, x: 0, y: 0 }); refreshZoom();
  setBusy(false);
}
function useFile(next, fromBatch = false) {
  if ((isBusy() && !fromBatch) || !next) return;
  if (next.size > 64 * 1024 * 1024) { setStatus('largeFile', 'error'); return; }
  file = next; generation++; clearResult(); previewUnavailable = false;
  const revision = ++fileRevision;
  const animationScale = $('animation-scale').value;
  clearFrame();
  if (fromBatch) $('animation-scale').value = animationScale;
  clearPlayback('original');
  previews.original.animated = next.type === 'image/gif' || /\.gif$/i.test(next.name);
  Object.assign(views.original, { factor: null, x: 0, y: 0 });
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  originalUrl = URL.createObjectURL(file);
  $('clear-file').hidden = false;
  $('original-image').hidden = false; $('original-placeholder').hidden = true;
  $('original-image').src = originalUrl; $('original-size').textContent = '—';
  refreshZoom();
  setStatus('ready');
  inspectAnimation(next).then(metadata => {
    for (const item of batch?.items || []) if (item.file === next) item.animation = metadata;
    if (file !== next || revision !== fileRevision) return;
    applyAnimationMetadata(metadata);
  }).catch(error => {
    if (file === next && revision === fileRevision && !isBusy()) setStatus('failed', 'error', { detail: error.message });
  });
}
// Read only the header for ordinary images. Animation metadata is cached per
// File, independently of worker jobs, and never keeps decoded frames in the UI.
function inspectAnimation(source) {
  if (!animationMetadata.has(source)) animationMetadata.set(source, (async () => {
    const head = new Uint8Array(await source.slice(0, 30).arrayBuffer());
    const text = new TextDecoder().decode(head);
    if (!text.startsWith('GIF8') && !(text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP')) return null;
    return readAnimationMetadata(await source.arrayBuffer());
  })());
  return animationMetadata.get(source);
}
function applyAnimationMetadata(metadata) {
  const count = metadata?.frameCount ?? null;
  const newlyDetected = frameCount === null && count !== null;
  frameCount = count;
  if (newlyDetected) { $('frame').value = '1'; $('animation').checked = true; }
  previews.original.animated = (count ?? 0) > 1;
  visibility();
}
// Keep the animated image as the source and freeze only its visible preview.
// A canvas avoids encoding another image or creating a second object URL.
function clearPlayback(name) {
  const state = previews[name];
  state.canvas?.remove();
  if (state.canvas) state.canvas.width = state.canvas.height = 0;
  state.canvas = null; state.paused = false; state.animated = false;
  $(`${name}-image`).style.visibility = '';
}
function renderPlayback() {
  for (const [name, state] of Object.entries(previews)) {
    const button = $(`${name}-playback`), image = $(`${name}-image`);
    button.hidden = !state.animated || image.hidden;
    button.disabled = !image.complete || !image.naturalWidth;
    button.textContent = t(state.paused ? 'playPreview' : 'pausePreview');
    button.setAttribute('aria-pressed', String(state.paused));
  }
}
for (const name of Object.keys(previews)) {
  $(`${name}-playback`).onclick = () => {
    const state = previews[name], image = $(`${name}-image`);
    if (!state.animated || image.hidden || !image.complete || !image.naturalWidth) return;
    if (state.paused) {
      const animated = state.animated; clearPlayback(name); state.animated = animated;
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(image, 0, 0);
      canvas.className = 'paused-preview'; canvas.setAttribute('aria-hidden', 'true');
      state.canvas = canvas; state.paused = true; image.after(canvas);
      image.style.visibility = 'hidden'; renderZoom(name);
    }
    renderPlayback();
  };
}
function zoomBounds(name) {
  const image = $(`${name}-image`), stage = $(`${name}-stage`), padding = getComputedStyle(stage);
  const padX = parseFloat(padding.paddingLeft) + parseFloat(padding.paddingRight);
  const padY = parseFloat(padding.paddingTop) + parseFloat(padding.paddingBottom);
  let fit = Math.max(.0001, Math.min((stage.clientWidth - padX) / image.naturalWidth,
    (stage.clientHeight - padY) / image.naturalHeight));
  if (name === 'result' && fit >= 1) fit = Math.floor(fit);
  if (name === 'original') fit = Math.min(1, fit);
  return { fit, min: Math.min(.01, fit / 4), max: Math.max(32, fit * 4) };
}
function renderZoom(name) {
  const image = $(`${name}-image`), stage = $(`${name}-stage`), view = views[name];
  const unavailable = image.hidden || !image.complete || !image.naturalWidth;
  $(`${name}-zoom-controls`).hidden = unavailable;
  for (const suffix of ['zoom-in', 'zoom-out', 'fit']) $(`${name}-${suffix}`).disabled = unavailable;
  if (unavailable) { $(`${name}-zoom-value`).textContent = '—'; return; }
  const bounds = zoomBounds(name), factor = views[name].factor ?? bounds.fit;
  image.style.width = `${Math.max(1, image.naturalWidth * factor)}px`;
  image.style.height = `${Math.max(1, image.naturalHeight * factor)}px`;
  // Keep a small part visible so a dragged image is always recoverable.
  for (const [axis, size, viewport] of [['x', image.naturalWidth * factor, stage.clientWidth],
    ['y', image.naturalHeight * factor, stage.clientHeight]]) {
    const limit = (viewport + size) / 2 - Math.min(32, size, viewport);
    view[axis] = Math.max(-limit, Math.min(limit, view[axis]));
  }
  image.style.transform = `translate(${(stage.clientWidth - image.naturalWidth * factor) / 2 + view.x}px, ${(stage.clientHeight - image.naturalHeight * factor) / 2 + view.y}px)`;
  if (previews[name].canvas) {
    for (const property of ['width', 'height', 'transform']) previews[name].canvas.style[property] = image.style[property];
  }
  stage.scrollTo(0, 0);
  $(`${name}-zoom-in`).disabled = factor >= bounds.max;
  $(`${name}-zoom-out`).disabled = factor <= bounds.min;
  const text = `${Number((factor * 100).toFixed(1))}%`;
  $(`${name}-zoom-value`).textContent = text;
}
function setZoom(name, factor, point = null) {
  const image = $(`${name}-image`), stage = $(`${name}-stage`);
  if (image.hidden || !image.naturalWidth) return;
  const bounds = zoomBounds(name), rect = image.getBoundingClientRect(), viewport = stage.getBoundingClientRect(), view = views[name];
  const anchor = point || { x: viewport.left + stage.clientWidth / 2, y: viewport.top + stage.clientHeight / 2 };
  const pixel = { x: (anchor.x - rect.left) / rect.width, y: (anchor.y - rect.top) / rect.height };
  view.factor = factor === null ? null : Math.max(bounds.min, Math.min(bounds.max, factor));
  const nextFactor = view.factor ?? bounds.fit;
  view.x = factor === null ? 0 : anchor.x - viewport.left - stage.clientWidth / 2 + (0.5 - pixel.x) * image.naturalWidth * nextFactor;
  view.y = factor === null ? 0 : anchor.y - viewport.top - stage.clientHeight / 2 + (0.5 - pixel.y) * image.naturalHeight * nextFactor;
  renderZoom(name);
}
function refreshZoom() { for (const name of Object.keys(views)) renderZoom(name); }
for (const name of Object.keys(views)) {
  const stage = $(`${name}-stage`), image = $(`${name}-image`);
  let drag = null, suppressClick = false;
  stage.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || !event.isPrimary) return;
    suppressClick = false;
    if (image.hidden || !image.complete || !image.naturalWidth) return;
    drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: views[name].x, y: views[name].y, moved: false };
    stage.setPointerCapture(event.pointerId);
  });
  stage.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 5) return;
    drag.moved = true;
    stage.classList.add('panning'); event.preventDefault();
    views[name].x = drag.x + dx; views[name].y = drag.y + dy;
    renderZoom(name);
  });
  function finishDrag(event) {
    if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.id)) return;
    const { id, moved } = drag;
    drag = null; suppressClick = moved; stage.classList.remove('panning');
    if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(type, finishDrag);
  window.addEventListener('blur', finishDrag);
  // A drag still produces a browser click: consume it before the upload handler.
  stage.addEventListener('click', event => {
    if (!suppressClick || event.detail === 0) return;
    suppressClick = false; event.preventDefault(); event.stopImmediatePropagation();
  }, true);
  for (const [suffix, multiplier] of [['zoom-in', 1.25], ['zoom-out', .8]]) {
    $(`${name}-${suffix}`).onclick = () => setZoom(name, (views[name].factor ?? zoomBounds(name).fit) * multiplier);
  }
  $(`${name}-fit`).onclick = () => setZoom(name, null);
  $(`${name}-stage`).addEventListener('wheel', event => {
    if ($(`${name}-image`).hidden || !$(`${name}-image`).naturalWidth || !event.deltaY) return;
    event.preventDefault();
    const { fit } = zoomBounds(name), delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 200 : 1);
    setZoom(name, (views[name].factor ?? fit) * Math.exp(-Math.max(-300, Math.min(300, delta)) * .002),
      { x: event.clientX, y: event.clientY });
  }, { passive: false });
}
$('original-image').onload = () => { $('original-size').textContent = `${$('original-image').naturalWidth} × ${$('original-image').naturalHeight}`; refreshZoom(); renderPlayback(); };
$('original-image').onerror = () => { previewUnavailable = true; $('original-image').hidden = true; $('original-placeholder').hidden = false; refreshZoom(); renderState(); };
$('result-image').onload = () => { refreshZoom(); renderPlayback(); };
const observer = new ResizeObserver(refreshZoom);
observer.observe($('original-stage')); observer.observe($('result-stage'));
$('background').onchange = () => { for (const id of ['original-stage', 'result-stage']) $(id).className = `image-stage ${$('background').value}`; };
$('theme-toggle').onclick = () => { theme = theme === 'dark' ? 'light' : 'dark'; preference('realpixelart-theme', theme); renderTheme(); };
$('language-toggle').onclick = () => { setLanguage(language === 'zh' ? 'en' : 'zh'); renderState(); refreshZoom(); };
$('scale').oninput = renderState; // Export-only setting: never invalidates or regenerates the native result.

function renderColorLimit() {
  $('colors').value = String(colorCount === null ? 0 : colorMinimumStop +
    Math.round((colorCount - 2) / (colorMaximum - 2) * (1000 - colorMinimumStop)));
  const label = colorCount === null ? t('keepColors') : String(colorCount);
  $('colors-value').textContent = label; $('colors-max').textContent = String(colorMaximum);
  $('colors-value').hidden = colorCount !== null;
  $('color-editor').hidden = colorCount === null;
  $('colors-number').disabled = colorCount === null;
  $('colors-number').max = String(colorMaximum);
  if (document.activeElement !== $('colors-number')) $('colors-number').value = String(colorCount ?? 2);
  $('colors-decrease').disabled = colorCount === null || colorCount <= 2;
  $('colors-increase').disabled = colorCount === null || colorCount >= colorMaximum;
  $('colors').setAttribute('aria-valuetext', label);
}
// The frame control is 1-based for the reader and 0-based on the wire.
function frameConfiguration() {
  if (batch?.active) return null;
  if (frameCount === null) return null;
  const value = Math.round(Number($('frame').valueAsNumber));
  return Math.min(frameCount, Math.max(1, Number.isFinite(value) ? value : 1)) - 1;
}
function animationEnabled() { return !batch?.active && frameCount !== null && $('animation').checked; }
function renderFrame() {
  const inBatch = !!batch?.active;
  $('frame-row').hidden = frameCount === null;
  $('animation-row').hidden = inBatch ? !batch.hasGif : frameCount === null;
  $('animation').disabled = inBatch;
  if (inBatch) $('animation').checked = true;
  $('frame').max = frameCount === null ? '' : String(frameCount);
  $('frame-total').textContent = frameCount === null ? '' : t('frameOf', { count: frameCount });
  // In whole-animation mode this selector chooses only the PNG download frame.
  const animated = animationEnabled();
  $('frame').disabled = false;
  $('animation-scale').disabled = inBatch ? !batch.hasGif : !animated;
  // Mirror setBusy's rule for the PNG export control, plus the animation case.
  $('scale').disabled = !!batch?.locked || (!inBatch && (animated || result?.kind === 'animation')) || (busy && operation === 'export');
  $('debug').disabled = animated;
  const grid = result?.kind === 'animation' && !stale ? result.meta.grid : null;
  const native = grid && (grid.native_preserved || grid.sx <= 1.001);
  $('animation-note').hidden = !native;
  $('animation-note').textContent = native ? t('animationNativeNote') : '';
}
function clearFrame() {
  frameCount = null; $('frame').value = '1';
  $('animation').checked = false; $('animation-scale').value = '1';
  $('animation-note').hidden = true; $('animation-note').textContent = '';
  visibility();
}
function visibility() {
  const fixedSize = $('target-size-enabled').checked;
  for (const id of ['target-width', 'target-height']) $(id).disabled = !fixedSize;
  for (const id of ['square', 'min-size', 'max-size']) $(id).disabled = fixedSize;
  const library = palettes.find(p => p.id === $('palette').value);
  colorMaximum = $('use-palette').checked && library ? library.unique_colors : 512;
  if (animationEnabled()) colorMaximum = Math.min(255, colorMaximum);
  if (colorCount !== null) colorCount = Math.min(colorMaximum, Math.max(2, colorCount));
  $('palette').disabled = !$('use-palette').checked;
  renderState();
}
$('colors').oninput = () => {
  const position = Number($('colors').value);
  colorCount = position < colorMinimumStop / 2 ? null : 2 + Math.round(
    Math.max(0, position - colorMinimumStop) / (1000 - colorMinimumStop) * (colorMaximum - 2));
};
$('colors').onkeydown = event => {
  const increments = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 };
  if (!(event.key in increments) && !['Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 1 : event.key === 'End' ? colorMaximum : (colorCount ?? 1) + increments[event.key];
  colorCount = next <= 1 ? null : Math.min(colorMaximum, next);
  scheduleColors();
};
function commitColorNumber() {
  if (colorCount === null) return;
  const value = $('colors-number').valueAsNumber;
  const next = Number.isFinite(value) ? Math.min(colorMaximum, Math.max(2, Math.round(value))) : colorCount;
  $('colors-number').value = String(next);
  if (next !== colorCount) { colorCount = next; scheduleColors(); }
}
$('colors-number').oninput = event => event.stopPropagation();
$('colors-number').onchange = commitColorNumber;
$('colors-number').onblur = commitColorNumber;
$('colors-number').onkeydown = event => {
  if (event.key === 'Enter') { event.preventDefault(); commitColorNumber(); $('colors-number').blur(); }
  if (event.key === 'Escape') { $('colors-number').value = String(colorCount); $('colors-number').blur(); }
};
for (const [id, amount] of [['colors-decrease', -1], ['colors-increase', 1]]) {
  $(id).onclick = () => {
    if (colorCount === null) return;
    colorCount = Math.max(2, Math.min(colorMaximum, colorCount + amount)); scheduleColors();
  };
}
function colorConfiguration() {
  return { colors: colorCount,
    palette: $('use-palette').checked ? $('palette').value : null, color_mode: $('color-mode').value,
    no_semitransparent: $('no-semitransparent').checked };
}
function configuration() {
  const fixedSize = $('target-size-enabled').checked;
  return { ...defaults, scale: 1, frame: frameConfiguration(), sampling: $('sampling').value, alpha_mode: $('alpha-mode').value,
    local_warp: $('local-warp').value,
    target_size: fixedSize ? [$('target-width').valueAsNumber, $('target-height').valueAsNumber] : null,
    min_pixel_size: fixedSize ? defaults.min_pixel_size : Number($('min-size').value),
    max_pixel_size: fixedSize ? defaults.max_pixel_size : Number($('max-size').value),
    square: !fixedSize && $('square').checked, photo_mode: $('photo-mode').checked ? 'auto' : 'off', ...colorConfiguration() };
}
function coreConfiguration() {
  const { colors, palette, color_mode, no_semitransparent, ...core } = configuration(); return core;
}
function reset() {
  if (!defaults) return;
  const before = JSON.stringify(coreConfiguration()), wasDebug = $('debug').checked;
  HTMLFormElement.prototype.reset.call($('settings'));
  HTMLFormElement.prototype.reset.call($('color-settings'));
  // A reset changes settings, but the imported file still has the same frames.
  $('animation-note').hidden = true; $('animation-note').textContent = '';
  for (const [key, id] of Object.entries({ sampling: 'sampling', alpha_mode: 'alpha-mode', local_warp: 'local-warp', min_pixel_size: 'min-size', max_pixel_size: 'max-size' })) $(id).value = String(defaults[key]);
  colorCount = defaults.colors;
  $('no-semitransparent').checked = defaults.no_semitransparent;
  $('use-palette').checked = defaults.palette !== null;
  $('palette').value = defaults.palette || 'DMC436'; $('color-mode').value = defaults.color_mode;
  $('square').checked = defaults.square; $('photo-mode').checked = defaults.photo_mode === 'auto'; $('scale').value = String(defaults.scale);
  $('target-size-enabled').checked = defaults.target_size != null;
  $('target-width').value = String(defaults.target_size?.[0] ?? 128);
  $('target-height').value = String(defaults.target_size?.[1] ?? 128);
  visibility();
  if (before !== JSON.stringify(coreConfiguration()) || wasDebug !== $('debug').checked) invalidate();
  else scheduleColors();
  renderState();
}
$('animation').onchange = () => { visibility(); invalidate(); };
$('animation-scale').onchange = () => invalidate();
$('settings').addEventListener('input', event => {
  visibility();
  if (event.target.id === 'frame' && (animationEnabled() || batch?.active)) return;
  invalidate();
});
$('color-settings').onsubmit = event => { event.preventDefault(); scheduleColors(); };
$('color-settings').addEventListener('input', scheduleColors);
function scheduleColors() {
  colorRevision++; visibility(); clearTimeout(colorTimer);
  if (batch?.active) { invalidate({ colorsOnly: true }); setStatus('batchSettingsHint'); return; }
  if (!result || stale) return;
  // GIF uses a palette shared by every frame; the static recolor message needs
  // result.base and cannot be applied to an encoded animation.
  if (result.kind === 'animation') { invalidate(); setStatus('animationColorChanged'); return; }
  colorDirty = true;
  if (busy) return; // A running recolor will queue the latest settings on completion.
  setBusy(false);
  if (!$('color-settings').checkValidity()) { setStatus('colorInvalid', 'error'); return; }
  colorTimer = setTimeout(() => {
    if (!result || stale || busy) return;
    const bytes = result.base.slice(0), id = ++generation;
    pendingColorRevision = colorRevision;
    const debugZip = result.debugZip?.slice(0);
    setBusy(true, 'recolor'); setStatus('coloring', 'busy');
    getWorker().postMessage({ type: 'recolor', id, bytes, settings: colorConfiguration(), debugZip },
      debugZip ? [bytes, debugZip] : [bytes]);
  }, 180);
}
$('reset').onclick = reset;
function blobUrl(buffer, mime = 'image/png') { const url = URL.createObjectURL(new Blob([buffer], { type: mime })); urls.push(url); return url; }
function releaseResultUrl(url) {
  URL.revokeObjectURL(url);
  urls = urls.filter(item => item !== url);
}
function showResult(data) {
  clearResult(); result = data;
  clearPlayback('original');
  const { meta } = data;
  if (data.original) {
    if (originalUrl) URL.revokeObjectURL(originalUrl);
    originalUrl = URL.createObjectURL(new Blob([data.original], { type: 'image/png' }));
  }
  previewUnavailable = false; $('original-image').hidden = false; $('original-placeholder').hidden = true; $('original-image').src = originalUrl;
  $('result-image').src = blobUrl(data.native); $('result-image').hidden = false; $('result-placeholder').hidden = true;
  $('metric-grid').textContent = meta.grid.output_size.join(' × ');
  $('metric-spacing').textContent = `${meta.grid.sx.toFixed(2)} × ${meta.grid.sy.toFixed(2)}`;
  $('metric-confidence').textContent = meta.confidence.toFixed(3);
  $('metric-time').textContent = `${meta.timings.total_with_export.toFixed(2)} s`;
  $('result-summary').hidden = false;
  if (meta.debug) {
    $('download-debug').href = blobUrl(data.debugZip, 'application/zip');
    $('download-debug').download = meta.name.replace(/\.png$/i, '_debug.zip'); $('download-debug').hidden = false;
    $('diagnostics').hidden = false;
    for (const name of ['grid', 'fft', 'edges', 'profiles', 'curvature']) {
      const url = blobUrl(data.diagnostics[name + '.png']), button = document.createElement('button');
      button.type = 'button'; button.dataset.i18n = name; button.textContent = t(name);
      button.onclick = () => { $('diagnostic-image').src = url; $('diagnostic-image').alt = t(name);
        for (const sibling of $('diagnostic-tabs').children) sibling.classList.toggle('active', sibling === button); };
      $('diagnostic-tabs').append(button); if (name === 'grid') button.click();
    }
  }
  setBusy(false); setStatus('done');
}
function showAnimation(data) {
  clearResult();
  const url = blobUrl(data.gif, 'image/gif');
  result = { kind: 'animation', gif: data.gif, gifUrl: url, meta: data.meta };
  clearPlayback('original');
  if (originalUrl) URL.revokeObjectURL(originalUrl);
  originalUrl = URL.createObjectURL(file);
  $('original-image').src = originalUrl;
  previews.original.animated = previews.result.animated = true;
  previewUnavailable = false;
  $('original-image').hidden = false; $('original-placeholder').hidden = true;
  // The result stage is a plain <img>, so the browser plays the GIF in place.
  $('result-image').src = url; $('result-image').hidden = false; $('result-placeholder').hidden = true;
  $('metric-grid').textContent = t('animationFrames', { count: data.meta.frames });
  $('metric-spacing').textContent = `${data.meta.grid.sx.toFixed(2)} × ${data.meta.grid.sy.toFixed(2)}`;
  $('metric-confidence').textContent = data.meta.confidence.toFixed(3);
  $('metric-time').textContent = `${data.meta.timings.total.toFixed(2)} s`;
  $('result-summary').hidden = false;
  setBusy(false);
  const megabytes = data.meta.bytes / 1048576;
  if (megabytes > 3) setStatus('animationBig', 'warn', { size: megabytes.toFixed(1) });
  else setStatus('animationDone');
}
function getWorker() {
  if (!worker) {
    const activeWorker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker = activeWorker;
    worker.onmessage = ({ data }) => {
      if (worker !== activeWorker) return;
      if (data.type === 'progress' && ['starting', 'loading'].includes(data.key)) {
        engine = { state: 'loading', key: data.key, detail: '' }; renderState(); return;
      }
      // Engine replies are independent of file changes and job generation IDs.
      // In particular, a ready reply must not unlock an already queued job.
      if (data.id === 'engine-init') {
        if (data.type === 'ready') engine = { state: 'ready', key: 'engineReady', detail: '' };
        else if (data.type === 'error') engine = { state: 'error', key: 'engineFailed', detail: data.message };
        renderState(); return;
      }
      if (data.id !== generation) return;
      if (data.type === 'progress') {
        if (busy) setStatus(data.key, 'busy', data.total ? { done: data.done, total: data.total } : {});
        return;
      }
      if (batchJob) {
        if (data.type === 'error') {
          if (data.code === 'memory') {
            worker.terminate(); worker = null;
            engine = { state: 'idle', key: 'starting', detail: '' };
          }
          finishBatchJob(null, new Error(data.message.trim().split('\n').at(-1)));
        } else finishBatchJob(data);
        return;
      }
      setBusy(false);
      if (data.type === 'result') showResult(data);
      if (data.type === 'animation') showAnimation(data);
      if (data.type === 'recolor') {
        if (pendingColorRevision !== colorRevision) { scheduleColors(); return; }
        if (!result || result.kind === 'animation' || stale) return;
        result.native = data.native; result.meta.color_processing = data.meta.color_processing;
        result.colorSeconds = data.meta.seconds; colorDirty = false;
        const previous = $('result-image').src;
        $('result-image').src = blobUrl(data.native); releaseResultUrl(previous);
        if (data.debugZip) {
          releaseResultUrl($('download-debug').href);
          result.debugZip = data.debugZip; $('download-debug').href = blobUrl(data.debugZip, 'application/zip');
        }
        setBusy(false); setStatus('colorDone');
      }
      if (data.type === 'export') {
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = URL.createObjectURL(new Blob([data.output], { type: 'image/png' }));
        const link = document.createElement('a'); link.href = downloadUrl;
        link.download = result.kind === 'animation' ? result.meta.name.replace(/\.gif$/i, '.png') : result.meta.name;
        document.body.append(link); link.click(); link.remove(); setStatus('exported');
      }
      if (data.type === 'error') {
        // Metadata is normally discovered on upload. Keep the worker's explicit
        // multi-frame response as a fallback for other animated containers.
        if (data.code === 'multi_frame' && Number.isInteger(data.frames) && data.frames > 1 && frameCount === null) {
          frameCount = data.frames; $('frame').value = '1'; $('animation').checked = true; renderFrame();
          setBusy(false); $('settings').requestSubmit(); return;
        }
        if (data.code === 'memory') {
          // Release the worker and its image buffers. A later
          // request creates a fresh engine, including recoloring/export retries.
          worker.terminate(); worker = null;
          engine = { state: 'idle', key: 'starting', detail: '' };
          setStatus('memoryFailed', 'error');
        } else setStatus('failed', 'error', { detail: data.message.trim().split('\n').at(-1) });
      }
    };
    worker.onerror = event => {
      if (worker !== activeWorker) return;
      const initializing = engine.state === 'loading';
      worker.terminate(); worker = null;
      engine = { state: 'error', key: 'engineFailed', detail: event.message };
      if (batchJob) { finishBatchJob(null, new Error(event.message)); return; }
      setBusy(false); setStatus(initializing ? 'engineFailed' : 'failed', 'error', { detail: event.message });
    };
  }
  if (engine.state === 'idle' || engine.state === 'error') {
    engine = { state: 'loading', key: 'starting', detail: '' };
    worker.postMessage({ type: 'init', id: 'engine-init' });
    renderState();
  }
  return worker;
}
$('settings').onsubmit = async event => {
  event.preventDefault(); if (!file || isBusy() || !defaults) return;
  if (!$('settings').reportValidity() || !$('color-settings').reportValidity()) return;
  if (batch.active) {
    await processBatch();
    return;
  }
  const id = ++generation;
  invalidate(); setBusy(true, 'process'); setStatus('reading', 'busy');
  try {
    const bytes = await file.arrayBuffer(); if (id !== generation) return;
    applyAnimationMetadata(readAnimationMetadata(bytes));
    if (frameCount !== null && $('animation').checked) {
      // Whole-animation restore: one lattice, one palette, GIF out.
      setStatus('decoding', 'busy');
      getWorker().postMessage({ type: 'animation', id, bytes, request: {
        name: file.name, config: configuration(), scale: Number($('animation-scale').value) } }, [bytes]);
      return;
    }
    setStatus('reading', 'busy');
    const preview = $('original-image');
    const preview_size = !previewUnavailable && !preview.hidden && preview.naturalWidth
      ? [preview.naturalWidth, preview.naturalHeight] : null;
    getWorker().postMessage({ type: 'process', id, bytes, request: { name: file.name, config: configuration(), debug: $('debug').checked, preview_size } }, [bytes]);
  } catch (error) { if (id !== generation) return; setBusy(false); setStatus('failed', 'error', { detail: error.message }); }
};
async function processBatch(only = null) {
  if (!batch.active || isBusy() || !defaults) return;
  if (!$('settings').reportValidity() || !$('color-settings').reportValidity()) return;
  await batch.start({ config: configuration(), debug: $('debug').checked,
    animationScale: Number($('animation-scale').value) }, { only });
}
$('run-current').onclick = () => processBatch(batch.selected);
$('download').onclick = () => {
  if (!result || stale || isBusy() || colorDirty) return;
  if (result.kind === 'animation') {
    if (!$('frame').reportValidity()) return;
    const bytes = result.gif.slice(0), id = ++generation;
    const frame = Math.max(0, Math.min(result.meta.frames - 1, Number($('frame').value) - 1));
    setBusy(true, 'export'); setStatus('exporting', 'busy');
    getWorker().postMessage({ type: 'export-frame', id, bytes, frame, scale: 1 }, [bytes]);
    return;
  }
  if (batch.active) { batch.downloadOne(batch.selected); return; }
  const bytes = result.native.slice(0), id = ++generation;
  setBusy(true, 'export'); setStatus('exporting', 'busy');
  getWorker().postMessage({ type: 'export', id, bytes, scale: Number($('scale').value) }, [bytes]);
};
$('cancel').onclick = () => {
  clearTimeout(colorTimer);
  const wasBatch = batch.locked;
  batch.cancel();
  generation++; worker?.terminate(); worker = null;
  engine = { state: 'idle', key: 'starting', detail: '' };
  finishBatchJob(null, new DOMException('Cancelled', 'AbortError'));
  setBusy(false);
  setStatus(wasBatch ? 'batchStopped' : 'cancelled', '', { done: batch.completed.length, total: batch.items.length });
};
$('original-stage').onclick = () => { if (!isBusy()) $('file-input').click(); };
$('upload').onclick = () => { if (!isBusy()) $('file-input').click(); };
$('batch-add').onclick = () => { if (!isBusy()) $('file-input').click(); };
$('original-stage').onkeydown = event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!isBusy()) $('file-input').click(); }
};
$('file-input').onchange = () => { useFiles($('file-input').files); $('file-input').value = ''; };
function clearFile() {
  fileRevision++;
  file = null; generation++; clearResult(); clearFrame(); if (originalUrl) URL.revokeObjectURL(originalUrl); originalUrl = null; previewUnavailable = false;
  clearPlayback('original');
  $('file-input').value = ''; $('clear-file').hidden = true; $('original-image').hidden = true; $('original-image').removeAttribute('src');
  $('original-placeholder').hidden = false; $('original-size').textContent = '—'; setStatus('selectImage');
  Object.assign(views.original, { factor: null, x: 0, y: 0 }); refreshZoom();
}
$('clear-file').onclick = () => { if (isBusy()) return; if (batch.active) batch.remove(batch.selected); else clearFile(); };
for (const name of ['dragenter', 'dragover']) $('original-stage').addEventListener(name, event => {
  event.preventDefault(); if (!isBusy()) { $('original-stage').classList.add('dragover'); event.dataTransfer.dropEffect = 'copy'; }
});
$('original-stage').addEventListener('dragleave', event => { if (!$('original-stage').contains(event.relatedTarget)) $('original-stage').classList.remove('dragover'); });
$('original-stage').addEventListener('drop', event => { event.preventDefault(); $('original-stage').classList.remove('dragover'); useFiles(event.dataTransfer.files); });
window.addEventListener('dragover', event => event.preventDefault());
window.addEventListener('drop', event => event.preventDefault());
$('sample').onclick = async () => {
  try { const response = await fetch('./assets/demo.png'); if (!response.ok) throw new Error(t('sampleError'));
    useFiles([new File([await response.blob()], 'lastTour.png', { type: 'image/png' })]);
  } catch (error) { setStatus('failed', 'error', { detail: error.message }); }
};
// Batch jobs use the same worker protocol as a single image. Only one pending
// request exists; cancellation, errors and the watchdog all settle its promise.
function finishBatchJob(data, error = null) {
  const job = batchJob; batchJob = null;
  if (!job) return;
  setBusy(false);
  if (error) job.reject(error); else job.resolve(data);
}
function requestBatchWorker(type, payload, transfers) {
  const id = ++generation;
  setBusy(true, ['export', 'compose-gif', 'gif-previews', 'select-gif'].includes(type) ? 'export' : 'process');
  return new Promise((resolve, reject) => {
    batchJob = { resolve, reject };
    try { getWorker().postMessage({ type, id, ...payload }, transfers); }
    catch (error) { finishBatchJob(null, error); }
  });
}
function useFiles(files) {
  if (isBusy() || !files.length) return;
  if (batch.active || files.length > 1) { batch.add(files); return; }
  const { accepted, rejected } = acceptFiles(files);
  if (accepted.length) useFile(accepted[0]);
  else setStatus(rejected[0].reason === 'largeFile' ? 'largeFile' : 'batchInvalid', 'error');
}
batch = new BatchQueue({
  isBusy, status: setStatus, clear: clearFile, scale: () => Number($('scale').value),
  lock: () => setBusy(true, 'process'), unlock: () => setBusy(false),
  select(item) {
    useFile(item.file, true);
    if (item.state !== 'done') return;
    if (item.data?.type === 'animation') showAnimation(item.data);
    else if (item.data) showResult(item.data);
  },
  async process(input, settings) {
    setBusy(true, 'process'); setStatus('reading', 'busy');
    const id = generation, bytes = await input.arrayBuffer();
    if (id !== generation) throw new DOMException('Cancelled', 'AbortError');
    const metadata = readAnimationMetadata(bytes);
    applyAnimationMetadata(metadata);
    const gif = metadata !== null;
    const request = { name: input.name, config: { ...settings.config, frame: null }, debug: settings.debug };
    if (gif) request.scale = settings.animationScale;
    else {
      const image = $('original-image');
      request.preview_size = !previewUnavailable && image.complete && image.naturalWidth ? [image.naturalWidth, image.naturalHeight] : null;
    }
    return requestBatchWorker(gif ? 'animation' : 'process', { bytes, request }, [bytes]);
  },
  async export(native, scale) {
    const bytes = native.slice(0);
    const data = await requestBatchWorker('export', { bytes, scale }, [bytes]);
    return data.output;
  },
  async recolor(data, settings) {
    const bytes = data.base.slice(0), debugZip = data.debugZip?.slice(0);
    const colored = await requestBatchWorker('recolor', { bytes, debugZip, settings: settings.config },
      debugZip ? [bytes, debugZip] : [bytes]);
    return { ...data, native: colored.native, output: colored.native,
      debugZip: colored.debugZip, colorSeconds: colored.meta.seconds,
      meta: { ...data.meta, config: settings.config, color_processing: colored.meta.color_processing } };
  },
  async downloadAnimation(item) {
    batch.select(item);
    await downloadAnimationFrames();
  },
});
gifDialog = new GifDialog();
async function downloadAnimationFrames() {
  if (isBusy() || result?.kind !== 'animation' || stale || colorDirty) return;
  const source = result;
  try {
    setStatus('preparingGifFrames', 'busy', { done: 0, total: source.meta.frames });
    const bytes = source.gif.slice(0);
    const preview = await requestBatchWorker('gif-previews', { bytes }, [bytes]);
    if (result !== source || stale) return;
    const revision = generation;
    const items = preview.items.map(item => ({ ...item,
      name: t('gifFrameNumber', { number: item.index + 1 }) }));
    setStatus('animationDone');
    const chosen = await gifDialog.choose(items, { sourceAnimation: true });
    if (!chosen || revision !== generation || result !== source || isBusy() || stale) return;
    const indices = chosen.items.map(item => item.index);
    let url = source.gifUrl;
    // Keeping every frame in order and retaining timing can reuse the original
    // GIF byte for byte. Selecting or rearranging frames never reruns recovery.
    if (chosen.duration !== null || indices.length !== source.meta.frames || indices.some((index, at) => index !== at)) {
      setStatus('composingGif', 'busy');
      const original = source.gif.slice(0);
      const selected = await requestBatchWorker('select-gif', { bytes: original, indices, duration: chosen.duration }, [original]);
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      downloadUrl = URL.createObjectURL(new Blob([selected.gif], { type: 'image/gif' }));
      url = downloadUrl;
    }
    const link = document.createElement('a'); link.href = url; link.download = source.meta.name;
    document.body.append(link); link.click(); link.remove(); setStatus('gifExported');
  } catch (error) {
    if (error.name !== 'AbortError') setStatus('failed', 'error', { detail: error.message });
  }
}
$('download-gif').onclick = async () => {
  if (isBusy() || !result || stale || colorDirty) return;
  if (result.kind === 'animation') {
    await downloadAnimationFrames();
    return;
  }
  // GIF composition consumes the final restored PNGs, never the uploaded
  // originals, so choosing frames cannot change their grid or sampling.
  const data = batch.active ? batch.completed.filter(item => item.data.type === 'result').map(item => item.data) : [result];
  const items = data.map(item => ({ name: item.meta.name, bytes: item.native,
    width: item.meta.grid.output_size[0], height: item.meta.grid.output_size[1] }));
  if (!items.length) return;
  const revision = generation;
  try {
    const chosen = items.length === 1 ? { items, duration: 100 } : await gifDialog.choose(items);
    if (!chosen || revision !== generation || isBusy() || stale || colorDirty) return;
    const images = chosen.items.map(item => item.bytes.slice(0));
    setStatus('composingGif', 'busy');
    const data = await requestBatchWorker('compose-gif', { images, duration: chosen.duration, scale: Number($('scale').value) }, images);
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(new Blob([data.gif], { type: 'image/gif' }));
    const link = document.createElement('a'); link.href = downloadUrl;
    link.download = items.length === 1 ? items[0].name.replace(/\.png$/i, '.gif') : 'RealPixelArt.gif';
    document.body.append(link); link.click(); link.remove(); setStatus('gifExported');
  } catch (error) {
    if (error.name !== 'AbortError') setStatus('failed', 'error', { detail: error.message });
  }
};
translate(); renderState(); setBusy(false);
if (location.protocol === 'file:') setStatus('httpRequired', 'error');
else {
  try {
    getWorker(); // Start in the background while settings load and the user chooses an image.
    const response = await fetch('./core-manifest.json', { cache: 'no-cache' });
    if (!response.ok) throw new Error(t('syncRequired'));
    const manifest = await response.json(); defaults = manifest.defaults; palettes = manifest.palettes;
    for (const item of palettes) { const option = document.createElement('option'); option.value = item.id; $('palette').append(option); }
    reset(); setBusy(false);
  } catch (error) { setStatus('failed', 'error', { detail: error.message }); }
}
