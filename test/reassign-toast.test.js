'use strict';

/**
 * 改派 toast 三态回归（12:00 源码证据表留下的误导风险）。
 *
 * 风险：panelApp.js 曾在 res.ok 时无条件输出 "Reassignment requested; workload
 * refreshed"，而 actions.js 在写权限不足/红线/目标无效时只置 degraded + warning、
 * assignmentApplied=false（实际没写 Jira）。本测试锁住三态文案与判定信号。
 *
 * 判定以 data.assignmentApplied === true 为唯一写入成功信号：
 * LOCAL MOCK 的 withheld 响应 degraded 恒为 false、只有 warnings，单看 degraded 会漏判。
 * 乙裁剪后真实现不再写 Jira；本测试仅锁定 buildReassignToast 的三态判定（构造 envelope），
 * 并验证 panelMock 在只读构建下不模拟写、返回只读提示。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../src/panelState.js');
const { createPanelMock } = require('../src/panelMock.js');

function env(overrides) {
  return Object.assign({ ok: true, degraded: false, warnings: [], data: null }, overrides);
}

test('三态：真写成 / degraded 未写（含原因摘要）/ 失败', () => {
  const written = env({
    data: { assignmentApplied: true },
  });
  assert.equal(
    S.buildReassignToast(written, { live: true, workloadRefreshed: true }),
    'Reassignment written; workload refreshed'
  );

  const degraded = env({
    degraded: true,
    data: { assignmentApplied: false },
    warnings: ['withheld: target is over the red line (18 > 12). No Jira write performed.'],
  });
  const degradedToast = S.buildReassignToast(degraded, { live: true, workloadRefreshed: true });
  assert.match(degradedToast, /^Reassignment not written:/);
  assert.match(degradedToast, /red line \(18 > 12\)/);
  assert.doesNotMatch(degradedToast, /^Reassignment written/);
  assert.doesNotMatch(degradedToast, /requested/i);

  const failed = env({ ok: false, data: null, error: { code: 'PERMISSION_DENIED' } });
  assert.equal(
    S.buildReassignToast(failed, { live: true }),
    'Reassignment failed; no change made'
  );
});

test('degraded 判定只认 assignmentApplied：degraded=false 但有 withheld warning 仍报未写', () => {
  // 真实后端 withheld 同时给 degraded=true；LOCAL MOCK 只给 warning、degraded=false。
  const mockShape = env({
    degraded: false,
    data: { assignmentApplied: false },
    warnings: ['LOCAL MOCK: withheld — target is over the red line (13.5 > 12); no simulated reassignment was performed.'],
  });
  const toast = S.buildReassignToast(mockShape, { live: false });
  assert.match(toast, /^LOCAL MOCK: Reassignment not written:/);
  assert.match(toast, /red line \(13\.5 > 12\)/);
  assert.doesNotMatch(toast, /simulated reassignment;/);

  // 反向：assignmentApplied=true 时即便有非写入类 warning，也不能说"没写成"。
  const appliedWithWarning = env({
    degraded: true,
    data: { assignmentApplied: true },
    warnings: ['KVS_WRITE_FAILED: KVS persistence failed; plan returned transiently only.'],
  });
  assert.match(
    S.buildReassignToast(appliedWithWarning, { live: true, workloadRefreshed: true }),
    /^Reassignment written; workload refreshed$/
  );
});

test('LOCAL MOCK 真写成功仍保留 no Jira write 标注', () => {
  const mockApplied = env({
    warnings: ['LOCAL MOCK simulated reassignment to Dave Xu (no real Jira write was made).'],
    data: { assignmentApplied: true, assignedTo: { accountId: 'u-dave' } },
  });
  assert.equal(
    S.buildReassignToast(mockApplied, { live: false, workloadRefreshed: true }),
    'LOCAL MOCK: simulated reassignment; workload refreshed (no Jira write)'
  );
});

test('接真 panelMock：只读构建不模拟写，返回只读提示', async () => {
  const m = createPanelMock();

  const res = await m.invoke('runPlanTask', { issueKey: 'LOCAL-1' });
  assert.equal(res.ok, true);
  assert.equal(res.data.assignmentApplied, false);
  assert.ok(res.warnings.some((w) => /read-only/i.test(w)), 'mock 明示只读');
  const toast = S.buildReassignToast(res, { live: false });
  assert.match(toast, /^LOCAL MOCK: Reassignment not written:/);
});

test('panelApp.js 只读构建：改派写流移除，不再有固定成功味 toast（P0② 后改写）', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '..', 'static', 'panel', 'panelApp.js'), 'utf8'
  );
  // 旧断言锁定 UI 调用 S.buildReassignToast(res,...)；该调用随改派写流一并移除，
  // 三态判定仍由本文件前几条对 panelState.buildReassignToast 的直接单测覆盖。
  assert.doesNotMatch(src, /Reassignment requested; workload refreshed/);
  assert.doesNotMatch(src, /S\.buildReassignToast\(/, 'UI 不再触发改派写流 toast');
  assert.match(src, /Reassign unavailable \(read-only build\)/, '改派改为只读禁用提示');
});
