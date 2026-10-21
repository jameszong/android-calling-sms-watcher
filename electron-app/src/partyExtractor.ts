/**
 * 原被告提取器（D12-2）：从短信正文或文书内容/文件名中提取原告和被告。
 *
 * 纯函数、零 IO、零 DB 依赖，配 Vitest 表驱动测试。
 */

export interface ExtractedParties {
  plaintiff: string | null;
  defendant: string | null;
}

/**
 * 清洗人名：去除前后空白、常见前缀/后缀噪声、截断到第一个标点/分隔符。
 * 多人时取第一个（按逗号/顿号/分号分割）。
 */
function cleanName(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  // 截断到常见分隔符：逗号、顿号、分号、句号、换行
  s = s.split(/[,，、;；。\n\r]/)[0].trim();
  // 截断到"诉被告"/"被申请"等关键词前
  s = s.split(/(?=诉[被]?告|被申请|被上诉)/)[0].trim();
  // 多人取第一个（顿号/逗号/和/与）
  s = s.split(/[,，、和与]/)[0].trim();
  // 去除常见前缀（标签残留）
  s = s.replace(/^(原告|申请人|上诉人|被告|被申请人|被上诉人)[：:\s]*/, '').trim();
  if (!s || s.length < 1) return null;
  return s;
}

/** 清理"诉"格式中原告可能携带的前缀噪声（如"关于"、"【法院名】"） */
function cleanSuitPlaintiff(raw: string): string | null {
  let s = cleanName(raw);
  if (!s) return null;
  // 去除"【...】"前缀（法院/机构名称括号标注）
  s = s.replace(/^【[^】]*】/, '').trim();
  // 去除"关于"、"因"等引导词
  s = s.replace(/^(?:关于|因|系)/, '').trim();
  return s || null;
}

/** 清理"诉"格式中被告可能携带的后缀噪声（如"服务合同"） */
function cleanSuitDefendant(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;

  // 先去除文书类型后缀（起诉状/答辩状等）— 在 cleanName 之前，避免 cleanName 的诉字分割干扰
  const docTypeRe = /起诉状|答辩状|上诉状|申请书|裁定书|判决书|调解书/;
  const docHit = docTypeRe.exec(s);
  if (docHit) {
    s = s.slice(0, docHit.index).trim();
  }

  // 去除案由关键词 — 从第一个出现位置截断
  const caseCauseRe = /民事纠纷|合同纠纷|服务合同|买卖合同|借款合同|租赁合同|劳动争议|劳务合同|侵权责任|损害赔偿|婚姻家庭|继承纠纷|房产纠纷|物权纠纷|知识产权|经营合同|合伙协议|合同|纠纷|一案|案/;
  const causeHit = caseCauseRe.exec(s);
  if (causeHit) {
    s = s.slice(0, causeHit.index).trim();
  }

  // 再走通用清理（标点截断、多人取一等）
  s = s.split(/[,，、;；。\n\r]/)[0].trim();
  s = s.split(/[,，、和与]/)[0].trim();
  if (!s || s.length < 1) return null;

  // 兜底：个人名通常不超过 5 字符，超出说明噪声未清干净
  if (s.length > 5 && !s.endsWith('公司') && !s.endsWith('集团') && !s.endsWith('中心')) return null;
  return s || null;
}

/**
 * 从文本中提取原告和被告。
 *
 * 匹配策略（按优先级）：
 *  1. "原告[：:]XXX" / "被告[：:]XXX" 格式（法院通知/起诉状常见）
 *  2. "XXX诉XXX纠纷" 格式（短信中常见）
 *  3. "上诉人[：:]XXX" / "被上诉人[：:]XXX" 格式（二审文书）
 */
export function extractPartiesFromText(text: string): ExtractedParties {
  if (!text) return { plaintiff: null, defendant: null };

  let plaintiff: string | null = null;
  let defendant: string | null = null;

  // 策略 1：标签+冒号格式（"原告：XXX"、"被告:XXX"、"申请人：XXX"、"被上诉人：XXX"）
  // 前缀分隔符：行首、换行、中英文逗号、句号、分号；后接可选空白
  const labelRe = /(?:^|[\n，。,;；])\s*(原告|申请人|上诉人)[：:]\s*([^\n,，、;；。]{1,30})/m;
  const labelMatch = labelRe.exec(text);
  if (labelMatch) {
    plaintiff = cleanName(labelMatch[2]);
  }

  const defLabelRe = /(?:^|[\n，。,;；])\s*(被告|被申请人|被上诉人)[：:]\s*([^\n,，、;；。]{1,30})/m;
  const defLabelMatch = defLabelRe.exec(text);
  if (defLabelMatch) {
    defendant = cleanName(defLabelMatch[2]);
  }

  // 策略 2：XXX诉XXX格式（仅当策略1未完全命中时使用）
  if (!plaintiff || !defendant) {
    // 正则宽松匹配 + 后处理清理噪声
    // 后缀：纠纷/一案/案（常见） OR 文件扩展名 OR 字符串结尾（兜底）
    // 注意：诉 后不能紧跟 讼（避免「诉讼」被误拆为「X 诉 Y」）
    const suitRe = /([^\s，。、；]{1,15}?)\s*诉\s*(?!讼)([^\s，。、；]{1,20}?)(?:纠纷|一案|案|\.[a-zA-Z]|$)/;
    const suitMatch = suitRe.exec(text);
    if (suitMatch) {
      if (!plaintiff) plaintiff = cleanSuitPlaintiff(suitMatch[1]);
      if (!defendant) defendant = cleanSuitDefendant(suitMatch[2]);
    }
  }

  return { plaintiff, defendant };
}

/**
 * 从短信正文提取原被告。
 */
export function extractPartiesFromSms(content: string): ExtractedParties {
  return extractPartiesFromText(content);
}

/**
 * 从文书内容或文件名提取原被告。
 *
 * 文件名优先匹配"XXX诉XXX"格式（起诉状文件名常见此格式）。
 * 如果有文件内容（text），同时从内容中提取。
 */
export function extractPartiesFromDocument(text: string, fileName?: string): ExtractedParties {
  // 先清理文件名：去掉文书类型后缀和扩展名，避免干扰正则匹配
  let cleanedFileName = fileName ?? '';
  // 去掉扩展名（.pdf, .docx 等）
  cleanedFileName = cleanedFileName.replace(/\.\w{1,5}$/, '');
  // 去掉文书类型后缀（起诉状/答辩状/判决书等）
  cleanedFileName = cleanedFileName.replace(/(?:民事|刑事|行政)?(?:起诉状|答辩状|上诉状|申请书|裁定书|判决书|调解书|通知书)$/, '');

  // 从清理后的文件名尝试提取
  const fromName = cleanedFileName ? extractPartiesFromText(cleanedFileName) : { plaintiff: null, defendant: null };
  // 再从内容尝试
  const fromText = text ? extractPartiesFromText(text) : { plaintiff: null, defendant: null };

  return {
    plaintiff: fromName.plaintiff ?? fromText.plaintiff,
    defendant: fromName.defendant ?? fromText.defendant,
  };
}
