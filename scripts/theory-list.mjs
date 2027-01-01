import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { corpusSpace, axisProbability, assignTopics } from '../docs/assets/sieve-core.mjs';
import { paperEmbedText, cacheKeyText } from '../docs/assets/sieve-ui.mjs';

export const READ_CHUNK = 500;
export const THEORY_MODEL = 'allenai/specter2_base';
export const THEORY_DIM = 768;

export function buildTheoryList(stones, vectorBySha, { corpus, axes, topics }, { date }) {
  const out = [];
  let missing = 0;

  for (const stone of Array.isArray(stones) ? stones : []) {
    const categories = Array.isArray(stone.categories) ? stone.categories : [];
    if (!categories.includes('quant-ph')) continue;

    let vec = null;
    const sha = stone.sha || null;
    const text = stone.pageText || paperEmbedText(stone.title || '', stone.abstract || '');
    if (sha) vec = mapGet(vectorBySha, sha);
    if (vec == null) vec = mapGet(vectorBySha, text);
    if (vec == null && stone.id) vec = mapGet(vectorBySha, stone.id);

    if (vec == null) {
      missing++;
      continue;
    }

    try {
      const centred = corpusSpace(vec, corpus);
      const p = axisProbability(axes?.exp_theory, centred);
      if (!Number.isFinite(p)) throw new Error('non-finite theory score');
      const assigned = assignTopics(centred, topics);
      const leaf = topics?.leaves?.[assigned.topic];
      out.push({
        id: String(stone.id || stone.arxivId || ''),
        title: String(stone.title || ''),
        categories,
        topic: leaf?.label || '',
        p_theory: Number(p.toFixed(3)),
      });
    } catch (_) {
      missing++;
    }
  }

  out.sort((a, b) => b.p_theory - a.p_theory || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    version: 1,
    date,
    model: THEORY_MODEL,
    count: out.length,
    missing,
    papers: out,
  };
}

function mapGet(map, key) {
  if (map instanceof Map) return map.get(key) ?? null;
  return map?.[key] ?? null;
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(cacheKeyText(text));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normalise(vector) {
  const v = Float32Array.from(vector);
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (norm > 0 && Number.isFinite(norm)) {
    for (let i = 0; i < v.length; i++) v[i] /= norm;
  }
  return v;
}

function decodeVector(value, dim) {
  if (typeof value !== 'string') throw new Error('bad cached vector');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== dim * 4) throw new Error('bad cached vector width');
  const out = new Float32Array(bytes.byteLength / 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return normalise(out);
}

function dateString(now) {
  const value = typeof now === 'function' ? now() : now;
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

export async function writeTheoryList(stones, {
  dir,
  endpoint,
  fetchImpl = globalThis.fetch,
  now = new Date(),
} = {}) {
  try {
    if (!dir || typeof fetchImpl !== 'function') throw new Error('theory-list: missing dir or fetch');

    const packDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/assets/corpus');
    const [corpusJson, axesJson, topicsJson] = await Promise.all([
      fs.readFile(path.join(packDir, 'corpus.json'), 'utf8'),
      fs.readFile(path.join(packDir, 'axes.json'), 'utf8'),
      fs.readFile(path.join(packDir, 'topics.json'), 'utf8'),
    ]);
    const corpus = JSON.parse(corpusJson);
    const axes = JSON.parse(axesJson);
    const topics = JSON.parse(topicsJson);
    if (!Array.isArray(corpus.mean) || corpus.mean.length !== THEORY_DIM) {
      throw new Error('theory-list: invalid quantum corpus');
    }

    const quant = (Array.isArray(stones) ? stones : []).filter((s) =>
      Array.isArray(s.categories) && s.categories.includes('quant-ph'));
    const unique = [];
    const seen = new Set();
    for (const stone of quant) {
      const text = stone.pageText || paperEmbedText(stone.title || '', stone.abstract || '');
      const sha = await sha256Hex(text);
      stone.sha = sha;
      if (!seen.has(sha)) {
        seen.add(sha);
        unique.push({ sha, text });
      }
    }

    const vectorBySha = new Map();
    for (let i = 0; i < unique.length; i += READ_CHUNK) {
      const shas = unique.slice(i, i + READ_CHUNK).map((x) => x.sha);
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: THEORY_MODEL, dim: THEORY_DIM, sha: shas }),
      });
      if (!resp.ok) throw new Error(`cache read HTTP ${resp.status}`);
      const data = await resp.json();
      for (const [sha, value] of Object.entries(data.hits || {})) {
        try {
          vectorBySha.set(sha, decodeVector(value, THEORY_DIM));
        } catch (_) {}
      }
    }

    const date = dateString(now);
    const list = buildTheoryList(quant, vectorBySha, { corpus, axes, topics }, { date });
    if (list.count === 0) return null;

    await fs.mkdir(dir, { recursive: true });
    const json = JSON.stringify(list) + '\n';
    await Promise.all([
      fs.writeFile(path.join(dir, `${date}.json`), json, 'utf8'),
      fs.writeFile(path.join(dir, 'latest.json'), json, 'utf8'),
    ]);
    return list;
  } catch (err) {
    console.warn(`theory-list: ${err?.message || String(err)}`);
    return null;
  }
}
