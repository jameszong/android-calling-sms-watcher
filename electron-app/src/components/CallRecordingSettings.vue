<template>
  <div class="crs">
    <div class="page-header">
      <h2>🎙️ 通话录音设置</h2>
    </div>

    <el-alert
      type="warning"
      show-icon
      :closable="false"
      class="crs-alert"
      title="这种方式录到的声音，对方听不到任何提示音"
      description="采集发生在系统特权层，不会触发电话应用的「正在录音」播报。因此告知义务与合规责任完全由使用者承担：请只录制你自己作为通话一方、且你已按当地法律要求履行告知的通话。"
    />

    <el-alert
      v-if="store.unavailable"
      type="error"
      show-icon
      :closable="false"
      class="crs-alert"
      :title="`采集能力不可用：${store.unavailable}`"
      description="确认 scrcpy 已放在下面的路径，或用「scrcpy 路径」手工指定。"
    />

    <!-- ================= 采集 ================= -->
    <el-card shadow="never" class="crs-card">
      <template #header><span class="crs-h">通话采集</span></template>
      <el-form label-width="150px" label-position="left">
        <!-- ⑩-0B：旧全局同义开关项已删——录音改为每设备一个开关，入口在首页
             「采集状态」设备行；旧全局键降为后端内部兜底，不再需要用户入口。 -->
        <el-form-item label="采集源">
          <el-select v-model="form.source" style="width: 250px">
            <el-option label="系统通话源 voice-call（本机实测：同一条流已分好左右声道）" value="voice-call" />
            <el-option label="仅对端下行（语义最明确，必获单声道）" value="voice-call-downlink" />
            <el-option label="仅本端上行" value="voice-call-uplink" />
            <el-option label="表演混音源 voice-performance（候选：可能含双方，未真机证实）" value="voice-performance" />
          </el-select>
          <span class="crs-tip">只影响蜂窝电话。微信/企业微信/钉钉等 VoIP 通话不在本功能范围内。</span>
        </el-form-item>

        <el-form-item label="我方声音">
          <el-radio-group v-model="form.uplinkMode">
            <el-radio-button value="off">不另采（默认）</el-radio-button>
            <el-radio-button value="mic-fallback">MIC 兜底：另存一份我方录音</el-radio-button>
          </el-radio-group>
          <div class="crs-sub">
            默认不开第二路的依据是**本机实测**：SM-G9880 / Android 13 的 HAL 已在**单条** voice-call 流里
            把双方分进左右声道（19:02 那通：L 基频 122Hz=我方、R 239Hz=对端 IVR，两声道相关系数 0）。
            旧实现无条件混单声道 + 共用一个峰值增益，把这个分离当场销毁、还把轻的一方压住——那就是“只有机器人声音”的真因，已改。
            <b>分轨与否由每通实测判定</b>，不靠推定。只有当你怀疑自己那台机器分不出来时才开 MIC 兜底：
            它会另起一路 MIC，封存成**独立文件**（`_我方MIC.wav`）。**绝不混进主档**：
            两路时间基准不同（MIC 连续产包、下行静音期不产包，实测 106.1s vs 51.9s，偏过 89.7s），
            拿墙钟差去补包序号轴得到的“同轴双轨”是假的，该路径已删除。
          </div>
        </el-form-item>

        <el-form-item label="录音目录">
          <el-input v-model="form.dir" placeholder="留空 = 使用默认目录" style="width: 460px" />
          <div class="crs-sub">当前生效：{{ store.state?.root || '（未就绪）' }} · 按 设备/日期 分子目录</div>
        </el-form-item>

        <el-form-item label="原始件保留天数">
          <el-input-number v-model="form.rawKeepDays" :min="0" :max="365" />
          <span class="crs-tip">
            原始件（scrcpy 直写件，典型 48kHz）到期自动清理；主档长期保留——
            主档形态由**每通实测**决定：声道里确属两个说话人才留 16kHz 立体声（L=我方/R=对方），
            否则降 16kHz 单声道。无论哪种，每条记录的「录音内容」徽标都按实测如实标注，
            不拿“双向”做默认承诺。
            <b>清理后原始件的 SHA-256 与体积仍永久留在库中</b>，可比对证据未被篡改。设 0 = 封存后立即只留主档。
          </span>
        </el-form-item>

        <el-form-item label="scrcpy 路径">
          <el-input v-model="form.scrcpyPath" placeholder="留空 = 自动在应用目录/resources/scrcpy 与 PATH 中查找" style="width: 460px" />
          <div class="crs-sub">
            随包目录里<b>不要放 adb.exe</b>：否则 scrcpy 会用自带的新版 adb 重启 adb server，把本应用与手机的连接抓断。
          </div>
        </el-form-item>

        <el-form-item label="冲突告警">
          <el-switch v-model="form.warnOnConflict" />
          <span class="crs-tip">检测到其它 scrcpy 会话时告警（Android 并发捕获策略可能把本路录音静音）。</span>
        </el-form-item>

        <el-form-item label="镜像占用提示">
          <el-switch v-model="form.pauseMirrorHint" />
          <span class="crs-tip">
            提醒“带音频的镜像窗口会和录音抢采集通路”。只有**你自己另外开的** scrcpy（带音频）会触发该告警；
            本工具录音页里的「投影模式」刻意不带音频，不在此列。
          </span>
        </el-form-item>
      </el-form>
    </el-card>

    <!-- ================= MIUI 系统录音导入（老机型，L-C） =================
         直采被能力门禁挡下（Android 11 以下）的 MIUI 机型的替代通路。
         三个 IPC（miuiImportState/miuiScanNow/miuiSetEnabled）唯一出口在
         callRecordings store，本组件只消费 store 状态；文案判定在
         rendererUtil/deviceCompatDisplay（零本地措辞出处）。 -->
    <el-card shadow="never" class="crs-card">
      <template #header><span class="crs-h">MIUI 系统录音导入（老机型）</span></template>
      <el-form label-width="150px" label-position="left">
        <el-form-item label="启用导入">
          <el-switch
            :model-value="miuiSwitchValue"
            :loading="store.miuiEnabledSaving"
            @change="onMiuiEnabledChange"
          />
          <span class="crs-tip">供直采不可用的 MIUI 机型使用；非 MIUI / 支持直采的设备开了也无目录可导，后端每轮如实回报。</span>
          <div v-if="miuiHintText" class="crs-sub">{{ miuiHintText }}</div>
        </el-form-item>

        <el-form-item label="目标设备">
          <el-select
            v-model="miuiSerial"
            style="width: 250px"
            placeholder="选择设备"
            :disabled="store.deviceOptions.length === 0"
            @change="onMiuiSerialChange"
          >
            <el-option v-for="d in store.deviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
          </el-select>
          <!-- 选中设备的直采能力现状（合并视图+未检测兜底文案唯一出处 callAudioCapabilityViewOrUnknown） -->
          <el-tooltip v-if="miuiCapsView" :content="miuiCapsView.guidance" placement="top">
            <el-tag size="small" :type="miuiCapsView.type" class="crs-caps-tag">{{ miuiCapsView.text }}</el-tag>
          </el-tooltip>
        </el-form-item>

        <el-form-item label="立即扫描">
          <el-tooltip v-if="store.deviceOptions.length === 0" content="没有可选设备：连接手机（USB 调试）后可扫描" placement="top">
            <span><el-button size="small" disabled>立即扫描</el-button></span>
          </el-tooltip>
          <el-button
            v-else
            size="small"
            type="primary"
            :loading="miuiEntry?.scanning === true"
            :disabled="!miuiSerial"
            :title="miuiSerial ? '列出设备上的 MIUI 录音并导入新文件（只复制，不移动不删除）' : '请先选择设备'"
            @click="scanMiui"
          >立即扫描</el-button>
          <div class="crs-sub">{{ miuiImportHowToNote() }}</div>
        </el-form-item>

        <el-form-item label="上次扫描结果">
          <div v-if="!miuiEntry || (!miuiEntry.loaded && !miuiEntry.lastSummary)" class="crs-sub">
            {{ miuiSerial ? '尚未读回该设备的导入状态；选定设备或扫描后自动更新。' : '选择设备后显示扫描与导入统计。' }}
          </div>
          <template v-else>
            <div class="crs-sub">
              <template v-if="miuiEntry.state && miuiEntry.state.lastScanAt != null">
                上次扫描：{{ formatDateTime(miuiEntry.state.lastScanAt) }} · 累计导入 {{ miuiEntry.state.importedCount }} 条
              </template>
              <template v-else>暂无扫描记录</template>
              <template v-if="miuiEntry.state?.lastError"> · 后端记录的错误：{{ miuiEntry.state.lastError }}</template>
            </div>
            <div v-if="miuiEntry.lastSummary" class="crs-sub">本轮手动扫描：{{ miuiScanSummaryText(miuiEntry.lastSummary) }}</div>
            <div v-if="miuiEntry.scanError" class="crs-sub">本轮手动扫描未执行：{{ miuiEntry.scanError }}</div>
            <div v-if="miuiEntry.error" class="crs-sub">导入状态读取失败：{{ miuiEntry.error }}</div>
          </template>
        </el-form-item>
      </el-form>
    </el-card>

    <!-- ================= 设备自适应录音（P2：每设备档案卡片 + 校准入口） ================= -->
    <el-card shadow="never" class="crs-card">
      <template #header><span class="crs-h">设备录音配置（按设备自适应）</span></template>
      <el-alert
        type="info"
        show-icon
        :closable="false"
        class="crs-alert"
        title="每台设备可用独立档案决定「下一次采集用哪个源 / MIC 兜底开不开」；没有档案的设备按上方全局设置采集。"
        description="校准向导的真实探针（静态/干跑/真通话三段实测）在 P3 接入；本期可完整走一遍向导框架并按手动语义保存配置，也可在此直接手动指定。内置先验只做提示与预填，不改变任何设备的实际采集行为。"
      />
      <div v-if="profileCards.length === 0" class="crs-sub">
        当前没有已连接设备（也没有历史落库档案）。连接手机后即可在此为设备单独配置或校准。
      </div>
      <div v-for="c in profileCards" :key="c.canonicalId" class="crs-pcard">
        <div class="crs-pcard-head">
          <span class="crs-pcard-label">{{ c.label }}</span>
          <el-tag v-if="!c.online" size="small" type="info" effect="plain">离线</el-tag>
          <el-tag size="small" :type="c.badge.type" effect="plain">{{ c.badge.text }}</el-tag>
          <span class="crs-pcard-model">{{ c.model || '型号未记录（P3 静态探针补写）' }}</span>
          <code class="crs-pcard-canonical">{{ c.canonicalId }}</code>
        </div>
        <div class="crs-pcard-line">
          生效采集源：<b>{{ audioSourceLabel(c.resolved.source) }}</b>
          <el-divider direction="vertical" />
          MIC 兜底：<b>{{ c.resolved.micFallback ? '开' : '关' }}</b>
        </div>
        <div class="crs-sub">{{ c.badge.note }}</div>
        <div class="crs-pcard-actions">
          <el-button size="small" type="primary" plain @click="openWizard(c.canonicalId)">
            {{ c.profile ? '重新校准' : '开始校准' }}
          </el-button>
          <el-button size="small" @click="toggleManual(c)">
            {{ manualOpen[c.canonicalId] ? '收起手动配置' : '手动配置' }}
          </el-button>
        </div>
        <div v-if="manualOpen[c.canonicalId]" class="crs-manual">
          <span class="crs-manual-item">
            采集源
            <el-select v-model="manualDraft[c.canonicalId].source" size="small" style="width: 260px">
              <el-option v-for="s in AUDIO_SOURCES" :key="s" :label="audioSourceLabel(s)" :value="s" />
            </el-select>
          </span>
          <span class="crs-manual-item">
            MIC 兜底
            <el-switch
              v-model="manualDraft[c.canonicalId].micFallback"
              size="small"
              :disabled="manualDraft[c.canonicalId].source === 'mic'"
            />
          </span>
          <span v-if="micDisabledReason(manualDraft[c.canonicalId].source)" class="crs-tip">
            {{ micDisabledReason(manualDraft[c.canonicalId].source) }}
          </span>
          <span class="crs-manual-item">
            <el-button
              size="small"
              type="primary"
              :loading="profileSaving[c.canonicalId] === true"
              @click="saveManual(c)"
            >保存档案</el-button>
            <el-button size="small" @click="manualOpen[c.canonicalId] = false">取消</el-button>
          </span>
        </div>
      </div>
    </el-card>

    <!-- 校准向导（D10-2） -->
    <CallRecordingCalibrationDialog v-model="wizardOpen" :device="wizardTarget" />

    <!-- ================= 转写 ================= -->
    <el-card shadow="never" class="crs-card">
      <template #header><span class="crs-h">云端转写（{{ providerDisplayName }}）</span></template>
      <el-alert
        type="info"
        show-icon
        :closable="false"
        class="crs-alert"
        title="音频会离开本机"
        description="通话内容属敏感个人信息。本功能只用你自己配置的 API Key，未配置或未勾选下面的合规确认时，一次请求都不会发出；关闭后录音功能照常工作。"
      />
      <el-form label-width="150px" label-position="left">
        <el-form-item label="启用云端转写">
          <el-switch v-model="form.asrEnabled" />
          <span class="crs-tip">关闭时录音仍然完整保存，只是不出文字。</span>
        </el-form-item>

        <el-form-item label="ASR 服务商">
          <el-radio-group v-model="form.asrProvider">
            <el-radio value="doubao">豆包录音文件识别标准版（模型 2.0）</el-radio>
            <el-radio value="mimo">MiMo-V2.5（兼容）</el-radio>
          </el-radio-group>
          <div class="crs-sub">
            豆包：整段音频提交一次，<b>由模型返回每句/每字的真实时间戳与说话人</b>，
            默认压缩成 MP3 上传（体积约 PCM 5%），几乎所有通话一通一个任务，
            不再依赖本地能量切片、不会把句中停顿误切成两段。
          </div>
        </el-form-item>

        <!-- API Key：两供应商各一把、互不通用（D-ASR 二选一契约，无任何回退链）。
             另一家为空不是异常（boot 形状嗅探迁移后也可能只剩一把已配），故各自独立回显，
             页面绝不做「空=未配置=报错」的跨字段推断；保存失败时主侧 guard 文案是唯一完整提示出处。 -->
        <el-form-item v-if="form.asrProvider === 'doubao'" label="豆包语音 API Key">
          <el-input
            v-model="doubaoKeyInput"
            type="password"
            show-password
            autocomplete="off"
            :placeholder="form.asrDoubaoKeyConfigured ? `已配置（${form.asrApiKeyDoubaoMasked}），留空则不修改` : '粘贴豆包语音 API Key'"
            style="width: 420px"
          />
          <div class="crs-sub">
            获取路径：火山引擎控制台 → 豆包语音 → API Key（36 位小写十六进制 UUID，8-4-4-4-12 分段）。
            <b>与火山引擎 API Key、MiMo Key 均不通用</b>；明文只在保存时上行，回显只留后 4 位。
          </div>
        </el-form-item>
        <el-form-item v-else label="MiMo API Key">
          <el-input
            v-model="mimoKeyInput"
            type="password"
            show-password
            autocomplete="off"
            :placeholder="form.asrKeyConfigured ? `已配置（${form.asrApiKeyMasked}），留空则不修改` : 'sk-...'"
            style="width: 420px"
          />
          <div class="crs-sub">
            MiMo 语音识别服务专用 Key，<b>与豆包语音 Key、火山引擎 API Key 均不通用</b>；明文只在保存时上行，回显只留后 4 位。
          </div>
        </el-form-item>

        <!-- 豆包参数区：只影响 doubao 提交路径（整段 submit + 模型侧时间戳/聚类） -->
        <template v-if="form.asrProvider === 'doubao'">
          <el-form-item label="说话人分离">
            <el-switch v-model="form.asrSpeakerInfo" />
            <span class="crs-tip">仅单声道主档需要：模型聚类区分说话人（立体声自动按声道区分）。</span>
          </el-form-item>
          <el-form-item label="标点 / 数字规整">
            <div class="crs-inline">
              <el-switch v-model="form.asrEnablePunc" /> <span>标点</span>
              <el-switch v-model="form.asrEnableItn" /> <span>数字规整（ITN）</span>
              <el-switch v-model="form.asrEnableDdc" /> <span>顺滑（去嗯啊重复）</span>
            </div>
            <!-- P2-4：DDC 提示——用户打开开关且 asrDdcHint(form.asrProvider, form.asrLanguage) 非 null
                 （豆包+auto）时显示；判定只在有效值上做，invalid 的语种状态横幅另行承担。 -->
            <div v-if="form.asrEnableDdc && ddcHint" class="crs-sub" style="color: var(--el-color-warning)">
              {{ ddcHint }}
            </div>
          </el-form-item>
        </template>

        <!-- 通话纪要：两供应商都产纪要（D-SUM 裁决 2：done→纪要单一出口在队列泵，
             与 provider 无关），所以开关必须在供应商参数分区之外恒可见可关 -->
        <el-form-item label="通话纪要">
          <el-switch v-model="form.summaryEnabled" />
          <span class="crs-tip">
            转写完成后（豆包/MiMo 都可以）异步生成不超过 200 字纪要；用的是「设置 → AI 模型与识别」里配置的
            火山引擎 API Key，与上面两把 ASR Key 无关。未配那把 Key 时纪要记为「已跳过」，转写文本不会被上传。
          </span>
        </el-form-item>

        <!-- MiMo 参数区：分轨对话式转写、限流与分片只存在于 MiMo 路径（豆包整段提交、自带时间戳）。
             语种是例外——两家都消费（MiMo asr_options.language / 豆包 language→zh-CN 映射），故留在公共区。 -->
        <template v-if="form.asrProvider === 'mimo'">
          <el-form-item label="对话式转写">
            <el-switch v-model="form.asrDialogue" />
            <div class="crs-sub">
              开：当主档实测为「可分离双声道」时，<b>按声道、按发言片段分开逐句送转写</b>，
              界面上就能像聊天记录那样按时序左右分开（惯例：对端在左、本端在右），
              并可点转录行定位到那句话。
              代价：ASR 接口不返时间戳，时序只能靠切片得到，所以<b>云端请求次数从每通 1 次变成发言次数</b>；
              预算按通话内容长度算（≈有声秒数/2，保险闸 200 段），额度由下面的本机限流器控住。
              关（或本条不是可分离双声道）：仍是现在的整片文本，列表摘要与关键词检索两种模式下都可用。
            </div>
          </el-form-item>

          <el-form-item label="本机限流（滑窗）">
            <div class="crs-inline">
              <span>每分钟请求数 ≤</span>
              <el-input-number v-model="form.asrRpm" :min="1" :max="600" :disabled="!form.asrDialogue" />
              <span>每分钟 token ≤</span>
              <el-input-number v-model="form.asrTpm" :min="500" :max="200000" :step="500" :disabled="!form.asrDialogue" />
            </div>
            <div class="crs-sub">
              默认 80 / 9000，按上游公布值（<b>RPM 100、TPM 10K</b>）留余量。超限就在本机排队等待，
              不把请求发出去撞 429；token 按上游回的 <code>usage</code> 实测累计，不靠估算。
              实际量级：一通 4 分半、约 246 秒人声的通话≈ 40–62 段请求，按 80/分排队约 1–2 分钟跑完。
            </div>
          </el-form-item>

          <el-form-item label="接口地址">
            <el-input v-model="form.asrBase" style="width: 420px" />
          </el-form-item>

          <el-form-item label="模型">
            <el-input v-model="form.asrModel" style="width: 260px" />
          </el-form-item>

          <el-form-item label="单次分片上限">
            <el-input-number v-model="form.asrMaxSec" :min="30" :max="230" :step="10" />
            <span class="crs-tip">秒。MiMo 接口限制 base64 后 ≤10MB，16kHz 单声道下约 230 秒封顶；长通话会自动按此切片串行上传再拼接。</span>
          </el-form-item>
        </template>

        <el-form-item label="语种">
          <el-select v-model="form.asrLanguage" style="width: 280px">
            <el-option v-for="opt in ASR_GLOBAL_LANGUAGE_OPTIONS" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
          <span class="crs-tip">{{ asrLanguageHint(form.asrProvider, form.asrLanguage) }}</span>
          <!-- P0-5：KV 里的脏值（非 auto/zh/en）回显时提示重新选择；合法值/默认值不显示。
               P2-9b：去掉尾部重复——ASR_LANGUAGE_INVALID_MESSAGE 已含「请重新选择」，不再拼接。 -->
          <div v-if="form.asrLanguageStatus === 'invalid'" class="crs-sub" style="color: var(--el-color-warning)">
            {{ ASR_LANGUAGE_INVALID_MESSAGE }}{{ form.asrLanguageRaw ? `（当前保存值：${form.asrLanguageRaw}）` : '' }}
          </div>
        </el-form-item>

        <el-form-item label="合规确认">
          <el-checkbox v-model="consentChecked">
            我确认：只录制我本人参与的通话，并已按当地法律与执业规范履行告知义务，自行承担录音的合规责任
          </el-checkbox>
          <div v-if="form.asrConsentAt" class="crs-sub">已记录确认时间：{{ form.asrConsentAt }}</div>
          <div v-else-if="consentChecked" class="crs-sub">本次保存时会记录确认时间。</div>
        </el-form-item>
      </el-form>
    </el-card>

    <!-- ================= 自检 ================= -->
    <el-card shadow="never" class="crs-card">
      <template #header><span class="crs-h">通路自检</span></template>
      <div class="crs-selftest">
        <el-select v-model="testSerial" style="width: 250px" placeholder="选择设备" :disabled="store.deviceOptions.length === 0">
          <el-option v-for="d in store.deviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
        </el-select>
        <el-input-number v-model="testSeconds" :min="2" :max="15" />
        <span class="crs-tip">秒</span>
        <el-checkbox v-model="testAllSources">测全部 4 个通话源</el-checkbox>
        <el-button type="primary" :loading="testing" :disabled="!testSerial" @click="runSelfTest">立即自检</el-button>
      </div>
      <el-alert
        type="info"
        show-icon
        :closable="false"
        class="crs-alert"
        title="自检说明"
        description="自检在没有通话时通常只能验证「通路能打开、不报错」，因为通话下行在静音期不出包（实测墙钟 180 秒只产出 75.2 秒包时长）。要确认「真能录到对方声音」，请在自检期间拨一通自动语音（如 12368 / 10086）。"
      />
      <el-table v-if="testRows.length" :data="testRows" size="small" class="crs-table">
        <el-table-column prop="source" label="采集源" width="180" />
        <el-table-column label="结论" width="110">
          <template #default="{ row }">
            <el-tag size="small" :type="row.tagType" effect="plain">{{ row.tagText }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="字节 / 有声时长" width="150">
          <template #default="{ row }">{{ row.bytes }} B / {{ (row.voicedSec ?? 0).toFixed(1) }}s</template>
        </el-table-column>
        <el-table-column label="peak / RMS" width="130">
          <template #default="{ row }">{{ row.peak }} / {{ row.rms }}</template>
        </el-table-column>
        <el-table-column label="主档会是什么" min-width="220">
          <template #default="{ row }">
            <el-tooltip :content="row.covNote" placement="top">
              <span>{{ row.covText }}</span>
            </el-tooltip>
            <div class="crs-sub">声道形态：{{ row.verdict }}{{ row.separation ? `（分离度 ${row.separation.toFixed(2)}，簇 ${row.clustersHz.join('/')}Hz）` : '' }}</div>
          </template>
        </el-table-column>
        <el-table-column label="说明" min-width="240">
          <template #default="{ row }">{{ row.note }}</template>
        </el-table-column>
      </el-table>
    </el-card>

    <!-- ================= 存储 ================= -->
    <el-card v-if="store.storage" shadow="never" class="crs-card">
      <template #header><span class="crs-h">存储占用</span></template>
      <div class="crs-store">
        共 {{ (store.storage.rawFiles ?? 0) + (store.storage.masterFiles ?? 0) }} 个文件 /
        {{ mb(totalBytes) }} MB
        <el-divider direction="vertical" />
        原始件 {{ mb(store.storage.rawBytes) }} MB
        <el-divider direction="vertical" />
        主档 {{ mb(store.storage.masterBytes) }} MB
      </div>
      <div v-for="d in store.storage.byDevice" :key="d.device_serial" class="crs-sub">
        {{ deviceLabel(d.device_serial) }}：{{ d.files }} 个 / {{ mb(d.bytes) }} MB
      </div>
    </el-card>

    <div class="crs-foot">
      <el-button @click="reset">重置</el-button>
      <el-button type="primary" :disabled="!dirty" :loading="saving" @click="save">保存设置</el-button>
      <span v-if="dirty" class="crs-dirty">有未保存的修改</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore, type TestCaptureEnvelope } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';
import { coverageDisplay } from '../callAudio/coverageDisplay';
// P2 设备自适应：决策/先验纯函数与展示单源（后端加枚举值时 Record/union 标注编译即红）
import {
  AUDIO_SOURCES,
  matchBuiltinProfile,
  resolveCaptureConfig,
  type AudioSource,
  type DeviceRecordingProfile,
  type GlobalCaptureConfig,
  type ResolvedCaptureConfig,
} from '../callAudio/deviceProfile';
import {
  audioSourceLabel,
  buildManualProfile,
  CALIBRATION_BUSY_GUARD,
  globalConfigFromSettings,
  micDisabledReason,
  profileSourceBadge,
  type CalibrationTarget,
  type ProfileSourceBadge,
} from '../callAudio/deviceProfileDisplay';
import CallRecordingCalibrationDialog from './CallRecordingCalibrationDialog.vue';
// T15c：mb 收编进 rendererUtil/format（与 CallRecordingsPage 曾是守卫不一致的两份）
import { formatMb, formatDateTime, asrErrorDisplay } from '../rendererUtil/format';
// P0-5：语种域单一出处（选项表/默认值/提示/无效文案全部来自 asrLanguage，组件零本地映射）
// P2-4：DDC 提示文案唯一出处 = asrDdcHint（豆包 + auto 才提示；zh/en/MiMo 返回 null）
import {
  ASR_GLOBAL_LANGUAGE_OPTIONS,
  DEFAULT_ASR_LANGUAGE,
  ASR_LANGUAGE_INVALID_MESSAGE,
  asrLanguageHint,
  asrDdcHint,
  isAsrLanguageSetting,
} from '../callAudio/asrLanguage';
// L-C：MIUI 导入卡片的能力视图与文案唯一出处（组件零本地措辞）
import {
  callAudioCapabilityViewOrUnknown,
  miuiImportHowToNote,
  miuiScanSummaryText,
  miuiEnabledDefaultNote,
} from '../rendererUtil/deviceCompatDisplay';
import type { CallAudioSettingsView } from '../db/types';

/**
 * 录音设置页（契约 §5.4）。
 *
 * 刻意做「草稿 + 显式保存」而不是改动即写库：这里每一项都会真实影响
 * 是否继续 spawn scrcpy、是否把音频发往云端，误触代价不对称。
 * 三重隐私门禁（asrEnabled / 合规确认 / key）后端也已硬挡（bootstrap.ts），
 * 前端的拦截只是把同一件事提前到人能看懂的地方。
 */
const store = useCallRecordingsStore();
// T9b：设备显示名单一出处 = devices store labelFor（本组件只转发，不建映射）
const devicesStore = useDevicesStore();

/** 自检行类型 = store 归口信封的 result（T11c：单一声明源，组件不再碰 bridge 签名） */
type BridgeTest = NonNullable<TestCaptureEnvelope['result']>;
interface TestRow extends BridgeTest {
  tagType: 'success' | 'warning' | 'danger' | 'info';
  tagText: string;
  note: string;
  /** 同一套口径文案（来自 coverageDisplay，与列表/详情共用） */
  covText: string;
  covNote: string;
}

const form = reactive<CallAudioSettingsView>({
  enabled: false,
  source: 'voice-call',
  dir: '',
  rawKeepDays: 7,
  scrcpyPath: '',
  asrEnabled: false,
  asrProvider: 'doubao',
  asrSpeakerInfo: true,
  asrEnablePunc: true,
  asrEnableItn: true,
  asrEnableDdc: false,
  summaryEnabled: true,
  asrBase: 'https://api.xiaomimimo.com/v1',
  asrModel: 'mimo-v2.5-asr',
  asrLanguage: DEFAULT_ASR_LANGUAGE,
  asrMaxSec: 180,
  asrDialogue: true,
  asrRpm: 80,
  asrTpm: 9000,
  asrConsentAt: '',
  warnOnConflict: true,
  pauseMirrorHint: true,
  uplinkMode: 'off',
  asrApiKeyMasked: '',
  asrKeyConfigured: false,
  // D-ASR 二选一契约：豆包那把 key 的掩码回显字段（toSettingsView 恒携带，D-UI 起必填）
  asrApiKeyDoubaoMasked: '',
  asrDoubaoKeyConfigured: false,
});
/** 服务端快照，用于算 dirty 与 diff；null = 尚未加载 */
const original = ref<CallAudioSettingsView | null>(null);
/** 两把明文 key 各一个输入口（D9 死锁解除：默认供应商是豆包，页面上必须有豆包 key 的入口） */
const doubaoKeyInput = ref('');
const mimoKeyInput = ref('');
const consentChecked = ref(false);
const saving = ref(false);

const testSerial = ref('');
const testSeconds = ref(5);
const testAllSources = ref(false);
const testing = ref(false);
const testRows = ref<TestRow[]>([]);

const SOURCES = ['voice-call', 'voice-call-downlink', 'voice-call-uplink', 'voice-performance'];

/* ================= L-C MIUI 系统录音导入（卡片逻辑） ================= */

const miuiSerial = ref('');

/** 选中设备的 MIUI 视图（store 条目；未选中/未建条目 ⇒ null） */
const miuiEntry = computed(() => (miuiSerial.value ? store.miuiImportBySerial.get(miuiSerial.value) ?? null : null));

/**
 * 开关显示值：null（尚未读回）也显示为「开」——后端 isEnabled 缺省即开，
 * 显示与后端真实行为一致；读回失败时 miuiHintText 明说「未验证」。
 */
const miuiSwitchValue = computed(() => store.miuiImportEnabled !== false);
const miuiHintText = computed(
  () => store.miuiEnabledHint ?? (store.miuiImportEnabled === null ? miuiEnabledDefaultNote() : null),
);

/** MIUI 卡选中设备的能力缓存键：serial→canonical 反查（与 caps Map 键口径一致，判定在 display/store） */
function miuiCapsKey(serial: string): string {
  const dev = devicesStore.devices.find((d) => d.canonicalId === serial || d.activeTransportSerial === serial);
  return dev?.canonicalId ?? serial;
}

/** 选中设备的直采能力合并视图（serial→canonical 只是数据反查，判定在 display 模块；
 *  未测到能力时由 display 出「未检测」中性态，组件零字面量） */
const miuiCapsView = computed(() => {
  const serial = miuiSerial.value;
  if (!serial) return null;
  const caps = devicesStore.capabilities.get(miuiCapsKey(serial)) ?? null;
  return callAudioCapabilityViewOrUnknown(caps);
});

/**
 * L-C 评审 P2-8：选中设备时按需补探该机能力（否则能力标签长期停「未检测」——扫掠只在
 * 设备页 refreshList/开机链路发生，本页此前无触发点）。watch 源=能力 Map 的键
 * （**原始值 string**，红线：不返回新对象）；与 miuiCapsView 同用 miuiCapsKey，devices
 * 落定后裸 serial→canonicalId 的键迁移会自动补发一次。loadCapabilities 自带
 * 在途合流/缓存跳过/吞错不 reject ⇒ 单台、串行纪律、失败不阻断卡片其余部分。
 */
watch(
  () => (miuiSerial.value ? miuiCapsKey(miuiSerial.value) : ''),
  (key) => {
    if (key) void devicesStore.loadCapabilities(key);
  },
  { immediate: true },
);

async function onMiuiEnabledChange(v: string | number | boolean): Promise<void> {
  const r = await store.setMiuiImportEnabled(Boolean(v));
  if (r.ok) ElMessage.success(v ? '已开启 MIUI 系统录音导入' : '已关闭 MIUI 系统录音导入');
  else ElMessage.error(r.error || 'MIUI 导入开关保存失败');
}

function onMiuiSerialChange(v: string | number | boolean | Record<string, unknown>): void {
  void store.loadMiuiImportState(String(v ?? ''));
  // L-C P2-8：能力补探由上方 watch(miuiCapsKey) 统一承接（键迁移也只此一处口径）
}

async function scanMiui(): Promise<void> {
  if (!miuiSerial.value) return;
  const r = await store.scanMiuiNow(miuiSerial.value);
  if (r.ok) ElMessage.success('MIUI 录音扫描已完成，结果见下方');
  // 失败路径不再补 toast：store 已写 notice 横幅，卡片内 scanError 逐字同源，不双报
}

/* ================= P2 设备自适应：档案卡片 / 校准入口 / 手动建档 ================= */

/**
 * 每设备卡片视图（在线设备 ∪ 已落库档案的离线设备——拔线期间配置不得隐身；
 * 生效判定走 resolveCaptureConfig（与主进程采集决策同一纯函数，provenance/徽标口径零分叉）。
 */
interface ProfileCardView {
  canonicalId: string;
  serial: string | null;
  label: string;
  model: string | null;
  online: boolean;
  profile: DeviceRecordingProfile | null;
  resolved: ResolvedCaptureConfig;
  badge: ProfileSourceBadge;
}

/** getState 未就绪时全局层的缺省形（与 resolveCaptureConfig 的 default 分支同语义，不新造判定） */
const GLOBAL_FALLBACK_CFG: GlobalCaptureConfig = { audioSource: 'voice-call', micFallback: false };

const profileCards = computed<ProfileCardView[]>(() => {
  const settings = store.state?.settings;
  const globalCfg = settings
    ? globalConfigFromSettings({ source: settings.source, uplinkMode: settings.uplinkMode })
    : GLOBAL_FALLBACK_CFG;
  const profiles = store.deviceProfileMap;
  const out: ProfileCardView[] = [];
  for (const d of devicesStore.devices) {
    const profile = profiles[d.canonicalId] ?? null;
    if (!d.online && !profile) continue;
    const label = devicesStore.labelFor(d.canonicalId);
    // 型号权威 = 档案冗余（P3 静态探针写入）；先验匹配兜底用展示名（未设别名时含型号串）
    const model = profile?.deviceModel ?? null;
    const resolved = resolveCaptureConfig(globalCfg, profile);
    const builtinHint = profile === null && matchBuiltinProfile(model ?? label) !== null;
    out.push({
      canonicalId: d.canonicalId,
      serial: d.activeTransportSerial,
      label,
      model,
      online: d.online,
      profile,
      resolved,
      badge: profileSourceBadge({ profile, provenance: resolved.provenance, builtinHint, online: d.online }),
    });
  }
  return out;
});

/* ---------- 校准向导 ---------- */

const wizardOpen = ref(false);
const wizardCanonical = ref('');
/** 目标设备视图（对话框 props；卡片重算后自动跟随档案/在线态变化） */
const wizardTarget = computed<CalibrationTarget | null>(() => {
  const c = profileCards.value.find((x) => x.canonicalId === wizardCanonical.value);
  if (!c) return null;
  return { canonicalId: c.canonicalId, serial: c.serial, label: c.label, model: c.model };
});

function openWizard(canonicalId: string): void {
  // 就地拦截与向导阶段 0 的守卫同源（activeList 判据）：正在采集的设备不该进校准
  if (store.activeList.some((a) => a.serial === devicesStore.devices.find((d) => d.canonicalId === canonicalId)?.activeTransportSerial)) {
    ElMessage.warning(CALIBRATION_BUSY_GUARD);
    return;
  }
  wizardCanonical.value = canonicalId;
  wizardOpen.value = true;
}

/* ---------- 手动建档（与向导阶段 5 共用 buildManualProfile 单点） ---------- */

const manualOpen = reactive<Record<string, boolean>>({});
const manualDraft = reactive<Record<string, { source: string; micFallback: boolean }>>({});
const profileSaving = reactive<Record<string, boolean>>({});

function toggleManual(c: ProfileCardView): void {
  const key = c.canonicalId;
  if (manualOpen[key]) {
    manualOpen[key] = false;
    return;
  }
  // 草稿基线：有档案按档案、无档案按当前生效值预填（所见即所改）
  const base = c.profile;
  manualDraft[key] = {
    source: base ? base.audioSource : c.resolved.source,
    micFallback: base ? base.micFallback : c.resolved.micFallback,
  };
  manualOpen[key] = true;
}

async function saveManual(c: ProfileCardView): Promise<void> {
  const draft = manualDraft[c.canonicalId];
  if (!draft) return;
  profileSaving[c.canonicalId] = true;
  try {
    const res = await store.setDeviceProfile(
      buildManualProfile({
        canonicalId: c.canonicalId,
        deviceModel: c.model,
        audioSource: draft.source as AudioSource,
        micFallback: draft.micFallback,
      }),
    );
    if (res.ok) {
      ElMessage.success(`已保存「${c.label}」的录音档案（手动指定）`);
      manualOpen[c.canonicalId] = false;
    } else {
      // 失败不关编辑器、不乐观回显：store.setDeviceProfile 已写后回读，卡片显示的是库值
      ElMessage.error(res.error || '档案未能落库');
    }
  } finally {
    profileSaving[c.canonicalId] = false;
  }
}

/** 会写回服务端的字段（asrConsentAt 单独处理；两把明文 key 各走各的输入框，见 save 的 patch）。
 *  ⑩-0B：'enabled' 已移出——录音总开关不再是用户入口（每设备开关在首页写
 *  callAudio.enabled.<canonicalId>；旧全局键仅作后端 R1 读法兜底），
 *  设置页保存 patch 不得再带 enabled，避免腐蚀回路（⑤a F-1 同类）。 */
const KEYS = [
  'source',
  'dir',
  'rawKeepDays',
  'scrcpyPath',
  'asrEnabled',
  'asrProvider',
  'asrSpeakerInfo',
  'asrEnablePunc',
  'asrEnableItn',
  'asrEnableDdc',
  'summaryEnabled',
  'asrBase',
  'asrModel',
  'asrLanguage',
  'asrMaxSec',
  'asrDialogue',
  'asrRpm',
  'asrTpm',
  'warnOnConflict',
  'uplinkMode',
  'pauseMirrorHint',
] as const;

const dirty = computed(() => {
  if (!original.value) return false;
  if (doubaoKeyInput.value.trim() || mimoKeyInput.value.trim()) return true;
  if (consentChecked.value !== Boolean(original.value.asrConsentAt.trim())) return true;
  // P1：KV 里是脏值时（status=invalid）即使下拉重选回 auto 也算 dirty——必须允许
  // 保存把合法值写回覆盖 invalid 原串，否则 MiMo 因 supported=false 持续零请求。
  if (form.asrLanguageStatus === 'invalid') return true;
  return KEYS.some((k) => form[k] !== original.value![k]);
});

/** 卡片标题与短提示用的供应商名（旧固定「云端转写（MiMo ASR）」对豆包用户说谎） */
const providerDisplayName = computed(() => (form.asrProvider === 'doubao' ? '豆包 ASR' : 'MiMo ASR'));

/** P2-4：DDC 方言边界提示（asrDdcHint 单源转发；豆包 + auto → 文案，其余 → null 不显示） */
// P2-6（Tom）：provider 传真实表单值——目前模板里 DDC 区在 doubao-only 分支内，
// 但 helper 对 mimo 返回 null，即使未来块被移动也仍正确（单源判定不复制进组件）。
const ddcHint = computed(() => asrDdcHint(form.asrProvider, form.asrLanguage));

const mb = formatMb;

/** 存储合计：raw 与 master 分开统计，这里相加只为一个总览数字 */
const totalBytes = computed(() => (store.storage?.rawBytes ?? 0) + (store.storage?.masterBytes ?? 0));

function deviceLabel(serial: string): string {
  // T9b：删除「deviceOptions find → 裸 serial」本地链。opt.label 是 store 侧对
  // labelFor 的统一转发；不在选项里的设备直接走 devices store labelFor（未知键原样返回）
  const opt = store.deviceOptions.find((d) => d.serial === serial);
  if (opt) return opt.label;
  return devicesStore.labelFor(serial);
}

function applyView(view: CallAudioSettingsView): void {
  Object.assign(form, view);
  original.value = { ...view };
  consentChecked.value = Boolean(view.asrConsentAt.trim());
  // 明文 key 永不回显：服务端快照落定即清空两个输入口（保存成功/重置都走这里）
  doubaoKeyInput.value = '';
  mimoKeyInput.value = '';
}

async function reload(): Promise<void> {
  // T11c：设置读写 IPC 归口 callRecordings store（masked 回读语义不变，
  // 本组件只展示 store 转发的 view）
  const res = await store.getSettings();
  if (res?.ok) applyView(res.view!);
  else ElMessage.error('读取录音设置失败');
}

function reset(): void {
  if (original.value) applyView({ ...original.value });
  ElMessage.info('已重置为上次保存的值');
}

async function save(): Promise<void> {
  if (!original.value) return;
  // 前端预挡：开云端转写必须同时有合规确认与 key（后端也会硬挡）
  if (form.asrEnabled && !consentChecked.value) {
    ElMessage.error('开启云端转写前必须先勾选合规确认');
    return;
  }
  // 前端预挡按**所选供应商**那把 key 判（旧实现一律按 MiMo 口径，豆包用户配好 key 仍被误挡）。
  // 这里只留短指引；完整获取路径文案的单一出处是主侧 guard（asrProvider.ASR_KEY_HINT，经 res.error 上浮）。
  const providerKeyConfigured = form.asrProvider === 'doubao' ? form.asrDoubaoKeyConfigured : form.asrKeyConfigured;
  const providerKeyDraft = (form.asrProvider === 'doubao' ? doubaoKeyInput.value : mimoKeyInput.value).trim();
  if (form.asrEnabled && !providerKeyConfigured && !providerKeyDraft) {
    ElMessage.error(`开启云端转写前必须先填写${providerDisplayName.value}的 API Key`);
    return;
  }
  const patch: Record<string, unknown> = {};
  for (const k of KEYS) if (form[k] !== original.value[k]) patch[k] = form[k];
  // P1：invalid 状态下 form.asrLanguage 必为合法值（auto/zh/en），强制写入覆盖 KV 脏串。
  // 否则用户重选 auto 不会产生 patch（form 与 original 都是 auto），invalid 永远无法被合法值覆盖。
  if (form.asrLanguageStatus === 'invalid') {
    patch.asrLanguage = form.asrLanguage;
  }
  // 二选一契约：两把 key 各走各的键位，未填的那把绝不发空串覆盖（清空已启用 key 由后端 guard 把关）
  if (doubaoKeyInput.value.trim()) patch.asrApiKeyDoubao = doubaoKeyInput.value.trim();
  if (mimoKeyInput.value.trim()) patch.asrApiKey = mimoKeyInput.value.trim();
  // 只在"从没确认过、这次刚勾上"时写确认时间；已确认过的不让它倒退
  if (consentChecked.value && !original.value.asrConsentAt.trim()) {
    patch.asrConsentAt = new Date().toISOString();
  }
  if (Object.keys(patch).length === 0) {
    ElMessage.info('没有需要保存的修改');
    return;
  }
  saving.value = true;
  try {
    // T11c：走 store.updateSettings（成功后同步运行态 settings 快照；
    // view 回传用于刷新本组件草稿基线，行为与原直调一致）
    const res = await store.updateSettings(patch);
    if (res.ok) {
      applyView(res.view!);
      await store.loadState();
      ElMessage.success('已保存');
      // P0-5：语种实际变化时后端清除 queued 行旧 task_id，0 不弹/1 短句/N 带费用警告
      const ids = res.clearedTaskIds;
      if (ids && ids.length === 1) {
        ElMessage.info('已清除 1 条排队任务的旧任务号');
      } else if (ids && ids.length > 1) {
        ElMessage.warning(`已清除 ${ids.length} 条排队任务的旧任务号；它们会按新语种重新提交，可能产生额外费用`);
      }
    } else {
      ElMessage.error(asrErrorDisplay(res.error) || '保存失败');
      if (res.view) applyView(res.view);
    }
  } finally {
    saving.value = false;
  }
}

function judge(row: BridgeTest): Pick<TestRow, 'tagType' | 'tagText' | 'note' | 'covText' | 'covNote'> {
  const cov = coverageDisplay({
    coverage: row.coverage ?? null,
    selfBleedSuspected: row.selfBleedSuspected ?? null,
    channels: row.channels,
    verdict: row.verdict,
  });
  if (!row.ok) {
    return { tagType: 'danger', tagText: '打开失败', note: row.error || '采集器无法启动，或设备未连接', covText: '—', covNote: '未采到可分析的音频' };
  }
  if (row.silent) {
    return {
      tagType: 'warning',
      tagText: '通路已开',
      note: '没有采到人声。若这期间确实没有通话，属正常（下行静音期不出包）；若通话中仍如此，说明该源被固件静音或通路被并发占用，换一个源再测。',
      covText: cov.text,
      covNote: cov.note,
    };
  }
  return {
    tagType: cov.type === 'warning' ? 'warning' : 'success',
    tagText: cov.type === 'warning' ? '有声音·需注意' : '有声音',
    note: `采到 ${row.durationSec.toFixed(1)} 秒（其中有声 ${row.voicedSec.toFixed(1)} 秒）、peak=${row.peak}，通路可用；按此设置封存的主档会是「${cov.text}」。`,
    covText: cov.text,
    covNote: cov.note,
  };
}

async function runSelfTest(): Promise<void> {
  if (!testSerial.value) return;
  testing.value = true;
  testRows.value = [];
  const targets = testAllSources.value ? SOURCES : [form.source];
  try {
    for (const src of targets) {
      // T11c：自检 IPC 归口 store（信封原样转发，ok/error/result 消费不变）
      const res = await store.testCapture(testSerial.value, testSeconds.value, src);
      if (!res?.ok) {
        testRows.value.push({
          ok: false,
          bytes: 0,
          durationSec: 0,
          peak: 0,
          rms: 0,
          voicedSec: 0,
          silent: true,
          error: res?.error || '自检调用失败',
          source: src,
          channels: 0,
          coverage: '',
          verdict: '',
          selfBleedSuspected: false,
          clustersHz: [],
          separation: 0,
          f0MediansHz: [],
          ...judge({
            ok: false, bytes: 0, durationSec: 0, peak: 0, rms: 0, voicedSec: 0, silent: true,
            error: res?.error || '自检调用失败', source: src, channels: 0, coverage: '', verdict: '',
            selfBleedSuspected: false, clustersHz: [], separation: 0, f0MediansHz: [],
          } as BridgeTest),
        });
        continue;
      }
      const r = res.result as BridgeTest;
      testRows.value.push({ ...r, ...judge(r) });
    }
  } finally {
    testing.value = false;
  }
}

// 首次进入时若还没有设备选中，抓一个可用的
watch(
  () => store.deviceOptions,
  (list) => {
    if (!testSerial.value && list.length > 0) testSerial.value = list[0].serial;
  },
  { deep: true },
);

// P0-5：用户把 invalid 语种改选为合法值后，status 复位（原始值源，禁新对象）
watch(
  () => form.asrLanguage,
  (v) => {
    if (form.asrLanguageStatus === 'invalid' && isAsrLanguageSetting(v)) {
      form.asrLanguageStatus = 'valid';
      form.asrLanguageRaw = undefined;
    }
  },
);

onMounted(async () => {
  await store.loadState();
  // P2：档案卡片按「在线设备 ∪ 有档案的离线设备」渲染，需要物理设备视图；
  // 本页不拥有 devices store 的生命周期（init/release 归设备面板），只做一次只读刷新。
  void devicesStore.refreshList();
  if (!testSerial.value && store.deviceOptions.length > 0) testSerial.value = store.deviceOptions[0].serial;
  // L-C：MIUI 卡片初始回显——预置第一个可选设备并读回全局开关生效值
  //（读不回时 store 按后端缺省「开」+ 提示语呈现，不谎称已验证）。
  if (!miuiSerial.value && store.deviceOptions.length > 0) {
    miuiSerial.value = store.deviceOptions[0].serial;
    void store.loadMiuiImportState(miuiSerial.value);
  }
  await reload();
});
</script>

<style scoped>
.crs-inline {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.crs-card {
  margin-bottom: 14px;
}
.crs-alert {
  margin-bottom: 12px;
}
.crs-h {
  font-weight: 600;
  font-size: 14px;
}
.crs-tip {
  margin-left: 10px;
  color: #909399;
  font-size: 12px;
  line-height: 1.5;
}
.crs-caps-tag {
  margin-left: 10px;
}
.crs-sub {
  color: #909399;
  font-size: 12px;
  margin-top: 2px;
  line-height: 1.6;
}
.crs-selftest {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.crs-table {
  margin-top: 6px;
}
.crs-pcard {
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  padding: 10px 12px;
  margin-bottom: 10px;
}
.crs-pcard-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}
.crs-pcard-label {
  font-weight: 600;
  font-size: 13px;
}
.crs-pcard-model {
  color: #909399;
  font-size: 12px;
}
.crs-pcard-canonical {
  color: #909399;
  font-size: 11px;
  background: #f5f7fa;
  padding: 1px 6px;
  border-radius: 3px;
}
.crs-pcard-line {
  font-size: 13px;
}
.crs-pcard-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
.crs-manual {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed #e4e7ed;
}
.crs-manual-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #606266;
}
.crs-store {
  font-size: 13px;
}
.crs-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0 20px;
}
.crs-dirty {
  color: #e6a23c;
  font-size: 12px;
}
</style>
