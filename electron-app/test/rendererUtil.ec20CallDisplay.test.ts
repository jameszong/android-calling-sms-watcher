/**
 * P1-S3b（2026-11-24）先红测试：rendererUtil/ec20CallDisplay —— EC20 通话 UI
 * 全部文案与视图投影的**唯一出处**（单一出处纪律：组件/store 零本地文案）。
 *
 * 钉死：
 *  ① phase/callStatus → 标题/标签（incoming=来电、dialing=呼叫中、active=通话中、
 *     idle=无通话；终态 callStatus 如实翻成中文，绝不把 missed 说成 ended）；
 *  ② 按钮门禁：phase → dial/answer/reject/hangup 可点性闭集（禁用必有原因，
 *     绝不伪造可点性；idle 只可拨号、incoming 只可接听/拒接、active/dialing/answering
 *     只可挂断）；
 *  ③ 拨号预检：白名单/紧急号/注入面提示级校验（权威仍在主进程 callState.validateDialNumber，
 *     两套同口径）；
 *  ④ 音频/录音诚实标签：audio off/starting/running/failed 如实翻，recording 只在
 *     真落库后才「录音中」，绝不伪造；
 *  ⑤ 时长投影：startedAtMs→「M:SS」滚动表盘（active/dialing/incoming 通用），
 *     null/负值归 0:00；
 *  ⑥ 来电横幅投影：phase=incoming 才给出横幅（number 缺省如实「未知号码」），
 *     绝不自称「系统通知可直接接听」；
 *  ⑦ 端点说明：首期无显式端点选择 UI（设置键 ec20_host_mic/speaker 未在白名单），
 *     文案如实标「自动选择（唯一非默认非 EC20 端点）」，不编造设备列表。
 *
 * 零 IO / 零依赖：环境 node，表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  ec20CallPhaseLabel,
  ec20CallStatusLabel,
  ec20CallAudioLabel,
  ec20CallRecordingLabel,
  ec20CallDurationText,
  ec20CallDialValidationMessage,
  ec20CallButtons,
  ec20CallBannerView,
  ec20CallTerminalResultView,
  ec20CallAudioEndpointNote,
  ec20CallLastErrorText,
  type Ec20CallStateViewLike,
} from '../src/rendererUtil/ec20CallDisplay';

/* ============================== 夹具 ============================== */

function callState(over: Partial<Ec20CallStateViewLike> = {}): Ec20CallStateViewLike {
  return {
    phase: 'idle',
    callId: null,
    callStatus: null,
    direction: null,
    number: null,
    startedAtMs: null,
    audio: 'off',
    recording: false,
    lastError: null,
    // S3b 终态投影（可选字段：渲染层最小消费面；无终态为 null）
    terminalStatus: null,
    terminalReason: null,
    endMs: null,
    ...over,
  };
}

/* ============================== ① phase / callStatus 标签 ============================== */

describe('ec20CallPhaseLabel（①）', () => {
  const cases: Array<[Ec20CallStateViewLike['phase'], string]> = [
    ['idle', '无通话'],
    ['incoming', '来电'],
    ['dialing', '呼叫中'],
    ['answering', '接听中'],
    ['active', '通话中'],
  ];
  for (const [phase, want] of cases) {
    it(`${phase} → 「${want}」`, () => {
      expect(ec20CallPhaseLabel(phase)).toBe(want);
    });
  }
});

describe('ec20CallStatusLabel（①：终态如实，与 callStatusDisplay 同口径）', () => {
  const cases: Array<[string, string]> = [
    ['ringing', '呼叫中'],
    ['active', '通话中'],
    ['ended', '已接通'],
    ['missed', '未接'],
    ['rejected', '已拒接'],
    ['failed', '未接通'],
    ['busy', '对方忙'],
    ['no_answer', '无应答'],
  ];
  for (const [status, want] of cases) {
    it(`${status} → 「${want}」`, () => {
      expect(ec20CallStatusLabel(status as Ec20CallStateViewLike['callStatus'])).toBe(want);
    });
  }
  it('null/未知 → 空串', () => {
    expect(ec20CallStatusLabel(null)).toBe('');
    expect(ec20CallStatusLabel('weird' as never)).toBe('');
  });
});

/* ============================== ② 按钮门禁闭集 ============================== */

describe('ec20CallButtons（②：phase→四键可点性闭集）', () => {
  it('idle：只可拨号', () => {
    const b = ec20CallButtons(callState({ phase: 'idle' }));
    expect(b.dial.enabled).toBe(true);
    expect(b.answer.enabled).toBe(false);
    expect(b.reject.enabled).toBe(false);
    expect(b.hangup.enabled).toBe(false);
    expect(b.answer.reason).toBeTruthy();
    expect(b.hangup.reason).toBeTruthy();
  });

  it('incoming：接听/拒接可点，拨号/挂断禁用', () => {
    const b = ec20CallButtons(
      callState({ phase: 'incoming', direction: '呼入', number: '13900001111', callStatus: 'ringing' }),
    );
    expect(b.answer.enabled).toBe(true);
    expect(b.reject.enabled).toBe(true);
    expect(b.dial.enabled).toBe(false);
    expect(b.hangup.enabled).toBe(false);
    expect(b.dial.reason).toBeTruthy();
  });

  it('dialing/answering：只可挂断', () => {
    for (const phase of ['dialing', 'answering'] as const) {
      const b = ec20CallButtons(callState({ phase, direction: phase === 'dialing' ? '呼出' : '呼入' }));
      expect(b.hangup.enabled).toBe(true);
      expect(b.dial.enabled).toBe(false);
      expect(b.answer.enabled).toBe(false);
      expect(b.reject.enabled).toBe(false);
    }
  });

  it('active：只可挂断', () => {
    const b = ec20CallButtons(
      callState({ phase: 'active', direction: '呼入', callStatus: 'active', audio: 'running', recording: true }),
    );
    expect(b.hangup.enabled).toBe(true);
    expect(b.dial.enabled).toBe(false);
    expect(b.answer.enabled).toBe(false);
    expect(b.reject.enabled).toBe(false);
  });

  it('禁用键必有非空原因（绝不静默不可点）', () => {
    for (const phase of ['idle', 'incoming', 'dialing', 'answering', 'active'] as const) {
      const b = ec20CallButtons(callState({ phase, direction: '呼入' }));
      for (const key of ['dial', 'answer', 'reject', 'hangup'] as const) {
        if (!b[key].enabled) expect(b[key].reason.length).toBeGreaterThan(0);
      }
    }
  });

  it('模块门禁（P2 修复）：模块未就绪时 idle 拨号禁用并给真实原因（绝不伪造可点）', () => {
    // moduleGate=ec20OpenPanelGate 投影（唯一出处）：非 ready 一律禁拨
    const b = ec20CallButtons(callState({ phase: 'idle' }), { enabled: false, reason: '已停止' });
    expect(b.dial.enabled).toBe(false);
    expect(b.dial.reason).toBe('已停止');
  });

  it('模块门禁：ready（enabled）不收紧——idle 仍可拨号', () => {
    const b = ec20CallButtons(callState({ phase: 'idle' }), { enabled: true, reason: '' });
    expect(b.dial.enabled).toBe(true);
  });

  it('模块门禁不松 phase 门禁：incoming 时 dial 仍按 phase 原因禁用（模块 ready 也不放行）', () => {
    const b = ec20CallButtons(callState({ phase: 'incoming', direction: '呼入' }), {
      enabled: true,
      reason: '',
    });
    expect(b.dial.enabled).toBe(false);
    expect(b.dial.reason).toBe('来电振铃中，不能拨号');
  });

  it('模块门禁原因优先于空但让位 phase 原因：dialing 中模块断开 → 保留 phase 原因', () => {
    const b = ec20CallButtons(callState({ phase: 'dialing', direction: '呼出' }), {
      enabled: false,
      reason: '错误：串口断开',
    });
    expect(b.dial.enabled).toBe(false);
    expect(b.dial.reason).toBe('拨号进行中');
  });

  it('不传模块门禁 → 行为同旧（仅 phase 决定，向后兼容）', () => {
    const b = ec20CallButtons(callState({ phase: 'idle' }));
    expect(b.dial.enabled).toBe(true);
  });
});

/* ============================== ③ 拨号预检 ============================== */

describe('ec20CallDialValidationMessage（③：提示级预检，权威在主进程）', () => {
  const cases: Array<[string, string | null]> = [
    ['', '拨号号码不能为空'],
    ['13900001111', null],
    ['+8613900001111', null],
    ['*#06#', null],
    // 注入面：分号/换行/空格/引号/字母一律拒绝（与主进程白名单同口径）
    ['13900001111;', '拨号号码只允许数字、开头的 +、*、#（不得包含字母、分号、引号、空白）'],
    ['139 0001111', '拨号号码不得包含空白/换行'],
    ['139\n0001111', '拨号号码不得包含空白/换行'],
    ['abc', '拨号号码只允许数字、开头的 +、*、#（不得包含字母、分号、引号、空白）'],
    ['139"', '拨号号码只允许数字、开头的 +、*、#（不得包含字母、分号、引号、空白）'],
    // 紧急号码：110/119/120/911 硬禁用
    ['110', '紧急号码禁止用于拨号（请使用手机拨打）'],
    ['120', '紧急号码禁止用于拨号（请使用手机拨打）'],
    ['911', '紧急号码禁止用于拨号（请使用手机拨打）'],
    ['+86110', '紧急号码禁止用于拨号（请使用手机拨打）'],
    // 含紧急片段的正常手机号不误杀
    ['13911000000', null],
    ['13912000000', null],
    // 全零/无数字
    ['0000', '无效的拨号号码（全零）'],
    ['+++', '拨号号码必须包含数字'],
  ];
  for (const [input, want] of cases) {
    it(`dial=${JSON.stringify(input)} → ${JSON.stringify(want)}`, () => {
      expect(ec20CallDialValidationMessage(input)).toBe(want);
    });
  }
});

/* ============================== ④ 音频/录音诚实标签 ============================== */

describe('ec20CallAudioLabel / ec20CallRecordingLabel（④）', () => {
  it('audio 四态如实', () => {
    expect(ec20CallAudioLabel('off')).toBe('未启用');
    expect(ec20CallAudioLabel('starting')).toBe('启动中');
    expect(ec20CallAudioLabel('running')).toBe('双向音频');
    expect(ec20CallAudioLabel('failed')).toBe('音频失败');
  });

  it('recording=true → 「录音中」；false → 「未录音」（绝不伪造）', () => {
    expect(ec20CallRecordingLabel(true)).toBe('录音中');
    expect(ec20CallRecordingLabel(false)).toBe('未录音');
  });
});

/* ============================== ⑤ 时长投影 ============================== */

describe('ec20CallDurationText（⑤）', () => {
  it('startedAtMs → 「M:SS」（>1h 进 H:MM:SS）', () => {
    expect(ec20CallDurationText(1000, 61000)).toBe('1:00');
    expect(ec20CallDurationText(0, 3661000)).toBe('1:01:01');
  });
  it('null/未来/负值 → 0:00（不猜）', () => {
    expect(ec20CallDurationText(null, 1000)).toBe('0:00');
    expect(ec20CallDurationText(2000, 1000)).toBe('0:00');
    expect(ec20CallDurationText(undefined, 1000)).toBe('0:00');
  });
});

/* ============================== ⑥ 来电横幅投影 ============================== */

describe('ec20CallBannerView（⑥）', () => {
  it('phase=incoming → 横幅可见，带号码与接听/拒接', () => {
    const v = ec20CallBannerView(
      callState({ phase: 'incoming', direction: '呼入', number: '13900001111', callStatus: 'ringing' }),
    );
    expect(v.visible).toBe(true);
    expect(v.title).toContain('13900001111');
    expect(v.canAnswer).toBe(true);
    expect(v.canReject).toBe(true);
  });

  it('非 incoming（idle/active/dialing/answering）→ 横幅不可见', () => {
    for (const phase of ['idle', 'dialing', 'answering', 'active'] as const) {
      const v = ec20CallBannerView(callState({ phase, direction: '呼入', number: '1' }));
      expect(v.visible).toBe(false);
    }
  });

  it('phase=incoming 但 direction≠呼入 → 横幅不可见（文档承诺的方向守卫）', () => {
    for (const direction of ['呼出', null] as const) {
      const v = ec20CallBannerView(callState({ phase: 'incoming', direction, number: '1' }));
      expect(v.visible).toBe(false);
      expect(v.title).toBe('');
      expect(v.canAnswer).toBe(false);
      expect(v.canReject).toBe(false);
    }
  });

  it('number 缺失 → 「未知号码」（不编造）', () => {
    const v = ec20CallBannerView(callState({ phase: 'incoming', direction: '呼入', number: null }));
    expect(v.title).toContain('未知号码');
  });

  it('横幅文案不自称「系统通知可直接接听/拒接」', () => {
    const v = ec20CallBannerView(callState({ phase: 'incoming', direction: '呼入', number: '1' }));
    expect(v.title + (v.hint ?? '')).not.toMatch(/通知栏|系统通知可直接/);
  });
});

/* ============================== ⑦ 端点说明 ============================== */

describe('ec20CallAudioEndpointNote（⑦：不编造设备列表；A2 起与新自动口径一致）', () => {
  it('如实标「自动选择」与非 EC20/虚拟约束，并指向面板手动选择/恢复自动（契约更新 2026-11-25：自动口径=物理默认优先，旧「唯一非默认」措辞已随 hostAudioSelection 退役）', () => {
    const note = ec20CallAudioEndpointNote();
    expect(note).toMatch(/自动选择/);
    expect(note).toMatch(/EC20/);
    expect(note).toMatch(/虚拟/);
    expect(note).toMatch(/默认/);
    // 不得编造任何具体设备名/列表
    expect(note).not.toMatch(/Realtek|Speaker|Headset \d/i);
  });
});

/* ============================== ⑧ 终态结果投影 ============================== */

describe('ec20CallTerminalResultView（⑧：idle+终态才出结果条）', () => {
  it('idle + terminalStatus=busy → 「对方忙」（标签走 ec20CallStatusLabel 同口径）', () => {
    const v = ec20CallTerminalResultView(
      callState({ phase: 'idle', terminalStatus: 'busy', terminalReason: 'remote-busy', endMs: 1700000000000 }),
    );
    expect(v).not.toBeNull();
    expect(v?.label).toBe('对方忙');
    expect(v?.status).toBe('busy');
    expect(v?.endMs).toBe(1700000000000);
  });

  it('六种终态各如实出标签（绝不把 missed 说成「已接通」）', () => {
    const cases: Array<[string, string]> = [
      ['ended', '已接通'],
      ['missed', '未接'],
      ['rejected', '已拒接'],
      ['failed', '未接通'],
      ['busy', '对方忙'],
      ['no_answer', '无应答'],
    ];
    for (const [status, label] of cases) {
      const v = ec20CallTerminalResultView(
        callState({ phase: 'idle', terminalStatus: status as Ec20CallStateViewLike['terminalStatus'], endMs: 1 }),
      );
      expect(v?.label, status).toBe(label);
    }
  });

  it('非 idle 阶段（incoming/dialing/answering/active）→ null（不显示陈旧终态）', () => {
    for (const phase of ['incoming', 'dialing', 'answering', 'active'] as const) {
      const v = ec20CallTerminalResultView(
        callState({ phase, terminalStatus: 'busy', terminalReason: 'remote-busy', endMs: 1 }),
      );
      expect(v, phase).toBeNull();
    }
  });

  it('idle 但 terminalStatus 缺失/null → null（不臆造结果）', () => {
    expect(ec20CallTerminalResultView(callState({ phase: 'idle' }))).toBeNull();
    expect(ec20CallTerminalResultView(callState({ phase: 'idle', terminalStatus: null }))).toBeNull();
    // 最小兜底对象（无可选字段）同样安全
    expect(ec20CallTerminalResultView({ phase: 'idle' } as Ec20CallStateViewLike)).toBeNull();
  });

  it('endMs 缺失/null → endMs=null（不猜时刻）', () => {
    const v = ec20CallTerminalResultView(
      callState({ phase: 'idle', terminalStatus: 'ended', endMs: null }),
    );
    expect(v).not.toBeNull();
    expect(v?.endMs).toBeNull();
  });

  it('text 明示「上一条通话「<号码>」<状态>」（用户曾把「上一条：未接」误认作上一条短信——文案必须自带「通话」二字）', () => {
    const cases: Array<[string, string]> = [
      ['ended', '上一条通话「未知号码」已接通'],
      ['missed', '上一条通话「未知号码」未接'],
      ['rejected', '上一条通话「未知号码」已拒接'],
      ['failed', '上一条通话「未知号码」未接通'],
      ['busy', '上一条通话「未知号码」对方忙'],
      ['no_answer', '上一条通话「未知号码」无应答'],
    ];
    for (const [status, want] of cases) {
      const v = ec20CallTerminalResultView(
        callState({ phase: 'idle', terminalStatus: status as Ec20CallStateViewLike['terminalStatus'], endMs: 1 }),
      );
      expect(v?.text, status).toBe(want);
      // label 仍是裸终态标签（不并入前缀，双字段各司其职）
      expect(v?.label, status).not.toContain('上一条');
    }
  });

  /* ==================== 终态号码投影（terminalNumber） ==================== */

  describe('ec20CallTerminalResultView：terminalNumber 号码格式（上一条通话「<号码>」<状态>）', () => {
    it('terminalNumber 存在 → 「上一条通话「<号码>」<状态>」', () => {
      const v = ec20CallTerminalResultView(
        callState({
          phase: 'idle',
          terminalStatus: 'missed',
          terminalReason: 'remote-no-carrier',
          endMs: 1700000000000,
          terminalNumber: '13900001111',
        }),
      );
      expect(v?.text).toBe('上一条通话「13900001111」未接');
    });

    it('terminalNumber 为 null → 如实「未知号码」（不编造、不省略号码槽位）', () => {
      const v = ec20CallTerminalResultView(
        callState({
          phase: 'idle',
          terminalStatus: 'missed',
          terminalReason: 'remote-no-carrier',
          endMs: 1700000000000,
          terminalNumber: null,
        }),
      );
      expect(v?.text).toBe('上一条通话「未知号码」未接');
    });

    it('terminalNumber 为空串/空白 → 如实「未知号码」', () => {
      const v = ec20CallTerminalResultView(
        callState({
          phase: 'idle',
          terminalStatus: 'rejected',
          terminalReason: 'user-rejected',
          endMs: 1700000000000,
          terminalNumber: '  ',
        }),
      );
      expect(v?.text).toBe('上一条通话「未知号码」已拒接');
    });

    it('terminalNumber 为「未知」→ 如实「未知号码」（不把后端「未知」原样塞进引号）', () => {
      const v = ec20CallTerminalResultView(
        callState({
          phase: 'idle',
          terminalStatus: 'ended',
          terminalReason: 'remote-no-carrier',
          endMs: 1700000000000,
          terminalNumber: '未知',
        }),
      );
      expect(v?.text).toBe('上一条通话「未知号码」已接通');
    });

    it('六种终态各如实带号码槽位（绝不把号码丢掉）', () => {
      const cases: Array<[string, string]> = [
        ['ended', '上一条通话「13900001111」已接通'],
        ['missed', '上一条通话「13900001111」未接'],
        ['rejected', '上一条通话「13900001111」已拒接'],
        ['failed', '上一条通话「13900001111」未接通'],
        ['busy', '上一条通话「13900001111」对方忙'],
        ['no_answer', '上一条通话「13900001111」无应答'],
      ];
      for (const [status, want] of cases) {
        const v = ec20CallTerminalResultView(
          callState({
            phase: 'idle',
            terminalStatus: status as Ec20CallStateViewLike['terminalStatus'],
            terminalNumber: '13900001111',
            endMs: 1,
          }),
        );
        expect(v?.text, status).toBe(want);
      }
    });
  });
});

/* ============================== lastError 文案 ============================== */

describe('ec20CallLastErrorText', () => {
  it('lastError 原样透出；null → 空串', () => {
    expect(ec20CallLastErrorText(callState({ lastError: '拨号失败（CME:30）' }))).toBe('拨号失败（CME:30）');
    expect(ec20CallLastErrorText(callState())).toBe('');
  });
});
