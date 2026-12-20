const test = require('node:test');
const assert = require('node:assert/strict');
const { loadLevelForScore } = require('../src/workload');
const { scoreComplexity } = require('../src/plan');

test('loadLevelForScore current actual behavior', () => {
  const cases = [
    [3, 'LOW'],
    [3.1, 'MEDIUM'],
    [7, 'MEDIUM'],
    [7.1, 'HIGH'],
    [12, 'HIGH'],
    [12.1, 'OVERLOADED'],
    [1e9, 'OVERLOADED'],
    [-1, 'LOW'],
    [NaN, 'OVERLOADED'],
    [Infinity, 'OVERLOADED'],
    [-Infinity, 'LOW'],
    ['3', 'LOW'],
    [true, 'LOW'],
    [null, 'LOW'],
    [undefined, 'OVERLOADED'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(loadLevelForScore(input), expected, `input=${String(input)}`);
  }
});

test('scoreComplexity empty input', () => {
  const r = scoreComplexity({});
  assert.equal(r.score, 30); // 20 + descText(空串<40) 10
  assert.equal(r.tier, 'S');
  // RISK: factors 具体元素未由规则固定，仅校验类型
  assert.ok(Array.isArray(r.factors));
});

test('scoreComplexity descText boundaries', () => {
  const cases = [
    ['a'.repeat(39), 30, 'S'], // <40 +10
    ['a'.repeat(40), 20, 'S'], // 不满足 <40
    ['a'.repeat(800), 20, 'S'],
    ['a'.repeat(801), 35, 'M'], // >800 +15
  ];
  for (const [descText, score, tier] of cases) {
    const r = scoreComplexity({ descText });
    assert.equal(r.score, score);
    assert.equal(r.tier, tier);
  }
});

test('scoreComplexity non-finite / negative handling', () => {
  const r1 = scoreComplexity({ subtasksCount: NaN });
  assert.equal(r1.score, 30); // NaN 按 0，desc 缺省 +10
  assert.equal(r1.tier, 'S');

  const r2 = scoreComplexity({ openBlockers: -1 });
  assert.equal(r2.score, 30); // -1 不 >0，desc 缺省 +10
  assert.equal(r2.tier, 'S');
});

test('scoreComplexity full load', () => {
  const r = scoreComplexity({
    descText: 'a'.repeat(801), // +15
    subtasksCount: 3,          // +15
    openBlockers: 1,           // +20
    priorityName: 'High',      // +15
    componentsCount: 2,        // +10
  });
  assert.equal(r.score, 95); // 20+15+15+20+15+10
  assert.equal(r.tier, 'XL');
  assert.ok(Array.isArray(r.factors));
});

test('scoreComplexity tier 55 boundary', () => {
  const r = scoreComplexity({
    descText: 'a'.repeat(39), // +10
    subtasksCount: 3,         // +15
    componentsCount: 2,       // +10
  });
  assert.equal(r.score, 55);
  assert.equal(r.tier, 'M');
});

test('scoreComplexity tier 80 boundary', () => {
  const r = scoreComplexity({
    descText: 'a'.repeat(801), // +15
    subtasksCount: 3,          // +15
    openBlockers: 1,           // +20
    componentsCount: 2,        // +10
  });
  assert.equal(r.score, 80);
  assert.equal(r.tier, 'L');
});
