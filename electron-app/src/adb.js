import { spawn, exec, execFile } from 'child_process';
import { promisify } from 'util';
import { getAdbPathSync, initAdbPath } from './adbPath';
// 2026-12-01 法院签收回执 v2（A1）：双卡号码解析/解码/清洗的纯函数单一出处。
import {
  collectOwnPhoneNumbers,
  decodeIphonesubinfoParcel,
  parseIsubSubscriptions,
} from './devicePhoneNumbers';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// ADB 路径（系统优先/自带兜底，解析唯一出处 src/adbPath.ts）：模块加载即异步预热，
// 不阻塞启动；所有 spawn 点用 getAdbPathSync() 同步读缓存。
// 仅 Electron 主进程预热（process.resourcesPath 是 Electron 运行期标记）——单测里
// 真实 adb.js 被加载时零真实子进程，且缓存恒为 null ⇒ getAdbPathSync() 恒 'adb'，
// 既有按 `'adb -s …'` 钉命令串的测试不随环境漂移。
if (typeof process.resourcesPath === 'string') {
  initAdbPath().catch(() => {});
}

/**
 * Execute `adb exec-out` command and return raw binary Buffer.
 * Used for downloading MMS attachments and other binary content.
 * @param {string} serial - Device serial number
 * @param {string[]} cmdArgs - Arguments after 'exec-out' (e.g., ['content', 'read', '--uri', 'content://mms/part/1'])
 * @param {Object} options
 * @param {number} options.timeout - Timeout in seconds (default: 30)
 * @returns {Promise<{success: boolean, data: Buffer|null}>}
 */
async function runAdbExecOut(serial, cmdArgs, options = {}) {
  const { timeout = 30 } = options;

  return new Promise((resolve) => {
    const args = [];
    if (serial) {
      args.push('-s', serial);
    }
    args.push('exec-out', ...cmdArgs);

    const child = spawn(getAdbPathSync(), args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks = [];
    let stderr = '';
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout * 1000);

    child.stdout.on('data', (chunk) => {
      chunks.push(chunk);
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timeoutId);
      if (timedOut) {
        resolve({ success: false, data: null });
      } else if (code !== 0) {
        console.error(`[ADB exec-out] Exit code ${code}: ${stderr}`);
        resolve({ success: false, data: null });
      } else {
        const data = Buffer.concat(chunks);
        resolve({ success: true, data });
      }
    });

    child.on('error', (error) => {
      clearTimeout(timeoutId);
      console.error(`[ADB exec-out] Error: ${error.message}`);
      resolve({ success: false, data: null });
    });
  });
}

/**
 * Execute ADB command
 * @param {string[]} cmdArgs - Command arguments (e.g., ['devices', '-l'])
 * @param {Object} options - Options
 * @param {string} options.serial - Device serial number
 * @param {number} options.timeout - Timeout in seconds (default: 3)
 * @param {string} options.input - Input string for the command
 * @returns {Promise<{success: boolean, output: string}>}
 */
async function runAdbCommand(cmdArgs, options = {}) {
  const { serial, timeout = 3, input } = options;
  
  return new Promise((resolve) => {
    const child = spawn(getAdbPathSync(), serial ? ['-s', serial, ...cmdArgs] : cmdArgs, {
      windowsHide: true,
      encoding: 'utf8',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout * 1000);

    child.stdout.on('data', (data) => {
      stdout += data;
    });

    child.stderr.on('data', (data) => {
      stderr += data;
    });

    child.on('close', (code) => {
      clearTimeout(timeoutId);
      if (timedOut) {
        resolve({ success: false, output: 'Command timeout' });
      } else {
        resolve({ success: code === 0, output: stdout || stderr });
      }
    });

    child.on('error', (error) => {
      clearTimeout(timeoutId);
      console.error(`[ADB] Error: ${error.message}`);
      resolve({ success: false, output: error.message });
    });

    if (input) {
      child.stdin.write(input);
      child.stdin.end();
    }
  });
}

/**
 * serial 是否无线 transport 形态（纯函数、零 IO）。方案 A（探活超时预算）与
 * 方案 D（deviceMonitor 连续失败判死阈值，2026-10-19 无线稳定性评审）共用的
 * **形态判定单一出处**：
 *  - mDNS 服务名按「含子串」认定（不锚定全名）：兼容 DNS 根点 FQDN 形态
 *    `adb-…_adb-tls-connect._tcp.`（T11-A 实测形态，normalizeTransportSerial 的同族形状）；
 *  - 严格「四段纯数字 IP + 端口」形态；主机名:端口/裸 IP 一律按 USB 档；
 *  - 其余（USB 序列号 / 空 / 非字符串）⇒ false。
 *
 * 与 `callAudio/scrcpyRunner.ts` 的 `isWirelessSerial`（方案 C）同规则——跨 JS/TS
 * 语言层有意不互相 import，一致性由 test/callAudioStopWindow.test.ts 对齐表钉住，
 * **改一处必同步另一处**。
 *
 * @param {string} serial - transport serial（USB 序列号 / ip:port / mDNS 名）
 * @returns {boolean}
 */
function isWirelessSerial(serial) {
  const s = typeof serial === 'string' ? serial : '';
  if (s.includes('._adb-tls-connect._tcp')) return true;
  return /^\d+\.\d+\.\d+\.\d+:\d+$/.test(s);
}

/**
 * 方案 A（2026-10-19 无线稳定性评审）：探活超时预算的**单一出处**（纯函数、零 IO）。
 *
 * 旧固定 1s 预算对 USB（本地总线，RTT≈0）成立，但 WiFi 设备在弱信号/信道拥塞下
 * RTT P95 可达 1500–2000ms，`echo ping` 合法地回不来 ⇒ 误判「Device unresponsive」
 * （deviceMonitor 轮询与 TransportRegistry 判死共用同一口径，会一起误伤）。
 * 按 serial 形态差异化：无线（IP:port、mDNS 服务名）放宽到 3000ms，
 * USB 维持 1000ms（向后兼容，行为零变更）。形态判定消费 isWirelessSerial
 * 谓词（方案 D 的 maxFailures 走同一谓词，预算档与阈值档必然同源）。
 *
 * @param {string} serial - transport serial（USB 序列号 / ip:port / mDNS 名）
 * @returns {number} 探活超时预算（**毫秒**；runAdbCommand 的 timeout 单位是秒，调用方换算）
 */
function getHealthCheckTimeoutMs(serial) {
  return isWirelessSerial(serial) ? 3000 : 1000;
}

/**
 * T6：transport 探活唯一口径（echo ping，超时预算差异化——方案 A）。
 *
 * deviceMonitor.healthCheck（实时轮询的错误判定）与 TransportRegistry 的
 * health 依赖（选路判死）共用同一实现，保证两侧对「这条 transport 到底响不响」
 * 的判定完全一致：同命令、同超时口径（getHealthCheckTimeoutMs 单一出处：
 * 无线 IP:port/mDNS 3s，USB 1s）、任何失败/超时/异常一律 resolve false，
 * **绝不 reject**（轮询与判死都不允许被探活炸断）。
 *
 * @param {string} serial - transport serial（USB 序列号 / ip:port / mDNS 名均可）
 * @returns {Promise<boolean>} 设备是否响应
 */
async function pingAdbDevice(serial) {
  if (!serial) return false;
  try {
    const { success } = await runAdbCommand(['shell', 'echo', 'ping'], {
      serial,
      // runAdbCommand 的 timeout 单位是秒（内部 ×1000），预算源是毫秒 ⇒ 此处换算。
      // 若照抄评审草案 `timeout: getHealthCheckTimeoutMs(serial)` 会变成 1000 秒/3000 秒。
      timeout: getHealthCheckTimeoutMs(serial) / 1000,
    });
    return success;
  } catch {
    return false;
  }
}

/**
 * Get list of connected ADB devices
 * @returns {Promise<Object>} - Object mapping serial to state
 */
async function getAdbDevices() {
  const devices = {};
  // T1：2s → 5s，对齐发现层预算（adbDiscovery DISCOVERY_TIMEOUT_SEC=5）：
  // adb server 冷启动（首个 client 隐式拉起 daemon）常 >2s，超时即空表，
  // 旧裸表静默变空 → 同步历史按钮不可见。
  const { success, output } = await runAdbCommand(['devices'], { timeout: 5 });
  
  if (success) {
    const lines = output.trim().split('\n');
    for (const line of lines.slice(1)) {
      const parts = line.split('\t');
      if (parts.length === 2) {
        const serial = parts[0].trim();
        const state = parts[1].trim();
        devices[serial] = state;
      }
    }
  }
  
  return devices;
}

/**
 * Pair with WiFi ADB device
 * @param {string} ip - Device IP address
 * @param {number} pairPort - Pairing port
 * @param {string} pairingCode - Pairing code
 * @returns {Promise<{success: boolean, output: string}>}
 */
async function pairDevice(ip, pairPort, pairingCode) {
  const target = `${ip}:${pairPort}`;
  return await runAdbCommand(['pair', target, pairingCode], { timeout: 15 });
}

/**
 * Connect to WiFi ADB device
 * @param {string} target - Target in format "ip:port"
 * @returns {Promise<{success: boolean, output: string}>}
 */
async function connectDevice(target) {
  return await runAdbCommand(['connect', target], { timeout: 10 });
}

/**
 * Disconnect from WiFi ADB device
 * @param {string} target - Target in format "ip:port"
 * @returns {Promise<{success: boolean, output: string}>}
 */
async function disconnectDevice(target) {
  return await runAdbCommand(['disconnect', target], { timeout: 5 });
}

/* ---------------------------------------------------------------------------
 * 2026-12-01 法院签收回执 v2（A1）：设备本机号码自动读取（双卡）。
 *
 * 取证（SM-G9880 / Android 13）：`dumpsys isub` 的 ActiveSubInfoList 给出
 * {id(subId), simSlotIndex}；`service call iphonesubinfo 16 i32 <subId> s16
 * com.android.shell` 返回 UTF-16 Parcel 串（实测 +8615580082668）。旧 code 1 在
 * Android 13 返回空 Parcel，故按「16 → 1 → settings line1_number」降级。
 *
 * 红线：全失败返回 []，绝不回退 serial（serial 末 4 位不是号码）；日志只记来源
 * 与 subId，绝不打完整号码（任务书 §3.2）。runAdb 可注入，单测零真实设备。
 * ------------------------------------------------------------------------- */

/** 读单个 subId 的号码（iphonesubinfo 16；失败/乱码 → null） */
async function readIphonesubinfo16Number(serial, subId, runAdb) {
  const { success, output } = await runAdb(
    ['shell', 'service', 'call', 'iphonesubinfo', '16', 'i32', String(subId), 's16', 'com.android.shell'],
    { serial, timeout: 5 },
  );
  if (!success) return null;
  const decoded = decodeIphonesubinfoParcel(output);
  const [phone] = collectOwnPhoneNumbers([decoded], 1);
  return phone ?? null;
}

/** 旧版降级链：code 1（Android 4-9）→ settings secure line1_number；无效 → null */
async function readLegacyPhoneNumber(serial, runAdb) {
  const code1 = await runAdb(['shell', 'service', 'call', 'iphonesubinfo', '1'], {
    serial,
    timeout: 5,
  });
  if (code1.success) {
    const decoded = decodeIphonesubinfoParcel(code1.output);
    const [phone] = collectOwnPhoneNumbers([decoded], 1);
    if (phone) return phone;
  }

  const line1 = await runAdb(['shell', 'settings', 'get', 'secure', 'line1_number'], {
    serial,
    timeout: 5,
  });
  if (line1.success) {
    const raw = String(line1.output ?? '').trim();
    if (raw && raw !== 'null') {
      const [phone] = collectOwnPhoneNumbers([raw], 1);
      if (phone) return phone;
    }
  }
  return null;
}

/**
 * 读取设备当前 SIM 的号码（A1，只读；按 subId 逐卡）。
 * @param {string} serial - adb transport serial
 * @param {Function} [runAdb] 可注入执行器（单测用；缺省 = runAdbCommand）
 * @returns {Promise<Array<{subId:number, slotIndex:number, number:string}>>}
 *   全失败/无 ActiveSubInfoList → []（绝不回退 serial）；同号去重留首条。
 */
async function getDevicePhoneNumbers(serial, runAdb = runAdbCommand) {
  const target = typeof serial === 'string' ? serial.trim() : '';
  if (!target) return [];

  let subscriptions = [];
  try {
    const dumpsys = await runAdb(['shell', 'dumpsys', 'isub'], { serial: target, timeout: 8 });
    if (dumpsys.success) subscriptions = parseIsubSubscriptions(dumpsys.output);
  } catch {
    subscriptions = [];
  }
  if (subscriptions.length === 0) return [];

  const out = [];
  const seen = new Set();
  for (const sub of subscriptions) {
    let number = null;
    try {
      number = await readIphonesubinfo16Number(target, sub.subId, runAdb);
    } catch {
      number = null;
    }
    if (!number) {
      try {
        number = await readLegacyPhoneNumber(target, runAdb);
      } catch {
        number = null;
      }
    }
    if (!number || seen.has(number)) continue;
    seen.add(number);
    out.push({ subId: sub.subId, slotIndex: sub.slotIndex, number });
    console.log(`[${target}] Got phone number from iphonesubinfo (subId=${sub.subId})`);
  }
  return out;
}

/**
 * Get device phone number（旧单号调用方兼容；2026-12-01 A1 增 code 16 通路）。
 *
 * 顺序：telephony.registry → iphonesubinfo 16（首个合法号）→ code 1 →
 * settings line1_number → **serial 回退**（旧语义原样保留，调用方仍须校验）。
 * @param {string} serial - Device serial number
 * @param {Function} [runAdb] 可注入执行器（单测用）
 * @returns {Promise<string>} - Phone number or serial as fallback
 */
async function getDevicePhoneNumber(serial, runAdb = runAdbCommand) {
  // Method 1: Try using dumpsys to get phone number from telephony registry
  const { success, output } = await runAdb(
    ['shell', 'dumpsys', 'telephony.registry'],
    { serial, timeout: 5 }
  );
  
  if (success) {
    for (const line of output.split('\n')) {
      if (line.includes('mPhoneNumber=') || line.includes('PhoneNumber=')) {
        const match = line.match(/[=]([0-9\+\s\-]{10,20})/);
        if (match) {
          const phoneNum = match[1].trim().replace(/ /g, '').replace(/-/g, '');
          if (phoneNum && phoneNum.length >= 10) {
            // 2026-12-01 法院签收回执卡：日志不得出现完整号码（任务书 §3.7），只记来源。
            console.log(`[${serial}] Got phone number from telephony.registry`);
            return phoneNum;
          }
        }
      }
    }
  }
  
  // Method 2（A1）：现代 per-SIM 通路（Android 10+）。取首个合法号；全失败继续旧链。
  try {
    const numbers = await getDevicePhoneNumbers(serial, runAdb);
    if (numbers.length > 0) {
      console.log(`[${serial}] Got phone number from iphonesubinfo16`);
      return numbers[0].number;
    }
  } catch {
    /* 自动读取失败 → 旧链继续 */
  }

  // Method 3: Try service call iphonesubinfo (Android 4-9)
  const result2 = await runAdb(
    ['shell', 'service', 'call', 'iphonesubinfo', '1'],
    { serial, timeout: 5 }
  );
  
  if (result2.success) {
    const match = result2.output.match(/'([0-9\+]+)'/);
    if (match) {
      const phoneNum = match[1];
      if (phoneNum.length >= 10) {
        console.log(`[${serial}] Got phone number from iphonesubinfo`);
        return phoneNum;
      }
    }
    
    // Alternative parsing
    const nums = result2.output.match(/[0-9\+]{10,15}/g);
    if (nums && nums.length > 0) {
      console.log(`[${serial}] Got phone number from iphonesubinfo (alt)`);
      return nums[0];
    }
  }
  
  // Method 4: Try settings get for line1 number
  const result3 = await runAdb(
    ['shell', 'settings', 'get', 'secure', 'line1_number'],
    { serial, timeout: 5 }
  );
  
  if (result3.success && result3.output.trim() && result3.output.trim() !== 'null') {
    const phoneNum = result3.output.trim();
    if (phoneNum.length >= 10) {
      console.log(`[${serial}] Got phone number from settings`);
      return phoneNum;
    }
  }
  
  console.log(`[${serial}] Could not retrieve phone number, using serial: ${serial}`);
  return serial;
}

export {
  runAdbCommand,
  runAdbExecOut,
  pingAdbDevice,
  getHealthCheckTimeoutMs,
  isWirelessSerial,
  getAdbDevices,
  pairDevice,
  connectDevice,
  disconnectDevice,
  getDevicePhoneNumber,
  getDevicePhoneNumbers,
};
