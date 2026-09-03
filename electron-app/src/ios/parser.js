/**
 * Pure parsers for iOS MobileSync backup records.
 * No I/O and no Electron dependency — unit-testable with fixture data,
 * which matters because no real iPhone is available.
 */

export const SMS_DB_HASHES = [
  '561c4678371c168e70d2bc6f96bacd7e7af65f10', // iOS 17+
  '3d0d7e5fb2ce28881320f9eb7f5422bd99ee66cb', // iOS 12–16
  '25f45a10b712902a01370181acc4366e532e4b03', // iOS 8–11
];
export const CALL_HISTORY_HASHES = [
  '0e343a2d0a70c1579a24c7755ed061cf706c03d5', // iOS 17+
  '3c1f97a801d5a6c6e2f028e51a12f334b7db8e7f', // iOS 16 and earlier
];
export const MEDIA_DIR_HASH = '42686129126abd4c0b554e4b8fb1da57c3428435';

const iOS_EPOCH_MS = 978307200000; // 2001-01-01T00:00:00Z in ms

export function appleNsToIso(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  return new Date(iOS_EPOCH_MS + Math.round(value * 1000)).toISOString();
}

export function smsDirection(text) {
  const t = String(text || '').toUpperCase();
  return (t === 'O' || t === 'OUT' || t === 'P') ? 'out' : 'in';
}

export function callDirection(type) {
  if (type === 0) return 'incoming';
  if (type === 1) return 'outgoing';
  if (type === 2) return 'missed';
  return 'other';
}

export function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

export function pickExistingFile(hashes, availableFilenames) {
  const set = availableFilenames instanceof Set ? availableFilenames : new Set(availableFilenames);
  for (const h of hashes) {
    if (set.has(h)) return h;
    if (set.has(h + '.sqlite')) return h + '.sqlite';
  }
  return null;
}

/**
 * Merge multi-row SMS into single messages.
 * A long message is split across several rows: the head row (TYPE 0/1) carries
 * the GUID/DATE, continuation rows (TYPE 2) carry CHIS = head's ROWID.
 * @param {Array<{ROWID:number, TEXT?:string, IS_FROM_ME?:number, HANDLER?:string, GUID?:string, DATE?:number, CHIS?:number}>} records
 * @returns {Array<{rid:number, guid:string, text:string, direction:'in'|'out', handler:string, date:number, dateIso:string}>}
 */

/**
 * Merge SMS rows into single messages.
 * Long messages are stored as several rows with distinct ROWIDs:
 * continuation rows (TYPE 2) carry CHIS = head row's ROWID.
 * Rows are grouped by walking the CHIS chain to the head ROWID.
 * @param {Array<{ROWID:number, TEXT?:string, IS_FROM_ME?:number, HANDLER?:string, GUID?:string, DATE?:number, CHIS?:number}>} records
 */
export function assembleSmsMessages(records) {
  const out = [];
  if (!Array.isArray(records)) return out;
  const rows = records
    .map((r) => ({ ...r, _rid: Number(r.ROWID) }))
    .filter((r) => Number.isFinite(r._rid))
    .sort((a, b) => a._rid - b._rid);
  const byRid = new Map(rows.map((r) => [r._rid, r]));
  const rootCache = new Map();
  const rootOf = (rid) => {
    if (rootCache.has(rid)) return rootCache.get(rid);
    let cur = rid;
    const seen = new Set();
    while (true) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const row = byRid.get(cur);
      if (!row || row.CHIS == null || Number(row.CHIS) === cur) break;
      const next = Number(row.CHIS);
      if (!byRid.has(next)) break;
      cur = next;
    }
    rootCache.set(rid, cur);
    return cur;
  };
  const groups = new Map();
  for (const r of rows) {
    const root = rootOf(r._rid);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  for (const parts of groups.values()) {
    const head = parts[0];
    const isFromMe = parts.some((p) => Number(p.IS_FROM_ME) === 1);
    const handlers = [...new Set(parts.map((p) => p.HANDLER).filter(Boolean))];
    const date = Math.max(0, ...parts.map((p) => Number(p.DATE) || 0));
    out.push({
      rid: head._rid,
      guid: head.GUID || parts.find((p) => p.GUID)?.GUID || '',
      text: parts.map((p) => (typeof p.TEXT === 'string' ? p.TEXT : '')).join(''),
      direction: isFromMe ? 'out' : 'in',
      address: head.ADDRESS || parts.find((p) => p.ADDRESS)?.ADDRESS || '',
      handler: handlers.join(', '),
      date,
      dateIso: appleNsToIso(date),
    });
  }
  return out.sort((a, b) => a.date - b.date);
}

/**
 * Normalize CallHistoryDB rows.
 * @param {Array<{GUID?:string, CALLTYPE?:number, NUMBER?:string, STARTED?:number, DURATION?:number}>} rows
 */
export function parseCallRecords(rows) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    const number = String(r.NUMBER || '').trim();
    if (!number) continue;
    out.push({
      guid: r.GUID || '',
      direction: callDirection(Number(r.CALLTYPE)),
      number,
      date: Number(r.STARTED) || 0,
      startedAt: appleNsToIso(Number(r.STARTED)),
      duration: formatDuration(Number(r.DURATION)),
    });
  }
  return out.sort((a, b) => a.date - b.date);
}
