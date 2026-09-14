/**
 * deviceIdentity 模块统一出口（barrel）。
 * T1 只有纯函数层；后续 T2/T3 的 deviceRepository / adbDiscovery /
 * transportRegistry 在此追加导出，调用方一律从 '.../deviceIdentity' 引入。
 */
export * from './identity';
