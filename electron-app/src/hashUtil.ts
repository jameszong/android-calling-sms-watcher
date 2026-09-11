/**
 * 文件内容哈希（SHA-256）。
 *
 * 统一实现，避免历史上 pdfKit（流式）与 documentService（readFileSync 整文件
 * 进内存）两套同名函数并存——后者对法院扫描件（常见 5–30MB）在启动回填时
 * 会把整库文件依次读进内存。
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';

const CHUNK = 1 << 20; // 1MB

/**
 * 同步分块哈希（供 addCourtDocument 等同步写入路径使用）。
 * 用 fd + 定长缓冲循环，全程驻留内存仅 1MB；文件不存在或不可读返回 null。
 */
export function sha256FileSync(filePath: string): string | null {
  if (!filePath) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(CHUNK);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    for (;;) {
      const read = fs.readSync(fd, buf, 0, CHUNK, bytes);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      bytes += read;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* 忽略 */
      }
    }
  }
}

/** 异步流式哈希（供回填/批量任务使用，不阻塞事件循环） */
export function sha256File(filePath: string): Promise<string | null> {
  if (!filePath) return Promise.resolve(null);
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', () => resolve(null));
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
