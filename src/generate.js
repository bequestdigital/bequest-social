// Expand calendar entries into full post packages via the Anthropic API and
// write them to content/queue/YYYY-MM-DD.json, then render their images.
//
// Usage:
//   node src/generate.js                       # posts in the 7 days after today
//   node src/generate.js --week-of 2026-07-19  # posts in the 7 days after that date
//   node src/generate.js --date 2026-07-20     # a single post
//   node src/generate.js --manifest out.json   # also write a run manifest (used by CI)
//
// Env: ANTHROPIC_API_KEY (required), MODEL (default claude-sonnet-4-6),
//      TOKEN_BUDGET (max input+output tokens for the whole run, default 150000)
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import brand from '../brand.config.js';
import { CONTENT, QUEUE, ROOT, readJSON, writeJSON, todayET, addDays, retry, xLength, fixNumberedLists } from './util.js';
import { mergedCalendarPosts } from './plan.js';

const MODEL = process.env.MODEL || 'claude-sonnet-4-6';
const TOKEN_BUDGET = Number(process.env.TOKEN_BUDGET || 150000);
const MAX_OUTPUT_TOKENS = 3000;

// ---- voice spec (the calendar is editorial law; the model executes, it does not invent) ----
const SYSTEM_PROMPT = `You write organic social media posts for Bequest Digital LLC, a two-person digital marketing agency.

Audience: churches, Christian businesses, small-to-mid nonprofits, and small business owners who'd rather build than market. Mission-driven, stewardship-minded, skeptical of corporate marketing slop and Big Tech dependence. Values ownership, craftsmanship, permanence, plain speech.

Voice: plain, direct, conviction without preachiness. Faith references natural and occasional — stewardship, calling, service, permanence — never forced. Write like a craftsman, not a marketer. Banned vocabulary: "unlock," "supercharge," "game-changing," "elevate," "revolutionize," "seamless." No em dashes (use a period, comma or colon; at most one per post if unavoidable). Avoid three-item lists in prose ("message, channels, and budget") — use two items or a real list. No "it's not X, it's Y" constructions. Never say "link below" or "link in bio"; if you point at a link, write the site name.

Frameworks: Sinek's Golden Circle (Why → How → What) and StoryBrand (customer is the hero, we are the guide). Cite by name when the calendar entry does.

Every post implicitly builds the case for hiring Bequest; ASK posts do it explicitly.

Stay strictly inside the hook and direction from the calendar entry. The calendar is editorial law; your job is execution, not invention.

Return ONLY a valid JSON object. No markdown fences, no commentary.`;

const SCHEMA_INSTRUCTIONS = `Return a JSON object with exactly this shape:
{
  "facebook": { "text": "<post copy, hook as the first line, no hashtags, typically 60-150 words>" },
  "instagram": { "text": "<caption adapted for IG, no hashtags inline>", "hashtags": ["3-5 tags WITHOUT # signs, chosen ONLY from the approved list"] },
  "x": { "posts": ["<single post <=270 chars>"] },
  "image": { "template": "<one of: quote-card | tip-card | carousel | diagram | stat-card | ig-native>", "data": { ... }, "alt": "<one-sentence image description>" }
}

X rules: one post of <=270 characters by default. Use a 2-3 item thread (array of 2-3 strings, each <=270 chars) only when the content genuinely warrants it. Hashtags: at most one, or none.

Image template selection: honor any graphic named in the calendar entry's Direction (e.g. "carousel" -> carousel, "quote card" -> quote-card, "stat card" -> stat-card, "diagram"/"wireframe"/"side-by-side"/"comparison" -> diagram, "checklist"/"numbered list"/"template card" -> tip-card), "ig-native"/"native look"/"IG-style" -> ig-native).

ig-native is the Instagram-native look (rendered by our Poaster engine): the graphic reads like a person made it with Instagram's own text tools - casual, current, platform-native - instead of a designed brand card. Use it when the direction names it, or when the post is a short punchy line that would feel over-dressed on a formal card (at most ONE ig-native post per week unless directions say otherwise). Pick the preset by message: editorialSerif (restrained tracked caps, quiet authority), solidCard (bold flat brand-color card, announcements), memeCaps (huge compressed caps, punchlines and blunt questions), typewriter (lowercase mono, wry observations and quotes), whitePanel (stacked chat-style pills, conversational lines), script (handwritten warmth, personal notes), pollCard (ASK posts ONLY - renders a NON-interactive poll VISUAL; the caption MUST invite answers in the comments and must NEVER say tap, vote or slide, or treat the poll as if it works).

Image data schemas (keep image text SHORT — it must fit a 1080x1080 graphic):
- quote-card:  { "quote": "<=140 chars", "attribution": "<string or null>", "eyebrow": "<=30 chars, e.g. the week theme>" }
- tip-card:    { "eyebrow": "<=30 chars", "title": "<=70 chars", "items": ["3-7 strings, each <=70 chars"] }
- carousel:    { "cover": {"title": "<=60", "subtitle": "<=90"}, "slides": [{"title": "<=45", "body": "<=150"} x 3-7], "end": {"title": "<=60", "subtitle": "<=90"} }
- diagram:     { "mode": "columns" or "circles", "title": "<=60",
                 "columns": { "left": {"label": "<=25", "items": ["2-5 x <=45 chars"]}, "right": {"label": "<=25", "items": ["2-5 x <=45 chars"]} }  // for mode=columns
                 "circles": [{"label": "WHY", "sub": "<=35"}, {"label": "HOW", "sub": "<=35"}, {"label": "WHAT", "sub": "<=35"}]  // for mode=circles, inner->outer
               }
- stat-card:   { "eyebrow": "<=30 chars", "stat": "<=12 chars, the big number/figure", "label": "<=45 chars", "context": "<=140 chars" }
- ig-native:   { "preset": "<editorialSerif|solidCard|memeCaps|typewriter|whitePanel|script|pollCard>", "text": "<the on-image line; <=48 chars for memeCaps, <=90 for editorialSerif/solidCard, <=140 otherwise>", "sub": "<small second line or poll option, <=60 chars, or null>" }`;

// ---- validation ----
export function validatePackage(pkg, entry) {
  const errors = [];
  const approved = new Set(brand.hashtags);

  if (!pkg?.facebook?.text?.trim()) errors.push('facebook.text missing');
  if (pkg?.facebook?.text && pkg.facebook.text.length > 5000) errors.push('facebook.text absurdly long');

  if (!pkg?.instagram?.text?.trim()) errors.push('instagram.text missing');
  const tags = pkg?.instagram?.hashtags;
  if (!Array.isArray(tags) || tags.length < 3 || tags.length > 5) {
    errors.push('instagram.hashtags must be an array of 3-5 tags');
  } else {
    for (const t of tags) {
      if (!approved.has(String(t).replace(/^#/, ''))) errors.push(`hashtag "${t}" not in approved set`);
    }
  }
  const igFull = (pkg?.instagram?.text || '') + '\n\n' + (tags || []).map((t) => '#' + t).join(' ');
  if (igFull.length > 2200) errors.push('instagram caption exceeds 2200 chars');

  const xPosts = pkg?.x?.posts;
  if (!Array.isArray(xPosts) || xPosts.length < 1 || xPosts.length > 3) {
    errors.push('x.posts must be an array of 1-3 strings');
  } else {
    xPosts.forEach((p, i) => {
      if (xLength(p) > 280) errors.push(`x.posts[${i}] is ${xLength(p)} chars (max 280)`);
    });
  }

  const tmpl = pkg?.image?.template;
  const data = pkg?.image?.data;
  const templates = ['quote-card', 'tip-card', 'carousel', 'diagram', 'stat-card', 'ig-native'];
  // 'promo-video' is reserved for hand-authored packages: the API writer
  // cannot produce a video, so it may never select this template.
  if (tmpl === 'promo-video') {
    if (pkg?.meta?.generator !== 'hand-authored-local') errors.push('promo-video template is hand-authored only');
    if (!pkg?.video?.url && !pkg?.video?.file) errors.push('promo-video needs pkg.video.url or pkg.video.file');
  } else if (!templates.includes(tmpl)) {
    errors.push(`image.template must be one of ${templates.join(', ')}`);
  } else if (!data || typeof data !== 'object') {
    errors.push('image.data missing');
  } else {
    if (tmpl === 'quote-card' && !data.quote) errors.push('quote-card needs data.quote');
    if (tmpl === 'tip-card' && (!data.title || !Array.isArray(data.items) || data.items.length < 3))
      errors.push('tip-card needs data.title and >=3 data.items');
    if (tmpl === 'carousel' && (!data.cover?.title || !Array.isArray(data.slides) || data.slides.length < 3))
      errors.push('carousel needs data.cover.title and >=3 data.slides');
    if (tmpl === 'diagram') {
      if (data.mode === 'columns' && (!data.columns?.left?.label || !data.columns?.right?.label))
        errors.push('diagram columns mode needs columns.left/right with labels');
      else if (data.mode === 'circles' && (!Array.isArray(data.circles) || data.circles.length !== 3))
        errors.push('diagram circles mode needs exactly 3 circles');
      else if (!['columns', 'circles'].includes(data.mode)) errors.push('diagram needs mode columns|circles');
    }
    if (tmpl === 'stat-card' && (!data.stat || !data.context)) errors.push('stat-card needs data.stat and data.context');
    if (tmpl === 'ig-native') {
      const presets = ['editorialSerif', 'solidCard', 'memeCaps', 'typewriter', 'whitePanel', 'script', 'pollCard'];
      if (!presets.includes(data.preset)) errors.push(`ig-native preset must be one of ${presets.join(', ')}`);
      if (!data.text || typeof data.text !== 'string') {
        errors.push('ig-native needs data.text');
      } else {
        const cap = data.preset === 'memeCaps' ? 48 : ['editorialSerif', 'solidCard'].includes(data.preset) ? 90 : 140;
        if (data.text.length > cap) errors.push(`ig-native ${data.preset} text is ${data.text.length} chars (max ${cap})`);
      }
      // The poll preset renders a LOOK-ALIKE - nothing is tappable. It only
      // makes sense on an ASK, and the caption has to route the interaction
      // to the comments instead of pretending the sticker works.
      if (data.preset === 'pollCard') {
        if (entry?.type && entry.type !== 'ASK') errors.push('ig-native pollCard is for ASK posts only');
        const copy = [pkg?.facebook?.text, pkg?.instagram?.text, ...(pkg?.x?.posts || [])].join('\n');
        if (!/comment/i.test(copy)) errors.push('pollCard posts must invite answers in the comments (the poll visual is not interactive)');
        const bad = copy.match(/\b(tap|vote above|vote now|slide the|use the poll)\b/i);
        if (bad) errors.push(`pollCard copy says "${bad[1]}" but the poll visual is not interactive`);
      }
      // Same discipline as stat-card: numbers on a graphic need evidence.
      // POASTER posts carry their own verified source (poaster-facts.json);
      // the figure-allowlist check below still constrains the values.
      if (entry?.date && !readEvidence(entry.date) && !(PROMO_FACTS[entry?.type] && PROMO_FACTS[entry.type].read()) && /[%$]|\b\d+(\.\d+)?x\b/.test(`${data.text} ${data.sub || ''}`)) {
        errors.push('ig-native graphic contains a figure but the date has no evidence file');
      }
    }
    // A stat card is a number on a 1080px canvas. Without an evidence file the
    // number came from the model, which is the 2026-09-23 failure in a
    // different template.
    if (tmpl === 'stat-card' && entry?.date && !readEvidence(entry.date)) {
      errors.push('stat-card needs content/evidence/<date>.json — pick quote-card, tip-card, carousel or diagram instead');
    }

    // Copy must not promise an interaction the asset can't deliver. Only the
    // carousel template renders multiple frames; every other template is one
    // image, so "swipe through the graphic" points the reader at nothing.
    if (tmpl !== 'carousel') {
      const copy = [pkg?.facebook?.text, pkg?.instagram?.text, ...(pkg?.x?.posts || [])].join('\n');
      const m = copy.match(/\b(swipe|tap through|next slide|slide \d|first slide|last slide)\b/i);
      if (m) {
        errors.push(
          `copy says "${m[1]}" but image.template is ${tmpl} (single frame) — use carousel or drop the swipe language`
        );
      }
    }

    // tip-card numbers every row it is given, so a title promising "4 Parts"
    // beside 5 rendered rows reads as a miscount on the graphic.
    if (tmpl === 'tip-card' && Array.isArray(data.items)) {
      const n = String(data.title || '').match(/\b(\d+)\b/);
      if (n && Number(n[1]) !== data.items.length) {
        errors.push(
          `tip-card title says ${n[1]} but data.items has ${data.items.length} rows (every row gets a number)`
        );
      }
    }
  }
  if (!pkg?.image?.alt) errors.push('image.alt missing');

  // Copy must not point at a link that isn't there. The first self-planned
  // ASK (2026-10-30) said "book a call at the link below" with no URL in the post.
  for (const [where, text] of [['facebook', pkg?.facebook?.text], ['instagram', pkg?.instagram?.text], ...(pkg?.x?.posts || []).map((t, i) => [`x[${i}]`, t])]) {
    if (text && /\b(link below|link in (our |the )?bio|click the link|at the link)\b/i.test(text) && !/https?:\/\/|\b[a-z0-9-]+\.(com|org|net)\b/i.test(text)) {
      errors.push(`${where} refers to a link but contains no URL — name the site (${brand.url.replace(/^https?:\/\//, '')}) or drop the reference`);
    }
  }
  // Alex's "sounds AI-written" tells (9/27 review): em dashes and stacked
  // three-item lists. One dash per surface is tolerated; more is rejected.
  for (const [where, text] of [['facebook', pkg?.facebook?.text], ['instagram', pkg?.instagram?.text]]) {
    const dashes = (String(text || '').match(/—/g) || []).length;
    if (dashes > 1) errors.push(`${where} uses ${dashes} em dashes — rewrite with periods or commas (at most one)`);
  }
  // More tells from the Dec 2026 posts (Alex 12/11/26: "a lot of Claude speak").
  // "That's not a trend. That's faithfulness to the work." and "Here's what's
  // actually true" both shipped. Reject the stock phrases and the
  // "isn't X. It's Y." reveal on every text surface.
  const TELLS = [
    [/\b(isn't|is not|aren't|wasn't)\b[^.!?\n]{0,60}[.!?]\s+(it's|it is|that's|they're)\b/i, '"isn\'t X. It\'s Y." reveal'],
    [/\bnot (just )?(about )?[^.,\n]{1,40}, (it's|but)\b/i, '"not X, but Y" framing'],
    [/\bhere'?s (the thing|what'?s (actually )?true|the truth)\b/i, '"here\'s the thing" opener'],
    [/\bactually\b/i, '"actually"'],
    [/\b(stewardship|faithfulness)\b/i, '"stewardship"/"faithfulness" used as filler'],
    [/\b(game[- ]changer|unlock|elevate|leverage|delve|seamless|in today's)\b/i, 'stock marketing phrase'],
  ];
  for (const [where, text] of [['facebook', pkg?.facebook?.text], ['instagram', pkg?.instagram?.text], ...(pkg?.x?.posts || []).map((t, i) => [`x[${i}]`, t])]) {
    for (const [re, label] of TELLS) {
      const m = String(text || '').match(re);
      if (m) errors.push(`${where} has an AI tell (${label}): "${m[0].slice(0, 60)}" — rewrite it plainly`);
    }
  }

  // POASTER product posts are grounded in content/poaster-facts.json: every
  // dollar figure or percentage on any surface must appear in its
  // allowed_figures, and the copy has to name poaster.co (a product post that
  // never says where to find the product is a wasted slot).
  // GAMEPLAN posts get the same check against content/gameplan-facts.json.
  const promo = PROMO_FACTS[entry?.type];
  if (promo) {
    const facts = promo.read();
    if (!facts) {
      errors.push(`${entry.type} post but content/${promo.file} is missing`);
    } else {
      const allowed = new Set((facts.allowed_figures || []).map(String));
      const surfaces = [
        ['facebook', pkg?.facebook?.text],
        ['instagram', pkg?.instagram?.text],
        ...(pkg?.x?.posts || []).map((t, i) => [`x[${i}]`, t]),
        ['image', JSON.stringify(pkg?.image?.data || {})],
      ];
      for (const [where, text] of surfaces) {
        for (const m of String(text || '').matchAll(/\$\s?\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s?%/g)) {
          if (!allowed.has(m[0].replace(/\s/g, ''))) {
            errors.push(`${entry.type} figure "${m[0]}" in ${where} is not in ${promo.file} allowed_figures`);
          }
        }
      }
      for (const [where, text] of [['facebook', pkg?.facebook?.text], ['instagram', pkg?.instagram?.text]]) {
        if (text && !promo.must.test(text)) errors.push(`${where} text must name ${promo.name}`);
      }
    }
  }

  if (entry && pkg?.date && pkg.date !== entry.date) errors.push(`package date ${pkg.date} != calendar date ${entry.date}`);
  return errors;
}

// ---- evidence gate ----
// PROOF posts make factual claims about real clients — results, figures,
// testimonial quotes. The model has no source for those, so left ungated it
// invents plausible ones and the zero-touch pipeline publishes them (this is
// exactly what shipped on 2026-09-23: a "+22% lift, 41% open rate" nonprofit
// campaign that never existed). A PROOF date only generates when a human has
// dropped its verified facts in content/evidence/<date>.json.
export const EVIDENCE = path.join(CONTENT, 'evidence');

export function readEvidence(date) {
  const f = path.join(EVIDENCE, `${date}.json`);
  return fs.existsSync(f) ? readJSON(f) : null;
}

// ---- Poaster product facts ----
// POASTER posts promote our own tool (poaster.co). Like PROOF evidence, the
// model gets no license to invent: every claim and figure comes from this
// human-maintained file, and validatePackage rejects figures outside it.
export const POASTER_FACTS_FILE = path.join(CONTENT, 'poaster-facts.json');

export function readPoasterFacts() {
  return fs.existsSync(POASTER_FACTS_FILE) ? readJSON(POASTER_FACTS_FILE) : null;
}

// ---- Game Plan Session facts ----
// GAMEPLAN posts promote the one-time paid planning call on
// mybequestdigital.com/game-plan. Same discipline as POASTER: claims and
// figures come only from this file.
export const GAMEPLAN_FACTS_FILE = path.join(CONTENT, 'gameplan-facts.json');

export function readGamePlanFacts() {
  return fs.existsSync(GAMEPLAN_FACTS_FILE) ? readJSON(GAMEPLAN_FACTS_FILE) : null;
}

// Promo types → their facts file, the address every FB/IG caption must name,
// and the label used in errors.
const PROMO_FACTS = {
  POASTER: { read: () => readPoasterFacts(), must: /poaster\.co/i, name: 'poaster.co', file: 'poaster-facts.json' },
  GAMEPLAN: { read: () => readGamePlanFacts(), must: /mybequestdigital\.com\/game-plan/i, name: 'mybequestdigital.com/game-plan', file: 'gameplan-facts.json' },
};

// ---- performance strategy ----
// Written by src/strategy.js from the Tue/Fri analytics run. Optional: a repo
// with no analytics yet generates exactly as before.
export const STRATEGY = path.join(CONTENT, 'strategy.json');

export function readStrategy() {
  return fs.existsSync(STRATEGY) ? readJSON(STRATEGY) : null;
}

// ---- Anthropic call ----
let tokensUsed = 0;

async function callClaude(entry, previousErrors) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is not set');
  }
  if (tokensUsed > TOKEN_BUDGET) {
    throw new Error(`Token budget exhausted (${tokensUsed} > ${TOKEN_BUDGET}) — aborting run`);
  }

  let user = `Calendar entry (JSON):
${JSON.stringify(entry, null, 2)}

Approved IG hashtag list: ${JSON.stringify(brand.hashtags)}

${SCHEMA_INSTRUCTIONS}`;
  const evidence = readEvidence(entry.date);
  const strategy = readStrategy();
  if (strategy) {
    user += `\n\nPerformance guidance from our own post analytics (shape tone, length, hook style and graphic choice with it; it
never licenses a fact, figure, client name or result the calendar entry and evidence do not supply):
${JSON.stringify(
      {
        guidance: strategy.guidance,
        coach_instructions: strategy.coach_notes?.instructions || null,
        operator_notes: strategy.operator_notes || null,
        template_weights: strategy.weights?.template || null,
      },
      null,
      1
    )}`;
  }
  const poasterFacts = entry.type === 'POASTER' ? readPoasterFacts() : null;
  if (poasterFacts) {
    user += `\n\nThis is a POASTER product post: it promotes Poaster (poaster.co), the social-graphics tool Bequest Digital built and sells. Write it the way Bequest talks: plainly, as a tool we built because our own client work needed it. The Facebook and Instagram text must each name poaster.co (Instagram captions cannot carry links, so write the address out). Every product claim, price and figure must come from this verified facts object word-for-word; do not add, round or infer anything else, and client results, statistics and percentages stay off-limits (this is a product post, not a PROOF post):\n${JSON.stringify(poasterFacts, null, 2)}`;
  }
  const gamePlanFacts = entry.type === 'GAMEPLAN' ? readGamePlanFacts() : null;
  if (gamePlanFacts) {
    user += `\n\nThis is a GAMEPLAN service post: it invites the reader to book a Game Plan Session at mybequestdigital.com/game-plan, Bequest Digital's one-time paid planning call. Write it the way Bequest talks: plainly, starting from the reader's situation, with the session as the obvious next step, not a sales pitch. The Facebook and Instagram text must each name mybequestdigital.com/game-plan (Instagram captions cannot carry links, so write the address out). Every claim, price and figure must come from this verified facts object word-for-word; do not add, round or infer anything else, and never claim results, testimonials, a turnaround time or a guarantee:\n${JSON.stringify(gamePlanFacts, null, 2)}`;
  }
  if (!evidence && !poasterFacts && !gamePlanFacts) {
    user += `\n\nThis date has no verified evidence file: do not choose the stat-card template, do not put any figure on an ig-native graphic, and do not state any statistic, percentage, dollar figure, study or client result.`;
  }
  if (evidence) {
    user += `\n\nVerified evidence for this post (human-supplied, permission-cleared). Every figure, quote, client
reference and outcome in your copy must come from this object verbatim. Do not add, round, embellish or
infer any other number or quotation:\n${JSON.stringify(evidence, null, 2)}`;
  }
  if (previousErrors?.length) {
    user += `\n\nYour previous attempt failed validation with these errors — fix them:\n- ${previousErrors.join('\n- ')}`;
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.2,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Anthropic API ${res.status}: ${body.slice(0, 500)}`);
    err.retryable = res.status === 429 || res.status >= 500 || res.status === 529;
    throw err;
  }
  const data = await res.json();
  tokensUsed += (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
  const text = data.content?.[0]?.text || '';
  const jsonText = text.replace(/^```(?:json)?\s*/m, '').replace(/```\s*$/m, '').trim();
  return JSON.parse(jsonText);
}

async function generateOne(entry) {
  let errors = null;
  const body = await retry(
    async () => {
      const pkg = await callClaude(entry, errors);
      errors = validatePackage(pkg, entry);
      if (errors.length) throw new Error(`validation: ${errors.join('; ')}`);
      return pkg;
    },
    { attempts: 3, baseMs: 4000, label: `generate ${entry.date}` }
  );

  return {
    id: entry.date,
    date: entry.date,
    week: entry.week,
    weekTheme: entry.weekTheme,
    type: entry.type,
    hook: entry.hook,
    direction: entry.direction,
    facebook: body.facebook && { ...body.facebook, text: fixNumberedLists(body.facebook.text) },
    instagram: body.instagram && { ...body.instagram, text: fixNumberedLists(body.instagram.text) },
    x: body.x && { ...body.x, posts: (body.x.posts || []).map(fixNumberedLists) },
    image: body.image,
    meta: {
      status: 'queued',
      generated_at: new Date().toISOString(),
      model: MODEL,
      generator: 'api',
    },
  };
}

// ---- main ----
function parseArgs() {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--week-of') out.weekOf = args[++i];
    else if (args[i] === '--date') out.date = args[++i];
    else if (args[i] === '--manifest') out.manifest = args[++i];
  }
  // Empty-string inputs come through from workflow_dispatch defaults.
  if (!out.weekOf) delete out.weekOf;
  if (!out.date) delete out.date;
  return out;
}

async function main() {
  const opts = parseArgs();
  // Hand-written calendar first, then the planner's continuation
  // (content/calendar-extension.json) for dates the calendar doesn't cover.
  const calendar = { posts: mergedCalendarPosts() };

  let targets;
  if (opts.date) {
    targets = calendar.posts.filter((p) => p.date === opts.date);
    if (!targets.length) throw new Error(`No calendar entry for ${opts.date}`);
  } else {
    const base = opts.weekOf || todayET();
    const end = addDays(base, 7);
    targets = calendar.posts.filter((p) => p.date > base && p.date <= end);
  }
  // Idempotency: never regenerate a date that already has a package anywhere in
  // the pipeline (queue/approved/published) — a manual dispatch followed by the
  // Sunday cron would otherwise produce duplicates and break the approve step.
  const hasPackage = (d) =>
    ['queue', 'approved', 'published'].some((dir) => fs.existsSync(path.join(CONTENT, dir, `${d}.json`)));
  const skipped = targets.filter((t) => hasPackage(t.date));
  targets = targets.filter((t) => !hasPackage(t.date));
  if (skipped.length) {
    console.log(`Skipping already-generated date(s): ${skipped.map((t) => t.date).join(', ')}`);
  }

  // Evidence gate: a PROOF slot with no verified facts on disk does not get
  // generated. Skipping leaves a hole in the calendar; generating would put
  // invented client results on three public channels. The hole is the cheaper
  // failure, and ::error makes it loud in the run log.
  // OFF entries hold a date open on purpose (e.g. Christmas Day): the planner
  // sees the date as scheduled, and nothing is generated or published.
  targets = targets.filter((t) => t.type !== 'OFF');
  const ungated = targets.filter((t) => t.type === 'PROOF' && !readEvidence(t.date));
  if (ungated.length) {
    targets = targets.filter((t) => !ungated.includes(t));
    for (const t of ungated) {
      console.log(
        `::error title=PROOF post blocked::${t.date} is a PROOF slot with no content/evidence/${t.date}.json. ` +
          `Add the permission-cleared figures/quotes and re-run, or the date stays empty. Hook: "${t.hook}"`
      );
    }
  }

  if (!targets.length) {
    console.log('No calendar entries in the target window — nothing to generate.');
    if (opts.manifest) writeJSON(opts.manifest, { week_of: null, files: [] });
    return;
  }

  console.log(`Generating ${targets.length} post(s): ${targets.map((t) => t.date).join(', ')}`);
  const files = [];
  const failures = [];
  for (const entry of targets) {
    // One date that can't satisfy validation must not take the rest of the
    // week down with it. Record it, keep going, and only fail the run if
    // nothing at all generated — a two-post week beats a zero-post week plus
    // a job-failure email.
    let pkg;
    try {
      pkg = await generateOne(entry);
    } catch (e) {
      failures.push({ date: entry.date, message: e.message });
      console.log(`::warning title=Post not generated::${entry.date} failed after retries — ${e.message}`);
      continue;
    }
    const file = path.join(QUEUE, `${entry.date}.json`);
    writeJSON(file, pkg);
    files.push(path.relative(ROOT, file));
    console.log(`  wrote ${path.relative(ROOT, file)} (${pkg.image.template}) — tokens so far: ${tokensUsed}`);
  }

  if (failures.length && !files.length) {
    throw new Error(
      `Every target date failed to generate: ${failures.map((f) => `${f.date} (${f.message})`).join(' | ')}`
    );
  }

  // Render images for everything just generated.
  if (files.length) {
    execFileSync('node', [path.join(ROOT, 'src', 'generate-image.js'), ...files.map((f) => path.join(ROOT, f))], {
      stdio: 'inherit',
    });
  }

  if (opts.manifest) {
    writeJSON(opts.manifest, {
      week_of: targets[0].date,
      week: targets[0].week,
      theme: targets[0].weekTheme,
      files,
      // Surfaced in the weekly FYI issue so a quietly-skipped date is visible
      // rather than just missing.
      failures,
      blocked_proof_dates: ungated.map((t) => t.date),
      tokens_used: tokensUsed,
    });
  }
  console.log(`Done. Total tokens used: ${tokensUsed}`);
}

// Only run when invoked directly (the validator is imported elsewhere).
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
  });
}
