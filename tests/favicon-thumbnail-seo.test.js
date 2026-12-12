/**
 * ValVoice — Google Search Favicon & Promotional Thumbnail SEO Tests
 *
 * Validates:
 *   - og-preview.jpg exists, is an optimized sRGB 1200x630 JPEG, and matches og-image.jpg byte-for-byte
 *   - All 14 indexed HTML pages reference https://valvoice.app/og-preview.jpg for OG & Twitter images
 *     along with explicit width/height/type/alt metadata and no stale og-image.jpg references
 *   - All 7 favicon files exist with exact square dimensions, transparent RGBA background,
 *     and standard uncompressed 32-bit BGRA BMP DIB frames (16, 32, 48) inside favicon.ico
 *   - apple-touch-icon.png is 180x180 transparent RGBA
 *   - site.webmanifest and all 16 HTML pages preserve valid root-relative favicon references
 *   - logo.png, protected SEO structured data, robots.txt, sitemap.xml, and TOKEN_ISSUER remain intact
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const CANONICAL_DOMAIN = 'https://valvoice.app';
const LOGO_SHA256 = 'c4b2cd1dc1f018db0c234766f654eca62d81424ddaa47531412702a01e57d486';

const INDEXED_PAGES = [
  { file: 'index.html', canonicalPath: '/' },
  { file: 'download.html', canonicalPath: '/download.html' },
  { file: 'pricing.html', canonicalPath: '/pricing' },
  { file: 'about.html', canonicalPath: '/about' },
  { file: 'faq.html', canonicalPath: '/faq' },
  { file: 'privacy.html', canonicalPath: '/privacy' },
  { file: 'terms.html', canonicalPath: '/terms' },
  { file: 'refund-policy.html', canonicalPath: '/refund-policy' },
  { file: 'cookie-policy.html', canonicalPath: '/cookie-policy' },
  { file: 'docs/index.html', canonicalPath: '/docs/' },
  { file: 'docs/installation.html', canonicalPath: '/docs/installation' },
  { file: 'docs/troubleshooting.html', canonicalPath: '/docs/troubleshooting' },
  { file: 'docs/valorant-audio-settings.html', canonicalPath: '/docs/valorant-audio-settings' },
  { file: 'docs/vb-cable-setup.html', canonicalPath: '/docs/vb-cable-setup' },
  { file: 'guides/index.html', canonicalPath: '/guides/' },
  { file: 'guides/valorant-text-to-speech-how-it-works.html', canonicalPath: '/guides/valorant-text-to-speech-how-it-works' },
  { file: 'guides/valorant-voice-chat-not-working.html', canonicalPath: '/guides/valorant-voice-chat-not-working' },
  { file: 'guides/valorant-push-to-talk-guide.html', canonicalPath: '/guides/valorant-push-to-talk-guide' },
  { file: 'guides/how-to-mute-players-in-valorant.html', canonicalPath: '/guides/how-to-mute-players-in-valorant' },
  { file: 'guides/valorant-communication-restrictions.html', canonicalPath: '/guides/valorant-communication-restrictions' },
  { file: 'guides/valorant-ping-system-guide.html', canonicalPath: '/guides/valorant-ping-system-guide' },
  { file: 'guides/valorant-text-chat-not-working.html', canonicalPath: '/guides/valorant-text-chat-not-working' },
  { file: 'guides/how-to-use-all-chat-in-valorant.html', canonicalPath: '/guides/how-to-use-all-chat-in-valorant' },
  { file: 'guides/best-valorant-minimap-settings.html', canonicalPath: '/guides/best-valorant-minimap-settings' },
  { file: 'guides/valorant-communication-tips.html', canonicalPath: '/guides/valorant-communication-tips' },
  { file: 'guides/valorant-callouts-guide.html', canonicalPath: '/guides/valorant-callouts-guide' },
];

const ALL_HTML_PAGES = [
  ...INDEXED_PAGES.map((p) => p.file),
  'account.html',
  'checkout/success.html',
];

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function readBytes(rel) {
  return fs.readFileSync(path.join(ROOT, rel));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseJpegInfo(buf) {
  assert.equal(buf[0], 0xff, 'JPEG must start with 0xFF');
  assert.equal(buf[1], 0xd8, 'JPEG SOI marker must be 0xD8');
  assert.equal(buf[buf.length - 2], 0xff, 'JPEG must end with 0xFF');
  assert.equal(buf[buf.length - 1], 0xd9, 'JPEG EOI marker must be 0xD9');

  let offset = 2;
  let width = null;
  let height = null;
  let hasIcc = false;

  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;

    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    const segLen = buf.readUInt16BE(offset);
    assert.ok(segLen >= 2, 'Invalid JPEG segment length');
    const segStart = offset + 2;

    // SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      height = buf.readUInt16BE(segStart + 1);
      width = buf.readUInt16BE(segStart + 3);
    }
    if (marker === 0xe2 && buf.slice(segStart, segStart + 11).toString('ascii') === 'ICC_PROFILE') {
      hasIcc = true;
    }

    offset += segLen;
  }

  return { width, height, hasIcc };
}

function parsePngInfo(buf) {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.slice(0, 8).equals(PNG_SIG), 'Invalid PNG signature');

  let offset = 8;
  let width = null;
  let height = null;
  let bitDepth = null;
  let colorType = null;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.slice(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.slice(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  // Decode row 0 pixel (0,0) for RGB (colorType=2) or RGBA (colorType=6)
  const bpp = colorType === 2 ? 3 : colorType === 6 ? 4 : null;
  let cornerPixel = null;
  if (bpp && bitDepth === 8 && idatChunks.length > 0) {
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const filterByte = raw[0];
    if (filterByte === 0 || filterByte === 1 || filterByte === 2 || filterByte === 3 || filterByte === 4) {
      // On row 0 at x=0, Sub/Up/Average/Paeth left/top neighbors are 0, so byte values are literal
      cornerPixel = bpp === 3 ? [raw[1], raw[2], raw[3]] : [raw[1], raw[2], raw[3], raw[4]];
    }
  }

  return { width, height, bitDepth, colorType, cornerPixel };
}

describe('1. Final Promotional Thumbnail (og-preview.jpg & og-image.jpg)', () => {
  test('og-preview.jpg exists, is optimized sRGB 1200x630 JPEG, and matches og-image.jpg byte-for-byte', () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'og-preview.jpg')), 'og-preview.jpg must exist');
    assert.ok(fs.existsSync(path.join(ROOT, 'og-image.jpg')), 'og-image.jpg must exist');

    const previewBytes = readBytes('og-preview.jpg');
    const legacyBytes = readBytes('og-image.jpg');

    assert.ok(previewBytes.length >= 20 * 1024 && previewBytes.length <= 250 * 1024,
      `og-preview.jpg should be optimized (~120-220 KB), got ${previewBytes.length} bytes`);
    assert.equal(sha256(previewBytes), sha256(legacyBytes),
      'og-image.jpg must contain identical artwork bytes to og-preview.jpg');

    const info = parseJpegInfo(previewBytes);
    assert.equal(info.width, 1200, 'Thumbnail width must be 1200');
    assert.equal(info.height, 630, 'Thumbnail height must be 630');
    assert.equal(info.hasIcc, true, 'Thumbnail must embed sRGB ICC profile');
  });

  test('all 14 indexed HTML pages reference og-preview.jpg with complete image metadata and no stale og-image.jpg', () => {
    for (const { file } of INDEXED_PAGES) {
      const html = readFile(file);
      assert.ok(!html.includes('og-image.jpg'), `${file} must not reference stale og-image.jpg`);
      assert.ok(html.includes('<meta property="og:image" content="https://valvoice.app/og-preview.jpg">'),
        `${file} must declare og:image pointing to /og-preview.jpg`);
      assert.ok(html.includes('<meta property="og:image:width" content="1200">'),
        `${file} must declare og:image:width=1200`);
      assert.ok(html.includes('<meta property="og:image:height" content="630">'),
        `${file} must declare og:image:height=630`);
      assert.ok(html.includes('<meta property="og:image:type" content="image/jpeg">'),
        `${file} must declare og:image:type=image/jpeg`);
      assert.ok(html.includes('<meta property="og:image:alt" content="ValVoice — Valorant Text-to-Voice Game Chat Assistant">'),
        `${file} must declare og:image:alt`);
      assert.ok(html.includes('<meta property="twitter:card" content="summary_large_image">'),
        `${file} must keep summary_large_image card`);
      assert.ok(html.includes('<meta property="twitter:image" content="https://valvoice.app/og-preview.jpg">'),
        `${file} must declare twitter:image pointing to /og-preview.jpg`);
    }

    for (const file of ALL_HTML_PAGES) {
      assert.ok(!readFile(file).includes('og-image.jpg'), `${file} must have no stale og-image.jpg`);
    }
  });
});

describe('2. Favicon Transparency & BMP DIB ICO Consistency', () => {
  const pngExpectations = [
    { file: 'favicon.png', size: 96 },
    { file: 'favicon-48x48.png', size: 48 },
    { file: 'favicon-96x96.png', size: 96 },
    { file: 'favicon-192x192.png', size: 192 },
    { file: 'favicon-512x512.png', size: 512 },
    { file: 'apple-touch-icon.png', size: 180 },
  ];

  for (const { file, size } of pngExpectations) {
    test(`${file} exists with ${size}x${size} transparent RGBA background`, () => {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} must exist`);
      const info = parsePngInfo(readBytes(file));
      assert.equal(info.width, size, `${file} width must be ${size}`);
      assert.equal(info.height, size, `${file} height must be ${size}`);
      assert.equal(info.colorType, 6, `${file} must be RGBA (colorType=6, with alpha channel)`);
      assert.deepEqual(info.cornerPixel, [0, 0, 0, 0],
        `${file} background corner must be fully transparent`);
    });
  }

  test('favicon.ico contains valid uncompressed 32-bit BGRA BMP DIB frames for 16, 32, and 48px with transparent background', () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'favicon.ico')), 'favicon.ico must exist');
    const ico = readBytes('favicon.ico');

    assert.equal(ico.readUInt16LE(0), 0, 'ICONDIR reserved must be 0');
    assert.equal(ico.readUInt16LE(2), 1, 'ICONDIR type must be 1 (ICO)');
    assert.equal(ico.readUInt16LE(4), 3, 'ICONDIR must contain exactly 3 frames');

    const expectedSizes = [16, 32, 48];
    const seenSizes = [];

    for (let i = 0; i < 3; i++) {
      const entryOff = 6 + i * 16;
      const w = ico[entryOff] || 256;
      const h = ico[entryOff + 1] || 256;
      const planes = ico.readUInt16LE(entryOff + 4);
      const bpp = ico.readUInt16LE(entryOff + 6);
      const bytesInRes = ico.readUInt32LE(entryOff + 8);
      const imgOffset = ico.readUInt32LE(entryOff + 12);

      seenSizes.push(w);
      assert.equal(w, h, `ICO frame ${i} must be square`);
      assert.equal(planes, 1, `ICO frame ${i} planes must be 1`);
      assert.equal(bpp, 32, `ICO frame ${i} bpp must be 32`);
      assert.ok(imgOffset + bytesInRes <= ico.length, `ICO frame ${i} exceeds EOF`);

      // Must NOT be PNG-compressed
      const sig = ico.slice(imgOffset, imgOffset + 4);
      assert.ok(!sig.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
        `ICO frame ${i} must use BMP DIB encoding, not PNG`);

      // Validate BITMAPINFOHEADER (40 bytes)
      const biSize = ico.readUInt32LE(imgOffset);
      const biWidth = ico.readInt32LE(imgOffset + 4);
      const biHeight = ico.readInt32LE(imgOffset + 8);
      const biPlanes = ico.readUInt16LE(imgOffset + 12);
      const biBitCount = ico.readUInt16LE(imgOffset + 14);
      const biCompression = ico.readUInt32LE(imgOffset + 16);

      assert.equal(biSize, 40, `ICO frame ${i} DIB biSize must be 40`);
      assert.equal(biWidth, w, `ICO frame ${i} DIB biWidth must be ${w}`);
      assert.equal(biHeight, h * 2, `ICO frame ${i} DIB biHeight must be ${h * 2} (XOR+AND)`);
      assert.equal(biPlanes, 1, `ICO frame ${i} DIB planes must be 1`);
      assert.equal(biBitCount, 32, `ICO frame ${i} DIB bitCount must be 32`);
      assert.equal(biCompression, 0, `ICO frame ${i} DIB compression must be BI_RGB (0)`);

      // Bottom-left BGRA pixel at imgOffset + 40 must be fully transparent
      const b = ico[imgOffset + 40];
      const g = ico[imgOffset + 41];
      const r = ico[imgOffset + 42];
      const a = ico[imgOffset + 43];
      assert.deepEqual([r, g, b, a], [0, 0, 0, 0],
        `ICO frame ${i} bottom-left corner must be transparent`);

      // Verify frame contains opaque logo artwork in its interior
      const pixelBase = imgOffset + 40;
      let opaqueCount = 0;
      for (let p = 0; p < w * h; p++) {
        if (ico[pixelBase + p * 4 + 3] === 0xff) opaqueCount++;
      }
      assert.ok(opaqueCount > 0, `ICO frame ${i} must contain opaque artwork pixels`);
    }

    assert.deepEqual(seenSizes, expectedSizes, 'ICO must include 16, 32, and 48px frames');
  });

  test('site.webmanifest references valid existing PNG favicon files', () => {
    const manifest = JSON.parse(readFile('site.webmanifest'));
    assert.equal(manifest.name, 'ValVoice');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);
    for (const icon of manifest.icons) {
      assert.ok(icon.src.startsWith('/'), `Manifest icon src must be root-relative: ${icon.src}`);
      const rel = icon.src.slice(1);
      assert.ok(fs.existsSync(path.join(ROOT, rel)), `Manifest icon must exist: ${rel}`);
      assert.equal(icon.type, 'image/png');
      const [w, h] = icon.sizes.split('x').map(Number);
      const png = parsePngInfo(readBytes(rel));
      assert.equal(png.width, w);
      assert.equal(png.height, h);
    }
  });

  test('all 16 HTML pages preserve the complete 7-line root-relative favicon block', () => {
    const requiredTags = [
      '<link rel="icon" type="image/x-icon" href="/favicon.ico">',
      '<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48x48.png">',
      '<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96x96.png">',
      '<link rel="icon" type="image/png" sizes="192x192" href="/favicon-192x192.png">',
      '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">',
      '<meta name="theme-color" content="#f5192e">',
      '<link rel="manifest" href="/site.webmanifest">',
    ];

    for (const file of ALL_HTML_PAGES) {
      const html = readFile(file);
      for (const tag of requiredTags) {
        assert.ok(html.includes(tag), `${file} missing favicon tag: ${tag}`);
      }
      assert.ok(!/<link[^>]+rel="icon"[^>]+logo\.png/i.test(html),
        `${file} must never use logo.png directly as favicon`);
    }
  });
});

describe('3. Protected SEO & Brand Source Invariants', () => {
  test('official logo.png remains completely untouched', () => {
    assert.equal(sha256(readBytes('logo.png')), LOGO_SHA256, 'logo.png must remain untouched');
  });

  test('robots.txt keeps favicons and thumbnails crawlable', () => {
    const robots = readFile('robots.txt');
    assert.ok(robots.includes('Allow: /'));
    assert.ok(!/Disallow:\s*\/(favicon|og-preview|og-image|site\.webmanifest)/i.test(robots));
    assert.ok(robots.includes(`Sitemap: ${CANONICAL_DOMAIN}/sitemap.xml`));
  });

  test('index.html preserves WebSite, Organization, and SoftwareApplication JSON-LD without VideoObject', () => {
    const html = readFile('index.html');
    const jsonLdMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(jsonLdMatch);
    const data = JSON.parse(jsonLdMatch[1]);
    const types = data['@graph'].map((n) => n['@type']);
    assert.deepEqual(types, ['WebSite', 'Organization', 'SoftwareApplication']);
    assert.ok(!html.includes('og:video'));
  });

  test('lib/token.js preserves TOKEN_ISSUER', () => {
    assert.ok(readFile('lib/token.js').includes("const TOKEN_ISSUER = 'https://valvoice.vercel.app';"));
  });
});
