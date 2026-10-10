import { spawn, exec, execFile } from 'child_process';
import { promisify } from 'util';
import { getAdbPathSync, initAdbPath } from './adbPath';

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
 * T6：transport 探活唯一口径（echo ping，1s 预算）。
 *
 * deviceMonitor.healthCheck（实时轮询的错误判定）与 TransportRegistry 的
 * health 依赖（选路判死）共用同一实现，保证两侧对「这条 transport 到底响不响」
 * 的判定完全一致：同命令、同超时、任何失败/超时/异常一律 resolve false，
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
      timeout: 1,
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

/**
 * Get device phone number
 * @param {string} serial - Device serial number
 * @returns {Promise<string>} - Phone number or serial as fallback
 */
async function getDevicePhoneNumber(serial) {
  // Method 1: Try using dumpsys to get phone number from telephony registry
  const { success, output } = await runAdbCommand(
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
            console.log(`[${serial}] Got phone number from telephony.registry: ${phoneNum}`);
            return phoneNum;
          }
        }
      }
    }
  }
  
  // Method 2: Try service call iphonesubinfo (Android 4-9)
  const result2 = await runAdbCommand(
    ['shell', 'service call iphonesubinfo 1'],
    { serial, timeout: 5 }
  );
  
  if (result2.success) {
    const match = result2.output.match(/'([0-9\+]+)'/);
    if (match) {
      const phoneNum = match[1];
      if (phoneNum.length >= 10) {
        console.log(`[${serial}] Got phone number from iphonesubinfo: ${phoneNum}`);
        return phoneNum;
      }
    }
    
    // Alternative parsing
    const nums = result2.output.match(/[0-9\+]{10,15}/g);
    if (nums && nums.length > 0) {
      console.log(`[${serial}] Got phone number from iphonesubinfo (alt): ${nums[0]}`);
      return nums[0];
    }
  }
  
  // Method 3: Try settings get for line1 number
  const result3 = await runAdbCommand(
    ['shell', 'settings get secure line1_number'],
    { serial, timeout: 5 }
  );
  
  if (result3.success && result3.output.trim() && result3.output.trim() !== 'null') {
    const phoneNum = result3.output.trim();
    if (phoneNum.length >= 10) {
      console.log(`[${serial}] Got phone number from settings: ${phoneNum}`);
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
  getAdbDevices,
  pairDevice,
  connectDevice,
  disconnectDevice,
  getDevicePhoneNumber,
};
