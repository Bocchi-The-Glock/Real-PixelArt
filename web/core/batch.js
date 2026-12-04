import { zipFiles } from './tools.js';

/** Queue limits bound retained files/results; images are decoded one at a time. */
export const BATCH_LIMITS = Object.freeze({
  maxFiles: 50,
  maxInputBytes: 256 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxResultBytes: 128 * 1024 * 1024,
  maxArchiveBytes: 128 * 1024 * 1024,
});

const imageExtension = /\.(png|jpe?g|jfif|gif|webp|bmp)$/i;
const imageType = /^image\/(png|jpeg|pjpeg|gif|webp|bmp|x-ms-bmp)$/i;
const encoder = new TextEncoder();

/** Filter metadata only. Actual format/decoder validation stays in the worker. */
export function acceptFiles(files, existing = []) {
  const accepted = [], rejected = [];
  let count = existing.length, bytes = existing.reduce((total, file) => total + file.size, 0);
  for (const file of files) {
    let reason = '';
    if (!file || typeof file.name !== 'string' || !Number.isSafeInteger(file.size) || file.size <= 0
      || (!imageExtension.test(file.name) && !imageType.test(file.type || ''))) reason = 'invalid';
    else if (file.size > BATCH_LIMITS.maxFileBytes) reason = 'largeFile';
    else if (count >= BATCH_LIMITS.maxFiles || bytes + file.size > BATCH_LIMITS.maxInputBytes) reason = 'limit';
    if (reason) rejected.push({ file, reason });
    else { accepted.push(file); count++; bytes += file.size; }
  }
  return { accepted, rejected };
}

function truncateUtf8(value, maximum) {
  let length = 0, result = '';
  for (const character of value) {
    const size = encoder.encode(character).length;
    if (length + size > maximum) break;
    result += character; length += size;
  }
  return result;
}

/** Portable leaf names, including deterministic suffixes for duplicate names. */
export function safeOutputName(inputName, extension, usedNames = new Set()) {
  extension = String(extension).replace(/^\./, '').toLowerCase();
  if (!['png', 'gif', 'zip'].includes(extension)) throw new TypeError('Unsupported output extension.');
  let stem = String(inputName).normalize('NFC').split(/[\\/]/).pop().replace(/\.[^.]*$/, '')
    .replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^[ .]+|[ .]+$/g, '');
  if (!stem) stem = 'image';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  const used = new Set([...usedNames].map(name => name.normalize('NFC').toLowerCase()));
  let name, suffix = '', index = 1;
  do {
    const ending = `${suffix}.${extension}`;
    name = truncateUtf8(stem, 120 - encoder.encode(ending).length).replace(/[ .]+$/g, '') + ending;
    suffix = ` (${++index})`;
  } while (used.has(name.toLowerCase()));
  usedNames.add(name);
  return name;
}

function bytesView(bytes) {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('Batch output must contain bytes.');
}

/** Store already-compressed images and optional diagnostic ZIPs without dependencies. */
export function createBatchArchive(entries) {
  const files = Object.create(null), usedNames = new Set(), usedDebugNames = new Set();
  let size = 22; // ZIP end record; each file adds its local and central headers.
  function add(name, contents) {
    const bytes = bytesView(contents);
    size += bytes.byteLength + 76 + 2 * encoder.encode(name).length;
    if (size > BATCH_LIMITS.maxArchiveBytes) {
      throw Object.assign(new Error('Batch archive exceeds 128 MiB; download results individually.'), { code: 'batch_archive_limit' });
    }
    files[name] = bytes;
  }
  for (const entry of entries) {
    if (!/\.(png|gif)$/i.test(entry.name)) throw new TypeError('Batch output must be PNG or GIF.');
    const name = safeOutputName(entry.name, entry.name.split('.').pop(), usedNames);
    add(name, entry.bytes);
    if (entry.debugZip) add('debug/' + safeOutputName(name, 'zip', usedDebugNames), entry.debugZip);
    if (usedNames.size > BATCH_LIMITS.maxFiles) throw new RangeError('Too many batch results.');
  }
  return zipFiles(files);
}
