import { createApp } from 'vue'
import { createPinia } from 'pinia'
// Element Plus 按需引入（性能任务 A）：
//  - 模板里的 el-* 组件与 v-loading 等指令由 vite 插件 unplugin-vue-components 的
//    ElementPlusResolver 逐个 import（样式随之注入），不再 app.use(ElementPlus) +
//    整包 'element-plus/dist/index.css'。
//  - 这里只补「命令式 API」与「全局配置」两件事，二者都不经过模板 resolver：
//    1) ElMessage / ElMessageBox 由各组件显式 import；app.use() 它们＝复刻原
//       ElementPlus 安装时对这两者的动作（withInstallFunction 只做两件事：
//       fn._context = app._context、挂 globalProperties），使 MessageBox(options)
//       拿到的 vnode.appContext 仍是本 app，locale 注入链与改造前完全一致。
//    2) locale 仍来自 settings 之外的固定 zhCn（改造前即如此），
//       provideGlobalConfig({ locale }, app, true) == makeInstaller 的等价调用。
//  - 样式：命令式 API 的样式不经过 resolver，必须显式引入；base.css 提供
//    各 scoped 样式里用到的 var(--el-*) 变量（二者都会传递引入依赖样式）。
import { ElMessage } from 'element-plus/es/components/message/index.mjs'
import { ElMessageBox } from 'element-plus/es/components/message-box/index.mjs'
import { provideGlobalConfig } from 'element-plus/es/components/config-provider/index.mjs'
import zhCn from 'element-plus/es/locale/lang/zh-cn.mjs'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/theme-chalk/base.css'
import './index.css'
import App from './App.vue'
import Ec20Window from './components/Ec20Window.vue'
import { isEc20WindowRoute } from './rendererUtil/ec20Float'

// EC20 浮层化改版（2026-11-25）：?ec20Window=1 → 独立 EC20 窗根（无侧栏/菜单/11 页，
// 非第二个主 App）；其余一律主 App。判定唯一出处 rendererUtil/ec20Float。
const app = createApp(isEc20WindowRoute(location.search) ? Ec20Window : App)
const pinia = createPinia()

app.use(pinia)
app.use(ElMessage)
app.use(ElMessageBox)
provideGlobalConfig({ locale: zhCn }, app, true)

app.mount('#app')

// 启动首屏指示器收尾（index.html 内联 spinner）：挂载后先让出一帧，确保应用首帧已绘制，
// 再渐隐（纯同步 remove 会在同一帧卸载占位，浏览器可能还没画过任何一帧 → 观感上仍是白屏）。
// 时长与 index.html 的 transition 0.3s 对齐；重复调用安全（元素不存在即跳过）。
const loadingEl = document.getElementById('loading')
if (loadingEl) {
  requestAnimationFrame(() => {
    // 渐隐期间不再拦截鼠标（占位层是 inset:0 全屏），否则首 300ms 内的点击会落空
    loadingEl.style.pointerEvents = 'none'
    loadingEl.style.opacity = '0'
    setTimeout(() => loadingEl.remove(), 300)
  })
}
