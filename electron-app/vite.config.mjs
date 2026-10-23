import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import AutoImport from 'unplugin-auto-import/vite';
import Components from 'unplugin-vue-components/vite';
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers';

// https://vitejs.dev/config
export default defineConfig({
  plugins: [
    vue(),
    // Element Plus 按需引入（任务 A）：模板里的 el-* 组件与 v-loading 等指令
    // 由 resolver 逐组件 import，样式（含 base.css 变量）随之按需注入，
    // 不再整包引入 element-plus/dist/index.css。
    AutoImport({
      resolvers: [ElementPlusResolver()],
      // 仓库不跟踪生成产物：项目内命令式 API（ElMessage/ElMessageBox）目前均为
      // 显式 import，auto-import 仅作后续新增代码的兜底，故不落 auto-imports.d.ts。
      dts: false,
    }),
    Components({
      resolvers: [ElementPlusResolver()],
      dts: false,
    }),
  ],
  build: {
    outDir: 'dist',
  },
});
