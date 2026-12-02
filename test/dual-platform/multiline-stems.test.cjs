'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadWeb, plain } = require('./web-source.cjs');

const tableLines = [
  '【DOCX表格开始】',
  '| 项目 | 数值 |',
  '| --- | --- |',
  '| 温度 | 25 |',
  '| 气压 | 10 |',
  '【DOCX表格结束】',
];
const stem = ['阅读下表。', ...tableLines, '表中温度是多少？'].join('\n');
const options = [{ key: 'A', text: '25' }, { key: 'B', text: '30' }];
const question = { id: 'q-table', type: 'single', question: stem, options, answer: ['A'] };
const codeStem = ['第一段  ', '', '阅读代码：', '```sh', '\tprintf hello', '  echo done', '```'].join('\n');

test('题干归一化与 JSON 及跨端备份往返保留 DOCX 表格行和列', () => {
  const { api, context } = loadWeb();
  const normalized = api.normalizeQuestion(question);
  const bank = { id: 'bank', name: '多行题干', questions: [normalized] };
  const exported = api.serializeBankForCrossExportV53(bank);
  const view = context.ShirohaQuestionView.create({});
  for (const payload of [{ questions: [question] }, { banks: [exported] }]) {
    const restored = api.normalizeBackupPayloadV23(JSON.parse(JSON.stringify(payload)), '题库.json');
    const [entry] = restored.banks[0].questions;
    assert.equal(entry.question, stem);
    assert.deepEqual(plain(entry.answer), ['A']);
    assert.deepEqual(plain(view.parseDocxMarkdownTableBlockV55(entry.question)), [
      ['项目', '数值'], ['温度', '25'], ['气压', '10'],
    ]);
  }
});

test('结构化题干保留段落、制表符、代码缩进和 Markdown 硬换行，去重仍忽略排版', () => {
  const { api } = loadWeb();
  const source = { type: 'short', question: codeStem.replaceAll('\n', '\r\n'), answer: ['示例'] };
  const normalized = api.normalizeQuestion(source);
  assert.equal(normalized.question, codeStem);
  assert.equal(api.normalizeQuestion(normalized).question, codeStem);
  assert.equal(normalized.normalized, api.normalizeQuestion({ ...source, question: codeStem.replace(/\s+/g, ' ') }).normalized);
});

test('文本导入的标准、紧凑和自动策略保持 DOCX 表格与前后提问', () => {
  const { api } = loadWeb();
  const source = [`1. ${stem}`, 'A. 25', 'B. 30', '答案：A'].join('\r\n');
  for (const strategy of ['standard', 'compact', 'auto']) {
    const parsed = api.parseTextQuestions(source, strategy);
    assert.equal(parsed.length, 1, strategy);
    assert.equal(parsed[0].question, stem, strategy);
    assert.deepEqual(plain(parsed[0].answer), ['A']);
  }
});

test('粘贴带代码围栏的题目保留段落、硬换行和代码缩进', () => {
  const { api } = loadWeb();
  const source = [`1. ${codeStem}`, 'A. 甲', 'B. 乙', '答案：A'].join('\r\n');
  for (const strategy of ['standard', 'compact', 'auto', 'volume']) {
    const [entry] = api.parseTextQuestions(source, strategy);
    assert.equal(entry.question, codeStem, strategy);
    assert.deepEqual(plain(entry.answer), ['A']);
  }
});

test('清除题尾答案时只移除答案标签，保留前文的排版与括号答案行为', () => {
  const { api } = loadWeb();
  const titled = api.normalizeQuestion({ ...question, question: `${stem}\n答案：B`, answer: [] });
  assert.equal(titled.question, stem);
  assert.deepEqual(plain(titled.answer), ['B']);
  const inline = api.normalizeQuestion({ ...question, question: '阅读材料\n请选择（A）', answer: [] });
  assert.equal(inline.question, '阅读材料\n请选择（ ）');
  assert.deepEqual(plain(inline.answer), ['A']);
});

test('代码与表格内的题号、选项、答案和普通数字只属于材料，真正的下一题仍独立', () => {
  const { api } = loadWeb();
  const nextQuestion = '后续真实题目？';
  const blocks = [
    ['```text', '  1. 示例', '\tA. 示例', '答案：B', 'print(A)', '```'],
    ['【DOCX表格开始】', '| 项目 | 数量 |', '| --- | --- |', '| 1. 示例 | 25 |',
      '| A. 代码 | 30 |', '| 第2题 | 2.2 |', '【DOCX表格结束】'],
  ];
  for (const block of blocks) {
    const material = ['阅读以下材料。', ...block, '请选择结果。'].join('\n');
    const source = [`1. ${material}`, 'A. 甲', 'B. 乙', '答案：A', `2. ${nextQuestion}`,
      'A. 丙', 'B. 丁', '答案：B'].join('\n');
    for (const mode of ['standard', 'compact', 'volume', 'auto']) {
      const entries = api.parseTextQuestions(source, mode);
      assert.deepEqual(plain(entries.map((entry) => entry.question)), [material, nextQuestion], mode);
      assert.deepEqual(plain(entries.map((entry) => entry.answer)), [['A'], ['B']]);
      assert.deepEqual(plain(entries[0].options.map((option) => option.text)), ['甲', '乙']);
      assert.equal(api.normalizeQuestion(entries[0]).question, material);
      assert.equal(api.importState().diagnostics.profile.lineCount, source.split('\n').length);
      if (mode !== 'volume') {
        const secondStart = source.indexOf(`2. ${nextQuestion}`);
        const first = api.getSourceMetaV58910(entries[0]);
        const second = api.getSourceMetaV58910(entries[1]);
        assert.deepEqual(
          [first.sourceStart, first.sourceEnd, second.sourceStart, second.sourceEnd],
          [0, secondStart - 1, secondStart, source.length],
        );
      }
    }
  }
});

test('长材料使用短引用，未闭合标记及私用字符保持原文，嵌套富文本和逐空答案逐项还原', () => {
  const { context } = loadWeb({
    parserSourceTransform(source) {
      const boundary = '    return Object.freeze({';
      assert.equal(source.split(boundary).length, 2);
      return source.replace(boundary, `    globalThis.protectLayoutForTest = protectImportLayoutBlocks;\n${boundary}`);
    },
  });
  const unmatched = '【DOCX表格开始】'.repeat(4000) + '\uE000'.repeat(32_000);
  assert.equal(context.protectLayoutForTest(unmatched).source, unmatched);
  const code = `\`\`\`text\n${'原文（A）'.repeat(10_000)}\n\`\`\``;
  const literal = '```\uE0000```';
  const layout = context.protectLayoutForTest(`${code}\n${literal}`);
  assert(layout.source.length < 50);
  const [first, second] = layout.source.split('\n');
  const sample = {
    blankAnswers: [[first, second]], richContent: { fields: { question: { markdown: first } } },
  };
  const key = Symbol('招聘题选项');
  sample[key] = [{ text: second }];
  const result = layout.restoreValue(sample);
  assert.deepEqual(plain(result.blankAnswers), [[code, literal]]);
  assert.equal(result.richContent.fields.question.markdown, code);
  assert.equal(result[key][0].text, literal);
  assert.equal(sample.blankAnswers[0][0], first);
});
