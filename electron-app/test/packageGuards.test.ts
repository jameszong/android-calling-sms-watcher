/**
 * T3 打包守卫纯函数单测（表驱动，注入文件清单/进程清单，零真实 IO/进程）。
 *
 * 覆盖两个需求口径：
 * a. resources/scrcpy/ 禁含 adb 全家桶（坑5）——命中 throw、大小写不敏感、嵌套目录；
 * b. win32 进程占用检查——locked 消息必须含 PID+完整路径；非 win32/查询失败→跳过。
 */
import { describe, it, expect } from 'vitest';
import {
  FORBIDDEN_SCRCPY_FILE_NAMES,
  findForbiddenScrcpyFiles,
  assertNoForbiddenScrcpyFiles,
  buildAdbGuardErrorMessage,
  findProcessesUnderPrefixes,
  evaluateOccupancy,
  buildOccupancyErrorMessage,
  type Win32ProcessInfo,
} from '../build/packageGuards';

const PREFIXES = ['D:\\proj\\electron-app\\out', 'D:\\proj\\electron-app\\resources\\scrcpy'];

describe('packageGuards · 守卫a：resources/scrcpy 禁含 adb 文件', () => {
  it('禁止清单固定为坑5三件套', () => {
    expect([...FORBIDDEN_SCRCPY_FILE_NAMES].sort()).toEqual(
      ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'].sort(),
    );
  });

  it.each([
    ['干净目录', ['scrcpy.exe', 'scrcpy-server', 'SDL3.dll', 'avcodec-62.dll'], []],
    ['直接命中 adb.exe', ['scrcpy.exe', 'adb.exe'], ['adb.exe']],
    ['大小写不敏感', ['ADB.EXE'], ['ADB.EXE']],
    ['嵌套子目录按文件名命中', ['platform-tools/adb.exe', 'x/AdbWinApi.DLL'], ['platform-tools/adb.exe', 'x/AdbWinApi.DLL']],
    ['反斜杠相对路径同样命中', ['sub\\AdbWinUsbApi.dll'], ['sub\\AdbWinUsbApi.dll']],
    ['相似名不误杀', ['adb.exe.bak', 'adbwinapi.txt', 'adb-tools.exe'], []],
  ])('%s', (_name, files, expected) => {
    expect(findForbiddenScrcpyFiles(files as string[])).toEqual(expected);
  });

  it('命中 → assert throw，消息列命中文件 + 指向坑5文档 + 提示删除后重打包', () => {
    expect(() => assertNoForbiddenScrcpyFiles(['scrcpy.exe', 'adb.exe', 'AdbWinApi.dll'])).toThrow(
      /resources\/scrcpy/,
    );
    let msg = '';
    try {
      assertNoForbiddenScrcpyFiles(['adb.exe', 'AdbWinApi.dll']);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('- adb.exe');
    expect(msg).toContain('- AdbWinApi.dll');
    expect(msg).toContain('坑5');
    expect(msg).toContain('docs/交接文档-通话录音.md');
    expect(msg).toContain('删除');
    expect(msg).toContain('重新打包');
  });

  it('干净 → assert 通过（不抛）', () => {
    expect(() => assertNoForbiddenScrcpyFiles(['scrcpy.exe', 'scrcpy-server'])).not.toThrow();
    expect(() => assertNoForbiddenScrcpyFiles([])).not.toThrow();
  });

  it('错误消息构造器列全部命中数', () => {
    const msg = buildAdbGuardErrorMessage(['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']);
    expect(msg).toContain('共 3 个');
  });
});

describe('packageGuards · 守卫b：win32 进程占用检查', () => {
  const locked: Win32ProcessInfo = {
    ProcessId: 4321,
    Name: 'Android Phone Monitor.exe',
    ExecutablePath: 'D:\\proj\\electron-app\\out\\Android Phone Monitor-win32-x64\\Android Phone Monitor.exe',
  };
  const scrcpyLocked: Win32ProcessInfo = {
    ProcessId: 5678,
    Name: 'scrcpy.exe',
    ExecutablePath: 'D:\\proj\\electron-app\\resources\\scrcpy\\scrcpy.exe',
  };
  const innocent: Win32ProcessInfo = {
    ProcessId: 111,
    Name: 'devenv.exe',
    ExecutablePath: 'C:\\Program Files\\Microsoft Visual Studio\\devenv.exe',
  };

  it.each([
    ['干净进程清单 → 无命中', [innocent], [] as Win32ProcessInfo[]],
    ['out/ 下打包版 app → 命中', [innocent, locked], [locked]],
    ['resources/scrcpy 下 scrcpy → 命中', [scrcpyLocked], [scrcpyLocked]],
    ['ExecutablePath 为 null（系统进程）→ 忽略', [{ ProcessId: 0, Name: 'System', ExecutablePath: null }, innocent], []],
    ['ExecutablePath 缺失字段 → 忽略', [{ ProcessId: 4 }], []],
  ])('findProcessesUnderPrefixes · %s', (_n, procs, expected) => {
    expect(findProcessesUnderPrefixes(procs as Win32ProcessInfo[], PREFIXES)).toEqual(
      (expected as Win32ProcessInfo[]).map((p) => ({
        pid: p.ProcessId,
        name: p.Name ?? '',
        executablePath: p.ExecutablePath as string,
      })),
    );
  });

  it('前缀匹配是目录边界精确匹配，不是字符串通配', () => {
    const lookalike: Win32ProcessInfo = {
      ProcessId: 222,
      Name: 'evil.exe',
      ExecutablePath: 'D:\\proj\\electron-app\\output\\evil.exe', // out 前缀但不是 out\ 目录
    };
    expect(findProcessesUnderPrefixes([lookalike], PREFIXES)).toEqual([]);
    // 大小写与正反斜杠不敏感
    const variants: Win32ProcessInfo[] = [
      { ProcessId: 333, Name: 'x.exe', ExecutablePath: 'd:\\PROJ\\electron-app\\OUT\\sub\\x.exe' },
      { ProcessId: 334, Name: 'y.exe', ExecutablePath: 'D:/proj/electron-app/out/sub/y.exe' },
    ];
    expect(findProcessesUnderPrefixes(variants, PREFIXES).map((h) => h.pid)).toEqual([333, 334]);
  });

  it('evaluateOccupancy: win32 命中 → locked；干净 → ok', () => {
    expect(evaluateOccupancy('win32', [locked, scrcpyLocked], PREFIXES).action).toBe('locked');
    expect(evaluateOccupancy('win32', [innocent], PREFIXES)).toEqual({ action: 'ok', hits: [] });
  });

  it.each([['darwin'], ['linux']])(
    'evaluateOccupancy: 非 win32（%s）→ skip-platform，即使传入命中进程也不报',
    (platform) => {
      expect(evaluateOccupancy(platform, [locked], PREFIXES)).toEqual({ action: 'skip-platform', hits: [] });
    },
  );

  it('evaluateOccupancy: 查询失败（processes=null）→ skip-query-failed（宁漏报勿卡死）', () => {
    expect(evaluateOccupancy('win32', null, PREFIXES)).toEqual({ action: 'skip-query-failed', hits: [] });
  });

  it('占用错误消息必须含每个 PID + 完整路径 + package:clean 指引', () => {
    const hits = findProcessesUnderPrefixes([locked, scrcpyLocked], PREFIXES);
    const msg = buildOccupancyErrorMessage(hits, PREFIXES);
    expect(msg).toContain('PID 4321');
    expect(msg).toContain('D:\\proj\\electron-app\\out\\Android Phone Monitor-win32-x64\\Android Phone Monitor.exe');
    expect(msg).toContain('PID 5678');
    expect(msg).toContain('D:\\proj\\electron-app\\resources\\scrcpy\\scrcpy.exe');
    expect(msg).toContain('共 2 个');
    expect(msg).toContain('package:clean');
    expect(msg).toContain('关闭');
  });
});
