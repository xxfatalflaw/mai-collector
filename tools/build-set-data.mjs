#!/usr/bin/env node
/*
 * mAI collector — hosted set-data builder (Push 1.4).
 *
 * Fetches tcgcsv categories/groups/CSVs DIRECTLY (server-side, no CORS
 * proxies — this runs in CI, not in a browser) and writes compact
 * same-origin set data the app can load from its own origin:
 *
 *   assets/sets/<game-slug>/<groupId>.json   one file per set
 *   assets/sets/groups-<game-slug>.json      that game's set list
 *   assets/sets/manifest.json                {built, games:{slug:{catId,
 *                                             sets:{groupId:{name,entries,bytes}}}}}
 *
 * Set file format (compact, no pretty-printing — a BLK-sized set is
 * tens of KB):
 *   {"v":1,"built":"<ISO date>","catId":3,"groupId":24325,
 *    "name":"SV: Black Bolt","code":"BLK",
 *    "rows":[[productId,subType,name,number,rarity,marketPrice,
 *              imageUrl,cleanName,power,cost,traits], ...]}
 * Trailing empty fields are trimmed per row; the app parser defaults
 * them. Row order matches the app's own sort (set number, productId,
 * printing rank) so a hosted load paints identically to a live load.
 *
 * Safety: every file is written to a temp path and renamed over the
 * target ONLY after its fetch + parse fully succeeded, so a failed
 * set never clobbers the last good file. The manifest is merged with
 * the existing one (entries for sets not rebuilt this run survive).
 * The process exits non-zero when any requested set failed, after
 * writing everything that did succeed, and prints per-game totals.
 *
 * Usage:
 *   node tools/build-set-data.mjs                 # all 11 games, all sets
 *   node tools/build-set-data.mjs --only 3:24325,3:24380,80:24716
 *   node tools/build-set-data.mjs --game pokemon --limit 5
 *   TCGCSV_BASE=https://tcgcsv.com node tools/build-set-data.mjs
 *
 * No dependencies beyond Node's built-in fetch (Node 18+).
 */
import { mkdir, writeFile, rename, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'assets', 'sets');
const BASE = (process.env.TCGCSV_BASE || 'https://tcgcsv.com').replace(/\/+$/, '');
const BUILT = new Date().toISOString().slice(0, 10);
const BUILT_FULL = new Date().toISOString();

// The same 11 games as the built-in index shards (assets/index/).
const GAMES = [
  { slug: 'pokemon',          catId: 3,  game: 'Pokémon' },
  { slug: 'magic',            catId: 1,  game: 'Magic: The Gathering' },
  { slug: 'yugioh',           catId: 2,  game: 'Yu-Gi-Oh!' },
  { slug: 'onepiece',         catId: 68, game: 'One Piece' },
  { slug: 'lorcana',          catId: 71, game: 'Lorcana' },
  { slug: 'digimon',          catId: 63, game: 'Digimon' },
  { slug: 'dragonball-super', catId: 27, game: 'Dragon Ball Super CCG' },
  { slug: 'dragonball',       catId: 80, game: 'Dragon Ball Super Fusion World' },
  { slug: 'gundam',           catId: 86, game: 'Gundam' },
  { slug: 'flesh-and-blood',  catId: 62, game: 'Flesh and Blood' },
  { slug: 'riftbound',        catId: 89, game: 'Riftbound' },
];

const args = process.argv.slice(2);
function argVal(flag) {
  const i = args.indexOf(flag);
  return i > -1 ? args[i + 1] : null;
}
const onlyArg = argVal('--only');
const onlySet = onlyArg
  ? new Set(onlyArg.split(',').map((s) => s.trim()).filter(Boolean))
  : null;
const gameFilter = argVal('--game');
const limit = argVal('--limit') ? parseInt(argVal('--limit'), 10) : Infinity;

async function fetchText(url, tries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30000);
      const res = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'mai-collector-set-data-builder/1.4' } });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr || new Error('fetch failed: ' + url);
}

// CSV parser identical in behaviour to the app's parseCSV: quoted
// fields, embedded commas/newlines, "" escapes.
function parseCSV(text) {
  const rows = [];
  let row = [], field = '', inQ = false, i = 0;
  const pf = () => { row.push(field); field = ''; };
  const pr = () => { pf(); rows.push(row); row = []; };
  while (i < text.length) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { inQ = true; i++; continue; }
    if (ch === ',') { pf(); i++; continue; }
    if (ch === '\n') { pr(); i++; continue; }
    if (ch === '\r') { i++; continue; }
    field += ch; i++;
  }
  if (field.length || row.length) pr();
  if (!rows.length) return [];
  const head = rows[0];
  return rows.slice(1)
    .filter((r) => r.length > 1 || (r[0] && r[0].trim()))
    .map((r) => { const o = {}; head.forEach((h, idx) => { o[h] = r[idx] || ''; }); return o; });
}

function printingRank(sub) {
  const s = (sub || '').trim();
  if (!s || s === 'Normal') return 0;
  if (s === 'Holofoil') return 1;
  if (s === 'Reverse Holofoil') return 2;
  return 3;
}

function productsFromCSV(text) {
  const rows = parseCSV(text);
  const products = rows
    .filter((r) => r.productId && r.name)
    .map((r) => ({
      productId: isNaN(+r.productId) ? r.productId : +r.productId,
      name: r.name,
      cleanName: r.cleanName || '',
      imageUrl: r.imageUrl || '',
      marketPrice: parseFloat(r.marketPrice) || parseFloat(r.midPrice) || 0,
      subType: r.subTypeName || '',
      rarity: r.extRarity || '',
      number: r.extNumber || '',
      power: r.extPower || '',
      cost: r.extCost || '',
      traits: r.extCharacterTraits || '',
    }));
  products.sort((a, b) => {
    const na = a.number || 'ZZZZ', nb = b.number || 'ZZZZ';
    return na.localeCompare(nb, undefined, { numeric: true })
      || String(a.productId).localeCompare(String(b.productId), undefined, { numeric: true })
      || (printingRank(a.subType) - printingRank(b.subType))
      || String(a.subType || '').localeCompare(String(b.subType || ''))
      || a.name.localeCompare(b.name);
  });
  return products;
}

function compactRow(p) {
  const row = [p.productId, p.subType, p.name, p.number, p.rarity, p.marketPrice, p.imageUrl, p.cleanName, p.power, p.cost, p.traits];
  while (row.length && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
  // marketPrice sits at index 5 — never trim past it, prices of 0 are data.
  while (row.length < 6) row.push(row.length === 5 ? 0 : '');
  return row;
}

async function writeAtomic(file, content) {
  const tmp = file + '.tmp-' + process.pid;
  await writeFile(tmp, content);
  await rename(tmp, file);
}

async function readJsonSafe(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { return null; }
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const manifestPath = path.join(OUT_DIR, 'manifest.json');
  const manifest = (await readJsonSafe(manifestPath)) || { built: BUILT_FULL, version: 1, games: {} };
  if (!manifest.games) manifest.games = {};
  let failures = 0, builtSets = 0, builtBytes = 0;

  for (const g of GAMES) {
    if (gameFilter && g.slug !== gameFilter) continue;
    if (onlySet && ![...onlySet].some((k) => k.startsWith(g.catId + ':'))) continue;
    const gameDir = path.join(OUT_DIR, g.slug);
    await mkdir(gameDir, { recursive: true });

    // Groups for this category (also written as groups-<slug>.json).
    let groups = [];
    try {
      const txt = await fetchText(`${BASE}/tcgplayer/${g.catId}/groups`);
      groups = (JSON.parse(txt).results || []);
    } catch (e) {
      console.error(`[${g.slug}] groups fetch FAILED: ${e.message} — keeping any existing groups file`);
      failures++;
      const existing = await readJsonSafe(path.join(OUT_DIR, `groups-${g.slug}.json`));
      groups = existing && Array.isArray(existing.groups)
        ? existing.groups.map((r) => ({ groupId: r[0], name: r[1], abbreviation: r[2], publishedOn: r[3] }))
        : [];
      if (!groups.length) continue;
    }
    const groupsPayload = {
      v: 1, built: BUILT, catId: g.catId, slug: g.slug,
      groups: groups.map((gr) => [gr.groupId, gr.name || '', gr.abbreviation || '', gr.publishedOn || '']),
    };
    await writeAtomic(path.join(OUT_DIR, `groups-${g.slug}.json`), JSON.stringify(groupsPayload));

    if (!manifest.games[g.slug]) manifest.games[g.slug] = { catId: g.catId, sets: {} };
    manifest.games[g.slug].catId = g.catId;
    if (!manifest.games[g.slug].sets) manifest.games[g.slug].sets = {};

    let wanted = groups;
    if (onlySet) wanted = groups.filter((gr) => onlySet.has(`${g.catId}:${gr.groupId}`));
    if (isFinite(limit)) wanted = wanted.slice(0, limit);

    let gameSets = 0, gameBytes = 0, gameSingles = 0;
    for (const gr of wanted) {
      const file = path.join(gameDir, `${gr.groupId}.json`);
      try {
        const csv = await fetchText(`${BASE}/tcgplayer/${g.catId}/${gr.groupId}/ProductsAndPrices.csv`);
        if (csv.split('\n', 1)[0].indexOf('productId') === -1) throw new Error('unexpected CSV header');
        const products = productsFromCSV(csv);
        if (!products.length) throw new Error('no products parsed');
        const payload = {
          v: 1, built: BUILT, catId: g.catId, groupId: gr.groupId,
          name: gr.name || '', code: gr.abbreviation || '',
          rows: products.map(compactRow),
        };
        const content = JSON.stringify(payload);
        await writeAtomic(file, content);
        const bytes = Buffer.byteLength(content);
        manifest.games[g.slug].sets[String(gr.groupId)] = { name: gr.name || '', entries: products.length, bytes };
        gameSets++; gameBytes += bytes; builtSets++; builtBytes += bytes;
        gameSingles += products.filter((p) => p.number).length;
      } catch (e) {
        failures++;
        console.error(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) FAILED: ${e.message} — existing file left untouched`);
      }
      // Be polite to tcgcsv on full runs.
      if (!onlySet) await new Promise((r) => setTimeout(r, 120));
    }
    console.log(`[${g.slug}] catId=${g.catId} sets built=${gameSets} singles=${gameSingles} bytes=${gameBytes}`);
  }

  manifest.built = BUILT_FULL;
  manifest.version = 1;
  await writeAtomic(manifestPath, JSON.stringify(manifest));
  console.log(`TOTAL sets built=${builtSets} bytes=${builtBytes} failures=${failures} manifest=${manifestPath}`);
  if (failures > 0) {
    console.error(`PARTIAL FAILURE: ${failures} fetch(es) failed; good files were not clobbered.`);
    process.exit(1);
  }
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
