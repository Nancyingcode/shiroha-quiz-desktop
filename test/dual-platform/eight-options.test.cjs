'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadWeb, plain } = require('./web-source.cjs');

const keys = [...'ABCDEFGH'];
const options = keys.map((key) => ({ key, text: `选项${key}` }));

test('文本题库分别识别独占一行、同行和全角的 H 选项', () => {
  const { api } = loadWeb();
  const lines = options.map((option) => `${option.key}. ${option.text}`);
  for (const labels of [lines.join('\n'), lines.join(' '), lines.join('\n').replace('H.', 'Ｈ．')]) {
    const questions = api.parseTextQuestions(`一、单选题\n1. 请选择最后一个选项。\n${labels}\n答案：H`);
    assert.equal(questions.length, 1);
    assert.deepEqual(plain(questions[0].options), options);
    assert.deepEqual(plain(questions[0].answer), ['H']);
  }
});

test('结构化题库保留八个分列字段、组合答案和原有判断题 F 语义', () => {
  const { api } = loadWeb();
  const fields = Object.fromEntries(options.map(({ key, text }) => [key.toLowerCase(), text]));
  for (const [raw, expected] of [['FH', ['F', 'H']], ['f,h', ['F', 'H']], ['A-H', keys], ['ABCDEFGH', keys]]) {
    const q = api.normalizeQuestion({ type: 'multiple', question: '请选择。', ...fields, answer: raw });
    assert.deepEqual(plain(q.options), options);
    assert.deepEqual(plain(q.answer), expected);
  }
  for (const raw of ['f', 'False']) {
    assert.deepEqual(plain(api.normalizeQuestion({ type: 'judge', question: '判断说法。', answer: raw }).answer), ['B']);
  }
  const single = api.normalizeQuestion({ type: 'single', question: '请选择。', options, answer: 'f' });
  assert.deepEqual(plain(single.answer), ['F']);
});

test('同行英文选项不把单词结尾误当成后续选项', () => {
  const { api } = loadWeb();
  const text = '1. Select a fruit.\nA. red B. blue C. yellow D. An orange. More text.\n答案：D';
  const [question] = api.parseTextQuestions(text);
  assert.equal(question.options.length, 4);
  assert.deepEqual(plain(question.options[3]), { key: 'D', text: 'An orange. More text.' });
});

test('表格 H 列和双文件答案表均能保留第八项', async () => {
  const { api } = loadWeb();
  const csv = [
    ['题号', '题干', ...keys.map((key) => `选项${key}`), '答案'].join(','),
    ['1', '请选择。', ...options.map((option) => option.text), 'H'].join(','),
  ].join('\n');
  const result = await api.readTableImportFileV49({ name: '八项.csv', text: async () => csv });
  assert.deepEqual(plain(result.questions[0].options), options);
  assert.deepEqual(plain(result.questions[0].answer), ['H']);
  const target = { ...result.questions[0], type: 'multiple', answer: [] };
  const resolved = api.resolveDualAnswerCandidates([target], '1. FH', 'auto');
  assert.deepEqual(plain(resolved.result.questions[0].answer), ['F', 'H']);
});

test('双文件同号单选和判断题按实际选项区分 F 与布尔词', () => {
  const { api } = loadWeb();
  const choice = { type: 'single', number: 1, question: '请选择。', options, answer: [] };
  const judge = { type: 'judge', number: 1, question: '请判断。', options: [], answer: [] };
  for (const [text, expected] of [['1. False\n1. F', 'B'], ['1. F\n1. True', 'A']]) {
    const resolved = api.resolveDualAnswerCandidates([choice, judge], text, 'number');
    assert.deepEqual(plain(resolved.result.questions.map((q) => q.answer)), [['F'], [expected]]);
  }
});
