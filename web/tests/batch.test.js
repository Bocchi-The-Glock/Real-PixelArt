import test from 'node:test';
import assert from 'node:assert/strict';
import { BATCH_LIMITS, acceptFiles, safeOutputName, createBatchArchive } from '../core/batch.js';
import { unzipStored } from '../core/tools.js';

const file = (name = 'sprite.png', size = 64, type = '') => ({ name, size, type });

test('batch accepts mixed GIF/static files in order without reading file contents', () => {
  const items = [file('sprite.PNG'), file('walk.gif'), file('photo.jpeg'), file('unknown', 64, 'image/webp')];
  for (const item of items) item.arrayBuffer = () => { throw new Error('Must not decode on selection'); };
  assert.deepEqual(acceptFiles(items), { accepted: items, rejected: [] });
});

test('batch rejects unsupported or empty input and oversized files, preserving valid entries', () => {
  const invalid = [file('notes.txt'), file('script.svg'), file('empty.png', 0), file('bad.png', NaN), null];
  const large = file('huge.gif', BATCH_LIMITS.maxFileBytes + 1), valid = file('valid.gif');
  const result = acceptFiles([...invalid, large, valid]);
  assert.deepEqual(result.accepted, [valid]);
  assert.deepEqual(result.rejected.map(item => item.reason), [...invalid.map(() => 'invalid'), 'largeFile']);
});

test('batch limits account for existing queue and still accept smaller subsequent files', () => {
  const existing = Array.from({ length: 49 }, () => file());
  const result = acceptFiles([file('a.jpg'), file('b.jpg')], existing);
  assert.equal(result.accepted.length, 1); assert.equal(result.rejected[0].reason, 'limit');
  const full = Array.from({ length: 4 }, () => file('x.jpg', BATCH_LIMITS.maxFileBytes));
  assert.equal(acceptFiles([file()], full).rejected[0].reason, 'limit');
  full[0].size -= 64;
  assert.deepEqual(acceptFiles([file('too-big.png', 65), file('fits.png', 64)], full).accepted.map(item => item.name), ['fits.png']);
});

test('output names are unique across case, extensions, and Unicode normalization', () => {
  const used = new Set();
  assert.equal(safeOutputName('A.jpg', 'png', used), 'A.png');
  assert.equal(safeOutputName('a.png', '.png', used), 'a (2).png');
  assert.equal(safeOutputName('A.webp', 'png', used), 'A (3).png');
  assert.equal(safeOutputName('A.gif', 'gif', used), 'A.gif');
  assert.equal(safeOutputName('e\u0301.png', 'png', used), 'é.png');
  assert.equal(safeOutputName('é.png', 'png', used), 'é (2).png');
});

test('output names remain safe leaf paths and portable Windows filenames', () => {
  const cases = [['../../secret.png', 'secret.png'], ['C:\\folder\\sprite.jpg', 'sprite.png'],
    ['CON.jpg', '_CON.png'], ['lpt9.foo.jpg', '_lpt9.foo.png'], ['.gif', 'image.png'],
    ['bad<:|?*\u0000name.jpg', 'bad______name.png'], ['trailing. .png', 'trailing.png']];
  for (const [input, expected] of cases) assert.equal(safeOutputName(input, 'png'), expected);
  assert.throws(() => safeOutputName('image', '../html'), /extension/);
});

test('UTF-8 name length stays bounded including collision suffixes without splitting characters', () => {
  const used = new Set();
  for (let i = 0; i < 50; i++) {
    const name = safeOutputName('像素🎨'.repeat(100) + '.jpeg', 'png', used);
    assert.ok(Buffer.byteLength(name) <= 120);
    assert.ok(!name.includes('�'));
  }
  assert.equal(used.size, 50);
});

test('batch archive preserves PNG/GIF bytes, diagnostic ZIPs and collision-safe filenames', () => {
  const raw = new Uint8Array([9, 1, 2, 3, 8]);
  const archive = createBatchArchive([
    { name: '../原图.png', bytes: raw.subarray(1, 4), debugZip: new Uint8Array([4, 5]).buffer },
    { name: '原图.PNG', bytes: new Uint8Array([6]) },
    { name: 'walk.gif', bytes: new Uint8Array([7, 8]), debugZip: new Uint8Array([9]) },
  ]);
  const extracted = unzipStored(archive);
  assert.deepEqual(Object.keys(extracted), ['原图.png', 'debug/原图.zip', '原图 (2).png', 'walk.gif', 'debug/walk.zip']);
  assert.deepEqual([...extracted['原图.png']], [1, 2, 3]);
  assert.deepEqual([...extracted['debug/原图.zip']], [4, 5]);
  assert.deepEqual([...extracted['walk.gif']], [7, 8]);
});

test('archive budget includes ZIP headers and diagnostics before allocating or scanning contents', () => {
  const bytes = new Uint8Array(BATCH_LIMITS.maxArchiveBytes / 2);
  assert.throws(() => createBatchArchive([{ name: 'a.png', bytes }, { name: 'b.gif', bytes }]), { code: 'batch_archive_limit' });
  assert.throws(() => createBatchArchive([{ name: 'a.png', bytes, debugZip: bytes }]), { code: 'batch_archive_limit' });
  assert.throws(() => createBatchArchive([{ name: 'script.html', bytes: new Uint8Array() }]), /PNG or GIF/);
  assert.throws(() => createBatchArchive([{ name: 'empty.png', bytes: 'not bytes' }]), /bytes/);
  assert.throws(() => createBatchArchive(Array.from({ length: 51 }, () => ({ name: 'a.png', bytes: new Uint8Array() }))), /Too many/);
});
