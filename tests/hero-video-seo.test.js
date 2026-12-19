/**
 * ValVoice — Homepage Hero Video Loading & Video SEO Regression Tests
 *
 * Validates:
 *   - Hero video element has no static-image poster fallback and preserves MP4 playback attributes
 *   - Hero video container background is solid #000000 and starts video at opacity: 0
 *   - script.js hero video controller uses requestVideoFrameCallback (with playing fallback),
 *     handles already-playing videos, handles rejected autoplay and source/video errors safely,
 *     and respects prefers-reduced-motion
 *   - Homepage JSON-LD removes VideoObject while keeping WebSite, Organization (correct Discord), SoftwareApplication
 *   - Open Graph removes og:video* tags while preserving normal SEO metadata
 *   - sitemap.xml removes video:video metadata while keeping all 14 indexed pages
 *   - robots.txt keeps /backgroundvideo.mp4 crawlable/accessible
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf-8');
}

function createClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c) => (set.has(c) ? (set.delete(c), false) : (set.add(c), true)),
    contains: (c) => set.has(c),
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter((f) => f !== fn));
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        fn({ type, ...event });
      }
    },
  };
}

function runHeroVideoScript({
  reducedMotion = false,
  withRvfc = true,
  alreadyPlaying = false,
  playResult = 'resolve',
} = {}) {
  const scriptSrc = readFile('script.js');

  const section = {
    classList: createClassList(),
  };

  const source = Object.assign(createEventTarget(), {});
  const rvfcQueue = [];
  const rafQueue = [];

  const video = Object.assign(createEventTarget(), {
    paused: !alreadyPlaying,
    ended: false,
    muted: true,
    readyState: alreadyPlaying ? 4 : 0,
    pauseCalls: 0,
    playCalls: 0,
    querySelectorAll(sel) {
      return sel === 'source' ? [source] : [];
    },
    pause() {
      this.pauseCalls += 1;
      this.paused = true;
    },
    play() {
      this.playCalls += 1;
      if (playResult === 'reject') {
        this.paused = true;
        return Promise.reject(Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' }));
      }
      if (playResult === 'resolve') {
        this.paused = false;
        this.readyState = 4;
        return Promise.resolve();
      }
      return new Promise(() => {});
    },
  });

  if (withRvfc) {
    let nextId = 1;
    video.requestVideoFrameCallback = (cb) => {
      const id = nextId++;
      rvfcQueue.push({ id, cb });
      return id;
    };
    video.cancelVideoFrameCallback = (id) => {
      const idx = rvfcQueue.findIndex((item) => item.id === id);
      if (idx !== -1) rvfcQueue.splice(idx, 1);
    };
  }

  section.querySelector = (sel) => (sel === 'video' ? video : null);

  const mql = {
    matches: reducedMotion,
    listeners: [],
    addEventListener(type, fn) {
      if (type === 'change') this.listeners.push(fn);
    },
    triggerChange(nextMatches) {
      this.matches = nextMatches;
      for (const fn of this.listeners) fn({ matches: nextMatches });
    },
  };

  const backToTopBtn = { style: {}, addEventListener() {} };
  const docListeners = new Map();
  const document = {
    readyState: 'complete',
    body: { appendChild() {}, removeChild() {} },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    getElementById() { return null; },
    createElement() { return backToTopBtn; },
    querySelector(sel) {
      if (sel === '.video-section') return section;
      if (sel === 'header') return { classList: createClassList() };
      return null;
    },
    querySelectorAll() { return []; },
  };

  const windowObj = {
    isSecureContext: true,
    pageYOffset: 0,
    scrollY: 0,
    addEventListener() {},
    matchMedia: () => mql,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
  };

  const context = {
    window: windowObj,
    document,
    IntersectionObserver: function () {
      return { observe() {}, unobserve() {} };
    },
    navigator: {},
    setTimeout,
    clearTimeout,
    console,
    Promise,
  };
  windowObj.window = windowObj;
  windowObj.document = document;

  vm.runInNewContext(scriptSrc, context);

  return {
    section,
    video,
    source,
    mql,
    flushRvfc() {
      const items = rvfcQueue.splice(0, rvfcQueue.length);
      items.forEach((item) => item.cb(performance.now(), { mediaTime: 0 }));
    },
    flushRaf() {
      const items = rafQueue.splice(0, rafQueue.length);
      items.forEach((cb) => cb(performance.now()));
    },
  };
}

describe('Homepage Hero Video Loading Fix', () => {
  const indexHtml = readFile('index.html');
  const styleCss = readFile('style.css');

  test('hero video element has no poster attribute and preserves playback attributes and MP4 source', () => {
    const sectionMatch = indexHtml.match(/<section class="video-section">[\s\S]*?<\/section>/);
    assert.ok(sectionMatch, 'index.html must contain .video-section');
    const heroSection = sectionMatch[0];

    const videoTagMatch = heroSection.match(/<video\b[^>]*>/);
    assert.ok(videoTagMatch, 'hero section must contain <video>');
    const videoTag = videoTagMatch[0];

    assert.ok(!/\bposter\s*=/i.test(videoTag), '<video> must not have a poster attribute');
    assert.ok(!heroSection.includes('og-image.jpg'), 'hero section must not reference og-image.jpg');
    assert.ok(!heroSection.includes('bg.webp'), 'hero section must not reference bg.webp');
    assert.ok(/\bautoplay\b/i.test(videoTag), '<video> must preserve autoplay');
    assert.ok(/\bmuted\b/i.test(videoTag), '<video> must preserve muted');
    assert.ok(/\bloop\b/i.test(videoTag), '<video> must preserve loop');
    assert.ok(/\bplaysinline\b/i.test(videoTag), '<video> must preserve playsinline');
    assert.ok(heroSection.includes('<source src="/backgroundvideo.mp4" type="video/mp4">'), 'hero must keep MP4 source');
    assert.ok(fs.existsSync(path.join(ROOT, 'backgroundvideo.mp4')), 'backgroundvideo.mp4 asset must exist');
  });

  test('hero headline, subtitle, CTA buttons, and PeerPush badge remain intact', () => {
    assert.ok(indexHtml.includes('<h1>TEXT CHAT TO <span>VOICE</span> COMMS</h1>'));
    assert.ok(indexHtml.includes('href="/download" class="btn-val-primary">DOWNLOAD NOW</a>'));
    assert.ok(indexHtml.includes('https://discord.gg/nzHKWXU9TD'));
    assert.ok(indexHtml.includes('https://peerpush.com/p/valvoice'));
  });

  test('CSS configures solid black #000000 container, initial opacity 0, smooth transition, and reduced-motion override', () => {
    const sectionBlock = styleCss.match(/\.video-section\s*\{[\s\S]*?\}/);
    assert.ok(sectionBlock, 'style.css must define .video-section');
    assert.match(sectionBlock[0], /background-color:\s*#000000/i);

    const videoBlock = styleCss.match(/\.video-section video\s*\{[\s\S]*?\}/);
    assert.ok(videoBlock, 'style.css must define .video-section video');
    assert.match(videoBlock[0], /opacity:\s*0\s*;/);
    assert.match(videoBlock[0], /transition:\s*opacity\s+[^;]+;/);

    const afterBlock = styleCss.match(/\.video-section::after\s*\{[\s\S]*?\}/);
    assert.ok(afterBlock, 'style.css must define .video-section::after');
    assert.match(afterBlock[0], /opacity:\s*0\s*;/);

    assert.match(
      styleCss,
      /\.video-section\.is-video-ready video[\s\S]*?opacity:\s*1\s*;/,
      'style.css must fade video and overlay to opacity 1 on .is-video-ready'
    );
    assert.match(
      styleCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.video-section video[\s\S]*?transition:\s*none\s*;/,
      'style.css must disable transitions under prefers-reduced-motion: reduce'
    );
  });

  test('JS stays hidden until playing + requestVideoFrameCallback confirms a live frame', () => {
    const env = runHeroVideoScript({ withRvfc: true, playResult: 'pending' });
    assert.equal(env.section.classList.contains('is-video-ready'), false, 'must stay black while video downloads');

    // Simulate frame 0 decoded while still paused — must NOT reveal
    env.video.readyState = 4;
    env.video.paused = true;
    env.video.dispatch('playing');
    assert.equal(env.section.classList.contains('is-video-ready'), false, 'must not reveal while paused');

    // Now playback actually starts
    env.video.paused = false;
    env.video.dispatch('playing');
    assert.equal(env.section.classList.contains('is-video-ready'), false, 'waits for requestVideoFrameCallback');
    env.flushRvfc();
    assert.equal(env.section.classList.contains('is-video-ready'), true, 'reveals after RVFC frame callback');
  });

  test('JS falls back cleanly to playing + requestAnimationFrame when requestVideoFrameCallback is absent', () => {
    const env = runHeroVideoScript({ withRvfc: false, playResult: 'pending' });
    assert.equal(env.section.classList.contains('is-video-ready'), false);

    env.video.paused = false;
    env.video.readyState = 3;
    env.video.dispatch('playing');
    assert.equal(env.section.classList.contains('is-video-ready'), false);
    env.flushRaf();
    assert.equal(env.section.classList.contains('is-video-ready'), true);
  });

  test('JS reveals already-playing cached video on repeated refresh', () => {
    const env = runHeroVideoScript({ withRvfc: true, alreadyPlaying: true });
    env.flushRvfc();
    assert.equal(env.section.classList.contains('is-video-ready'), true);
  });

  test('JS handles rejected autoplay without uncaught errors and keeps hero black', async () => {
    const env = runHeroVideoScript({ withRvfc: true, playResult: 'reject' });
    await new Promise((r) => setTimeout(r, 10));
    env.flushRvfc();
    assert.equal(env.section.classList.contains('is-video-ready'), false);
  });

  test('JS handles source/video error without showing static fallback or revealing video', () => {
    const env = runHeroVideoScript({ withRvfc: true, playResult: 'pending' });
    env.source.dispatch('error');
    env.video.paused = false;
    env.video.readyState = 4;
    env.video.dispatch('playing');
    env.flushRvfc();
    assert.equal(env.section.classList.contains('is-video-ready'), false);
  });

  test('JS pauses video and keeps hero black when prefers-reduced-motion: reduce is active', () => {
    const env = runHeroVideoScript({ reducedMotion: true, withRvfc: true, alreadyPlaying: true });
    assert.ok(env.video.pauseCalls >= 1, 'video.pause() must be called under reduced motion');
    assert.equal(env.video.paused, true);
    env.flushRvfc();
    assert.equal(env.section.classList.contains('is-video-ready'), false);
  });
});

describe('Homepage Video SEO & Structured Data Correction', () => {
  const indexHtml = readFile('index.html');
  const sitemapXml = readFile('sitemap.xml');
  const robotsTxt = readFile('robots.txt');

  test('JSON-LD is valid JSON and removes decorative VideoObject while keeping WebSite, Organization, SoftwareApplication', () => {
    const jsonLdMatch = indexHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(jsonLdMatch, 'index.html must contain JSON-LD');
    const data = JSON.parse(jsonLdMatch[1]);
    assert.equal(data['@context'], 'https://schema.org');
    assert.ok(Array.isArray(data['@graph']), 'JSON-LD must contain @graph array');

    const types = data['@graph'].map((n) => n['@type']);
    assert.ok(types.includes('WebSite'), 'WebSite structured data must remain');
    assert.ok(types.includes('Organization'), 'Organization structured data must remain');
    assert.ok(types.includes('SoftwareApplication'), 'SoftwareApplication structured data must remain');
    assert.ok(!types.includes('VideoObject'), 'Decorative VideoObject must be removed');

    const serialized = JSON.stringify(data);
    assert.ok(!serialized.includes('backgroundvideo.mp4'), 'JSON-LD must not reference backgroundvideo.mp4');
    assert.ok(!serialized.includes('2026-11-01'), 'JSON-LD must not contain fabricated demo uploadDate');
    assert.ok(!serialized.includes('HdSnWzYkP'), 'JSON-LD must not contain old Discord invite');

    const expectedSameAs = [
      'https://discord.gg/nzHKWXU9TD',
      'https://github.com/ValoVoice/ValVoice-Releases',
      'https://github.com/ValoVoice/ValVoice-Site',
      'https://www.youtube.com/channel/UCLElS7mXqx8xvj3PMfCxlHg',
      'https://x.com/ValornatVoice',
      'https://www.instagram.com/valorantvoiceofficials/',
      'https://dev.to/valvoice',
      'https://www.sideprojectors.com/user/profile/294390',
      'https://fazier.com/p/valorantvoiceofficials',
      'https://startupbase.io/@valvoice',
      'https://launchigniter.com/user/valorantvoiceofficials',
      'https://www.uneed.best/profile/ValVoice',
      'https://www.betterlaunch.co/user/valvoice',
      'https://www.promoteproject.com/user/Valvoice',
      'https://builtbyindies.com/valorantvoice',
      'https://devhunt.org/@ValVoice',
      'https://www.startupfa.st/projects/valvoice',
    ];

    const org = data['@graph'].find((n) => n['@type'] === 'Organization');
    assert.deepEqual(org.sameAs, expectedSameAs);
    assert.equal(org.sameAs.length, new Set(org.sameAs).size, 'index.html sameAs must not contain duplicate URLs');

    const downloadHtml = readFile('download.html');
    const downloadJsonLdMatch = downloadHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(downloadJsonLdMatch, 'download.html must contain JSON-LD');
    const downloadData = JSON.parse(downloadJsonLdMatch[1]);
    const downloadOrg = downloadData['@graph'].find((n) => n['@type'] === 'Organization');
    assert.ok(downloadOrg, 'download.html JSON-LD must contain Organization');
    assert.deepEqual(downloadOrg.sameAs, expectedSameAs);
    assert.deepEqual(downloadOrg.sameAs, org.sameAs, 'index.html and download.html must have identical sameAs arrays');
  });

  test('Open Graph removes og:video* tags while preserving normal SEO, OG, and Twitter metadata', () => {
    assert.ok(!/property="og:video/i.test(indexHtml), 'index.html must not declare og:video* metadata for decorative background video');
    assert.ok(indexHtml.includes('<link rel="canonical" href="https://valvoice.app/">'));
    assert.ok(indexHtml.includes('<meta name="description"'));
    assert.ok(indexHtml.includes('<meta property="og:type" content="website">'));
    assert.ok(indexHtml.includes('<meta property="og:url" content="https://valvoice.app/">'));
    assert.ok(indexHtml.includes('<meta property="og:title"'));
    assert.ok(indexHtml.includes('<meta property="og:description"'));
    assert.ok(indexHtml.includes('<meta property="og:image" content="https://valvoice.app/og-preview.jpg">'));
    assert.ok(indexHtml.includes('<meta property="twitter:card" content="summary_large_image">'));
    assert.ok(indexHtml.includes('<meta property="twitter:image" content="https://valvoice.app/og-preview.jpg">'));
  });

  test('sitemap.xml removes video sitemap entry and namespace while retaining all baseline page URLs', () => {
    assert.ok(!sitemapXml.includes('xmlns:video'), 'sitemap.xml must remove video namespace');
    assert.ok(!sitemapXml.includes('<video:video>'), 'sitemap.xml must remove <video:video>');
    assert.ok(!sitemapXml.includes('backgroundvideo.mp4'), 'sitemap.xml must not advertise decorative MP4');

    const baselineUrls = [
      'https://valvoice.app/',
      'https://valvoice.app/pricing',
      'https://valvoice.app/download.html',
      'https://valvoice.app/about',
      'https://valvoice.app/faq',
      'https://valvoice.app/privacy',
      'https://valvoice.app/terms',
      'https://valvoice.app/refund-policy',
      'https://valvoice.app/cookie-policy',
      'https://valvoice.app/docs/',
      'https://valvoice.app/docs/installation',
      'https://valvoice.app/docs/vb-cable-setup',
      'https://valvoice.app/docs/valorant-audio-settings',
      'https://valvoice.app/docs/troubleshooting',
    ];

    const locs = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.ok(locs.length >= baselineUrls.length, 'sitemap.xml must retain at least all 14 baseline URLs');
    assert.equal(locs.length, new Set(locs).size, 'sitemap.xml URLs must be unique');
    assert.equal(locs[0], 'https://valvoice.app/');
    for (const url of baselineUrls) {
      assert.ok(locs.includes(url), `sitemap.xml must retain baseline URL ${url}`);
    }
  });

  test('robots.txt does not block backgroundvideo.mp4 and TOKEN_ISSUER remains unchanged', () => {
    assert.ok(!robotsTxt.includes('backgroundvideo.mp4'));
    assert.ok(!robotsTxt.includes('Disallow:'));
    const tokenJs = readFile('lib/token.js');
    assert.ok(tokenJs.includes("const TOKEN_ISSUER = 'https://valvoice.vercel.app';"));
  });
});
