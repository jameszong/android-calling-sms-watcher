import { defineConfig } from 'vite';

// https://vitejs.dev/config
export default defineConfig({
  build: {
    rollupOptions: {
      // better-sqlite3-multiple-ciphers / @napi-rs/canvas: NAPI 原生模块，运行时从 node_modules 加载。
      // pdfjs-dist: 运行时动态加载 worker (.mjs)，打进 bundle 会让 worker 路径解析失效，
      //   因此外部化并由 forge postPackage 原样复制（见 forge.config.js）。
      //   D13-1（2026-10-21）：替换 mupdf (AGPL) 为 pdfjs-dist (Apache-2.0)。
      // docx / pdf-lib: 纯 JS，直接打包，无需外部化。
      // P1-P1（2026-11-23）：EC20 原生栈。serialport/decibri 在模块顶层或惰性 import 时都必须在
      //   运行时从 node_modules 加载（serialport 的 NAPI prebuild 在普通依赖 @serialport/bindings-cpp，
      //   decibri 的 .node 在 optional 平台包），打进 bundle 会丢失加载路径。
      //   复制闭包由 forge.config.js 从 package.json metadata 推导（build/packageGuards.ts），
      //   本数组是模块本体的**唯一出处**，不得在 forge.config.js 手抄第二份。
      external: ['better-sqlite3-multiple-ciphers', '@napi-rs/canvas', 'pdfjs-dist', 'serialport', 'decibri'],
    },
  },
});
