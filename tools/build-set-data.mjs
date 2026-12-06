#!/usr/bin/env node
/*
 * mAI collector — hosted set-data builder (Push 1.4, header fix 1.4.1).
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
 * CSV parsing (Push 1.4.1): rows are parsed BY HEADER COLUMN NAME —
 * tcgcsv column order and the ext* column set vary per game and per
 * set (ME01 carries extUPC, BLK does not; Magic numberless schemas
 * omit extNumber AND extRarity entirely). Only the core columns are
 * required (productId, name, subTypeName, marketPrice, imageUrl,
 * extRarity — and of those, extRarity is name-parsed when present
 * and defaults to '' when a game's schema omits it, exactly like
 * extNumber: a missing extNumber means the set is NUMBERLESS and
 * its rows are still built, with number ''). Every other column
 * (cleanName, midPrice, extPower, extCost, extCharacterTraits, …)
 * is optional and defaults when absent; extra columns are ignored.
 * marketPrice may be satisfied by midPrice when a schema has no
 * marketPrice column.
 *
 * Failure policy (Push 1.4.1): the first live run built 1,828 sets
 * but 53 sets "failed" with 'unexpected CSV header' — they were the
 * numberless-schema / variant-header groups plus genuinely empty
 * groups (empty CSV body, or a group with no published CSV at all),
 * and the non-zero exit blocked the commit of everything else. Now:
 * a set that is empty, has no published CSV (404), is absent from
 * the current groups list, or genuinely cannot be parsed is SKIPPED
 * with a logged warning and its previous hosted file (if any) is
 * kept untouched. The run exits 0 when at least 95% of attempted
 * sets built or were legitimately skipped. Exit 1 is reserved for
 * SYSTEMIC failure: a category's groups fetch failing with no
 * cached groups file to fall back on, or hard fetch/parse failures
 * on more than 5% of attempted sets. Every file is written to a
 * temp path and renamed over the target ONLY after its fetch +
 * parse fully succeeded, so a skipped/failed set never clobbers
 * the last good file. The manifest is merged with the existing one
 * (entries for sets not rebuilt this run survive).
 *
 * Usage:
 *   node tools/build-set-data.mjs                 # all 11 games, all sets
 *   node tools/build-set-data.mjs --only 3:24325,3:24380,80:24716
 *   node tools/build-set-data.mjs --game pokemon --limit 5
 *   TCGCSV_BASE=https://tcgcsv.com node tools/build-set-data.mjs
 *
 * No dependencies beyond Node's built-in fetch (Node 18+).
 */
import { mkdir, writeFile, rename, readFile } from 'node:fs/promises';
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

// Core CSV columns, parsed by header NAME (order varies per game).
// extRarity is in the core list but is defaulted (like extNumber)
// when a numberless schema omits it — see the header comment.
const CORE_COLUMNS = ['productId', 'name', 'subTypeName', 'marketPrice', 'imageUrl', 'extRarity'];
const HARD_REQUIRED = ['productId', 'name', 'subTypeName', 'imageUrl']; // + a price column (marketPrice|midPrice)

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
      const res = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'mai-collector-set-data-builder/1.4.1' } });
      clearTimeout(timer);
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      return await res.text();
    } catch (e) {
      lastErr = e;
      // A 404 is definitive (no CSV published for this group) — retrying
      // cannot change it, and the caller treats it as a skip.
      if (e && e.status === 404) throw e;
      if (attempt < tries) await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr || new Error('fetch failed: ' + url);
}

// CSV parser identical in behaviour to the app's parseCSV: quoted
// fields, embedded commas/newlines, "" escapes. Returns the header
// row (BOM-stripped, trimmed) alongside the row objects so callers
// can validate the schema BY COLUMN NAME.
function parseCSVTable(text) {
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
  if (!rows.length) return { header: [], rows: [] };
  const head = rows[0].map((h) => String(h || '').replace(/^\uFEFF/, '').trim());
  const objects = rows.slice(1)
    .filter((r) => r.length > 1 || (r[0] && r[0].trim()))
    .map((r) => { const o = {}; head.forEach((h, idx) => { o[h] = r[idx] || ''; }); return o; });
  return { header: head, rows: objects };
}

function printingRank(sub) {
  const s = (sub || '').trim();
  if (!s || s === 'Normal') return 0;
  if (s === 'Holofoil') return 1;
  if (s === 'Reverse Holofoil') return 2;
  return 3;
}

// Parse one set's CSV by header column name. Returns one of:
//   { status:'ok', products, notes:[...] }
//   { status:'empty' }                          — no bytes / no data rows
//   { status:'unparseable', reason }            — core columns missing
//   { status:'no-products', reason }            — header fine, zero usable rows
function productsFromCSV(text) {
  if (!text || !text.trim()) return { status: 'empty' };
  const { header, rows } = parseCSVTable(text);
  if (!header.length) return { status: 'empty' };
  if (!rows.length) return { status: 'empty' };
  const notes = [];
  const hasPrice = header.includes('marketPrice') || header.includes('midPrice');
  const missingCore = CORE_COLUMNS.filter((c) => !header.includes(c) && !(c === 'marketPrice' && hasPrice));
  const missingHard = HARD_REQUIRED.filter((c) => !header.includes(c));
  if (missingHard.length || !hasPrice) {
    const missing = missingHard.concat(hasPrice ? [] : ['marketPrice']);
    return { status: 'unparseable', reason: 'missing core column(s): ' + missing.join(', ') };
  }
  if (missingCore.length) notes.push('schema variant: missing ' + missingCore.join(', ') + ' — defaulted');
  if (!header.includes('extNumber')) notes.push('numberless schema (no extNumber) — rows built with number ""');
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
  if (!products.length) return { status: 'no-products', reason: 'header parsed but zero rows with productId+name' };
  products.sort((a, b) => {
    const na = a.number || 'ZZZZ', nb = b.number || 'ZZZZ';
    return na.localeCompare(nb, undefined, { numeric: true })
      || String(a.productId).localeCompare(String(b.productId), undefined, { numeric: true })
      || (printingRank(a.subType) - printingRank(b.subType))
      || String(a.subType || '').localeCompare(String(b.subType || ''))
      || a.name.localeCompare(b.name);
  });
  return { status: 'ok', products, notes };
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
  let builtSets = 0, builtBytes = 0, attempted = 0;
  const allSkipped = [];   // {game, groupId, name, reason}
  const allFailed = [];    // {game, groupId, name, reason}
  let systemicFailure = null;

  for (const g of GAMES) {
    if (gameFilter && g.slug !== gameFilter) continue;
    if (onlySet && ![...onlySet].some((k) => k.startsWith(g.catId + ':'))) continue;
    const gameDir = path.join(OUT_DIR, g.slug);
    await mkdir(gameDir, { recursive: true });

    // Groups for this category (also written as groups-<slug>.json).
    let groups = [];
    let groupsLive = false;
    try {
      const txt = await fetchText(`${BASE}/tcgplayer/${g.catId}/groups`);
      groups = (JSON.parse(txt).results || []);
      groupsLive = true;
    } catch (e) {
      const existing = await readJsonSafe(path.join(OUT_DIR, `groups-${g.slug}.json`));
      groups = existing && Array.isArray(existing.groups)
        ? existing.groups.map((r) => ({ groupId: r[0], name: r[1], abbreviation: r[2], publishedOn: r[3] }))
        : [];
      if (groups.length) {
        console.warn(`[${g.slug}] groups fetch FAILED (${e.message}) — falling back to the existing groups file (${groups.length} sets)`);
      } else {
        // Systemic: this category cannot even enumerate its sets and
        // there is no cached list to work from.
        systemicFailure = `[${g.slug}] groups fetch failed with no cached groups file: ${e.message}`;
        console.error(`[${g.slug}] groups fetch FAILED: ${e.message} — no cached groups file; category skipped (SYSTEMIC)`);
        continue;
      }
    }
    if (groupsLive) {
      const groupsPayload = {
        v: 1, built: BUILT, catId: g.catId, slug: g.slug,
        groups: groups.map((gr) => [gr.groupId, gr.name || '', gr.abbreviation || '', gr.publishedOn || '']),
      };
      await writeAtomic(path.join(OUT_DIR, `groups-${g.slug}.json`), JSON.stringify(groupsPayload));
    }

    if (!manifest.games[g.slug]) manifest.games[g.slug] = { catId: g.catId, sets: {} };
    manifest.games[g.slug].catId = g.catId;
    if (!manifest.games[g.slug].sets) manifest.games[g.slug].sets = {};

    let wanted = groups;
    if (onlySet) {
      wanted = groups.filter((gr) => onlySet.has(`${g.catId}:${gr.groupId}`));
      // Requested sets that no longer appear in the category's groups
      // list have no published CSV — account for them as skips so a
      // targeted run reports every requested set exactly once.
      const foundIds = new Set(wanted.map((gr) => String(gr.groupId)));
      for (const key of onlySet) {
        const [cat, gid] = key.split(':');
        if (cat !== String(g.catId) || foundIds.has(gid)) continue;
        attempted++;
        allSkipped.push({ game: g.slug, groupId: gid, name: '', reason: 'not in current groups list (no CSV published)' });
        console.warn(`[${g.slug}] set ${gid} SKIPPED: not in current groups list — no file written, any previous file kept`);
      }
    }
    if (isFinite(limit)) wanted = wanted.slice(0, limit);

    let gameBuilt = 0, gameBytes = 0, gameSingles = 0, gameSkipped = 0, gameFailed = 0;
    for (const gr of wanted) {
      attempted++;
      const file = path.join(gameDir, `${gr.groupId}.json`);
      try {
        const csv = await fetchText(`${BASE}/tcgplayer/${g.catId}/${gr.groupId}/ProductsAndPrices.csv`);
        const parsed = productsFromCSV(csv);
        if (parsed.status === 'empty') {
          gameSkipped++;
          allSkipped.push({ game: g.slug, groupId: gr.groupId, name: gr.name || '', reason: 'empty CSV (group has no products)' });
          console.warn(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) SKIPPED: empty CSV — previous file kept`);
          continue;
        }
        if (parsed.status !== 'ok') {
          gameSkipped++;
          allSkipped.push({ game: g.slug, groupId: gr.groupId, name: gr.name || '', reason: parsed.reason });
          console.warn(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) SKIPPED: ${parsed.reason} — previous file kept`);
          continue;
        }
        const products = parsed.products;
        const payload = {
          v: 1, built: BUILT, catId: g.catId, groupId: gr.groupId,
          name: gr.name || '', code: gr.abbreviation || '',
          rows: products.map(compactRow),
        };
        const content = JSON.stringify(payload);
        await writeAtomic(file, content);
        const bytes = Buffer.byteLength(content);
        manifest.games[g.slug].sets[String(gr.groupId)] = { name: gr.name || '', entries: products.length, bytes };
        gameBuilt++; gameBytes += bytes; builtSets++; builtBytes += bytes;
        gameSingles += products.filter((p) => p.number).length;
        if (parsed.notes && parsed.notes.length) {
          console.log(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) built with notes: ${parsed.notes.join('; ')}`);
        }
      } catch (e) {
        if (e && e.status === 404) {
          gameSkipped++;
          allSkipped.push({ game: g.slug, groupId: gr.groupId, name: gr.name || '', reason: 'no CSV published (HTTP 404)' });
          console.warn(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) SKIPPED: no CSV published (HTTP 404) — previous file kept`);
        } else {
          gameFailed++;
          allFailed.push({ game: g.slug, groupId: gr.groupId, name: gr.name || '', reason: e.message });
          console.error(`[${g.slug}] set ${gr.groupId} (${gr.name || ''}) FAILED: ${e.message} — existing file left untouched`);
        }
      }
      // Be polite to tcgcsv on full runs.
      if (!onlySet) await new Promise((r) => setTimeout(r, 120));
    }
    console.log(`[${g.slug}] catId=${g.catId} sets built=${gameBuilt} skipped=${gameSkipped} failed=${gameFailed} singles=${gameSingles} bytes=${gameBytes}`);
  }

  manifest.built = BUILT_FULL;
  manifest.version = 1;
  await writeAtomic(manifestPath, JSON.stringify(manifest));

  console.log(`TOTAL sets attempted=${attempted} built=${builtSets} skipped=${allSkipped.length} failed=${allFailed.length} bytes=${builtBytes} manifest=${manifestPath}`);
  if (allSkipped.length) {
    console.log('SKIPPED SETS (previous files kept):');
    for (const s of allSkipped) console.log(`  - ${s.game}/${s.groupId} ${s.name ? '(' + s.name + ') ' : ''}— ${s.reason}`);
  }
  if (allFailed.length) {
    console.log('FAILED SETS (previous files kept):');
    for (const s of allFailed) console.log(`  - ${s.game}/${s.groupId} ${s.name ? '(' + s.name + ') ' : ''}— ${s.reason}`);
  }

  // Exit policy (Push 1.4.1): 0 when >=95% of attempted sets built or
  // were legitimately skipped; 1 only on systemic failure.
  const failRate = attempted ? allFailed.length / attempted : 0;
  if (systemicFailure) {
    console.error(`SYSTEMIC FAILURE: ${systemicFailure}`);
    process.exit(1);
  }
  if (attempted > 0 && failRate > 0.05) {
    console.error(`SYSTEMIC FAILURE: ${allFailed.length}/${attempted} sets hard-failed (${(failRate * 100).toFixed(1)}% > 5%)`);
    process.exit(1);
  }
  console.log(`OK: exit 0 — built=${builtSets} skipped=${allSkipped.length} failed=${allFailed.length} (${(failRate * 100).toFixed(1)}% hard failures, threshold 5%)`);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
