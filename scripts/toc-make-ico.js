#!/usr/bin/env node
'use strict';

// Convert a square PNG into build-resources/icon.ico, which electron-builder
// auto-detects for the Windows nsis target (buildResources points there).
//
//   node scripts/toc-make-ico.js <source.png> [out.ico]
//
// A real multi-resolution .ico (16/32/48/256) made by a design tool renders
// crisper in the taskbar, but a single 256x256 PNG-in-ICO entry is a valid icon
// that Windows Vista+ and electron-builder accept — good enough to ship.

const fs = require('node:fs');
const path = require('node:path');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngDimensions(buf) {
  // PNG: 8-byte signature, then the IHDR chunk whose width/height are big-endian
  // uint32 at byte offsets 16 and 20.
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('source is not a PNG file');
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function buildIco(pngBuf) {
  const { width, height } = pngDimensions(pngBuf);
  if (width !== height) {
    throw new Error(`icon must be square, got ${width}x${height}`);
  }
  if (width < 256) {
    throw new Error(`icon should be at least 256x256, got ${width}x${height}`);
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // image type: 1 = icon
  header.writeUInt16LE(1, 4); // number of images

  const entry = Buffer.alloc(16);
  entry.writeUInt8(width >= 256 ? 0 : width, 0);   // 0 encodes a 256px dimension
  entry.writeUInt8(height >= 256 ? 0 : height, 1);
  entry.writeUInt8(0, 2);                           // palette colors (0 = none)
  entry.writeUInt8(0, 3);                           // reserved
  entry.writeUInt16LE(1, 4);                        // color planes
  entry.writeUInt16LE(32, 6);                       // bits per pixel
  entry.writeUInt32LE(pngBuf.length, 8);            // size of the image data
  entry.writeUInt32LE(6 + 16, 12);                  // offset to the image data

  return Buffer.concat([header, entry, pngBuf]);
}

function main(argv) {
  const src = argv[2];
  if (!src) {
    console.error('Usage: node scripts/toc-make-ico.js <source.png> [out.ico]');
    process.exit(1);
  }
  const out = argv[3] || path.join(__dirname, '..', 'build-resources', 'icon.ico');
  const ico = buildIco(fs.readFileSync(src));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, ico);
  console.log(`Wrote ${out} (${ico.length} bytes) from ${src}`);
}

if (require.main === module) {
  main(process.argv);
}

module.exports = { buildIco, pngDimensions };
