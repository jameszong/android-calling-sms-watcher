# Package Skill

打包 Android Phone Monitor Electron 应用为绿色版（免安装）。

## 前置条件

- Visual Studio 2022 Build Tools（含 C++ 工作负载）已安装
- 系统中已安装 Python 3（用于 node-gyp）
- Electron + Vite 项目依赖已通过 `npm install` 安装

## 打包流程

### 1. 清理残留进程

打包前必须关闭所有正在运行的 `Android Phone Monitor` 和 Electron 进程，否则 `out` 目录会被锁定导致 EBUSY 错误：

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

### 快捷方式

直接运行 `.\package.ps1` 完成上述全部步骤。

## 打包流程详解

### prePackage Hook

1. 读取 `node_modules/electron/package.json` 获取 Electron 版本
2. 使用 `@electron/node-gyp` 从源码编译 `better-sqlite3`：
   ```
   node node_modules/@electron/node-gyp/bin/node-gyp.js rebuild \
     --target=<electron-version> \
     --arch=x64 \
     --dist-url=https://electronjs.org/headers \
     --msvs_version=2022
   ```
   - 必须使用 `@electron/node-gyp`（不是系统 node-gyp），它知道如何下载 Electron 的 Node.js 头文件
   - 编译目标：Electron 的 Node.js ABI（如 NODE_MODULE_VERSION 146）
   - **不能用 `@electron/rebuild`**，它在没有预编译二进制时会静默回退到系统 Node.js ABI

### postPackage Hook

1. **去重**：收集唯一的输出目录路径（避免同一目录被处理两次）
2. **npm install --omit=dev**：安装生产依赖（better-sqlite3 会安装预编译版，ABI 不对）
3. **覆盖 better-sqlite3**：用 prePackage 中编译的 Electron 版本覆盖 npm 安装的版本
4. **复制 Vite 构建输出**：`dist/` → `resources/app/renderer/main_window/`

## 常见问题

### EBUSY: resource busy or locked
→ 有残留的 Android Phone Monitor 或 Electron 进程，先执行步骤 1 清理。

### NODE_MODULE_VERSION mismatch (137 vs 146)
→ better-sqlite3 编译版本不匹配。确保：
1. VS 2022 Build Tools 已安装
2. prePackage hook 使用了 `@electron/node-gyp` 而非 `@electron/rebuild`
3. 打包前项目 `node_modules/better-sqlite3` 中的二进制是针对 Electron 编译的

### prebuild-install warning / npm install warning
→ 正常，忽略。npm 使用 `.gitignore` 作为 `.npmignore` 的回退，不影响功能。

### npx node-gyp fails
→ 确保 `npx` 可访问 `@electron/node-gyp`。如果不行，直接用绝对路径：
```
node node_modules/@electron/node-gyp/bin/node-gyp.js rebuild ...
```

## 输出

绿色版（免安装）输出到：
```
out\Android Phone Monitor-win32-x64\
```

直接双击 `Android Phone Monitor.exe` 运行，整个文件夹可复制到任意位置使用。
