// Build hand-written post packages (Dec 2026 – Feb 2027 batch) from
// janfeb-2027/posts.json into janfeb-2027/out/: UGC photo slides (Unsplash
// photo + white caption box, 1080x1350), montage videos cut from the homepage
// hero loop, and package JSON for branded / ig-native posts, which
// src/generate-image.js renders afterwards.
//
//   node tools/build-handwritten.mjs <batch-dir>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { findChrome } from '../src/util.js';

const BATCH = path.resolve(process.argv[2]);
const OUT = path.join(BATCH, 'out');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
fs.mkdirSync(OUT, { recursive: true });
const { posts } = JSON.parse(fs.readFileSync(path.join(BATCH, 'posts.json'), 'utf8'));
const credits = JSON.parse(fs.readFileSync(path.join(BATCH, 'photo-credits.json'), 'utf8'));
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ugcHtml = (photoUri, text, w = 1080, h = 1350, bg = true) => `<!doctype html><html><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${w}px;height:${h}px;overflow:hidden;background:${bg ? '#111' : 'transparent'}}
.bg{position:absolute;inset:0;background:url(${photoUri}) center/cover no-repeat}
.wrap{position:absolute;left:0;right:0;top:${Math.round(h * 0.42)}px;display:flex;justify-content:center;padding:0 110px}
.box{display:inline;background:#fff;color:#111;font:600 50px/1.42 -apple-system,"SF Pro Display","Helvetica Neue",Arial,sans-serif;
  padding:6px 18px;border-radius:12px;-webkit-box-decoration-break:clone;box-decoration-break:clone;text-align:center}
p{text-align:center;max-width:860px;text-wrap:balance}
</style></head><body>${bg ? '<div class="bg"></div>' : ''}<div class="wrap"><p><span class="box">${esc(text)}</span></p></div></body></html>`;

function dataUri(file) {
  return `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}`;
}

function basePkg(x, i) {
  const first = x.fb.split('\n')[0];
  return {
    id: x.date,
    date: x.date,
    weekday: WD[new Date(`${x.date}T12:00:00Z`).getUTCDay()],
    weekTheme: x.theme || (x.type === 'POASTER' ? 'Meet Poaster' : ''),
    type: x.type,
    hook: first,
    direction: `Hand-written ${x.kind} post for ${x.reader === 'church' ? 'churches and ministries' : x.reader === 'both' ? 'businesses and churches' : x.type === 'POASTER' ? 'Poaster prospects' : 'small businesses'}.`,
    facebook: { text: x.fb },
    instagram: { text: x.ig, hashtags: x.tags || [] },
    x: { posts: [x.x] },
    meta: {
      status: 'queued',
      generated_at: new Date().toISOString(),
      generator: 'hand-authored-local',
      reader: x.reader || null,
      notes: 'Dec 2026–Feb 2027 hand-written batch (Alex 12/11/26: all recommendations, Claude writes and picks). Humanizing pass + banned-tell lint run; figures checked against the facts files.',
    },
  };
}

const browser = await puppeteer.launch({ executablePath: findChrome(), args: ['--no-sandbox'] });
const page = await browser.newPage();
const renderUgc = async (html, file, w = 1080, h = 1350, transparent = false) => {
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: file, type: transparent ? 'png' : 'jpeg', quality: transparent ? undefined : 88, omitBackground: transparent });
};

const CLIP_STARTS = [0, 4.7, 9.4, 13.9];
const toRender = [];
for (const x of posts) {
  if (x.type === 'OFF') continue;
  const pkg = basePkg(x);
  const jsonPath = path.join(OUT, `${x.date}.json`);
  if (x.kind === 'ugc-photo' || x.kind === 'poaster') {
    const codes = x.kind === 'poaster' ? x.photos : [x.photo];
    const texts = x.slides;
    const files = [];
    for (let i = 0; i < texts.length; i++) {
      const f = texts.length > 1 ? `${x.date}-${i + 1}.jpg` : `${x.date}.jpg`;
      await renderUgc(ugcHtml(dataUri(path.join(BATCH, 'photos', `${codes[i]}.jpg`)), texts[i]), path.join(OUT, f));
      files.push(f);
    }
    pkg.image = {
      template: texts.length > 1 ? 'ugc-carousel' : 'ugc-photo',
      data: { slides: texts.map((t, i) => ({ text: t, photo: codes[i] })) },
      alt: x.alt,
      files,
    };
    pkg.meta.photo_credits = codes.map((c) => ({
      code: c,
      photographer: credits[c].by,
      unsplash_url: `https://unsplash.com/photos/${credits[c].id}`,
      license: 'Unsplash License',
    }));
  } else if (x.kind === 'video') {
    const overlay = path.join(OUT, `${x.date}-overlay.png`);
    await renderUgc(ugcHtml('', x.line, 1080, 1350, false), overlay, 1080, 1350, true);
    const mp4 = path.join(OUT, `${x.date}.mp4`);
    execFileSync(FFMPEG, [
      '-loglevel', 'error', '-y', '-stream_loop', '2', '-ss', String(CLIP_STARTS[x.clip]), '-i', path.join(BATCH, 'hero-loop.mp4'),
      '-i', overlay, '-t', '12',
      '-filter_complex', '[0:v]scale=-2:1350,crop=1080:1350,setsar=1[v];[v][1:v]overlay=0:0,format=yuv420p[o]',
      '-map', '[o]', '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-r', '30', '-movflags', '+faststart', mp4,
    ]);
    execFileSync(FFMPEG, ['-loglevel', 'error', '-y', '-ss', '1', '-i', mp4, '-frames:v', '1', '-q:v', '3', path.join(OUT, `${x.date}.jpg`)]);
    fs.rmSync(overlay);
    pkg.image = { template: 'promo-video', data: { source: 'homepage hero montage (Mixkit free clips)', line: x.line }, alt: x.alt, files: [`${x.date}.jpg`] };
    pkg.video = { file: `${x.date}.mp4`, duration_seconds: 12, aspect: '4:5 (1080x1350)' };
  } else if (x.kind === 'ig-native') {
    pkg.image = { template: 'ig-native', data: { preset: x.preset, text: x.text, sub: x.sub || '' }, alt: x.alt };
    toRender.push(jsonPath);
  } else if (x.kind === 'branded') {
    pkg.image = { template: x.template, data: x.image, alt: x.alt };
    toRender.push(jsonPath);
  }
  if (x.evidence) fs.writeFileSync(path.join(OUT, `${x.date}.evidence.json`), JSON.stringify(x.evidence, null, 2) + '\n');
  fs.writeFileSync(jsonPath, JSON.stringify(pkg, null, 2) + '\n');
}
await browser.close();
fs.writeFileSync(path.join(OUT, '_render-list.txt'), toRender.join('\n') + '\n');
console.log(`built ${posts.filter((p) => p.type !== 'OFF').length} packages; ${toRender.length} need src/generate-image.js`);
