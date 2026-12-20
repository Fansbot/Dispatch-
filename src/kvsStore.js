'use strict';

/**
 * Dispatch — Forge KVS 记录层（D3 真逻辑，夜班 2026-12-12）
 *
 * 依据蓝图 §2.0 B：键 dispatch:issue:<ISSUE_KEY>，reviews FIFO 上限 5 条。
 * [待核查-K1] @forge/kvs 单值上限（常规约 240KB）待 D1 实测；本层做软截断防爆。
 * 本地/测试注入假 kvs {get,set}；默认懒加载 @forge/kvs。
 */

const MAX_REVIEWS = 5;
const MAX_VALUE_BYTES = 200 * 1024; // 软上限，留余量

function kvsKeyFor(issueKey) {
  return `dispatch:issue:${issueKey}`;
}

function emptyRecord(issueKey, projectKey) {
  return {
    schemaVersion: '1.0',
    issueKey,
    projectKey,
    revision: 0,
    stage: 'PLANNED',
    plan: null,
    reviews: [],
    acceptance: null,
    updatedAt: new Date().toISOString(),
  };
}

function defaultKvs() {
  try {
    // eslint-disable-next-line global-require
    const { kvs } = require('@forge/kvs');
    return kvs;
  } catch (_e) {
    const err = new Error('@forge/kvs unavailable in this runtime (local test?) — inject kvs for tests.');
    err.code = 'KVS_UNAVAILABLE';
    throw err;
  }
}

/** 软截断：超限时先砍旧 reviews，再截 plan.acceptanceCriteria/stages 的长文本。 */
function softTruncate(record) {
  let s = JSON.stringify(record);
  if (s.length <= MAX_VALUE_BYTES) return record;
  const r = JSON.parse(s);
  while (r.reviews && r.reviews.length > 0 && JSON.stringify(r).length > MAX_VALUE_BYTES) {
    r.reviews.shift();
  }
  s = JSON.stringify(r);
  if (s.length > MAX_VALUE_BYTES && r.plan) {
    if (Array.isArray(r.plan.acceptanceCriteria)) {
      r.plan.acceptanceCriteria = r.plan.acceptanceCriteria.slice(0, 5);
    }
    if (Array.isArray(r.plan.stages)) {
      r.plan.stages = r.plan.stages.map((st) => ({
        ...st,
        objective: String(st.objective || '').slice(0, 200),
        deliverable: String(st.deliverable || '').slice(0, 200),
      }));
    }
  }
  return r;
}

let writeNonceSeq = 0;

/** 乐观锁冲突：调用方（actions / panelResolver）据此回 KVS_REVISION_CONFLICT envelope，绝不降级吞成功。 */
function revisionConflict(currentRevision, message) {
  const err = new Error(message || `KVS revision conflict (current rev #${currentRevision}).`);
  err.code = 'KVS_REVISION_CONFLICT';
  err.currentRevision = currentRevision;
  return err;
}

function makeKvsStore(opts = {}) {
  let kvs = opts.kvs || null;
  const getKvs = () => {
    if (!kvs) kvs = defaultKvs();
    return kvs;
  };

  /**
   * 读-改-写：mutator(record) 返回新 record（或原地改）；revision 单调递增。
   * opts.expectedRevision 不为空时写前比对（不符抛 KVS_REVISION_CONFLICT）；
   * 任何写入（即使无 expectedRevision）都做写后回读校验：revision / updatedAt / writeNonce
   * 三者必须与写入值一致，否则同样抛冲突——防止同毫秒并发写静默覆盖。
   */
  async function updateRecord(issueKey, projectKey, mutator, opts = {}) {
    const store = getKvs();
    const key = kvsKeyFor(issueKey);
    const existing = (await store.get(key)) || emptyRecord(issueKey, projectKey);
    const currentRevision = existing.revision || 0;
    const expected = opts && opts.expectedRevision;
    if (expected !== undefined && expected !== null && Number(expected) !== currentRevision) {
      throw revisionConflict(
        currentRevision,
        `Stale expectedRevision (${expected}) does not match current KVS revision (#${currentRevision}).`
      );
    }

    const next = (await mutator(existing)) || existing;
    next.schemaVersion = '1.0';
    next.issueKey = issueKey;
    next.projectKey = projectKey || next.projectKey;
    next.revision = currentRevision + 1;
    next.updatedAt = new Date().toISOString();
    // 单调 nonce：即便两个写入落在同一毫秒，updatedAt 相同也能被回读校验识别。
    writeNonceSeq += 1;
    next.writeNonce = `${next.updatedAt}#${writeNonceSeq}`;
    if (Array.isArray(next.reviews) && next.reviews.length > MAX_REVIEWS) {
      next.reviews = next.reviews.slice(-MAX_REVIEWS);
    }
    const safe = softTruncate(next);
    await store.set(key, safe);

    const readBack = await store.get(key);
    if (
      !readBack ||
      readBack.revision !== safe.revision ||
      readBack.updatedAt !== safe.updatedAt ||
      readBack.writeNonce !== safe.writeNonce
    ) {
      throw revisionConflict(
        readBack && readBack.revision != null ? readBack.revision : safe.revision,
        'KVS write-back verification failed; another client may have overwritten this record.'
      );
    }
    return safe;
  }

  return {
    async getRecord(issueKey) {
      const v = await getKvs().get(kvsKeyFor(issueKey));
      return v || null;
    },
    updateRecord,
    // 别名：R2 §2.3 约定的乐观锁统一写入口。
    updateRecordWithOptimisticLock: updateRecord,
  };
}

/** 独立别名（默认 KVS）：本地无 Forge 时调用才抛 KVS_UNAVAILABLE，require 本身安全。 */
function updateRecordWithOptimisticLock(issueKey, projectKey, mutator, opts) {
  return makeKvsStore({}).updateRecord(issueKey, projectKey, mutator, opts);
}

/** 内存版假 KVS（测试/本地演示用，明确标注非持久）。 */
function memoryKvs() {
  const m = new Map();
  return {
    async get(k) {
      return m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : undefined;
    },
    async set(k, v) {
      m.set(k, JSON.parse(JSON.stringify(v)));
    },
    _map: m,
  };
}

/** 原始 {get,set} 接口（09骨架 handler 用）；set 时统一做 reviews FIFO5 + softTruncate。 */
function makeRawKvs(opts = {}) {
  let kvs = opts.kvs || null;
  const getKvs = () => { if (!kvs) kvs = defaultKvs(); return kvs; };
  return {
    async get(key) { return getKvs().get(key); },
    async set(key, value) {
      let v = value;
      if (v && Array.isArray(v.reviews) && v.reviews.length > MAX_REVIEWS) {
        v = { ...v, reviews: v.reviews.slice(-MAX_REVIEWS) };
      }
      return getKvs().set(key, softTruncate(v));
    },
  };
}

module.exports = {
  kvsKeyFor, emptyRecord, makeKvsStore, makeRawKvs, memoryKvs, softTruncate,
  updateRecordWithOptimisticLock, revisionConflict, MAX_REVIEWS,
};
