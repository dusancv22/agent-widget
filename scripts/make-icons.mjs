// Renders the app icons from the SVG artwork in assets/ and writes:
//   assets/icon.ico                        desktop shortcut icon, 16 to 256 px
//   assets/icon.png                        256 px, for documents
//   assets/tray.png, tray@1.5x, tray@2x    tray icon at 100, 150 and 200 % display scaling
//   src/ui/public/icons/icon-192.png, icon-512.png    the phone app's icons (manifest, notifications)
//   src/ui/public/icons/maskable-512.png              the same on a full-bleed tile, for round launcher masks
//   src/ui/public/icons/badge-96.png                  status-bar badge for notifications, from badge.svg
//
// icon-small.svg is used up to 32 px and icon.svg above that. Run with `npm run icons`.
// The results are committed, so this only needs running again when the artwork changes.
//
// The SVG is drawn by Chromium, so this script runs itself inside Electron. Started with
// Node, it starts Electron on this same file. ELECTRON_RUN_AS_NODE is removed first,
// because it would make Electron behave like plain Node (shells from VS Code carry it).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');
const assets = path.join(root, 'assets');

/** Sizes in the .ico. Windows picks the one closest to what it needs for each view. */
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
/** Up to this size the simplified artwork is used. */
const SMALL_UP_TO = 32;
const TRAY_FILES = [
  ['tray.png', 16],
  ['tray@1.5x.png', 24],
  ['tray@2x.png', 32],
];

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(String(electron), [self], { cwd: root, env, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

/**
 * Draws an SVG at an exact pixel size in a hidden page and returns it as PNG bytes.
 * The size is written into the SVG itself, so it is rasterised at that size, not scaled.
 */
async function rasterise(win, svg, size) {
  const sized = svg.replace('<svg ', `<svg width="${size}" height="${size}" `);
  const source = `data:image/svg+xml;base64,${Buffer.from(sized).toString('base64')}`;
  const dataUrl = await win.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = ${JSON.stringify(source)};
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = ${size};
    canvas.height = ${size};
    canvas.getContext('2d').drawImage(image, 0, 0, ${size}, ${size});
    return canvas.toDataURL('image/png');
  })()`);
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}

/**
 * Packs PNG images into one .ico file. Each entry stores the PNG as it is, which Windows
 * has read since Vista. A width or height of 0 in the directory means 256.
 */
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length + 16 * images.length;
  const entries = images.map(({ size, png }) => {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

/** Renders every file. Runs once Electron is ready. */
async function render() {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await win.loadURL('about:blank');
  const full = fs.readFileSync(path.join(assets, 'icon.svg'), 'utf8');
  const small = fs.readFileSync(path.join(assets, 'icon-small.svg'), 'utf8');
  const artFor = (size) => (size <= SMALL_UP_TO ? small : full);

  const images = [];
  for (const size of ICO_SIZES) images.push({ size, png: await rasterise(win, artFor(size), size) });
  fs.writeFileSync(path.join(assets, 'icon.ico'), ico(images));
  console.log(`wrote assets/icon.ico (${ICO_SIZES.join(', ')} px)`);

  fs.writeFileSync(path.join(assets, 'icon.png'), images.find((image) => image.size === 256).png);
  console.log('wrote assets/icon.png (256 px)');

  for (const [name, size] of TRAY_FILES) {
    fs.writeFileSync(path.join(assets, name), await rasterise(win, artFor(size), size));
    console.log(`wrote assets/${name} (${size} px)`);
  }

  // The phone app. Launchers cut a maskable icon to a circle or squircle that keeps only the
  // middle 80 %, so that one puts the whole tile, smaller, on a full-bleed copy of its gradient.
  const web = path.join(root, 'src', 'ui', 'public', 'icons');
  fs.mkdirSync(web, { recursive: true });
  for (const size of [192, 512]) {
    fs.writeFileSync(path.join(web, `icon-${size}.png`), await rasterise(win, full, size));
    console.log(`wrote src/ui/public/icons/icon-${size}.png`);
  }
  const maskable = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">',
    '<defs><linearGradient id="bleed" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#21416A"/><stop offset="1" stop-color="#0C1A2D"/></linearGradient></defs>',
    '<rect width="256" height="256" fill="url(#bleed)"/>',
    full.replace('<svg ', '<svg x="28" y="28" width="200" height="200" '),
    '</svg>',
  ].join('');
  fs.writeFileSync(path.join(web, 'maskable-512.png'), await rasterise(win, maskable, 512));
  console.log('wrote src/ui/public/icons/maskable-512.png');
  const badge = fs.readFileSync(path.join(assets, 'badge.svg'), 'utf8');
  fs.writeFileSync(path.join(web, 'badge-96.png'), await rasterise(win, badge, 96));
  console.log('wrote src/ui/public/icons/badge-96.png');
}

// Not a top-level await: Electron fires `ready` only after an ES module entry file has
// finished loading, so awaiting it here would wait forever.
const { app, BrowserWindow } = electron;
app.whenReady().then(render).then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
