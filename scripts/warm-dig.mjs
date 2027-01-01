/**
 * warm-dig — fill the shared vector cache before anyone asks for it.
 *
 * Runs nightly in CI, after arXiv's announcement. It fetches the same feeds the
 * browser fetches, embeds the same abstracts with the same pick, and PUTs the
 * vectors into `dig-cache`. By the time a human presses "Haul the stones", the
 * cutting has already been paid for.
 *
 * WHY THIS NO LONGER LOADS A MODEL:
 *   It used to run transformers.js here, with `dtype: 'q8'`, precisely so the
 *   warmed vectors would be bit-for-bit the ones the browser would have
 *   computed — because the browser had its own encoder and any difference
 *   between the two implementations would land inside the cosine margin the
 *   ranking lives in. The browser has no encoder now: both it and this script
 *   call the same hosted `embed` function, so there is only one implementation
 *   left and nothing to keep in step. The 32 MB download, the model cache, the
 *   retry ladder around a cold HF pull, and the quantization constant all went
 *   with it.
 *
 *   `--embed-local` puts an encoder back for the nights the hosted function
 *   cannot answer (see embed-local.mjs). Same model, same arithmetic, so the
 *   cache still sees one geometry — the flag is there so a spent credit is a
 *   slow night rather than a failed one.
 *
 * WHY THIS IS STILL A SCRIPT AND NOT THE EDGE FUNCTION ITSELF: a night is
 * ~870 abstracts across the popular archives, chunked into requests that each
 * wait on somebody else's CPU. That is a job with a clock, not a request.
 *
 * Usage:
 *   DIG_WRITE_KEY=… node scripts/warm-dig.mjs --categories "quant-ph,cond-mat.mes-hall"
 *
 * Flags:
 *   --categories   comma-separated arXiv categories (required)
 *   --lookback     weekdays of history to warm as well (default 1: tonight only)
 *   --wait-feed    minutes to wait for an empty weekday feed (default 0)
 *   --max-results  per-category cap on the search-API window (default 2000)
 *   --presets      directory of preset claims to warm as well (docs/presets)
 *   --endpoint     dig-cache URL (default: the project's deployed function)
 *   --embed        embed URL (default: the project's deployed function)
 *   --embed-local  embed with SPECTER2 on this machine, not the hosted pick
 *   --author-signal  directory for the last-author signal files (off unless given)
 *   --theory-list    directory for nightly quant-ph theory lists (off unless given)
 *   --dry-run      fetch and embed, write nothing
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { XMLParser } from 'fast-xml-parser';

import { chooseEmbedder } from './embed-local.mjs';
import { buildSignals, mergeLatest } from './author-signal-file.mjs';
import { paperEmbedText, parseAnnouncementRSS, parseAtomEntries } from '../docs/assets/sieve-ui.mjs';
import { writeTheoryList } from './theory-list.mjs';

/* Must match docs/assets/filter.js and supabase/functions/embed/hf.ts exactly —
   these two strings are the cache key, and a mismatch is not an error but a
   silent miss on every row the other three wrote. */
export const MODEL = 'allenai/specter2_base';
export const DIM = 768;

/* Texts per embed request. Under the function's MAX_TEXTS (96, measured) with
   room to spare: a smaller chunk means a failure costs less re-work and the
   progress line moves, and there is no per-request cost to trade against — the
   pick bills compute time, not calls. */
const BATCH = 64;

/* A cold pick takes ~20s to load upstream and answers 503 until it has. That
   is a wait, not a fault, and the first chunk of a nightly run is exactly when
   it happens — so retry rather than failing a job for a condition that clears
   itself. */
const WARM_ATTEMPTS = 5;

const DEFAULT_ENDPOINT =
  'https://ugxxakguqgpxpdfhgtsb.supabase.co/functions/v1/dig-cache';
export const DEFAULT_EMBED =
  'https://ugxxakguqgpxpdfhgtsb.supabase.co/functions/v1/embed';
/* Search-API paging. arXiv documents 2000 per request as the ceiling and asks
   for smaller pages on large windows; 200 keeps each response small enough to
   parse quickly and a failure cheap to retry. */
const PAGE_SIZE = 200;
const REQUEST_GAP_MS = 3_000;
const PAGE_ATTEMPTS = 4;
const RETRY_BASE_MS = 10_000;
const PUT_CHUNK = 200;   // stays under the function's MAX_ITEMS
const READ_CHUNK = 500;  // stays under the function's MAX_SHAS
export const FEED_POLL_MS = 5 * 60_000;

export function shouldWaitForFeed({ stoneCount, failureCount, now, waitedMs, waitMs }) {
  return waitMs > waitedMs &&
    stoneCount === 0 &&
    failureCount === 0 &&
    now instanceof Date &&
    now.getUTCDay() >= 1 &&
    now.getUTCDay() <= 5;
}

/* The polite-pool contact OpenAlex asks for. Only affects rate limiting, and
   only the warmer's own requests — the page sends its own. */
const OPENALEX_MAILTO = process.env.OPENALEX_MAILTO || 'j.a.krzywda@gmail.com';

function arg(name, fallback = null) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const DRY_RUN = process.argv.includes('--dry-run');
const EMBED_LOCAL = process.argv.includes('--embed-local');

/** Collapse exactly as filter.js and store.py do — all three must agree. */
export function cacheKeyText(text) {
  return (text || '').replace(/\s+/g, ' ').trim();
}

/* ── LaTeX escapes → Unicode ─────────────────────────────────────────────
 *
 * BYTE-IDENTICAL TO deLatex() IN docs/assets/filter.js. The reasoning lives
 * there; the short version is that the announcement feed carries the author's
 * LaTeX (`L\"uders`, `$\Omega$`, `1{\deg}`) while the search API — which the
 * browser reads for any day past tonight — has already converted it. Two
 * spellings of one abstract are two cache keys, so the lookback pass missed on
 * every abstract carrying an escape. The parity test pins the two copies
 * together; edit one and you must edit the other.
 */
export const GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'π', rho: 'ρ',
  varrho: 'ρ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'φ',
  varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
};

export const SPECIALS = {
  ss: 'ß', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', aa: 'å', AA: 'Å',
  ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', i: 'i', j: 'j',
  deg: '°', degree: '°', textdegree: '°',
};

const COMBINING = {
  '`': '̀', "'": '́', '^': '̂', '~': '̃', '"': '̈',
  '=': '̄', '.': '̇', c: '̧', v: '̌', u: '̆',
  r: '̊', H: '̋', k: '̨',
};

const ACCENT_SRC = '\\\\([`\'"^~=.]|[cvruHk](?=\\{))\\s*(?:\\{\\\\?([A-Za-z])\\}|\\\\?([A-Za-z]))';
const ACCENT_BARE = new RegExp(ACCENT_SRC, 'g');
const ACCENT_BRACED = new RegExp('\\{' + ACCENT_SRC + '\\}', 'g');

function accent(m, acc, braced, bare) {
  return ((braced || bare) + COMBINING[acc]).normalize('NFC');
}

function command(m, cmd) {
  if (Object.prototype.hasOwnProperty.call(GREEK, cmd)) return GREEK[cmd];
  if (Object.prototype.hasOwnProperty.call(SPECIALS, cmd)) return SPECIALS[cmd];
  return m;
}

export function deLatex(text) {
  let s = String(text || '');
  s = s.replace(ACCENT_BRACED, accent).replace(ACCENT_BARE, accent);
  s = s.replace(/\{\\([A-Za-z]+)\}/g, command).replace(/\\([A-Za-z]+) ?/g, command);
  return s;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(cacheKeyText(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(vector) {
  const floats = Float32Array.from(vector);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString('base64');
}

/** 'Tue, 25 Aug 2026 00:00:00 -0400' -> '2026-08-25'; '' when unparseable. */
function rfcDate(raw) {
  const when = new Date(String(raw ?? '').trim());
  return Number.isNaN(when.getTime()) ? '' : when.toISOString().slice(0, 10);
}

/**
 * One category's announcement feed → the abstracts that will be hauled.
 *
 * Mirrors parseAnnouncementRSS in filter.js, including the two decisions that
 * change what gets hashed: replacements are dropped (they are old papers, not
 * tonight's haul), and the "arXiv:… Announce Type:…" header is stripped off the
 * description so only the abstract is embedded. Diverge on either and the
 * warmer caches vectors under hashes the browser never asks for.
 */
export function parseFeed(xml) {
  /* htmlEntities is load-bearing, not tidiness. Without it fast-xml-parser
     decodes the five named XML entities but leaves numeric character
     references alone — `&#8722;` stays as those eight characters, where the
     browser's DOMParser gives back a minus sign. Physics abstracts are full of
     numeric refs, so the two sides would hash differently for exactly those
     papers and cache them under keys the browser never asks for: a permanent,
     silent miss on the papers most worth caching. Verified 2026-08-11 against
     `&amp; &lt; &gt; &quot; &#8722; &#x3b1;`. */
  const parser = new XMLParser({
    ignoreAttributes: false, trimValues: true, htmlEntities: true,
  });
  const doc = parser.parse(xml);
  const raw = doc?.rss?.channel?.item ?? [];
  const items = Array.isArray(raw) ? raw : [raw];

  const out = [];
  for (const item of items) {
    const announce = String(item['arxiv:announce_type'] ?? 'new').trim();
    if (announce !== 'new' && announce !== 'cross') continue;

    const link = String(item.link ?? '');
    /* Bare, because the earlier-days pass dedupes against these ids and the
       search API spells the version suffix the feed omits (#49). */
    const arxivId = bareArxivId(link);
    if (!arxivId) continue;

    const desc = String(item.description ?? '');
    const m = desc.match(/Abstract:\s*([\s\S]*)$/);
    const abstract = cacheKeyText(deLatex(m ? m[1] : desc));
    if (!abstract) continue;

    /* Title and authors are for the feed to display, never for the cache key —
       `abstract` above is the only hashed field, and it must stay byte-for-byte
       what the browser hashes. Adding display fields here cannot move it. */
    const creators = item['dc:creator'];
    out.push({
      arxivId,
      abstract,
      title: cacheKeyText(String(item.title ?? '')),
      authors: cacheKeyText(String(Array.isArray(creators) ? creators.join(', ') : (creators ?? ''))),
      link: link || ('https://arxiv.org/abs/' + arxivId),
      /* The night this was announced. Every item in one feed carries the same
         date — arXiv stamps the whole listing at midnight ET — which is exactly
         what it means. Display only, like title and authors above: `abstract`
         is still the only hashed field, so this cannot move a cache key. Named
         `published` to match what parseAtom yields for the earlier days, so a
         consumer downstream never has to ask which pass a stone came from. */
      published: rfcDate(item.pubDate),
    });
  }
  return out;
}

/**
 * When arXiv last rebuilt this feed, as a UTC date string, or '' if it says.
 *
 * Load-bearing for a failure that otherwise reports success. arXiv rebuilds the
 * announcement around 04:00 UTC — `pubDate` is midnight ET, which *is* 04:00
 * UTC — and serves the previous day's listing until it does. A run before that
 * fetches yesterday, finds every abstract already cached from yesterday's run,
 * prints "865 already cached, 4 to embed" and exits 0, having warmed nothing
 * anyone will ask for. That is exactly what happened on 2026-08-12: the job
 * fired at 03:38 UTC against a feed built at 04:00:21, and the morning's
 * readers embedded all 94 abstracts themselves.
 */
export function feedBuildDate(xml) {
  const parser = new XMLParser({ ignoreAttributes: false, trimValues: true });
  const channel = parser.parse(xml)?.rss?.channel ?? {};
  const raw = String(channel.lastBuildDate ?? channel.pubDate ?? '').trim();
  if (!raw) return '';
  const when = new Date(raw);
  return Number.isNaN(when.getTime()) ? '' : when.toISOString().slice(0, 10);
}

/**
 * OpenAlex ships abstracts as an inverted index; the page rebuilds the prose
 * from it and embeds that. Mirrors fetchCoreFromOpenAlex in filter.js, stop
 * condition included: it walks positions from 0 until one is missing, so a gap
 * truncates rather than throwing. Reproduce the truncation, not the intent —
 * the goal is the browser's string, not the best possible string.
 */
export function reconstructAbstract(invIdx) {
  if (!invIdx) return '';
  const posToWord = {};
  for (const word of Object.keys(invIdx)) {
    for (const p of invIdx[word]) posToWord[p] = word;
  }
  const words = [];
  for (let pos = 0; posToWord[pos] !== undefined; pos++) words.push(posToWord[pos]);
  return words.join(' ');
}

/**
 * The exact text a core sample is cached under: title, a space, abstract.
 *
 * Diverge here and preset core samples cache under keys the page never asks
 * for — the same silent failure parseFeed is pinned against. When OpenAlex has
 * no abstract the page falls back to the title alone, which then appears twice
 * in the embedded string; that is what it hashes, so that is what we hash.
 */
export function coreEmbedText(title, abstract) {
  const body = abstract || title || '';
  return ((title || '') + ' ' + body).trim();
}

/** One preset's cacheable texts. Typed touchstones never come through here. */
export function presetUnits(preset, slug) {
  const units = [];
  for (const t of preset.touchstones ?? []) {
    const text = (t.text ?? '').trim();
    // `weight` and `kind` are inert here — the warmer only embeds. They ride
    // along so the feed builder can assay from the same rows the warmer warmed,
    // rather than re-deriving them and drifting.
    if (text) {
      units.push({
        text,
        source: `preset:${slug}`,
        kind: 'touchstone',
        weight: Number.isFinite(parseFloat(t.weight)) ? parseFloat(t.weight) : 1.0,
      });
    }
  }
  return units;
}

/**
 * The form of a DOI that OpenAlex actually resolves.
 *
 * `/works/10.1038/nature02693` is a 404 — verified 2026-08-12, along with the
 * two forms that do work. OpenAlex wants either the full doi.org URL or the
 * `doi:` prefix, and the bare string is the one everybody types. Normalizing to
 * `doi:` also makes the slash-bearing DOI safe to percent-encode whole.
 */
export function doiKey(doi) {
  const bare = String(doi || '').trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '');
  return bare ? 'doi:' + bare.toLowerCase() : '';
}

export async function fetchCore(doi, slug) {
  const key = doiKey(doi);
  if (!key) throw new Error(`${doi}: not a DOI`);
  const url = 'https://api.openalex.org/works/' + encodeURIComponent(key) +
    '?mailto=' + encodeURIComponent(OPENALEX_MAILTO);
  const resp = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`${doi}: OpenAlex HTTP ${resp.status}`);
  const data = await resp.json();
  const text = coreEmbedText(data.title ?? '', reconstructAbstract(data.abstract_inverted_index));
  if (!text) throw new Error(`${doi}: no title and no abstract`);
  /* `title` is inert to the warmer, which only embeds `text`. It rides along so
     the feed can name the row a paper matched: the embed text is title and
     abstract run together, and cutting a label out of that gives half a title. */
  return {
    text, title: (data.title ?? '').trim(),
    source: `preset:${slug}`, kind: 'core', weight: 1.0, doi: doiKey(doi),
  };
}

/**
 * A core sample that names its paper by arXiv id instead of a DOI.
 *
 * `fetchCore` resolves DOIs through OpenAlex; a seed with no DOI (an old
 * conference paper, say) has only an arXiv id to go on, and dropping it — which
 * is what this loop used to do — silently removed the row from the preset it
 * was there to anchor, with nothing but a short count to show for it. The
 * search API's Atom already carries the title and the abstract the embed text
 * is built from, so this reuses `parseAtom` rather than a second parser.
 */
export async function fetchCoreArxiv(arxivId, slug) {
  const id = bareArxivId(arxivId);
  if (!id) throw new Error(`${arxivId}: not an arXiv id`);
  const url = 'https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(id) +
    '&max_results=1';
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'arxave-warmer/0.1 (+https://github.com/jan-a-krzywda/arxave)' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`${id}: arXiv HTTP ${resp.status}`);
  const [entry] = parseAtom(await resp.text());
  if (!entry) throw new Error(`${id}: no abstract`);
  return {
    text: coreEmbedText(entry.title, entry.abstract),
    title: entry.title,
    source: `preset:${slug}`, kind: 'core', weight: 1.0, arxiv: id,
  };
}

/**
 * The core rows a preset asks the warmer to resolve, one per `cores` entry.
 *
 * A core names its paper by `doi` or, when it has no DOI, by `arxiv`; a row
 * with neither is dropped rather than fetched blind. `weight` rides along so
 * the caller need not re-read the preset. Exported and pure because the arXiv
 * branch is otherwise only reachable through the network.
 */
export function coreRefs(preset) {
  const out = [];
  for (const core of preset.cores ?? []) {
    const weight = Number.isFinite(parseFloat(core.weight)) ? parseFloat(core.weight) : 1.0;
    if (core.doi) out.push({ kind: 'doi', id: core.doi, weight });
    else if (core.arxiv) out.push({ kind: 'arxiv', id: bareArxivId(core.arxiv), weight });
  }
  return out;
}

/** DOI cores go through OpenAlex; arXiv-only cores through the search API. */
async function coreFetchDefault(ref, slug) {
  return ref.kind === 'doi' ? fetchCore(ref.id, slug) : fetchCoreArxiv(ref.id, slug);
}


/**
 * Every preset's touchstones and core samples, ready to embed.
 *
 * WHY PRESET TOUCHSTONES MAY BE CACHED AND TYPED ONES MAY NOT (spec §6c.3):
 * the rule is provenance, not row kind. "Nothing you type leaves this tab" is
 * about *typed* text — a sha256 of a short private phrase is one dictionary
 * lookup from the phrase. A preset phrase is text this repository published;
 * its hash discloses nothing that `git show` does not. The page enforces the
 * same line from the other side: a preset row that the user edits loses its
 * provenance flag and goes back to being embedded locally.
 */
export async function loadPresets(dir, { coreFetch = coreFetchDefault } = {}) {
  let names;
  try {
    names = (await fs.readdir(dir))
      .filter((n) => n.endsWith('.json') && n !== 'index.json')
      .sort();
  } catch (err) {
    throw new Error(`--presets ${dir}: ${err.message}`);
  }

  /* index.json is what the page offers as buttons; the directory is what gets
     warmed. A preset in one and not the other is either an invisible preset or
     a button that loads uncached text, and neither announces itself. Warn
     rather than fail: a mismatched manifest is a page problem, and stopping
     here would take the night's abstracts down with it. */
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'));
    const listed = new Set((manifest.presets ?? []).map((p) => p.slug + '.json'));
    const onDisk = new Set(names);
    const missing = [...onDisk].filter((n) => !listed.has(n));
    const phantom = [...listed].filter((n) => !onDisk.has(n));
    if (missing.length) console.warn(`warm-dig: not in index.json — ${missing.join(', ')}`);
    if (phantom.length) console.warn(`warm-dig: in index.json but not on disk — ${phantom.join(', ')}`);
  } catch (err) {
    console.warn(`warm-dig: no readable index.json in ${dir} — the page will show no presets`);
  }
  const units = [];
  const failures = [];
  const bySlug = new Map();
  for (const name of names) {
    const slug = name.replace(/\.json$/, '');
    const preset = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
    const rows = presetUnits(preset, slug);
    units.push(...rows);
    bySlug.set(slug, { preset, rows });
    for (const ref of coreRefs(preset)) {
      try {
        const unit = await coreFetch(ref, slug);
        unit.weight = ref.weight;
        units.push(unit);
        bySlug.get(slug).rows.push(unit);
      } catch (err) {
        failures.push(err.message);
      }
    }
  }
  return { units, presets: names.length, failures, bySlug };
}

export async function fetchAbstracts(category) {
  const url = 'https://rss.arxiv.org/rss/' + encodeURIComponent(category);
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'arxave-warmer/0.1 (+https://github.com/jan-a-krzywda/arxave)' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`${category}: HTTP ${resp.status}`);
  const xml = await resp.text();
  return {
    stones: withPageText(parseFeed(xml), parseAnnouncementRSS(xml, category))
      .map((stone) => ({ ...stone, categories: [category] })),
    builtOn: feedBuildDate(xml),
  };
}

/**
 * Attach the Cave page's cache key text to each stone, as `pageText`.
 *
 * TWO KEYS PER PAPER, BECAUSE THERE ARE TWO READERS. The preset feeds, rank.mjs
 * and filter.js hash the de-LaTeXed abstract alone (`abstract` above). The Cave
 * page hashes `title + ' ' + abstract` exactly as its own regex parser reads the
 * feed (sieve-ui's `paperEmbedText`), to match the corpus it ranks against.
 * Measured 2026-11-16 on quant-ph: 0 of 75 page keys were cached, so every dig
 * embedded the whole night from scratch. The page's parser is imported rather
 * than copied, so the two can never drift: the same XML, the same function.
 */
export function withPageText(stones, pagePapers) {
  const byId = new Map();
  for (const p of pagePapers) byId.set(p.id, paperEmbedText(p.title, p.abstract));
  return stones.map((s) => (byId.has(s.arxivId) ? { ...s, pageText: byId.get(s.arxivId) } : s));
}

/* ── The earlier days ────────────────────────────────────────────────────
 *
 * The announcement feed carries one night, so until now that was the whole of
 * what the warmer covered: a haul with `lookback > 1` read the search API for
 * the earlier days and found them cold, whoever ran it paying the embedding for
 * everyone. The page's own lookback pass is mirrored below — same query, same
 * cutoff, same stop condition — so the days it asks for are the days that were
 * warmed.
 *
 * BYTE-IDENTICAL TO cutoffDate() IN docs/assets/filter.js, held there by the
 * parity test. Weekdays, not days: arXiv does not announce on the weekend, so
 * counting calendar days back from a Monday would ask for two empty days and
 * warm one real one.
 */
export function cutoffDate(onDate, lookbackDays) {
  const cursor = new Date(Date.UTC(onDate.getUTCFullYear(), onDate.getUTCMonth(), onDate.getUTCDate()));
  let remaining = Math.max(lookbackDays, 1);
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const dow = cursor.getUTCDay();
    if (dow >= 1 && dow <= 5) remaining -= 1;
  }
  return cursor.toISOString().substring(0, 10);
}

/** '…/abs/2508.12345v2', 'arXiv:2508.12345' → '2508.12345'. Mirrors filter.js. */
export function bareArxivId(raw) {
  return String(raw || '').trim()
    .replace(/^.*\/abs\//, '')
    .replace(/^arxiv:/i, '')
    .replace(/v\d+$/, '');
}

/**
 * The search API's Atom → the same stones parseFeed yields.
 *
 * The abstract goes through deLatex and cacheKeyText exactly as the feed's does.
 * That is the whole point of warming this source: the API already spells its
 * math in Unicode, so before deLatex the two sources hashed one paper to two
 * keys (#53), and warming one did nothing for the other.
 */
export function parseAtom(xml) {
  const parser = new XMLParser({
    ignoreAttributes: false, trimValues: true, htmlEntities: true,
  });
  const raw = parser.parse(xml)?.feed?.entry ?? [];
  const entries = Array.isArray(raw) ? raw : [raw];

  const out = [];
  for (const entry of entries) {
    const arxivId = bareArxivId(entry?.id ?? '');
    if (!arxivId) continue;
    const abstract = cacheKeyText(deLatex(String(entry.summary ?? '')));
    if (!abstract) continue;
    out.push({
      arxivId,
      abstract,
      /* Display only, exactly as parseFeed carries it — `abstract` above is the
         only field that reaches the cache key. A core sample with no DOI is
         named by this title, which is why it is parsed at all. */
      title: cacheKeyText(String(entry.title ?? '')),
      published: String(entry.published ?? '').trim().substring(0, 10),
      link: 'https://arxiv.org/abs/' + arxivId,
    });
  }
  return out;
}

/**
 * Everything the page's lookback pass would ask for, back to the cutoff.
 *
 * ONE REQUEST PER CATEGORY, WHICH IS NOT WHAT THE PAGE SENDS. The page ORs its
 * categories into a single query under one `max_results`, and a reader scouting
 * two archives gets a window that reaches days back. The warmer covers four, so
 * the same shape spent the same 200 slots across twice the volume and bottomed
 * out mid-day: measured 2026-08-14, the single-query warm reached only 75 of
 * the 88 papers a quant-ph + cond-mat.mes-hall haul asks for on 2026-08-12,
 * leaving 13 cold on the boundary day. Per category, each gets the full window,
 * so any subset a reader scouts is covered at least as deeply as they scout it.
 *
 * The stop condition is the page's: the window is sorted newest first, so the
 * first paper older than the cutoff ends the list rather than filtering it — a
 * paper resubmitted into an old slot must not drag the window in behind it.
 */
export async function fetchEarlier(categories, lookback, maxResults, now = new Date(), opts = {}) {
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const cutoff = cutoffDate(now, lookback);
  const seen = new Set();
  const out = [];
  const failures = [];
  let first = true;
  for (const cat of categories) {
    let got = 0;
    try {
      /* Paged, because a busy archive does not fit one request: cs.AI and cs.LG
         each reach ~1000 papers a day by submission date, and one big query
         both truncated the window mid-day and drew the 429s that left the
         earlier days cold. The window is newest-first, so the first page that
         reaches the cutoff (or comes back short) is the last one needed. */
      for (let start = 0; start < maxResults; start += pageSize) {
        // arXiv asks for one request every three seconds, and means it.
        if (!first) await sleep(REQUEST_GAP_MS);
        first = false;
        const url = 'https://export.arxiv.org/api/query?' +
          'search_query=cat:' + encodeURIComponent(cat) +
          '&sortBy=submittedDate&sortOrder=descending' +
          '&max_results=' + Math.min(pageSize, maxResults - start) +
          '&start=' + start;
        const xml = await fetchPage(url, sleep);
        const page = withPageText(parseAtom(xml), parseAtomEntries(xml));
        const inWindow = withinCutoff(page, cutoff);
        for (const s of inWindow) {
          if (seen.has(s.arxivId)) {
            const existing = out.find((x) => x.arxivId === s.arxivId);
            if (existing) existing.categories = [...new Set([...(existing.categories || []), cat])];
            continue; // a cross-list is one abstract
          }
          seen.add(s.arxivId);
          out.push({ ...s, categories: s.categories?.includes(cat) ? s.categories : [...(s.categories || []), cat] });
          got++;
        }
        // Reached the cutoff, or ran out of papers: nothing further back to ask for.
        if (inWindow.length < page.length || page.length < Math.min(pageSize, maxResults - start)) break;
        if (start + pageSize >= maxResults) {
          console.warn(`warm-dig: ${cat} hit --max-results=${maxResults} before the cutoff ${cutoff} — ` +
                       'the oldest day of the window may be partly cold');
        }
      }
    } catch (err) {
      failures.push(`${cat} → ${err.message}`);
    }
    console.log(`warm-dig: lookback ${cat}: ${got} papers back to ${cutoff}`);
  }
  if (failures.length && !out.length) throw new Error(`search API: ${failures.join(' | ')}`);
  if (failures.length) console.warn('warm-dig: some lookback windows failed — ' + failures.join(' | '));
  return out;
}

/**
 * One search-API page, retried through the failures that clear themselves: 429
 * (arXiv's rate limit, which GitHub's shared runner IPs hit often), 5xx, and a
 * timeout. Honours Retry-After when sent; otherwise backs off 10 s, 20 s, 40 s.
 * Anything else (a 400, say) is a fault in the request and fails at once.
 */
async function fetchPage(url, sleep) {
  let lastErr;
  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const wait = lastErr.retryAfterMs ?? RETRY_BASE_MS * 2 ** (attempt - 1);
      console.warn(`warm-dig: ${lastErr.message} — retrying in ${Math.round(wait / 1000)}s (${attempt}/${PAGE_ATTEMPTS - 1})`);
      await sleep(wait);
    }
    try {
      const resp = await fetch(url, {
        headers: { 'User-Agent': 'arxave-warmer/0.1 (+https://github.com/jan-a-krzywda/arxave)' },
        signal: AbortSignal.timeout(60_000),
      });
      if (resp.ok) return await resp.text();
      lastErr = new Error(`HTTP ${resp.status}`);
      const ra = Number(resp.headers?.get?.('retry-after'));
      if (Number.isFinite(ra) && ra > 0) lastErr.retryAfterMs = ra * 1000;
      if (resp.status !== 429 && resp.status < 500) {
        lastErr.fatal = true;
        throw lastErr;
      }
    } catch (err) {
      if (err.fatal) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

export function withinCutoff(candidates, cutoff) {
  const out = [];
  for (const c of candidates) {
    if (c.published && c.published < cutoff) break;
    out.push(c);
  }
  return out;
}

/**
 * Where to talk to the cache: the flag, then the environment, then the default.
 *
 * `||`, not `??`, and validated rather than trusted. **An unset GitHub Actions
 * variable interpolates to the empty string**, not to nothing, so
 * `env: DIG_CACHE_URL: ${{ vars.NOT_SET }}` hands this the empty string — which
 * `??` accepts as a perfectly good endpoint. The failure then lands twenty
 * seconds later, inside `fetch`, as `TypeError: Failed to parse URL from`,
 * after the whole day has been embedded and with nowhere to put it. Resolving
 * and validating up front turns that into an exit(2) in the first second.
 */
export function resolveEndpoint(flag, env, fallback = DEFAULT_ENDPOINT) {
  const endpoint = flag || env || fallback;
  try {
    new URL(endpoint);
  } catch {
    throw new Error(`endpoint is not a valid URL: ${JSON.stringify(endpoint)}`);
  }
  return endpoint;
}

/**
 * One chunk of texts → one unit vector each, in order, from the hosted pick.
 *
 * `index` is read rather than assumed: an OpenAI-shaped reply may come back out
 * of order, and taking it positionally would attach every vector to the wrong
 * abstract — which writes wrong rows into a shared cache that other people then
 * read as fact. Nothing downstream could notice.
 */
export async function embedChunk(texts, embedUrl, fetchImpl = fetch) {
  for (let attempt = 1; ; attempt++) {
    const resp = await fetchImpl(embedUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: texts }),
    });

    let data = null;
    try { data = await resp.json(); } catch { /* reported via status below */ }

    if (!resp.ok) {
      if (resp.status === 503 && data?.warming && attempt < WARM_ATTEMPTS) {
        const wait = Math.max(1, Math.ceil(data.retryAfter ?? 20));
        console.warn(`warm-dig: the pick is warming up — retrying in ${wait}s ` +
                     `(${attempt}/${WARM_ATTEMPTS - 1})`);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      throw new Error(`embed HTTP ${resp.status}: ${data?.error ?? ''}`.trim());
    }

    /* The model half of the key matters more here than anywhere else. This job
       writes rows that everyone else reads as fact, under a key that *asserts*
       which model produced them — so a stale `embed` deployment answering at
       the same 768 dims would file another model's vectors under SPECTER2's
       name, permanently, with every later reader trusting them. Refuse before
       writing rather than detect afterwards; there is no afterwards. */
    if (data?.model && data.model !== MODEL) {
      throw new Error(
        `the pick is running ${data.model}, but the cache is keyed on ${MODEL}. ` +
        `Writing these would file one model's vectors under another's name.`,
      );
    }
    if (data?.dim && data.dim !== DIM) {
      throw new Error(
        `the pick returned ${data.dim}-dim vectors, but the cache is keyed on ${DIM}. ` +
        `Writing these would poison every read.`,
      );
    }
    const rows = data?.data ?? [];
    if (rows.length !== texts.length) {
      throw new Error(`embed returned ${rows.length} vectors for ${texts.length} texts`);
    }

    const out = new Array(texts.length);
    for (let r = 0; r < rows.length; r++) {
      const at = typeof rows[r].index === 'number' ? rows[r].index : r;
      if (!(at >= 0 && at < texts.length) || out[at]) {
        throw new Error(`embed returned a vector with a bad index (${rows[r].index})`);
      }
      const v = rows[r].embedding;
      if (!Array.isArray(v) || v.length !== DIM) {
        throw new Error(`embed returned ${v?.length} dims, expected ${DIM}`);
      }
      out[at] = v;
    }
    return out;
  }
}

/**
 * Tonight's last-author signals, where the page can read them.
 *
 * A SEPARATE, FAILABLE STEP. It runs after the vectors are written, because the
 * cache is what a reader waits on and an OpenAlex rate limit must not cost the
 * night's embeddings. A failure here is one warning and an unchanged file: the
 * page then ranks with what it already had (`cave-stage-ranking` treats a
 * missing file as no bonus at all), so a dark lookup night is a quiet one, not
 * a broken one.
 *
 * Files, all under the `--author-signal` directory except the name cache, which
 * sits beside it as the contract's data layout has it (`docs/feeds/`):
 *   latest.json      tonight merged over the previous file, capped
 *   <date>.json      a dated copy of the same file
 *   ../author-h-cache.json   the per-name answers, so a night asks only new names
 */
export async function writeAuthorSignals(stones) {
  const dir = arg('author-signal');
  if (!dir) return;
  if (DRY_RUN) {
    console.log('warm-dig: --dry-run, author signals not written');
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  const latestPath = path.join(dir, 'latest.json');
  const cachePath = path.join(dir, '..', 'author-h-cache.json');
  const read = async (file) => {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
  };
  try {
    /* `OPENALEX_MAILTO` is the polite-pool contact the rest of this script
       already sends; `OPENALEX_API_KEY` is optional and only raises the
       allowance. Neither is required for the job to run. */
    const { signals, cache } = await buildSignals(stones, {
      mailto: OPENALEX_MAILTO,
      apiKey: process.env.OPENALEX_API_KEY || '',
      cache: await read(cachePath),
      today,
    });
    const latest = mergeLatest(await read(latestPath), signals, { date: today });
    const body = JSON.stringify(latest) + '\n';
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(latestPath, body);
    await fs.writeFile(path.join(dir, `${today}.json`), body);
    await fs.writeFile(cachePath, JSON.stringify(cache) + '\n');
    console.log(`warm-dig: ${Object.keys(signals).length} author signals, ` +
                `${Object.keys(cache.names).length} names cached`);
  } catch (err) {
    /* One line, and the warm still succeeds: the vectors are already out. */
    console.warn(`warm-dig: author signals skipped — ${err.message}`);
  }
}

async function main() {
  const categories = (arg('categories') ?? '')
    .split(',').map((c) => c.trim()).filter(Boolean);
  if (categories.length === 0) {
    console.error('warm-dig: --categories is required, e.g. --categories "quant-ph"');
    process.exit(2);
  }
  let endpoint;
  let embedUrl;
  try {
    endpoint = resolveEndpoint(arg('endpoint'), process.env.DIG_CACHE_URL);
    embedUrl = resolveEndpoint(arg('embed'), process.env.EMBED_URL, DEFAULT_EMBED);
  } catch (err) {
    console.error('warm-dig: ' + err.message);
    process.exit(2);
  }
  /* `--embed-local` swaps the hosted pick for SPECTER2 on this runner. Both
     answer `(texts) => Float32Array[]`, so the loop below does not care which. */
  const embed = chooseEmbedder({ embedLocal: EMBED_LOCAL }, { embedChunk, embedUrl });
  console.log(`warm-dig: embedding with ${EMBED_LOCAL ? 'SPECTER2 on this runner' : 'the hosted pick'}`);
  const writeKey = process.env.DIG_WRITE_KEY ?? '';
  if (!writeKey && !DRY_RUN) {
    console.error('warm-dig: $DIG_WRITE_KEY is unset. Set it, or pass --dry-run.');
    process.exit(2);
  }

  // Dedupe across categories: a cross-listed paper is one abstract, not two.
  async function readFeeds() {
    const seen = new Set();
    const stones = [];
    const failures = [];
    const builtOn = new Set();
    for (const cat of categories) {
      try {
        const feed = await fetchAbstracts(cat);
        if (feed.builtOn) builtOn.add(feed.builtOn);
        const before = stones.length;
        for (const s of feed.stones) {
          if (seen.has(s.arxivId)) {
            const existing = stones.find((x) => x.arxivId === s.arxivId);
            if (existing) {
              existing.categories = [...new Set([...(existing.categories || []), ...(s.categories || [])])];
            }
            continue;
          }
          seen.add(s.arxivId);
          stones.push(s);
        }
        console.log(`warm-dig: feed ${cat}: ${feed.stones.length} new/cross, ` +
                    `${stones.length - before} not already seen`);
      } catch (err) {
        failures.push(`${cat} → ${err.message}`);
      }
    }
    return { seen, stones, failures, builtOn };
  }

  let { seen, stones, failures, builtOn } = await readFeeds();

  /* Warming yesterday is not a warm run, and it must not exit 0. See
     feedBuildDate: every abstract is already cached, so the numbers look
     healthier than a real run does. */
  function checkStaleFeed() {
    const today = new Date().toISOString().slice(0, 10);
    const stale = [...builtOn].filter((d) => d < today);
    if (builtOn.size && stale.length === builtOn.size) {
      console.error(
        `warm-dig: the feed is still ${[...builtOn].join(', ')} — arXiv has not ` +
        `built ${today} yet (it rebuilds ~04:00 UTC). Warming this would cache ` +
        `yesterday again. Run later.`,
      );
      process.exit(3);
    }
    if (stale.length) {
      console.warn(`warm-dig: some feeds are still on ${stale.join(', ')}, not ${today}`);
    }
  }
  checkStaleFeed();

  const waitMs = parseInt(arg('wait-feed', '0'), 10) * 60_000;
  let waitedMs = 0;
  while (shouldWaitForFeed({
    stoneCount: stones.length,
    failureCount: failures.length,
    now: new Date(),
    waitedMs,
    waitMs,
  })) {
    const waitedMinutes = waitedMs / 60_000;
    const waitMinutes = waitMs / 60_000;
    console.log(`warm-dig: today's feed is empty on a weekday — arXiv may not have filled it yet; ` +
                `checking again in 5 min (waited ${waitedMinutes} of ${waitMinutes} min)`);
    await new Promise((resolve) => setTimeout(resolve, FEED_POLL_MS));
    ({ seen, stones, failures, builtOn } = await readFeeds());
    checkStaleFeed();
    waitedMs += FEED_POLL_MS;
  }
  /* An empty announcement feed is NOT an empty night's work, and conflating
     the two made `--lookback` unreachable on exactly the days it is for.
     arXiv announces Monday to Friday; run this on a Saturday or a Sunday and
     the feed is legitimately empty while the search API still has Thursday and
     Friday sitting there uncached. Exiting here skipped the lookback block
     entirely and reported success, so a weekend warm was a silent no-op.
     So: only give up once the lookback window has also come back empty. */
  if (failures.length) console.warn('warm-dig: some feeds failed — ' + failures.join(' | '));
  if (stones.length === 0) {
    console.warn('warm-dig: tonight\'s feed is empty — arXiv does not announce ' +
                 'at weekends. Trying the lookback window.');
  } else {
    console.log(`warm-dig: ${stones.length} abstracts from ${categories.join(', ')}`);
  }

  /* The earlier days ride on the same model load, and only their misses cost
     anything: a day already warmed by yesterday's run is a cache hit here, so
     the steady-state price of --lookback is one HTTP request. It is worth
     paying every night rather than once, because a paper submitted to an old
     slot only appears in this window afterwards. Failure is a warning, never
     fatal — tonight is what people read, and it is already in hand. */
  const lookback = parseInt(arg('lookback', '1'), 10) || 1;
  /* A ceiling, not a target: fetchEarlier pages newest-first and stops at the
     cutoff. cs.AI and cs.LG each reach ~1000 papers a day by submission date,
     so 400 left even one day cold; 2000 covers two busy days per category. A
     window that hits it warns, because under-fetching is silent and lands as
     a cold boundary day. */
  const maxResults = parseInt(arg('max-results', '2000'), 10) || 2000;
  /* Reach for the earlier days whenever there are any to reach for, or
     whenever tonight brought nothing — the second case is the weekend, where
     the window is the only source there is. */
  if (lookback > 1 || stones.length === 0) {
    try {
      const earlier = await fetchEarlier(categories, lookback, maxResults);
      let added = 0;
      for (const s of earlier) {
        if (seen.has(s.arxivId)) continue;
        seen.add(s.arxivId);
        stones.push(s);
        added++;
      }
      console.log(
        `warm-dig: ${added} more from the ${lookback - 1} weekday(s) before ` +
        `today, back to ${cutoffDate(new Date(), lookback)}`,
      );
    } catch (err) {
      console.warn(`warm-dig: the lookback window failed (${err.message})` +
                   (stones.length ? ' — tonight is warmed anyway' : ''));
    }
  }

  /* Now the real nothing-to-do: neither tonight nor the window had anything.
     Still not an error — a quiet archive is a quiet archive. */
  if (stones.length === 0) {
    console.error('warm-dig: nothing to warm.' + (failures.length ? ' ' + failures.join(' | ') : ''));
    process.exit(failures.length ? 1 : 0);
  }

  /* Presets ride along with the day's abstracts rather than in their own job:
     they share the model load, which is the expensive part, and they are a
     handful of texts against several hundred. Their vectors never change, so
     after the first warm every later run finds them cached and skips them. */
  /* Both keys per paper — see withPageText. The sha dedupe below drops the
     second when the two strings happen to be the same. */
  const units = stones.flatMap((s) => {
    const source = 'arxiv:' + s.arxivId;
    const out = [{ text: s.abstract, source }];
    if (s.pageText) out.push({ text: s.pageText, source });
    return out;
  });
  const presetDir = arg('presets');
  if (presetDir) {
    const loaded = await loadPresets(presetDir);
    if (loaded.failures.length) {
      console.warn('warm-dig: some core samples failed — ' + loaded.failures.join(' | '));
    }
    console.log(`warm-dig: ${loaded.units.length} preset texts from ${loaded.presets} preset(s)`);
    units.push(...loaded.units);
  }

  // Skip what is already cached: on a re-run, or when the browser's own hauls
  // have already covered the day, this makes the job seconds instead of a minute.
  const shas = await Promise.all(units.map((u) => sha256Hex(u.text)));
  const unique = [...new Set(shas)];
  let known = new Set();
  try {
    /* Chunked, because the four popular archives together announce ~870 papers
       a day and the endpoint caps a read at MAX_SHAS. Sending them all in one
       request earns a 413, which this code treats as "cache unavailable" — so
       the whole night's work would be re-embedded rather than skipped, and
       nothing would look broken. */
    for (let i = 0; i < unique.length; i += READ_CHUNK) {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, dim: DIM, sha: unique.slice(i, i + READ_CHUNK) }),
      });
      if (!resp.ok) {
        console.warn(`warm-dig: cache read HTTP ${resp.status} — warming everything`);
        known = new Set();
        break;
      }
      for (const sha of Object.keys((await resp.json()).hits ?? {})) known.add(sha);
    }
  } catch (err) {
    console.warn(`warm-dig: cache unreachable (${err.message}) — warming everything`);
    known = new Set();
  }

  const todo = [];
  const queued = new Set();
  for (let i = 0; i < units.length; i++) {
    // Two categories can carry the same abstract, and two presets the same core
    // sample. Embedding it twice writes the same row twice.
    if (known.has(shas[i]) || queued.has(shas[i])) continue;
    queued.add(shas[i]);
    todo.push({ ...units[i], sha: shas[i] });
  }
  console.log(`warm-dig: ${known.size} already cached, ${todo.length} to embed`);
  /* Nothing to embed does not mean nothing to do: the signals are independent
     of the vector cache, and a re-run is exactly when a quiet day's names are
     still unanswered. */
  if (todo.length === 0) {
    await writeAuthorSignals(stones);
    const theoryDir = arg('theory-list');
    if (theoryDir && !DRY_RUN) {
      await writeTheoryList(stones, { dir: theoryDir, endpoint, fetchImpl: fetch, now: new Date() });
    }
    return;
  }

  const items = [];
  for (let i = 0; i < todo.length; i += BATCH) {
    const chunk = todo.slice(i, i + BATCH);
    const rows = await embed(chunk.map((u) => u.text));
    for (let r = 0; r < rows.length; r++) {
      items.push({ sha: chunk[r].sha, vector: toBase64(rows[r]), source: chunk[r].source });
    }
    process.stdout.write(`\rwarm-dig: embedded ${items.length} / ${todo.length}`);
  }
  process.stdout.write('\n');

  if (DRY_RUN) {
    console.log(`warm-dig: --dry-run, ${items.length} vectors not written`);
    return;
  }

  let written = 0;
  for (let i = 0; i < items.length; i += PUT_CHUNK) {
    const resp = await fetch(endpoint, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-dig-key': writeKey },
      body: JSON.stringify({ model: MODEL, dim: DIM, items: items.slice(i, i + PUT_CHUNK) }),
    });
    if (!resp.ok) {
      throw new Error(`cache write HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    }
    written += (await resp.json()).written ?? 0;
  }
  console.log(`warm-dig: wrote ${written} vectors`);

  /* Last, and never fatal: see writeAuthorSignals. */
  await writeAuthorSignals(stones);
  const theoryDir = arg('theory-list');
  if (theoryDir && !DRY_RUN) {
    await writeTheoryList(stones, { dir: theoryDir, endpoint, fetchImpl: fetch, now: new Date() });
  }
}

// Importable for tests; only the CLI invocation runs the job.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('warm-dig: ' + (err?.stack ?? err));
    process.exit(1);
  });
}
