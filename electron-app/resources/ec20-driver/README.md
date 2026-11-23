# EC20 USB 驱动（用户自备，本目录不含驱动二进制）

本目录只是**说明占位**。仓库与绿色版中**不包含**任何 Quectel 驱动文件
（无 `.inf` / `.sys` / `.cat` / `.exe`、无安装脚本、无驱动压缩包）。

## 为什么没有随包

- Quectel 的 Windows USB 驱动由模块厂商单独分发，**再分发授权（license / redistribution terms）
  尚未取得书面许可**；是否允许随本工具绿色版一起分发，需要用户/项目负责人裁决。
- 驱动与模块固件版本、Windows 版本强相关，随包一份旧驱动反而可能覆盖用户已装的新版。
- 应用不自动安装驱动、不写注册表、不调用任何驱动安装器；驱动安装始终由用户手动完成。

## 用户需要做什么

1. 从 Quectel 官方渠道或模块供应商获取与 EC20 固件匹配的 Windows USB 驱动包
   （通常名为 `Quectel_LTE&5G_Windows_USB_Driver` 一类）。
2. 手动安装后，在「设备管理器」确认出现 EC20 的 USB AT Port（VID `2C7C` / PID `0125`，
   MI_02 为 AT 口）以及音频端点。
3. 启动本工具，EC20 面板会自行发现串口；发现失败时请先确认驱动与端口，不要反复重插。

## 许可证与再分发（待用户裁决）

- 在取得明确的再分发许可并随附许可证文本之前：
  - 不得把 Quectel 的 `.inf` / `.sys` / `.cat` / 安装器复制进本目录或 `resources/`；
  - `forge.config.js` 的 `extraResource` **不得**加入 `resources/ec20-driver` 或任何驱动路径。
- 裁决通过后，应把驱动资产与 `LICENSE`/`NOTICE` 放入本目录，并在 `extraResource` 增加对应条目、
  同步 `build/packageGuards.ts` 与 `THIRD-PARTY-NOTICES` 的检查。

## 当前打包状态

- 本目录仅用于记录用户须知，**尚未进入 `extraResource`**（资产不存在，禁止凭空随包）。
- 打包守卫测试钉住：`extraResource` 在驱动资产存在前不得包含 `ec20-driver`。