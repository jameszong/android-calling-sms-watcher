// 迁移前后核对（只读）：DB 行 vs 清单 vs 磁盘
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('better-sqlite3-multiple-ciphers');

const dbPath = path.join(process.env.APPDATA, 'Android Phone Monitor', 'android_monitor.db');
const manifestPath = path.join(import.meta.dirname, 'migration-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const key = (s) => String(s || '').replace(/\\/g, '/').toLowerCase();

const db = new D(dbPath, { readonly: true, fileMustExist: true });
const rows = db.prepare("SELECT id, file_path FROM court_documents WHERE file_path IS NOT NULL AND file_path <> ''").all();
db.close();

const inManifestSrc = new Set(manifest.map((e) => key(e.original_path)));
const inManifestTgt = new Set(manifest.map((e) => key(e.target_path)));
const byTarget = new Map(manifest.map((e) => [key(e.target_path), e]));

const notInManifest = rows.filter((r) => !inManifestSrc.has(key(r.file_path)) && !inManifestTgt.has(key(r.file_path)));
const movedRows = rows.filter((r) => inManifestTgt.has(key(r.file_path)));
const staleRows = rows.filter((r) => inManifestSrc.has(key(r.file_path)));

let missingOnDisk = 0;
const missingSamples = [];
for (const r of notInManifest) {
  if (!fs.existsSync(r.file_path)) {
    missingOnDisk += 1;
    if (missingSamples.length < 10) missingSamples.push(r.file_path);
  }
}

let srcLeft = 0;
let tgtPresent = 0;
const tgtBad = [];
for (const e of manifest) {
  if (fs.existsSync(e.original_path)) srcLeft += 1;
  if (fs.existsSync(e.target_path)) tgtPresent += 1;
  else if (tgtBad.length < 10) tgtBad.push(e.target_path);
}

console.log(
  JSON.stringify(
    {
      dbPath,
      dbRows: rows.length,
      manifest: manifest.length,
      dbRowsAtTarget: movedRows.length,
      dbRowsAtSource: staleRows.length,
      dbRowsOutsideManifest: notInManifest.length,
      dbRowsOutsideManifestMissingOnDisk: missingOnDisk,
      missingSamples,
      sourceFilesStillPresent: srcLeft,
      targetFilesPresent: tgtPresent,
      targetMissing: manifest.length - tgtPresent,
      targetMissingSamples: tgtBad,
      manifestTargetsWithoutDbRow: manifest.filter((e) => !rows.some((r) => r.id === e.doc_id)).length,
    },
    null,
    2,
  ),
);
