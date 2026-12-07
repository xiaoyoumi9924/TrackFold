import { chromium } from 'playwright';
import { readFile, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

function buildIco(frames) {
  // Standard ICO header: 6 bytes + 16 bytes per ICONDIRENTRY, PNG payloads appended in order.
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);

  let offset = 6 + frames.length * 16;
  const entries = [];
  const payloads = [];
  for (const { size, data } of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    payloads.push(data);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...payloads]);
}

const svg = await readFile('desktop/icon.svg', 'utf8');
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
try {
  const page = await browser.newPage();
  const png = await page.evaluate(async svg => {
    const img = new Image(); img.src = 'data:image/svg+xml;base64,' + btoa(svg); await img.decode();
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1024;
    // Keep the same artwork in the sidebar and Dock, with room around the Dock tile.
    canvas.getContext('2d').drawImage(img, 80, 80, 864, 864);
    return canvas.toDataURL('image/png').split(',')[1];
  }, svg);
  await mkdir('desktop-build/icon.iconset', { recursive: true });
  await writeFile('desktop-build/icon.png', Buffer.from(png, 'base64'));
  for (const size of [16,32,128,256,512]) for (const scale of [1,2]) {
    execFileSync('sips', ['-z', String(size*scale), String(size*scale), 'desktop-build/icon.png', '--out', `desktop-build/icon.iconset/icon_${size}x${size}${scale===2?'@2x':''}.png`], { stdio: 'ignore' });
  }
  execFileSync('iconutil', ['-c', 'icns', 'desktop-build/icon.iconset', '-o', 'desktop/icon.icns']);
  await copyFile('desktop-build/icon.iconset/icon_512x512.png', 'desktop/icon.png');

  const icoFrames = [];
  for (const size of [16, 32, 48, 64, 128, 256]) {
    const out = `desktop-build/icon-ico-${size}.png`;
    execFileSync('sips', ['-z', String(size), String(size), 'desktop-build/icon.png', '--out', out], { stdio: 'ignore' });
    icoFrames.push({ size, data: await readFile(out) });
    await rm(out, { force: true });
  }
  await writeFile('desktop/icon.ico', buildIco(icoFrames));
} finally { await browser.close(); }
