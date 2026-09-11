import { defineConfig } from 'vite';

// https://vitejs.dev/config
export default defineConfig({
  build: {
    rollupOptions: {
      // better-sqlite3-multiple-ciphers: NAPI 原生模块，运行时从 node_modules 加载。
      // mupdf: 运行时通过 import.meta.url + fs.readFileSync 加载同目录的
      //   dist/mupdf-wasm.wasm（约 10MB），打进 bundle 会让 wasm 相对路径解析失效，
      //   因此外部化并由 forge postPackage 原样复制（见 forge.config.js）。
      // docx / pdf-lib: 纯 JS，直接打包，无需外部化。
      external: ['better-sqlite3-multiple-ciphers', 'mupdf'],
    },
  },
});
