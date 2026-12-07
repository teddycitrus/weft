import fs from 'node:fs/promises';

// Byte offsets of every frame delay (in hundredths of a second) in a GIF,
// read from the graphic control extension before each image.
export function gifDelayOffsets(buf) {
  if (buf.toString('latin1', 0, 3) !== 'GIF') throw new Error('not a GIF');
  const packed = buf[10];
  let p = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  const skipSubBlocks = () => { while (p < buf.length && buf[p]) p += buf[p] + 1; p++; };
  const offsets = [];
  while (p < buf.length) {
    const b = buf[p];
    if (b === 0x21) {
      if (buf[p + 1] === 0xf9) offsets.push(p + 4);
      p += 2;
      skipSubBlocks();
    } else if (b === 0x2c) {
      const lp = buf[p + 9];
      p += 10 + (lp & 0x80 ? 3 * 2 ** ((lp & 7) + 1) : 0) + 1;
      skipSubBlocks();
    } else break; // 0x3b trailer, or anything unexpected
  }
  return offsets;
}

// Repeated frames are dropped from GIF exports, each kept frame carrying the
// time of the ones it replaces. A still ending has no later frame to carry
// it, so it would vanish. This stretches the last frame so the GIF plays for
// exactly `seconds`. Only ever lengthens; rewrites two bytes in place.
export async function padGifEnd(file, seconds) {
  const buf = await fs.readFile(file);
  const offsets = gifDelayOffsets(buf);
  if (!offsets.length) return 0;
  const total = offsets.reduce((s, o) => s + buf.readUInt16LE(o), 0);
  const missing = Math.round(seconds * 100) - total;
  if (missing < 1) return 0;
  const last = offsets[offsets.length - 1];
  const delay = Buffer.alloc(2);
  delay.writeUInt16LE(Math.min(0xffff, buf.readUInt16LE(last) + missing));
  const fh = await fs.open(file, 'r+');
  try { await fh.write(delay, 0, 2, last); } finally { await fh.close(); }
  return missing / 100;
}
