'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadWeb, plain } = require('./web-source.cjs');

const questions = [
  '1. 测量温度用什么工具？', 'A. 温度计', 'B. 秒表',
  '2. 测量时间用什么工具？', 'A. 直尺', 'B. 秒表',
].join('\n');
const ocrAnswers = [
  '1. 【答案】A', '', '【解析】温度计用于测量温度。', '读数前应等待示数稳定。', '',
  '2【答案】B', '解析：', '第二题的解析是秒表用于测量时间。',
].join('\n');

function answersAndAnalysis(result) {
  return plain(result.questions.map(({ answer, analysis }) => [answer, analysis]));
}

test('双文件将独立标签及 OCR 续行合并到同一个匹配答案', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(questions);
  for (const mode of ['auto', 'group', 'number', 'number-strict', 'order']) {
    const { result } = api.resolveDualAnswerCandidates(input, ocrAnswers, mode);
    assert.deepEqual(answersAndAnalysis(result), [
      [['A'], '答案：A。温度计用于测量温度。\n读数前应等待示数稳定。'],
      [['B'], '答案：B。第二题的解析是秒表用于测量时间。'],
    ], mode);
  }
});

test('集中编号解析按题号配对，保留题目文件原有解析及输入对象', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(questions);
  input[0].analysis = '题目原有解析';
  const answers = ['1. A', '2. B', '解析', '2. 秒表测时间。', '续行。', '1. 温度计测温度。'].join('\n');
  const { result } = api.resolveDualAnswerCandidates(input, answers);
  assert.deepEqual(answersAndAnalysis(result), [[['A'], '答案：A。题目原有解析'], [['B'], '答案：B。秒表测时间。\n续行。']]);
  assert.equal(input[1].analysis, '');
});

test('同行解析与下一题答案不会混在一起', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(questions);
  const answers = ['2. 答案：B 解析：秒表测时间。', '续行。', '1. 【答案】A【解析】温度计测温度。'].join('\n');
  const { result } = api.resolveDualAnswerCandidates(input, answers, 'number');
  assert.deepEqual(answersAndAnalysis(result), [[['A'], '答案：A。温度计测温度。'], [['B'], '答案：B。秒表测时间。\n续行。']]);
});

test('紧凑答案表后的无号说明不能只归给最后一题，同号条目有歧义时留空', () => {
  const { api } = loadWeb();
  const ambiguous = ['1. A 2. B', '【解析】两题共用的说明。', '1. B', '解析', '1. 不确定属于哪条。'].join('\n');
  const entries = api.parseAnswerEntries(ambiguous);
  assert.deepEqual(plain(entries.map(({ number, answer, explicitAnalysis }) => [number, answer, explicitAnalysis || ''])), [
    ['1', ['A'], ''], ['2', ['B'], ''], ['1', ['B'], ''],
  ]);
});

test('重复题号带有明确题型时解析跟随分组；没有独立解析的紧凑答案不生成解析', () => {
  const { api } = loadWeb();
  const text = [
    '一、单选题', '1. 测量温度用什么工具？', 'A. 温度计', 'B. 秒表',
    '二、多选题', '1. 以下哪些是计时工具？', 'A. 沙漏', 'B. 秒表', 'C. 直尺',
  ].join('\n');
  const answers = [
    '二、多选题', '1. AB', '解析：两者都能计时。', '一、单选题', '1. A', '解析：温度计测温度。',
  ].join('\n');
  const grouped = api.resolveDualAnswerCandidates(api.parseTextQuestions(text), answers, 'group');
  assert.deepEqual(answersAndAnalysis(grouped.result), [
    [['A'], '答案：A。温度计测温度。'], [['A', 'B'], '答案：AB。两者都能计时。'],
  ]);

  const compact = api.resolveDualAnswerCandidates(api.parseTextQuestions(questions), '1【答案】A 2【答案】B');
  assert.deepEqual(answersAndAnalysis(compact.result), [[['A'], ''], [['B'], '']]);
});

test('独立解析中的编号步骤保留至下一条真实答案', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(questions);
  const answers = [
    '1. A', '【解析】测温步骤如下。', '1. 检查温度计。', '2. 等待读数稳定。', '2【答案】B', '解析：秒表测时间。',
  ].join('\n');
  assert.deepEqual(answersAndAnalysis(api.resolveDualAnswerCandidates(input, answers).result), [
    [['A'], '答案：A。测温步骤如下。\n1. 检查温度计。\n2. 等待读数稳定。'], [['B'], '答案：B。秒表测时间。'],
  ]);
});

test('空解析标签后直接列出步骤，以后续新答案和已知题号区分集中解析', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(questions);
  const answers = ['1. A', '解析：', '1. 检查温度计。', '2. 等待读数稳定。', '2【答案】B', '解析：秒表测时间。'];
  assert.deepEqual(answersAndAnalysis(api.resolveDualAnswerCandidates(input, answers.join('\n')).result), [
    [['A'], '答案：A。1. 检查温度计。\n2. 等待读数稳定。'], [['B'], '答案：B。秒表测时间。'],
  ]);

  const sections = ['1. A', '2. B', '解析：', '1. 温度计测温度。', '2. 秒表测时间。', '3【答案】C'];
  const entries = api.parseAnswerEntries(sections.join('\n'));
  assert.deepEqual(plain(entries.map((entry) => entry.explicitAnalysis || '')), ['温度计测温度。', '秒表测时间。', '']);
});

test('混用逐题与紧凑答案时，胜出的解析来源仍保留可唯一关联的显式解析', () => {
  const { api } = loadWeb();
  const input = api.parseTextQuestions(`${questions}\n3. 长度用什么测？\nA. 尺子\nB. 秒表`);
  const answers = ['1. 【答案】A', '解析：温度计测温度。', '2【答案】B 3【答案】A'].join('\n');
  assert.deepEqual(answersAndAnalysis(api.resolveDualAnswerCandidates(input, answers).result), [
    [['A'], '答案：A。温度计测温度。'], [['B'], ''], [['A'], ''],
  ]);
});
