/**
 * 通信三屏共用的展示口径（④b，零依赖纯函数）——「一件事只允许一个出处」：
 * 方向 tag 配色与身份徽标 tag 配色在通话/短信/彩信三屏都会出现，组件只转发本模块。
 * （判定逻辑本身不在这里：身份卡文案唯一出口是 rendererUtil/identityDisplay。）
 */

/** 通话 direction 配色：自 App.vue directionTagType 逐字搬家（唯一原消费者=通话表） */
export function callDirectionTag(d: string | null | undefined): 'success' | 'warning' | 'danger' | 'info' {
  if (d === '呼入') return 'success';
  if (d === '呼出') return 'warning';
  if (d === '未接' || d === '拒接') return 'danger';
  return 'info';
}

/** 短信/彩信 direction 配色：App 旧模板内联三元 `接收 ? success : warning` 的收编 */
export function smsDirectionTag(d: string | null | undefined): 'success' | 'warning' {
  return d === '接收' ? 'success' : 'warning';
}

/** 身份卡徽标 → el-tag type（badge 语义值由 describeNumberIdentity 给出，色板只在这处） */
export function identityBadgeTag(badge: 'party' | 'unbound' | 'service'): 'success' | 'info' | 'warning' {
  if (badge === 'party') return 'success';
  if (badge === 'service') return 'warning';
  return 'info';
}
