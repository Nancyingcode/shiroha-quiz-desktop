'use strict';

const { image } = require('./dataset.cjs');

const bankIds = ['performance-a', 'performance-b', 'performance-c', 'performance-d'];
const questionsPerBank = 2_500;
const recordCount = 1_500;
const detailsPerRecord = 30;
const firstBankName = '基准大题库 A';
const paragraph = '这是用于基准测试的自建题干，含数字 0123456789 与英文 performance，供合成题库验证。';

function question(bankId, index) {
  return {
    id: `q${index}`,
    type: 'single',
    number: index + 1,
    question: `${bankId} 第 ${index + 1} 题 ${paragraph.repeat(9)}`,
    options: [{ key: 'A', text: '正确选项' }, { key: 'B', text: '错误选项' }],
    answer: ['A'],
    analysis: `选 A。${paragraph.repeat(3)}`,
    ...(index === 0 ? { images: [image()] } : {}),
    extension: { source: 'synthetic' },
  };
}

function record(index) {
  const exam = index % 2 !== 0;
  const details = Array.from({ length: detailsPerRecord }, (_, item) => ({
    question: `历史题目 ${item} ${paragraph.repeat(2)}`,
    type: 'single',
    chosen: ['A'],
    answer: ['A'],
    correct: true,
  }));
  return {
    id: `r${index}`,
    mode: exam ? 'exam' : 'practice',
    name: `历史记录 ${index}`,
    bankName: firstBankName,
    date: new Date(Date.UTC(2020, 0, index + 1)).toISOString(),
    total: detailsPerRecord,
    answered: detailsPerRecord,
    correct: detailsPerRecord,
    wrong: 0,
    accuracy: 100,
    duration: 60,
    ...(exam ? { score: 60, totalScore: 60, passScore: null, passed: true } : {}),
    details,
    ...(index % 3 === 0 ? { reviewSummary: { missed: 0, retained: true } } : {}),
  };
}

function largeLibrary() {
  const banks = bankIds.map((id, bankIndex) => ({
    id,
    name: bankIndex === 0 ? firstBankName : `基准题库 ${id}`,
    groupName: '性能测试',
    questions: Array.from({ length: questionsPerBank }, (_, index) => question(id, index)),
  }));
  return {
    schemaVersion: 1,
    banks,
    activeBankId: bankIds[0],
    wrongBook: {},
    favorites: { [bankIds[0]]: ['q0', 'q1'] },
    records: Array.from({ length: recordCount }, (_, index) => record(index)),
    settings: {},
    crossPlatformMeta: {},
  };
}

if (require.main === module) {
  process.stdout.write(JSON.stringify(largeLibrary()));
}

module.exports = { largeLibrary };
