#!/usr/bin/env node
/*
 * mAI collector — sealed catalog + UPC seed builder (Push 1.13.0).
 *
 * Builds the two hosted data assets the sealed scanner reads:
 *
 *   assets/sealed/catalog.json   every sealed (numberless) product in
 *                                the most recent released sets of each
 *                                game that ships a groups file, with
 *                                name / set / market price / art.
 *   assets/sealed/upc-seed.json  { upcDigits: productId } for every
 *                                catalog product whose tcgcsv row
 *                                carries an extUPC. Sets whose CSV has
 *                                no extUPC column (or blank values)
 *                                simply contribute nothing — coverage
 *                                in the app is computed from these two
 *                                files, never invented.
 *
 * Source: tcgcsv ProductsAndPrices.csv per set, parsed BY HEADER
 * NAME (the same rule as build-set-data.mjs). A row is a sealed
 * product when its extNumber is empty or the column is absent.
 * Sets listed in assets/sets/manifest.json (the ones whose full set
 * data ships with the app) are always included, on top of the
 * per-game recent-set counts below.
 *
 * Usage: node tools/build-sealed-data.mjs [--pokemon 30] ...
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.TCGCSV_BASE || 'https://tcgcsv.com';
const CUTOFF = process.env.SEALED_CUTOFF || '2026-12-08'; // sets released on/before this date
const GAMES = [
  { slug: 'pokemon',    game: 'Pokémon',             recent: 30 },
  { slug: 'magic',      game: 'Magic: The Gathering', recent: 20 },
  { slug: 'yugioh',     game: 'Yu-Gi-Oh!',            recent: 15 },
  { slug: 'onepiece',   game: 'One Piece',            recent: 15 },
  { slug: 'digimon',    game: 'Digimon',              recent: 12 },
  { slug: 'dragonball', game: 'Dragon Ball',          recent: 12 },
];

// Minimal RFC-4180 CSV parser (quoted fields, embedded commas/newlines).
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r[0] && r[0].trim() !== ''));
}

async function fetchCsv(catId, groupId) {
  const url = `${BASE}/tcgplayer/${catId}/${groupId}/ProductsAndPrices.csv`;
  // tcgcsv blocks unidentified user agents (their usage guidelines
  // ask callers to identify themselves), so name the builder.
  const res = await fetch(url, { headers: { 'User-Agent': 'mai-collector-sealed-data-builder/1.13.0 (hosted set-data build)' } });
  if (!res.ok) return null;
  const text = await res.text();
  if (!text || text.split('\n', 1)[0].indexOf('productId') === -1) return null;
  return text;
}

async function main() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'assets/sets/manifest.json'), 'utf8'));
  const wanted = new Map(); // "catId:groupId" -> {catId, groupId, name, game}
  for (const g of GAMES) {
    const gf = JSON.parse(readFileSync(join(ROOT, `assets/sets/groups-${g.slug}.json`), 'utf8'));
    const catId = gf.catId;
    const released = (gf.groups || [])
      .filter(gr => String(gr[3] || '').slice(0, 10) <= CUTOFF)
      .slice(0, g.recent);
    for (const gr of released) wanted.set(catId + ':' + gr[0], { catId, groupId: gr[0], name: gr[1], game: g.game });
    const mSets = (manifest.games && manifest.games[g.slug] && manifest.games[g.slug].sets) || {};
    for (const gid of Object.keys(mSets)) {
      const key = catId + ':' + gid;
      if (!wanted.has(key)) wanted.set(key, { catId, groupId: +gid, name: mSets[gid].name, game: g.game });
    }
  }
  const jobs = [...wanted.values()];
  console.log(`Fetching ${jobs.length} set CSVs…`);
  const products = new Map(); // productId -> entry
  const upc = {};
  let done = 0, failed = 0;
  const queue = jobs.slice();
  async function worker() {
    while (queue.length) {
      const job = queue.shift();
      try {
        const text = await fetchCsv(job.catId, job.groupId);
        if (text) {
          const rows = parseCsv(text);
          const head = rows[0].map(h => h.trim());
          const ix = {};
          head.forEach((h, i) => { ix[h] = i; });
          for (let r = 1; r < rows.length; r++) {
            const row = rows[r];
            const num = ix.extNumber != null ? String(row[ix.extNumber] || '').trim() : '';
            if (num) continue; // numbered = a card, not sealed
            const pid = +row[ix.productId];
            if (!pid || products.has(pid)) continue;
            const name = String(row[ix.name] || '').trim();
            if (!name || /code card/i.test(name)) continue;
            const price = parseFloat(row[ix.marketPrice]) || parseFloat(row[ix.midPrice]) || 0;
            products.set(pid, {
              pid, name,
              game: job.game, catId: job.catId, groupId: job.groupId, set: job.name,
              price: Math.round(price * 100) / 100,
              img: ix.imageUrl != null ? String(row[ix.imageUrl] || '') : '',
            });
            if (ix.extUPC != null) {
              const code = String(row[ix.extUPC] || '').replace(/\D/g, '');
              if (code.length >= 8 && code.length <= 14) upc[code] = pid;
            }
          }
        } else failed++;
      } catch (e) { failed++; }
      done++;
      if (done % 20 === 0) console.log(`  ${done}/${jobs.length}`);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  const list = [...products.values()].sort((a, b) =>
    a.game.localeCompare(b.game) || a.set.localeCompare(b.set) || a.name.localeCompare(b.name));
  const built = new Date().toISOString().slice(0, 10);
  mkdirSync(join(ROOT, 'assets/sealed'), { recursive: true });
  writeFileSync(join(ROOT, 'assets/sealed/catalog.json'),
    JSON.stringify({ v: 1, built, note: 'Sealed (numberless) products from tcgcsv set lists; prices as of build. Coverage counts in the app derive from this file plus the UPC seed and the on-device learned barcodes.', products: list }));
  writeFileSync(join(ROOT, 'assets/sealed/upc-seed.json'),
    JSON.stringify({ v: 1, built, note: 'UPC/EAN codes published by tcgcsv (extUPC) for catalog products. Only sets whose data carries barcodes appear here.', map: upc }));
  const perGame = {};
  list.forEach(p => { perGame[p.game] = perGame[p.game] || { total: 0, upc: 0 }; perGame[p.game].total++; });
  Object.values(upc).forEach(pid => { const p = products.get(pid); if (p) perGame[p.game].upc++; });
  console.log(`Sets attempted: ${jobs.length}, failed/empty: ${failed}`);
  console.log(`Sealed products: ${list.length}; with UPC: ${Object.keys(upc).length}`);
  console.log(perGame);
}
main().catch(e => { console.error(e); process.exit(1); });
