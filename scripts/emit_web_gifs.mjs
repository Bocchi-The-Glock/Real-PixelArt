/**
 * Encode the sequence fixtures with the JavaScript GIF encoder.
 *
 * GIF bytes are not comparable across languages (docs/GIF_ANIMATION.md sec. 9),
 * so the cross-language check is: JavaScript writes the file, Python decodes it
 * with Pillow and compares per-frame pixels, delays and loop.
 *
 *   node scripts/emit_web_gifs.mjs
 *   python scripts/verify_web_gifs.py
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexFrames, pixelizeSequence } from '../web/core/sequence.js';
import { encodeGif } from '../web/core/gif-encode.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argument = name => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : null;
};
const reference = path.resolve(argument('--reference-dir') || path.join(root, 'build/web-reference'));
const output = path.resolve(argument('--out') || path.join(root, 'build/web-gifs'));
const sequences = path.join(reference, 'sequences');
const manifest = path.join(sequences, 'manifest.json');

if (!fs.existsSync(manifest)) {
  console.error(`emit_web_gifs: no fixtures at ${manifest}; run scripts/export_web_reference.py first`);
  process.exit(1);
}
fs.mkdirSync(output, { recursive: true });
const libraries = JSON.parse(fs.readFileSync(path.join(root, 'web/core/palettes.json'), 'utf8'));
let written = 0;
for (const filename of JSON.parse(fs.readFileSync(manifest, 'utf8'))) {
  const fixture = JSON.parse(fs.readFileSync(path.join(sequences, filename), 'utf8'));
  const frames = fixture.frames.map(entry => ({
    width: entry.width, height: entry.height,
    data: new Uint8Array(fs.readFileSync(path.join(sequences, entry.source))),
  }));
  const result = await pixelizeSequence(
    { frames, durations: fixture.expected.duration, loop: fixture.expected.loop },
    fixture.config, libraries);
  const indices = indexFrames(result.frames, result.palette);
  const gif = encodeGif({
    width: result.frames[0].width, height: result.frames[0].height,
    frames: indices, palette: result.palette,
    durations: result.durations, loop: result.loop,
  });
  fs.writeFileSync(path.join(output, `${fixture.name}.gif`), gif);
  written++;
  console.log(`${fixture.name}: ${gif.length} bytes`);
}
console.log(`emit_web_gifs: wrote ${written} GIFs to ${output}`);

// Exercise LZW width growth/reset and duplicate frames with an independent
// decoder, beyond the small animation fixtures. Deterministic incompressible
// indices test the encoder, not the grid detector.
const stressPalette = Array.from({length: 255}, (_, i) => [i, (i * 37) % 256, (i * 71) % 256]);
let seed = 123456789;
const indices = Uint8Array.from({length: 512 * 256}, () => {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return seed & 255;
});
const stress = {width: 512, height: 256, data: indices};
fs.writeFileSync(path.join(output, 'encoder-stress.gif'), encodeGif({width: 512, height: 256,
  frames: [stress, stress], palette: stressPalette, durations: [0, 90], loop: null}));
const rgba = new Uint8Array(indices.length * 4);
for (let i = 0; i < indices.length; i++) if (indices[i]) rgba.set([...stressPalette[indices[i] - 1], 255], i * 4);
fs.writeFileSync(path.join(output, 'encoder-stress.rgba'), rgba);
