import { t } from './i18n.js';

const $ = id => document.getElementById(id);

/** Choose cached PNG results and their playback order; never processes pixels. */
export class GifDialog {
  constructor() {
    this.dialog = $('gif-dialog');
    this.entries = [];
    this.resolve = null;
    this.sourceAnimation = false;
    $('gif-dialog-close').onclick = () => this.close();
    $('gif-dialog-cancel').onclick = () => this.close();
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => {
      // A close event queued by an earlier choose() must not cancel a new one.
      if (!this.dialog.open) this.close();
    });
    $('gif-select-all').onclick = () => this.selectAll(true);
    $('gif-select-none').onclick = () => this.selectAll(false);
    $('gif-keep-timing').onchange = () => this.renderTiming();
    $('gif-dialog-form').onsubmit = event => {
      event.preventDefault();
      const duration = this.sourceAnimation && $('gif-keep-timing').checked ? null : $('gif-duration').valueAsNumber;
      if (!$('gif-dialog-form').reportValidity() || (duration !== null && (!Number.isInteger(duration)
          || duration < 10 || duration > 60000 || duration % 10))) return;
      const items = this.entries.filter(entry => entry.selected).map(entry => entry.item);
      if (items.length) this.close({ items, duration });
    };
  }

  choose(items, { sourceAnimation = false } = {}) {
    this.close();
    if (!items.length) return Promise.resolve(null);
    this.sourceAnimation = sourceAnimation;
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      try {
        for (const item of items) {
          const url = URL.createObjectURL(new Blob([item.bytes], { type: 'image/png' }));
          this.entries.push({ item, selected: true, url });
        }
        $('gif-duration').value = '100';
        $('gif-keep-timing').checked = true;
        this.render();
        this.dialog.showModal();
      } catch (error) {
        this.resolve = null;
        this.release();
        reject(error);
      }
    });
  }

  selectAll(selected) {
    for (const entry of this.entries) entry.selected = selected;
    this.render();
  }

  move(entry, direction) {
    const selected = this.entries.filter(value => value.selected);
    const other = selected[selected.indexOf(entry) + direction];
    if (!other) return;
    const from = this.entries.indexOf(entry), to = this.entries.indexOf(other);
    [this.entries[from], this.entries[to]] = [this.entries[to], this.entries[from]];
    this.render();
    const arrow = entry.node.querySelector(direction < 0 ? '[data-move="earlier"]' : '[data-move="later"]');
    (arrow.disabled ? entry.node.querySelector('input') : arrow).focus();
  }

  render() {
    for (const [id, key] of [
      ['gif-dialog-help', this.sourceAnimation ? 'gifSourceHelp' : 'gifSelectHelp'],
      ['gif-canvas-help', this.sourceAnimation ? 'gifSourceCanvasHelp' : 'gifCanvasHelp'],
    ]) {
      $(id).dataset.i18n = key; $(id).textContent = t(key);
    }
    $('gif-color-help').hidden = this.sourceAnimation;
    this.renderTiming();
    const selected = this.entries.filter(entry => entry.selected);
    $('gif-selection-count').textContent = t('gifSelected', { count: selected.length, total: this.entries.length });
    $('gif-dialog-confirm').disabled = selected.length === 0;
    $('gif-select-all').disabled = selected.length === this.entries.length;
    $('gif-select-none').disabled = selected.length === 0;
    const nodes = this.entries.map(entry => {
      const { item } = entry, order = selected.indexOf(entry);
      const card = document.createElement('article'); card.className = 'gif-frame-card';
      card.dataset.selected = String(entry.selected); entry.node = card;
      const choice = document.createElement('label'); choice.className = 'gif-frame-choice';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = entry.selected;
      checkbox.onchange = () => {
        entry.selected = checkbox.checked;
        this.render(); entry.node.querySelector('input').focus();
      };
      const image = document.createElement('img'); image.className = 'gif-frame-thumbnail'; image.src = entry.url;
      image.alt = ''; image.draggable = false;
      const label = this.sourceAnimation && Number.isInteger(item.index) ? t('gifFrameNumber', { number: item.index + 1 }) : item.name;
      const name = document.createElement('span'); name.className = 'gif-frame-name'; name.textContent = label; name.title = label;
      const size = document.createElement('span'); size.className = 'gif-frame-size';
      size.textContent = `${item.width} × ${item.height}` + (this.sourceAnimation ? ` · ${item.duration} ${t('milliseconds')}` : '');
      choice.append(checkbox, image, name, size);
      const footer = document.createElement('div'); footer.className = 'gif-frame-order';
      const number = document.createElement('span'); number.textContent = order < 0 ? '—' : t('gifFrameNumber', { number: order + 1 });
      const arrows = document.createElement('div');
      for (const [direction, text, key, move] of [[-1, '↑', 'gifMoveEarlier', 'earlier'], [1, '↓', 'gifMoveLater', 'later']]) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
        button.dataset.move = move; button.title = t(key); button.setAttribute('aria-label', `${t(key)}: ${label}`);
        button.disabled = order < 0 || (direction < 0 ? order === 0 : order === selected.length - 1);
        button.onclick = () => this.move(entry, direction); arrows.append(button);
      }
      footer.append(number, arrows); card.append(choice, footer); return card;
    });
    $('gif-frame-list').replaceChildren(...nodes);
  }

  renderTiming() {
    $('gif-keep-timing-row').hidden = !this.sourceAnimation;
    $('gif-duration').disabled = this.sourceAnimation && $('gif-keep-timing').checked;
  }

  release() {
    for (const entry of this.entries) URL.revokeObjectURL(entry.url);
    this.entries = [];
    $('gif-frame-list').replaceChildren();
  }

  close(selection = null) {
    const resolve = this.resolve;
    this.resolve = null;
    if (this.dialog.open) this.dialog.close();
    this.release();
    resolve?.(selection);
  }
}
