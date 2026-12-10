// 解析独立答案表、匹配题号，并区分原文题干和答案区条目。
(() => {
  'use strict';

  /** @typedef {{ number: string, group: string, answer: string[], raw: string, explicitAnalysis?: string }} AnswerEntry */
  /** @typedef {Map<string, AnswerEntry | null>} AnswerNumberIndex */
  /** @typedef {(line: string) => string[]} SplitAnswer */
  /**
   * @typedef {object} AnswerParseRules
   * @property {SplitAnswer} splitAnswer
   * @property {SplitAnswer} splitTextAnswer
   * @property {(line: string) => string} getHeadingType
   * @property {(line: string) => boolean} isImportNoiseLine
   */
  /**
   * @typedef {object} AnswerMatchRules
   * @property {(group: string) => string} normGroup
   * @property {(value: string) => boolean} isRawJudgeSymbolAnswer
   * @property {(value: string) => boolean} isJudgeSymbolAnswer
   */
  /**
   * @typedef {object} SourceNumberRules
   * @property {AnswerParseRules['getHeadingType']} getHeadingType
   * @property {AnswerParseRules['isImportNoiseLine']} isImportNoiseLine
   * @property {(line: string) => boolean} isOptionLine
   * @property {(line: string) => boolean} isAnswerLine
   * @property {(line: string) => boolean} isAnalysisLine
   * @property {(line: string) => {number: number} | null} getNumberedTypeQuestionLineV592
   * @property {(line: string) => {number: string} | null} getNumberedTypeQuestionHeader
   */
  /**
   * @typedef {object} AnswerMatchQuestion
   * @property {string} [type]
   * @property {string} [category]
   * @property {string} [group]
   * @property {ReadonlyArray<{key: string | number}>} [options]
   */

  // 只有答案数量等于区间题量时，才能按区间展开对应题号。
  /** @param {string} line */
  function parseAnswerRange(line) {
    // 1-10：D A A B C D A C B D
    const range = line.match(/^\s*(\d+)\s*[-~—至到]\s*(\d+)\s*[:：]\s*(.+)$/);
    if (!range) {
      return null;
    }

    const start = Number(range[1]);
    const end = Number(range[2]);
    // 区间内的答案以连续空白分隔，每个片段对应一道题。
    const tokens = range[3].trim().split(/\s+/).filter(Boolean);
    return tokens.length === end - start + 1 ? { start, tokens } : null;
  }

  // 保留一行内多组题号和答案的匹配顺序，供调用方判断是否成立。
  /**
   * @param {string} line
   * @param {RegExp} pattern
   */
  function collectAnswerPairs(line, pattern) {
    const pairs = [];
    let match;
    while ((match = pattern.exec(line))) {
      pairs.push({ number: match[1], ans: match[2] });
    }

    return pairs;
  }

  // 先解析紧凑字母答案表，缺少足够的匹配证据时再尝试通用答案表。
  /** @param {string} line */
  function parseAnswerPairs(line) {
    // 一行多个：1B 2C 3B ... / 1.D 2.A 3.A 4.B 5.C
    // v58.1：优先识别“题号 + 字母答案”的紧凑答案表，避免把 28 B 误拆成 2:8。
    const compactLetterRe = /(?:^|\s)(\d{1,4})\s*([A-Ha-h])(?=\s*(?:\d{1,4}\s*[A-Ha-h]|$))/g;
    const compactLetterPairs = collectAnswerPairs(line, compactLetterRe);
    if (compactLetterPairs.length >= 2) {
      return compactLetterPairs;
    }

    // 匹配带可选题号标点和答案前缀的字母、数字或判断答案。
    const pairRe = /(?:第\s*)?(\d+)\s*(?:题)?\s*[.、．:：]?\s*(?:答案|正确答案|参考答案)?\s*[:：]?\s*([A-Ha-h]{1,8}|[1-9]{1,7}|对|错|正确|错误|√|✓|✔|×|X|x|v|V|T|F|True|False)(?=\s|$|\d+[.、．:：])/g;
    return collectAnswerPairs(line, pairRe);
  }

  // 识别单条答案或待续的题号；只识别到题号时将答案标为空。
  /**
   * @param {string} line
   * @param {SplitAnswer} splitAnswer
   * @param {string} pendingNumber
   */
  function parseSingleAnswerLine(line, splitAnswer, pendingNumber) {
    // 第1题：D / 1. D / 1 答案：A、C、D
    const one = line.match(/^\s*(?:第\s*)?(\d+)\s*(?:题)?\s*[.、．:：]?\s*(?:答案|正确答案|参考答案|标准答案|参考要点|答题要点)?\s*[:：]?\s*(.+?)\s*$/);
    if (one) {
      const answer = one[2].trim();
      if (splitAnswer(answer).length) {
        return { number: one[1], answer };
      }
    }

    // 只有题号，下一行是答案
    const numberOnly = line.match(/^\s*(?:第\s*)?(\d+)\s*(?:题)?[.、．:：]?\s*$/);
    if (numberOnly) {
      return { number: numberOnly[1], answer: null };
    }

    // 答案：D，没有题号，按顺序使用
    const answerOnly = line.match(/^(?:答案|正确答案|参考答案|标准答案)\s*[:：]?\s*(.+)$/);
    if (answerOnly) {
      return { number: pendingNumber, answer: answerOnly[1] };
    }

    // 只有答案，按顺序使用
    if (splitAnswer(line).length && /^([A-Ha-h]{1,8}|[1-9]{1,7}|对|错|正确|错误|√|✓|✔|×|X|x|v|V|T|F|True|False)$/.test(line)) {
      return { number: pendingNumber, answer: line };
    }

    return null;
  }

  // 仅在有明确标签时从答案行切出解析，题目或答案正文里的普通“解析”一词保持原样。
  const analysisLabel = /(?:【\s*(?:答案解析|试题解析|解析|分析|详解)\s*】|\[\s*(?:答案解析|试题解析|解析|分析|详解)\s*\])\s*[:：]?\s*|(?:答案解析|试题解析|解析|分析|详解)(?:\s*[:：]\s*|$)/;
  // 同一种“1. 正文”在集中解析表示题号，在单题解析里也可能是解题步骤。
  const numberedText = /^(?:第\s*)?(\d{1,4})(?:\s*题)?\s*[.、．:：)）]\s*(\S.*)$/;
  // 题号或答案表头会结束上一题的解析。
  const tableHeading = /^(?:题号|正确答案|参考答案|标准答案|答案)\s*(?:[:：]|\s|$)/;

  // 同行已出现下一条带编号答案时，整行交给紧凑答案区识别，不把后题内容作为前题解析。
  const embeddedAnswer = /\d{1,4}\s*(?:题)?\s*[.、．:：]?\s*(?:[【[]\s*(?:正确答案|参考答案|标准答案|答案)\s*[】\]]|(?:正确答案|参考答案|标准答案|答案)\s*[:：])/;

  // 解析只紧随其所属条目，遇到下一答案、题型或栏目即交回外层处理。
  /**
   * @param {string[]} lines
   * @param {number} start
   * @param {string} firstLine
   * @param {AnswerParseRules} rules
   * @param {boolean} [numberedSection]
   */
  function readAnalysisBody(lines, start, firstLine, rules, numberedSection = false) {
    const body = firstLine ? [firstLine] : [];
    let next = start;
    while (next < lines.length) {
      const line = lines[next];
      // 下一行以选项开头的编号段落是另一道题的题干，不能并入本题的解析步骤。
      const nextIsOption = /^[A-H][.、．:：)）]/i.test(lines[next + 1] || '');
      const nextNumberedItem = numberedText.test(line) && (numberedSection || nextIsOption);
      if (nextNumberedItem || tableHeading.test(line) || embeddedAnswer.test(line)
        || parseAnswerRange(line) || parseAnswerPairs(line).length >= 2
        || rules.getHeadingType(line) || rules.isImportNoiseLine(line)
        || analysisLabel.exec(line)?.index === 0 || parseSingleAnswerLine(line, rules.splitAnswer, '')) {
        break;
      }

      body.push(line);
      next += 1;
    }

    return { text: body.join('\n'), next };
  }

  // 集中解析通过明确题号回查，跨分组重号、无对应答案时保留未绑定状态。
  /**
   * @param {string[]} lines
   * @param {number} start
   * @param {AnswerNumberIndex} uniqueByNumber
   * @param {AnswerParseRules} rules
   */
  function readNumberedAnalyses(lines, start, uniqueByNumber, rules) {
    let index = start;
    while (index < lines.length) {
      const line = lines[index];
      const numbered = numberedText.exec(line);
      if (!numbered || rules.getHeadingType(line) || parseSingleAnswerLine(line, rules.splitAnswer, '')) {
        break;
      }

      const body = readAnalysisBody(lines, index + 1, numbered[2], rules, true);
      const entry = uniqueByNumber.get(numbered[1]);
      if (entry && !entry.explicitAnalysis) {
        entry.explicitAnalysis = body.text;
      }

      index = body.next;
    }

    return index;
  }

  // 空标签后的纯编号列表也可能是集中解析，只有后面出现新答案、步骤连续且未指向其他已答题时才归入当前题。
  /**
   * @param {string[]} lines
   * @param {number} start
   * @param {number} end
   * @param {AnswerEntry} entry
   * @param {AnswerNumberIndex} uniqueByNumber
   * @param {AnswerParseRules} rules
   */
  function isLocalStepList(lines, start, end, entry, uniqueByNumber, rules) {
    const following = parseSingleAnswerLine(lines[end] || '', rules.splitAnswer, '');
    if (!following?.answer || !following.number || uniqueByNumber.has(following.number)) {
      return false;
    }

    let expectedStep = 1;
    for (let index = start; index < end; index += 1) {
      const numbered = numberedText.exec(lines[index]);
      if (numbered) {
        const number = numbered[1];
        const pointsToOtherAnswer = uniqueByNumber.has(number) && uniqueByNumber.get(number) !== entry;
        if (Number(number) !== expectedStep || pointsToOtherAnswer) {
          return false;
        }

        expectedStep += 1;
      }
    }

    return true;
  }

  // OCR 可能将标签、正文和续行打散；仅首条明确标签与紧邻的一条答案建立关联。
  /**
   * @param {AnswerEntry} entry
   * @param {string[]} lines
   * @param {number} index
   * @param {string | null} inlineBody
   * @param {AnswerParseRules} rules
   * @param {AnswerNumberIndex} uniqueByNumber
   */
  function attachFollowingAnalysis(entry, lines, index, inlineBody, rules, uniqueByNumber) {
    let firstLine = inlineBody;
    let start = index + 1;
    if (firstLine == null) {
      const nextLine = lines[start] || '';
      const label = analysisLabel.exec(nextLine);
      if (label?.index !== 0) {
        return index;
      }

      firstLine = nextLine.slice(label[0].length);
      start += 1;
    }

    const body = readAnalysisBody(lines, start, firstLine.trim(), rules);
    if (!body.text) {
      return index;
    }

    const startsWithNumberedStep = !firstLine.trim() && numberedText.test(lines[start]);
    if (startsWithNumberedStep && !isLocalStepList(lines, start, body.next, entry, uniqueByNumber, rules)) {
      return index;
    }

    entry.explicitAnalysis = body.text;
    return body.next - 1;
  }

  // 按分组保留答案和原始输入，题号单独成行时等待随后出现的答案。
  /**
   * @param {string} normalizedText
   * @param {AnswerParseRules} rules
   */
  function parseAnswerEntries(normalizedText, rules) {
    const {
      isImportNoiseLine,
      getHeadingType,
      splitAnswer,
      splitTextAnswer,
    } = rules;
    const lines = normalizedText.split('\n').map((line) => line.trim()).filter(Boolean);
    /** @type {AnswerEntry[]} */
    const entries = [];
    // 单独的集中解析只有题号；同号的答案无论分组如何都不能在这种格式下唯一定位。
    /** @type {AnswerNumberIndex} */
    const uniqueByNumber = new Map();
    let group = '';
    let pendingNumber = '';
    // 先尝试客观题答案，失败后保留可识别的文本答案。
    /**
     * @param {string | number} number
     * @param {string} answer
     * @param {string} [entryGroup]
     */
    const push = (number, answer, entryGroup = group) => {
      const choices = splitAnswer(answer);
      const finalAnswer = choices.length ? choices : splitTextAnswer(answer);
      if (finalAnswer.length) {
        const entry = { number: String(number || ''), group: entryGroup || '', answer: finalAnswer, raw: answer };
        entries.push(entry);
        uniqueByNumber.set(entry.number, uniqueByNumber.has(entry.number) ? null : entry);
        return entry;
      }

      return null;
    };

    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index];
      const label = analysisLabel.exec(raw);
      if (label?.index === 0 && raw.slice(label[0].length).trim() === '') {
        index = readNumberedAnalyses(lines, index + 1, uniqueByNumber, rules) - 1;
        continue;
      }

      if (isImportNoiseLine(raw)) {
        continue;
      }

      const heading = getHeadingType(raw);
      if (heading) {
        group = heading;
        pendingNumber = '';
        continue;
      }

      // 去掉列表项目符号及其后的空白，便于读取题号。
      let line = raw.replace(/^[-•●]\s*/, '').trim();
      // v58.1：修复答案表中“28 B29 B”这类缺少空格的紧凑粘连。
      line = line.replace(/(\d{1,4})\s*([A-Ha-h])(?=\d{1,4}\s*[A-Ha-h])/g, '$1$2 ');
      const range = parseAnswerRange(line);
      if (range) {
        range.tokens.forEach((token, index) => push(range.start + index, token));

        continue;
      }

      const inlineLabel = analysisLabel.exec(line);
      const answerLine = inlineLabel ? line.slice(0, inlineLabel.index).trim() : line;
      const inlineBody = inlineLabel ? line.slice(inlineLabel.index + inlineLabel[0].length) : null;
      if (inlineBody && embeddedAnswer.test(inlineBody)) {
        continue;
      }

      const hits = parseAnswerPairs(answerLine);
      if (hits.length >= 2) {
        hits.forEach((entry) => push(entry.number, entry.ans));

        continue;
      }

      const single = parseSingleAnswerLine(answerLine, splitAnswer, pendingNumber);
      if (single) {
        if (single.answer === null) {
          pendingNumber = single.number;
        } else {
          const entry = push(single.number, single.answer);
          pendingNumber = '';
          if (entry) {
            index = attachFollowingAnalysis(entry, lines, index, inlineBody, rules, uniqueByNumber);
          }
        }
      }
    }

    return entries;
  }

  /** @param {AnswerEntry} entry */
  function isAmbiguousF(entry) {
    return entry.answer?.length === 1 && String(entry.answer[0]).toUpperCase() === 'F';
  }

  // 重号先按题型分组找答案，再按已有答案结构择优，最后按模式决定是否回退。
  /**
   * @template {AnswerEntry} T
   * @param {readonly T[]} candidates
   * @param {AnswerMatchQuestion} question
   * @param {string} mode
   * @param {AnswerMatchRules} rules
   */
  function findNumberedAnswer(candidates, question, mode, rules) {
    const { normGroup, isRawJudgeSymbolAnswer, isJudgeSymbolAnswer } = rules;
    let hit = null;
    if (candidates.length) {
      const questionGroup = normGroup(question.category || question.group || question.type || '');
      hit = candidates.find((entry) => normGroup(entry.group) === questionGroup) || null;

      if (!hit && question.type === 'judge') {
        // 同号答案里的 F 也可能是第六个选项，优先使用 True、False 或对错符号。
        hit = candidates.find((entry) => normGroup(entry.group) === 'judge')
          || candidates.find((entry) => !isAmbiguousF(entry) && (isRawJudgeSymbolAnswer(entry.raw)
            || (entry.answer || []).some((answer) => isJudgeSymbolAnswer(answer))))
          || candidates.find(isAmbiguousF) || null;
      }

      if (!hit && question.type === 'multiple') {
        hit = candidates.find((entry) => normGroup(entry.group) === 'multiple'
          || ((entry.answer || []).join('').length > 1 && !isRawJudgeSymbolAnswer(entry.raw))) || null;
      }

      if (!hit && question.type === 'single') {
        // 单个字母或选项序号可作为单选候选，只有题目实际有 F 选项时才接受这个双义标记。
        const singleChoice = /^[A-H1-9]$/;
        const hasOptionF = (question.options || []).some((option) => String(option.key).toUpperCase() === 'F');
        hit = candidates.find((entry) => normGroup(entry.group) === 'single'
          || ((entry.answer || []).length === 1 && singleChoice.test(String(entry.answer[0] || ''))
            && (!isRawJudgeSymbolAnswer(entry.raw) || (hasOptionF && isAmbiguousF(entry))))) || null;
      }

      if (!hit) {
        // 重复题号场景下不要把单选/多选答案强行套给判断题；宁可留给预览区标异常，也不要静默错配。
        hit = (candidates.length === 1 || mode === 'number-strict') ? candidates[0] : null;
      }
    }

    return hit;
  }

  // 识别看似带题号的答案或解析行，避免误计为正文中的新题。
  /** @param {string} line */
  function isSourceAnswerEntryLine(line) {
    const raw = String(line || '').trim();
    // 匹配题号后显式标注答案、参考答案或解析的行。
    if (/^\s*\d{1,4}\s*[.、．:：]\s*(?:【|\[)?\s*(?:答案|正确答案|参考答案|标准答案|解析|答案解析|试题解析)\s*(?:】|\])?\s*[:：]?/i.test(raw)) {
      return true;
    }

    // 匹配题号后紧跟选项字母及解析标记或行尾的紧凑答案。
    if (/^\s*\d{1,4}\s*[.、．:：]\s*[A-Ha-h]{1,8}(?:\s*(?:【|\[)\s*(?:解析|答案解析)\s*(?:】|\])|[。．、，,；;：:]|\s*$)/.test(raw)) {
      return true;
    }

    return false;
  }

  // 排除章节、选项和答案后再识别原文题号，缺少明确题号时返回零。
  /**
   * @param {string} line
   * @param {SourceNumberRules} rules
   */
  function sourceQuestionNumberFromLine(line, rules) {
    const raw = String(line || '').trim();
    const isNotQuestion = !raw || rules.isOptionLine(raw) || rules.isAnswerLine(raw)
      || rules.isAnalysisLine(raw) || isSourceAnswerEntryLine(raw)
      || rules.getHeadingType(raw) || rules.isImportNoiseLine(raw);
    if (isNotQuestion) {
      return 0;
    }

    const typed = rules.getNumberedTypeQuestionLineV592(raw);
    if (typed) {
      return Number(typed.number) || 0;
    }

    const header = rules.getNumberedTypeQuestionHeader(raw);
    if (header) {
      return Number(header.number) || 0;
    }

    // 识别“第12题：”或“12、”等依靠标点界定的题号。
    const punctuated = raw.match(/^\s*(?:第\s*)?(\d{1,4})\s*(?:题)?[、.．:：]/);
    // 普通带标点的题号未命中时，再识别圆括号或方括号包住的开头数字。
    const match = punctuated || raw.match(/^\s*[（(【[]\s*(\d{1,4})\s*[）)】\]]/);
    return match ? Number(match[1]) || 0 : 0;
  }

  const api = Object.freeze({
    parseAnswerEntries, findNumberedAnswer, sourceQuestionNumberFromLine,
  });
  /** @type {typeof globalThis & { ShirohaTextAnswers?: typeof api }} */ (globalThis).ShirohaTextAnswers = api;
})();
