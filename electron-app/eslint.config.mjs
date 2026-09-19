import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import eslintPluginVue from 'eslint-plugin-vue';
import vueEslintParser from 'vue-eslint-parser';
// T12 命名与出处守卫：本地插件（LEGACY_WHITELIST / MEMORY_QUERY_GRANDFATHER 由卡时点 grep/AST 扫描生成）
import ipcGuards from './eslint-rules/ipcGuards.mjs';

/**
 * ESLint 扁平配置。
 *
 * 为什么必须存在（不是装饰性的）：
 * src/*.js（main.js、database.js、deviceMonitor.js…）不在 tsconfig 的 include 里，
 * `npx tsc --noEmit` 完全不覆盖它们。上线前靠它拦两类真实事故：
 *  1. `archive:build` 的进度回调引用了不存在的 `_event`（handler 首参其实叫 `_e`），
 *     异常又被 try/catch 静默吞掉 → 进度事件恒不发出；
 *  2. `deviceMonitor.js:577` 调用 `setSetting()` 但从未 import → 每次首次历史同步
 *     完成时抛 ReferenceError，"已同步"标记写不进库，设备每次重连都重跑全量同步。
 * 两者都属 no-undef 能静态发现、但运行时表现为"默默不工作"的缺陷。
 */
export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'out/**',
      '.vite/**',
      'court_downloads/**',
      // iOS 备份解析模块沿用上游结构，暂不纳入 lint 门禁
      'src/ios/**',
    ],
  },
  js.configs.recommended,
  {
    // 全局环境：所有被 lint 的文件都跑在 Node（构建脚本、Vitest、Electron 主进程）。
    // 之前只在 src/** 作用域里声明 globals，导致根目录 CJS 脚本与 test/** 大量误报 no-undef。
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.es2022,
      },
    },
    rules: {
      // 路径/文件名消毒必须匹配控制字符，adb 参数处理需要额外转义——均属有意写法，
      // 且适用于所有文件（含 .ts 与根目录脚本），因此放在全局块。
      // 中文 UI 文案里的全角空格（U+3000）是有意的视觉分隔符，不是打印错误；
      // 但仍要求写在文案/字符串/注释里，代码结构中出现仍报错。
      'no-irregular-whitespace': ['error', { skipTemplates: true, skipStrings: true, skipComments: true, skipRegExps: true }],
      'no-control-regex': 'off',
      'no-useless-escape': 'off',
      'no-useless-assignment': 'off',
      // 允许 `catch (e) {}` 形式的吞异常（仅警告）
      'no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-empty': ['warn', { allowEmptyCatch: true }],
    },
  },
  {
    // 以 CommonJS 编写的构建配置文件（forge 配置是 .js + require）
    files: ['forge.config.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
  },
  {
    files: ['src/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        // Electron preload 注入到渲染进程的宿主对象
        window: 'readonly',
        document: 'readonly',
        // Electron Forge 的 vite 插件在构建期注入的常量
        MAIN_WINDOW_VITE_DEV_SERVER_URL: 'readonly',
        MAIN_WINDOW_VITE_NAME: 'readonly',
      },
    },
    rules: {
      // 关键门禁：.js 不被 tsc 覆盖，no-undef 必须为 error
      'no-undef': 'error',
    },
  },
  {
    // T12 防增量守卫：IPC 通道命名（必须 domain:action）+ handler 体内禁内存查询形态。
    // 只作用于 src/main.js（handler 注册集中地；James 裁决暂不全局铺开，防误报风暴）。
    // 存量豁免走 eslint-rules/ipcGuards.mjs 内两张 grep/AST 生成的白名单，
    // 漂移由 test/ipcGuards.test.ts 拦截。
    files: ['src/main.js'],
    plugins: { local: ipcGuards },
    rules: {
      'local/legacy-ipc-channel': 'error',
      'local/no-handler-memory-query': 'error',
    },
  },
  {
    // Vue SFC 纳入 lint 门禁：此前 .vue 完全不受静态检查，
    // 渲染层里拼错的 electronAPI 方法名、未定义标识符只能在运行时暴露。
    files: ['src/**/*.vue'],
    languageOptions: {
      parser: vueEslintParser,
      // lang=ts 的 <script setup> 必须把子解析器交给 TS，否则 Parsing error
      parserOptions: { ecmaVersion: 2023, sourceType: 'module', extraFileExtensions: ['.vue'], parser: tseslint.parser },
      globals: {
        ...globals.browser,
        ...globals.node,
        window: 'readonly',
        // ①b 第五红线：.vue 不得 import ../db/*，M2 形状由 src/types.d.ts declare global
        // 提供（唯一出处）。基础 no-undef 不做类型解析，看不见 .d.ts 全局别名，
        // 故在此登记为只读全局——名字必须与 types.d.ts 的别名清单同步。
        CaseListRowV2: 'readonly',
        CaseNumberBrief: 'readonly',
        CaseWorkspaceDetail: 'readonly',
        CaseCommsResult: 'readonly',
        TimelineEventV2: 'readonly',
        CaseNumberParts: 'readonly',
        PartyMembershipRow: 'readonly',
        PartyLibraryRow: 'readonly',
        CourtRow: 'readonly',
        // ②b：M4 待办中心形状别名（types.d.ts declare global 增补后，按上方同步义务登记）
        TodoRow: 'readonly',
        SuggestionRow: 'readonly',
        // ③b：文书库行形状别名（唯一事实源 db/documentService.ts，经 types.d.ts 转发进全局）
        DecoratedDocRow: 'readonly',
        // ④b：通信组行形状别名（唯一事实源 db/types.ts，经 types.d.ts 转发进全局；
        // MmsPage 等按本文件上方「与 types.d.ts 别名清单同步」义务登记）
        CommCallRow: 'readonly',
        CommSmsRow: 'readonly',
        CommMmsRow: 'readonly',
        MmsAttachmentRow: 'readonly',
        CommQueryInput: 'readonly',
        CommQueryResult: 'readonly',
        NumberIdentityRow: 'readonly',
        NumberIdentityBinding: 'readonly',
        // ⑤b：转发规则行形状别名（types.d.ts:784-785，唯一事实源 ruleService.ts；
        // 按本文件「与 types.d.ts 别名清单同步」义务登记）
        ForwardRuleView: 'readonly',
        ForwardRuleInput: 'readonly',
      },
    },
    plugins: { vue: eslintPluginVue },
    rules: {
      'no-undef': 'error',
      'vue/no-mutating-props': 'error',
      'vue/valid-v-model': 'error',
      'vue/no-unused-components': 'warn',
      'vue/no-use-v-if-with-v-for': 'warn',
      // 项目未启用 Prettier：排版类规则不作为门禁
      'vue/multi-word-component-names': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/singleline-html-element-content-newline': 'off',
      'vue/html-self-closing': 'off',
      'vue/html-indent': 'off',
      'vue/attributes-order': 'off',
    },
  },
  {
    // 历史遗留 App.vue（约 3.5k 行、JS SFC）先以 warn 暴露，拆分后再收紧；
    // 新组件（src/components/**）走严格门禁。
    files: ['src/App.vue'],
    rules: {
      'no-undef': 'warn',
      'vue/no-mutating-props': 'warn',
      // App.vue 的模板文案里用全角空格（U+3000）作中文视觉分隔，属有意排版；
      // 核心规则的 skipTemplates 对 vue-eslint-parser 的 template 节点不生效，故在此文件关闭。
      'no-irregular-whitespace': 'off',
    },
  },
  {
    // TS 解析器必须覆盖 **/*.ts（包含 test/**），否则测试里的类型注解会报 Parsing error
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.browser,
        window: 'readonly',
        MAIN_WINDOW_VITE_DEV_SERVER_URL: 'readonly',
        MAIN_WINDOW_VITE_NAME: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // 测试文件使用 Vitest 注入的全局 API（vitest.config 里 globals: true）
    files: ['test/**/*.js', 'test/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
        describe: 'readonly',
        it: 'readonly',
        expect: 'readonly',
        test: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        vi: 'readonly',
      },
    },
    rules: {
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
