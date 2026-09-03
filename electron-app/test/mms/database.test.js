import { describe, it, expect, beforeAll, afterAll } from 'vitest';

/**
 * Minimal in-memory mock of better-sqlite3 for addMms dedup tests.
 * Uses a plain JS array as the "table".
 */
function createMockDb() {
  const rows = [];
  let nextId = 1;

  return {
    exec: () => {}, // no-op
    prepare: (sql) => {
      const isSelect = sql.trim().startsWith('SELECT');
      return {
        get: (...params) => {
          if (isSelect) {
            const [time, number, subject, deviceId] = params;
            return rows.find(r =>
              r.time === time &&
              r.number === number &&
              (r.subject || '') === subject &&
              r.device_id === deviceId
            ) || undefined;
          }
          return null;
        },
        run: (...params) => {
          const [time, direction, number, subject, content, attachmentCount, deviceId] = params;
          const id = nextId++;
          rows.push({
            id, time, direction, number, subject: subject || '',
            content: content || '', attachment_count: attachmentCount || 0, device_id: deviceId
          });
          return { lastInsertRowid: id, changes: 1 };
        },
      };
    },
    close: () => {},
  };
}

/**
 * Inline version of addMms logic for testing dedup behavior
 */
function testAddMms(db, mmsData) {
  const existing = db.prepare(
    "SELECT id FROM mms WHERE time = ? AND number = ? AND COALESCE(subject, '') = ? AND device_id = ?"
  ).get(mmsData.time || '', mmsData.number || '', mmsData.subject || '', mmsData.device_id || '');
  if (existing) {
    return { id: existing.id, isNew: false };
  }

  const stmt = db.prepare(`
    INSERT INTO mms (time, direction, number, subject, content, attachment_count, device_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    mmsData.time || '',
    mmsData.direction || '未知',
    mmsData.number || '',
    mmsData.subject || '',
    mmsData.content || '',
    mmsData.attachment_count || 0,
    mmsData.device_id || ''
  );
  return { id: result.lastInsertRowid, isNew: true };
}

describe('addMms dedup logic', () => {
  let db;

  beforeAll(() => {
    db = createMockDb();
  });

  afterAll(() => {
    db.close();
  });

  it('inserts a new MMS record and returns isNew: true', () => {
    const result = testAddMms(db, {
      time: '2026-06-22T10:00:00.000Z',
      number: '+8613812345678',
      subject: 'Test',
      device_id: 'device1',
      direction: '接收',
      content: 'Hello',
      attachment_count: 0,
    });
    expect(result.isNew).toBe(true);
    expect(result.id).toBeGreaterThan(0);
  });

  it('deduplicates on same time+number+subject+device_id', () => {
    const result = testAddMms(db, {
      time: '2026-06-22T10:00:00.000Z',
      number: '+8613812345678',
      subject: 'Test',
      device_id: 'device1',
      direction: '接收',
      content: 'Hello',
      attachment_count: 0,
    });
    expect(result.isNew).toBe(false);
    expect(result.id).toBeGreaterThan(0);
  });

  it('allows same number with different time', () => {
    const result = testAddMms(db, {
      time: '2026-06-22T11:00:00.000Z',
      number: '+8613812345678',
      subject: 'Test',
      device_id: 'device1',
      direction: '接收',
      content: 'Hello again',
    });
    expect(result.isNew).toBe(true);
  });

  it('allows same time with different number', () => {
    const result = testAddMms(db, {
      time: '2026-06-22T10:00:00.000Z',
      number: '+8613909876543',
      subject: 'Test',
      device_id: 'device1',
      direction: '接收',
      content: 'Hello',
    });
    expect(result.isNew).toBe(true);
  });

  it('handles empty subject correctly', () => {
    const r1 = testAddMms(db, {
      time: '2026-06-22T12:00:00.000Z',
      number: '+8613811111111',
      subject: '',
      device_id: 'device1',
      direction: '接收',
      content: 'No subject',
    });
    expect(r1.isNew).toBe(true);

    // Same again — should dedup
    const r2 = testAddMms(db, {
      time: '2026-06-22T12:00:00.000Z',
      number: '+8613811111111',
      subject: '',
      device_id: 'device1',
      direction: '接收',
      content: 'No subject',
    });
    expect(r2.isNew).toBe(false);
  });
});
