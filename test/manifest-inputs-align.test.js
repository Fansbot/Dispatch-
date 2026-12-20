'use strict';

/**
 * manifest inputs 对齐守卫（滑板喵 2026-12-14）：
 *   锁定不变量「代码实际读取的 action 入参字段 ⊆ manifest.yml 对应 action 的 inputs 声明」。
 *
 * 背景：manifest.yml 的 action.inputs 声明须与代码实际读取字段集严格对齐；曾出现代码读
 * 写参但 manifest 未声明的历史问题，本构建已按乙裁剪写参写路径。本测试用源码证据反向校验
 * manifest，防止再漏声明或写参回归。风格对齐 scripts/static-guard.js：零外部依赖、纯文本解析。
 *
 * 方法：
 *   1. 从 manifest.yml 的 `action:` 段解析每个 action 的 inputs 字段名 + type（缩进法，不引入 YAML 依赖）。
 *   2. 从源码里按函数签名截取 handler / validator 的函数体（花括号配平），正则抽取 `p.x` / `payload.x` 读取。
 *   3. 补上经共享 resolver 读取的 issueKey / projectKey（见注释证据），得到代码字段集。
 *   4. 断言代码字段集 ⊆ manifest 声明集，并校验声明类型与代码读取类型一致。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 去 YAML 注释行与行内 # 注释（保留行号结构）。同 scripts/static-guard.js#stripYamlComments。 */
function stripYamlComments(source) {
  return source
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('#')) return '';
      return line.replace(/\s+#.*$/, '');
    })
    .join('\n');
}

/**
 * 解析 manifest.yml：返回 { actionKey: Map<inputName, { type, line }> }。
 * 仅认 action 段 4 空格的 `- key:`、6 空格的 `inputs:`、8 空格的字段名、10 空格的 `type:`。
 */
function parseManifestInputs(source) {
  const lines = stripYamlComments(source).split(/\r?\n/);
  const actions = {};
  let currentAction = null;
  let inInputs = false;
  let currentField = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const actionMatch = /^ {4}- key: ([\w-]+)\s*$/.exec(line);
    if (actionMatch) {
      currentAction = actionMatch[1];
      actions[currentAction] = new Map();
      inInputs = false;
      currentField = null;
      continue;
    }
    if (/^ {6}inputs:\s*$/.test(line)) {
      inInputs = Boolean(currentAction);
      currentField = null;
      continue;
    }
    if (!inInputs) continue;

    const fieldMatch = /^ {8}([A-Za-z_$][\w$]*):\s*$/.exec(line);
    if (fieldMatch) {
      currentField = fieldMatch[1];
      actions[currentAction].set(currentField, { type: null, line: i + 1 });
      continue;
    }
    const typeMatch = /^ {10}type:\s*([A-Za-z_$][\w$]*)\s*$/.exec(line);
    if (typeMatch && currentField) {
      actions[currentAction].get(currentField).type = typeMatch[1];
      continue;
    }
    // 退回到 inputs 块之外（空行或非 8/10 空格的更浅缩进）。
    if (line.trim() && /^ {0,6}\S/.test(line)) {
      inInputs = false;
      currentField = null;
    }
  }
  return actions;
}

/** 按函数签名截取函数体（从签名末尾的 `{` 花括号配平到配对的 `}`）。 */
function extractFunctionBody(source, signatureRe) {
  const m = signatureRe.exec(source);
  assert.ok(m, `未找到函数签名: ${signatureRe}`);
  const open = source.indexOf('{', m.index + m[0].length - 1);
  assert.ok(open >= 0, '未找到函数体起始花括号: ' + signatureRe);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`函数体花括号不配平: ${signatureRe}`);
}

/** 从若干函数体里抽取代码读取的 payload 字段名（p.x / payload.x）。 */
function codeFields(...bodies) {
  const fields = new Set();
  for (const body of bodies) {
    const re = /\b(?:p|payload)\.([A-Za-z_$][\w$]*)/g;
    let m;
    while ((m = re.exec(body))) fields.add(m[1]);
  }
  return fields;
}

const actionsSrc = read('src/actions.js');
const reviewSrc = read('src/review-plan.js');
const accSrc = read('src/acceptance-check.js');

// 代码字段集：按 action 取对应 handler + validator 函数体。
// issueKey / projectKey 经共享 resolver 读取（_shared.js:209 / actions.js:156），不在 handler 体内故显式补入；
// review-plan / acceptance-check 的 projectKey 由 issueKey 派生、不从 payload 读，故只补 issueKey。
const PLAN_BODY = extractFunctionBody(actionsSrc, /async function planTask\([^)]*\) \{/);
const WORKLOAD_BODY = extractFunctionBody(actionsSrc, /async function checkWorkload\([^)]*\) \{/);
const REVIEW_BODY = extractFunctionBody(reviewSrc, /async function reviewPlan\([^)]*\) \{/);
const REVIEW_VALIDATE_BODY = extractFunctionBody(reviewSrc, /function validateReviewInput\([^)]*\) \{/);
const ACC_BODY = extractFunctionBody(accSrc, /async function acceptanceCheck\([^)]*\) \{/);
const ACC_VALIDATE_BODY = extractFunctionBody(accSrc, /function validateAcceptanceInput\([^)]*\) \{/);

function withCommon(fields, ...common) {
  const set = new Set(fields);
  for (const field of common) set.add(field);
  return set;
}

const CODE_FIELDS = {
  'plan-task': withCommon(codeFields(PLAN_BODY), 'issueKey', 'projectKey'),
  'check-workload': withCommon(codeFields(WORKLOAD_BODY), 'issueKey', 'projectKey'),
  'review-plan': withCommon(codeFields(REVIEW_BODY, REVIEW_VALIDATE_BODY), 'issueKey'),
  'acceptance-check': withCommon(codeFields(ACC_BODY, ACC_VALIDATE_BODY), 'issueKey'),
};

// 代码读取字段的预期类型（依据验证分支 / kvsStore 比对方式）。
const EXPECTED_TYPES = {
  'plan-task': {
    issueKey: 'string', projectKey: 'string', goalOverride: 'string', teamRolesCsv: 'string',
    includeWorkload: 'boolean',
    persist: 'boolean', expectedRevision: 'integer',
  },
  'check-workload': {
    issueKey: 'string', projectKey: 'string', assigneeFilterCsv: 'string',
    maxIssues: 'integer', includeUnassigned: 'boolean',
  },
  'review-plan': {
    issueKey: 'string', planJson: 'string', strictness: 'string', focusAreasCsv: 'string',
    persist: 'boolean', expectedRevision: 'integer',
  },
  'acceptance-check': {
    issueKey: 'string', checklistCsv: 'string', requireAllSubtasksDone: 'boolean',
    persist: 'boolean', expectedRevision: 'integer',
  },
};

test('代码读取的 action 入参字段 ⊆ manifest.yml inputs 声明', () => {
  const manifest = parseManifestInputs(read('manifest.yml'));
  for (const [action, fields] of Object.entries(CODE_FIELDS)) {
    const declared = manifest[action];
    assert.ok(declared && declared.size > 0, `manifest 缺少 action.inputs: ${action}`);
    for (const field of fields) {
      assert.ok(declared.has(field), `${action}: 代码读取 "${field}" 但 manifest.yml inputs 未声明`);
    }
  }
});

test('manifest 声明类型与代码读取类型一致（含 expectedRevision、无写参）', () => {
  const manifest = parseManifestInputs(read('manifest.yml'));
  for (const [action, typeMap] of Object.entries(EXPECTED_TYPES)) {
    const declared = manifest[action];
    for (const [field, expectedType] of Object.entries(typeMap)) {
      const got = declared && declared.get(field);
      assert.ok(got, `${action}.${field}: manifest 未声明`);
      assert.equal(got.type, expectedType, `${action}.${field}: 类型应为 ${expectedType}，实际 ${got.type}（manifest.yml:${got.line}）`);
    }
  }
});

test('守卫自身有效性：四个 action 均解析到字段，且 plan-task 代码字段集仅含只读/KVS 字段', () => {
  assert.equal(Object.keys(CODE_FIELDS).length, 4);
  for (const fields of Object.values(CODE_FIELDS)) assert.ok(fields.size > 0);
  assert.ok(CODE_FIELDS['plan-task'].has('expectedRevision'));
  assert.deepEqual(
    [...CODE_FIELDS['plan-task']].sort(),
    ['expectedRevision', 'goalOverride', 'includeWorkload', 'issueKey', 'persist', 'projectKey', 'teamRolesCsv']
  );
});
