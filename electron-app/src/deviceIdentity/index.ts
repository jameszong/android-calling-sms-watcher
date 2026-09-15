/**
 * deviceIdentity 模块统一出口（barrel）。
 * T1 纯函数层 + T2 设备仓储；后续 T3 的 adbDiscovery /
 * transportRegistry 在此追加导出，调用方一律从 '.../deviceIdentity' 引入。
 */
export * from './identity';
export * from './writeCanonical';
export * from './deviceRepository';
export * from './adbParsers';
export * from './adbDiscovery';
export * from './transportRegistry';
