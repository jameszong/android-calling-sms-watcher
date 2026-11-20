/**
 * 法院文书文件名分配与写盘防覆盖（纯函数，零 IO）。
 *
 * 2026-11-20 同名覆盖事故（任务书 §0/§1.1）：法院 API 把同一文书的连续两页
 * 各下发一个同名 PDF（执行异议申请书 059/060），旧实现整批共用 `_0`
 * （批量把 msgIdx 当 smsId）+ writeFileSync 直接覆盖 ⇒ 磁盘只剩后一页。
 *
 * 口径：
 *  - assignCourtFileNames：同批同名组按 API 顺序追加 _1/_2…；唯一名保持
 *    原名主体；绝不生成 _0；统一补 .pdf（先剥大小写不敏感的已有 .pdf）。
 *  - ensureUniqueFilePath：目标已存在 → _2/_3…（与 legalDocUpload 的
 *    ensureUniquePath 同口径），绝不覆盖；exists 谓词注入保持纯函数可测。
 */

/** Windows 非法文件名字符清洗（与下载器既有口径一致：非法字符 → _） */
export function sanitizeFileName(name: string): string {
  return String(name ?? '').replace(/[<>:"/\\|?*]/g, '_');
}

/** 剥掉尾部 .pdf 扩展（大小写不敏感；无则不剥） */
function stripPdfExt(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

/**
 * 同批文书名消歧：返回与输入等长的目标文件名数组（含 .pdf 扩展）。
 * 同名组（按清洗后 stem 判定）按 API 顺序追加 _1/_2…；唯一名不变。
 * @param docs API 返回的文书列表（name=法院文书名，wsbh=唯一编号可选透传）
 */
export function assignCourtFileNames(docs: Array<{ name: string; wsbh?: string }>): string[] {
  const stems = docs.map((d) => sanitizeFileName(stripPdfExt(String(d?.name ?? ''))));
  const total = new Map<string, number>();
  for (const s of stems) total.set(s, (total.get(s) ?? 0) + 1);
  const seen = new Map<string, number>();
  return stems.map((stem) => {
    const n = seen.get(stem) ?? 0;
    seen.set(stem, n + 1);
    const suffix = (total.get(stem) ?? 0) > 1 ? `_${n + 1}` : '';
    return `${stem}${suffix}.pdf`;
  });
}

/** path 段拼接（零依赖，避免本纯函数模块引 node:path 后测试语义绕弯） */
function joinPath(dir: string, base: string): string {
  if (!dir) return base;
  return dir.endsWith('\\') || dir.endsWith('/') ? dir + base : `${dir}\\${base}`;
}

/**
 * 目标目录内分配不冲突的文件路径：baseName 已存在 → stem_2/stem_3…
 * 绝不覆盖既有文件。
 * @param dir 目标目录
 * @param fileName 目标文件名（含扩展名）
 * @param exists 存在性谓词（生产 = fs.existsSync，测试注入假件保持纯函数）
 * @returns 最终可用完整路径
 */
export function ensureUniqueFilePath(
  dir: string,
  fileName: string,
  exists: (p: string) => boolean,
): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  let candidate = joinPath(dir, fileName);
  let counter = 2;
  while (exists(candidate)) {
    candidate = joinPath(dir, `${stem}_${counter}${ext}`);
    counter += 1;
    if (counter > 9999) {
      // 病态冲突兜底：时间戳片段保证唯一（与 legalDocUpload 同款逃脱口）
      candidate = joinPath(dir, `${stem}_${Date.now().toString(36)}${ext}`);
      break;
    }
  }
  return candidate;
}
