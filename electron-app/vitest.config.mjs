import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.js', 'test/**/*.test.ts'],
    // 全局 15s（默认 5s）：deviceIdentity 健康探活用例单跑 2-3s（transportRegistry『连续 3 次 false
    // 才切热备』/ registryHostHealth『坏路恢复』），全量并发下越 5s 默认线而随机漂移；
    // 2026-10-26 取证定性为负载 flake（两文件 blob 与 main 逐字节相同）。提全局线只为门禁可重复性，
    // 不改任何用例语义与 tick/阈值。
    testTimeout: 15000,
  },
});
