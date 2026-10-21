/**
 * 案件自动命名（D12-3）：根据原告、被告、案由生成案件名称。
 *
 * 纯函数、零 IO 依赖。
 *
 * 格式：{原告}诉{被告}{案由}纠纷
 * 例："张三诉李四服务合同纠纷"
 */

/**
 * 生成案件名称。
 *
 * 规则：
 *  - 有原告有被告有案由 → "{原告}诉{被告}{案由}纠纷"
 *  - 有原告有被告无案由 → "{原告}诉{被告}纠纷"
 *  - 只有原告无被告    → null（信息不足，保留"未命名案件"）
 *  - 都没有            → null
 *
 * @returns 生成的案件名，或 null（表示无法生成，保留现有 title）
 */
export function generateCaseName(
  plaintiff: string | null,
  defendant: string | null,
  cause: string | null,
): string | null {
  if (!plaintiff) return null;
  if (!defendant) return null;

  const p = plaintiff.trim();
  const d = defendant.trim();
  if (!p || !d) return null;

  // 去重：案由去掉末尾的"纠纷"二字，避免"{案由}纠纷纠纷"
  let causePart = '';
  if (cause) {
    const c = cause.trim();
    if (c) {
      const stripped = c.replace(/纠纷$/, '');
      causePart = stripped + '纠纷';
    }
  }

  return causePart ? `${p}诉${d}${causePart}` : `${p}诉${d}纠纷`;
}

/**
 * 判断现有 title 是否需要自动生成（即 title 为"空"状态）。
 *
 * @returns true 表示 title 可被自动命名覆盖
 */
export function isTitleUnnamed(title: string | null | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  return t === '' || t === '未命名案件';
}
