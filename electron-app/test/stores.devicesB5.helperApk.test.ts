/**
 * B5（2026-11-13 辅助 APK 初始化引导）· stores/devices.ts 三 action 行为钉。
 * mock window.electronAPI（environment=node，lcCompat capabilities 先例），零真实 IPC。
 *
 * 钉死：
 *  ① loadHelperApkInfo：成功入 helperApk；force=false 已有结果零重发、force=true 必重发；
 *     信封 ok:false / IPC 抛错 / 桥缺席 ⇒ 一律落 {ok:false,error}（呈现侧看得见失败原文），
 *     **永不 reject**（组件侧可直接 await）；loading 在途真、落定清；
 *  ② installHelper / openHelperSettings：空 target 零 IPC；在途互斥（同 target 第二路被拒
 *     且不多发 IPC）；成功剥 apkPath 只回 {ok:true}；失败信封 error 原文透传；
 *     抛错收敛 {ok:false}；finally 必清 helperBusy（按钮不会永远转圈）；
 *  ③ 调用形状 = 后端契约 {target}（target=canonicalId 或裸 serial，口径与 loadCapabilities 一致）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDevicesStore } from '../src/stores/devices';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('devices store · B5 loadHelperApkInfo', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功信封入 helperApk；非 force 已有结果零重发，force=true 必重发', async () => {
    let calls = 0;
    const envelope = { ok: true, path: 'R:/helper.apk', sha256: 'a'.repeat(64), size: 2048 };
    mockElectronAPI({
      helperApkInfo: async () => {
        calls += 1;
        return envelope;
      },
    });
    const store = useDevicesStore();
    const first = await store.loadHelperApkInfo();
    expect(first).toEqual(envelope);
    expect(store.helperApk).toEqual(envelope);
    await store.loadHelperApkInfo();
    expect(calls).toBe(1); // 缓存命中零 IPC
    await store.loadHelperApkInfo(true);
    expect(calls).toBe(2);
    expect(store.helperApkLoading).toBe(false); // 落定必清
  });

  it('失败信封与 IPC 抛错都落 {ok:false,error}（永不 reject，失败原文进 helperApk 可呈现）', async () => {
    mockElectronAPI({
      helperApkInfo: async () => {
        throw new Error('boom');
      },
    });
    const store = useDevicesStore();
    await expect(store.loadHelperApkInfo(true)).resolves.toEqual({ ok: false, error: 'boom' });
    expect(store.helperApk).toEqual({ ok: false, error: 'boom' });
    mockElectronAPI({
      helperApkInfo: async () => ({ ok: false, error: '未找到随包辅助 APK' }),
    });
    await expect(store.loadHelperApkInfo(true)).resolves.toEqual({
      ok: false,
      error: '未找到随包辅助 APK',
    });
  });

  it('桥缺席（window 无 electronAPI）⇒ fail-loud {ok:false}，不抛不谎', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const store = useDevicesStore();
    const r = await store.loadHelperApkInfo(true);
    expect(r?.ok).toBe(false);
    expect(r?.error).toBeTruthy();
  });

  it('在途 loading 真实置位（按钮 loading 的数据面）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    mockElectronAPI({
      helperApkInfo: async () => {
        await gate;
        return { ok: true, sha256: 'b'.repeat(64) };
      },
    });
    const store = useDevicesStore();
    const p = store.loadHelperApkInfo(true);
    expect(store.helperApkLoading).toBe(true);
    release();
    await p;
    expect(store.helperApkLoading).toBe(false);
  });
});

describe('devices store · B5 installHelper / openHelperSettings', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('安装成功：契约调用形状 {target}；返回剥 apkPath 只给 {ok:true}；busy 落定即清', async () => {
    const seen: Array<{ target: string }> = [];
    mockElectronAPI({
      helperInstall: async (arg: { target: string }) => {
        seen.push(arg);
        return { ok: true, apkPath: 'R:/helper.apk' };
      },
    });
    const store = useDevicesStore();
    const r = await store.installHelper('A');
    expect(seen).toEqual([{ target: 'A' }]);
    expect(r).toEqual({ ok: true });
    expect(store.helperBusy['A']).toBeUndefined();
  });

  it('安装失败：error 原文透传（组件 ElMessage.error 直接用，不加工）；ok:false 无 error ⇒ 兜底文案', async () => {
    mockElectronAPI({
      helperInstall: async () => ({ ok: false, error: 'adb install 失败: INSTALL_FAILED_...' }),
    });
    const store = useDevicesStore();
    expect(await store.installHelper('A')).toEqual({
      ok: false,
      error: 'adb install 失败: INSTALL_FAILED_...',
    });
    mockElectronAPI({ helperInstall: async () => ({ ok: false }) });
    expect((await store.installHelper('A')).error).toBe('操作失败');
  });

  it('IPC 抛错收敛 {ok:false,error}，永不 reject；busy 仍被 finally 清除', async () => {
    mockElectronAPI({
      helperOpenSettings: async () => {
        throw new Error('ipc boom');
      },
    });
    const store = useDevicesStore();
    const r = await store.openHelperSettings('A');
    expect(r).toEqual({ ok: false, error: 'ipc boom' });
    expect(store.helperBusy['A']).toBeUndefined();
  });

  it('同目标在途互斥：第二路被拒且**不发第二支 IPC**；不同目标各自放行', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const seen: string[] = [];
    mockElectronAPI({
      helperInstall: async (arg: { target: string }) => {
        seen.push(arg.target);
        await gate;
        return { ok: true };
      },
    });
    const store = useDevicesStore();
    const p1 = store.installHelper('A');
    expect(store.helperBusy['A']).toBe(true);
    const dup = await store.installHelper('A'); // 在途重入：立即拒绝
    expect(dup).toEqual({ ok: false, error: '该设备已有辅助 APK 操作在途' });
    const p2 = store.installHelper('B'); // 异目标不受牵连
    release();
    await Promise.all([p1, p2]);
    expect(seen).toEqual(['A', 'B']);
    expect(store.helperBusy['A']).toBeUndefined();
    expect(store.helperBusy['B']).toBeUndefined();
  });

  it('空 target 零 IPC；桥缺方法 fail-loud（不假成功）', async () => {
    let calls = 0;
    mockElectronAPI({
      helperInstall: async () => {
        calls += 1;
        return { ok: true };
      },
    });
    const store = useDevicesStore();
    expect(await store.installHelper('')).toEqual({ ok: false, error: '未指定目标设备' });
    expect(calls).toBe(0);
    (globalThis as Record<string, unknown>).window = { electronAPI: {} }; // 桥无 helperInstall
    const r = await store.installHelper('A');
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(calls).toBe(0);
  });

  it('await 后 flush 不误清：在途态到信封落定才解除（按钮 loading 与请求同生命周期）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    mockElectronAPI({
      helperOpenSettings: async () => {
        await gate;
        return { ok: true };
      },
    });
    const store = useDevicesStore();
    const p = store.openHelperSettings('A');
    await flush();
    expect(store.helperBusy['A']).toBe(true); // 响应未落定不得提前清
    release();
    expect(await p).toEqual({ ok: true });
    expect(store.helperBusy['A']).toBeUndefined();
  });
});
