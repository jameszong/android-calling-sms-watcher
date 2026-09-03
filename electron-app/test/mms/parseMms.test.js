import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Mock electron before importing deviceMonitor
vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/test-user-data',
  },
}));

// We need to import after mocking
// The parsing methods are on DeviceMonitor — we can instantiate it with a fake serial
const { DeviceMonitor } = await import('../../src/deviceMonitor.js');

function loadFixture(name) {
  return fs.readFileSync(
    path.join(import.meta.dirname, 'fixtures', name),
    'utf8'
  );
}

describe('parseMmsHeader', () => {
  let monitor;

  beforeEach(() => {
    monitor = new DeviceMonitor('test_serial');
  });

  it('parses subject and date from incoming MMS', () => {
    const output = loadFixture('mms_header.txt');
    const result = monitor.parseMmsHeader(output);
    expect(result).not.toBeNull();
    expect(result.subject).toBe('Hello World');
    expect(result.date).toBe(new Date(1719000000000).toISOString());
    expect(result.msg_box).toBe(1); // incoming
  });

  it('handles empty subject', () => {
    const output = loadFixture('mms_header_no_subject.txt');
    const result = monitor.parseMmsHeader(output);
    expect(result).not.toBeNull();
    expect(result.subject).toBe('');
    expect(result.date).toBe(new Date(1719000001000).toISOString());
  });

  it('identifies sent MMS (msg_box=4)', () => {
    const output = loadFixture('mms_header_sent.txt');
    const result = monitor.parseMmsHeader(output);
    expect(result).not.toBeNull();
    expect(result.msg_box).toBe(4);
  });

  it('returns null for empty output', () => {
    const result = monitor.parseMmsHeader('');
    expect(result).toBeNull();
  });

  it('returns null for output without Row: 0', () => {
    const result = monitor.parseMmsHeader('No rows found');
    expect(result).toBeNull();
  });
});

describe('parseMmsAddr', () => {
  let monitor;

  beforeEach(() => {
    monitor = new DeviceMonitor('test_serial');
  });

  it('parses incoming MMS address (type=137)', () => {
    const output = loadFixture('mms_addr_incoming.txt');
    const result = monitor.parseMmsAddr(output);
    expect(result).not.toBeNull();
    expect(result.number).toBe('+8618516396523');
    expect(result.direction).toBe('接收');
  });

  it('parses outgoing MMS address (type=151)', () => {
    const output = loadFixture('mms_addr_outgoing.txt');
    const result = monitor.parseMmsAddr(output);
    expect(result).not.toBeNull();
    expect(result.number).toBe('+8613800138000');
    expect(result.direction).toBe('发送');
  });

  it('returns null when no address found', () => {
    const result = monitor.parseMmsAddr('No results.');
    expect(result).toBeNull();
  });
});

describe('parseMmsParts', () => {
  let monitor;

  beforeEach(() => {
    monitor = new DeviceMonitor('test_serial');
  });

  it('extracts text content and skips SMIL', () => {
    const output = loadFixture('mms_parts_text_only.txt');
    const result = monitor.parseMmsParts(output);
    expect(result.textContent).toBe('这是一条测试彩信正文');
    expect(result.attachments).toHaveLength(0);
  });

  it('extracts text and image attachment, skips SMIL', () => {
    const output = loadFixture('mms_parts_with_image.txt');
    const result = monitor.parseMmsParts(output);
    expect(result.textContent).toBe('图片彩信正文');
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0].contentType).toBe('image/jpeg');
    expect(result.attachments[0].filename).toBe('photo.jpg');
    expect(result.attachments[0].partId).toBe('21');
  });

  it('concatenates multiple text parts', () => {
    const output = loadFixture('mms_parts_multi_text.txt');
    const result = monitor.parseMmsParts(output);
    expect(result.textContent).toBe('第一段正文\n第二段正文');
    expect(result.attachments).toHaveLength(0);
  });

  it('handles empty output', () => {
    const result = monitor.parseMmsParts('');
    expect(result.textContent).toBe('');
    expect(result.attachments).toHaveLength(0);
  });
});

describe('_extFromMime', () => {
  let monitor;

  beforeEach(() => {
    monitor = new DeviceMonitor('test_serial');
  });

  const cases = [
    ['image/jpeg', '.jpg'],
    ['image/png', '.png'],
    ['image/gif', '.gif'],
    ['image/webp', '.webp'],
    ['video/mp4', '.mp4'],
    ['video/3gpp', '.3gp'],
    ['audio/mpeg', '.mp3'],
    ['audio/ogg', '.ogg'],
    ['text/plain', '.txt'],
    ['application/octet-stream', '.bin'],
    ['application/unknown', '.bin'],
  ];

  it.each(cases)('maps %s → %s', (mime, ext) => {
    expect(monitor._extFromMime(mime)).toBe(ext);
  });
});
