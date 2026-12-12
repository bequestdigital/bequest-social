// Install an approved hand-written batch built by tools/build-handwritten.mjs:
// copies packages, images and videos into content/approved/, evidence files
// into content/evidence/, and writes a calendar-extension entry for every date
// (including OFF days) so the Sunday planner treats those dates as taken.
//
//   node tools/install-handwritten.mjs <batch-dir> [--drop 2027-01-15,...]
import fs from 'node:fs';
import path from 'node:path';
import { CONTENT, APPROVED, readJSON, writeJSON } from '../src/util.js';
import { EXTENSION_FILE, loadExtension } from '../src/plan.js';

const BATCH = path.resolve(process.argv[2]);
const dropArg = process.argv.indexOf('--drop');
const DROP = new Set(dropArg > 0 ? process.argv[dropArg + 1].split(',') : []);
const OUT = path.join(BATCH, 'out');
const { posts } = readJSON(path.join(BATCH, 'posts.json'));
const EVIDENCE = path.join(CONTENT, 'evidence');
fs.mkdirSync(EVIDENCE, { recursive: true });

const ext = loadExtension();
const entries = [];
let copied = 0;
for (const x of posts) {
  if (DROP.has(x.date)) continue;
  const entry = { id: x.date, date: x.date, type: x.type, weekTheme: x.theme || 'Meet Poaster', hook: '', direction: 'Hand-written batch (see content/approved).', handwritten: true };
  if (x.type !== 'OFF') {
    const pkg = readJSON(path.join(OUT, `${x.date}.json`));
    entry.hook = pkg.hook;
    entry.weekday = pkg.weekday;
    for (const f of [...pkg.image.files, ...(pkg.video?.file ? [pkg.video.file] : [])]) {
      fs.copyFileSync(path.join(OUT, f), path.join(APPROVED, f));
    }
    writeJSON(path.join(APPROVED, `${x.date}.json`), pkg);
    const ev = path.join(OUT, `${x.date}.evidence.json`);
    if (fs.existsSync(ev)) fs.copyFileSync(ev, path.join(EVIDENCE, `${x.date}.json`));
    copied++;
  }
  // Only Mon/Wed/Fri Bequest dates go in the planner's calendar; Tue/Thu
  // Poaster dates are outside its window anyway.
  if (x.type !== 'POASTER') entries.push(entry);
}
const dates = new Set(entries.map((e) => e.date));
ext.posts = [...(ext.posts || []).filter((p) => !dates.has(p.date)), ...entries].sort((a, b) => a.date.localeCompare(b.date));
ext.updated_at = new Date().toISOString();
writeJSON(EXTENSION_FILE, ext);
console.log(`installed ${copied} packages; ${entries.length} calendar entries (${[...DROP].length} dropped)`);
