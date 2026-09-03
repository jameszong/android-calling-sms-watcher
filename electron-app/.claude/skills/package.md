# Package Skill

打包 Android Phone Monitor Electron 应用为绿色版（免安装）。

## 2026-07 更新：sqlite 不再需要编译

依赖已从 `better-sqlite3` 换成 `better-sqlite3-multiple-ciphers@13`
（支持 SQLCipher，用于解密 iPhone 备份数据库）。该包自带 **NAPI（Node-API）
预编译二进制** `prebuilds/win32-x64.node`；Node-API 跨 Node/Electron ABI 稳定，
同一二进制在系统 Node 和 Electron 42（modules=146, napi=10）下都能直接加载（已实测）。

因此：
- prePackage 只**校验** `prebuilds/<platform>-<arch>.node` 存在（缺失时报错并给出
  手动编译命令），**不再执行 node-gyp rebuild**
- 历史上 NODE_MODULE_VERSION 137 vs 146 的坑（@electron/rebuild 静默回退系统
  Node ABI）从此不再触发
- 仅当目标平台没有预编译二进制时才需回退编译：gyp target 名是 `better_sqlite3`
  （产物 `build/Release/better_sqlite3.node`），且 `lib/binding.js` 优先加载
  `prebuilds/`，回退编译时要删掉 prebuilds 目录

## 前置条件

- Electron + Vite 项目依赖已通过 `npm install` 安装
- 仅在预编译缺失、回退编译时需要：VS 2022 Build Tools（C++ 工作负载）+ Python 3

## 打包流程

### 1. 清理残留进程

打包前必须关闭所有正在运行的 `Android Phone Monitor` 和 Electron 进程，
否则 `out` 目录会被锁定导致 EBUSY 错误：

```powershell
Get-Process | Where-Object { $_.ProcessName -like "*Android*" } | Stop-Process -Force
Start-Sleep -Seconds 2
```

### 2. 清理旧的输出目录

```powershell
Remove-Item -Recurse -Force "out\Android Phone Monitor-win32-x64" -ErrorAction SilentlyContinue
```

### 3. 运行打包命令

```powershell
npm run package
```

等价于 `electron-forge package`。
