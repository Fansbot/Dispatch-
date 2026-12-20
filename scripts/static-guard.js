#!/usr/bin/env node
'use strict';

/**
 * =============================================================================
 * Dispatch — 静态防呆扫描脚本（Gap Skeleton: scripts/static-guard.js）
 * =============================================================================
 * 对应蓝图章节：
 *   ~/workspace/ai-office/quota-burn/01-codegeist-blueprint.md
 *     - §0  终审前置排雷（禁用 /rest/api/3/search、startAt、rovo:action）
 *     - §1.3 最小权限原则（禁止 permissions.external.fetch、禁止 asApp() 静默提权）
 *     - §5.1 D2 AM（零成本静态防呆扫描脚本）
 *     - §7 问题 5（防止免费主力模型幻觉过时 Jira/Forge API）
 *
 * 缺口定位：
 *   - ~/workspace/ai-office/dispatch/ 尚无静态防呆扫描脚本。
 *   - 本脚本既检查蓝图 §0/§1.3 的 5 条红线，也新增检查终审只读审计发现的 P0 隐患：
 *       `G-SINGLE-SEGMENT-ROUTE`（`@forge/api` 中单段 `route\`${path}\`` 模板插值会被 URL 编码）。
 *
 * 待核查 API 清单（查什么、去哪查）：
 *   - [待核查-J1] Jira Cloud `POST /rest/api/3/search/jql` 与旧 `/rest/api/3/search` 下线规则
 *       查什么：确认除 `/rest/api/3/search/jql` 外无残留旧搜索路径
 *       去哪查：Atlassian Jira Cloud REST API v3 Changelog（JQL Search Migration）
 *   - [待核查-S2] `@forge/api` 的 `route` tagged template 编码规则与 `asUser()` 限制
 *       查什么：确认动态路径分段必须用 `route\`/rest/api/3/issue/${issueKey}\`` 而非 `route\`${fullPath}\``
 *       去哪查：Atlassian Forge Docs > Product fetch API > `route` tagged template
 * =============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist']);

/** 去掉 JS 单行/块级注释，避免头部说明与 TODO 注释触发误报。 */
function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

/** 去掉 YAML 注释行与行内 `# ...` 注释（保留行号）。 */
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

function findMatches(text, regex) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    regex.lastIndex = 0;
    if (regex.test(line)) {
      hits.push({ line: idx + 1, snippet: line.trim().slice(0, 120) });
    }
  });
  return hits;
}

/**
 * 扫描单个文件内容，返回违规列表 `[{ rule, severity, file, line, message, snippet }]`。
 */
function scanText(filePath, content) {
  const violations = [];
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();

  if (ext === '.yml' || ext === '.yaml') {
    const cleanYaml = stripYamlComments(content);

    for (const h of findMatches(cleanYaml, /^\s*rovo:action\s*:/)) {
      violations.push({
        rule: 'G-ROVO-ACTION-KEY',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Forbidden manifest module key "rovo:action:" — use standard "action:" (Blueprint §0.1).',
        snippet: h.snippet,
      });
    }

    if (base === 'manifest.yml' || base === 'manifest.yaml') {
      for (const h of findMatches(cleanYaml, /^\s*external\s*:/)) {
        violations.push({
          rule: 'G-EXTERNAL-FETCH',
          severity: 'ERROR',
          file: filePath,
          line: h.line,
          message: 'Forbidden "permissions.external" block — Dispatch enforces zero external network egress (Blueprint §1.3).',
          snippet: h.snippet,
        });
      }
      // P1① 运行时 scope 守卫的最小静态断言：manifest 不得声明任何 write 类 scope。
      for (const h of findMatches(cleanYaml, /^\s*-\s*write:/)) {
        violations.push({
          rule: 'G-WRITE-SCOPE',
          severity: 'ERROR',
          file: filePath,
          line: h.line,
          message: 'Forbidden write scope in manifest — Dispatch is read-only (no live Jira writes).',
          snippet: h.snippet,
        });
      }
    }
    return violations;
  }

  if (ext === '.js' || ext === '.cjs' || ext === '.mjs' || ext === '.ts') {
    const cleanJs = stripJsComments(content);

    // 1. 禁用旧版 Jira 搜索接口 /rest/api/3/search（允许 /rest/api/3/search/jql）
    for (const h of findMatches(cleanJs, /\/rest\/api\/3\/search(?!\/jql)/)) {
      violations.push({
        rule: 'G-LEGACY-SEARCH',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Deprecated Jira endpoint "/rest/api/3/search" detected — must use "/rest/api/3/search/jql" (Blueprint §0.2).',
        snippet: h.snippet,
      });
    }

    // 2. 禁用旧版 startAt 翻页参数
    for (const h of findMatches(cleanJs, /\bstartAt\b/)) {
      violations.push({
        rule: 'G-START-AT',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Deprecated "startAt" pagination detected — use "nextPageToken" + "isLast" (Blueprint §0.2).',
        snippet: h.snippet,
      });
    }

    // 3. 禁止 asApp() 静默提权
    for (const h of findMatches(cleanJs, /\.asApp\s*\(/)) {
      violations.push({
        rule: 'G-AS-APP',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Forbidden ".asApp()" call — Dispatch strictly requires "asUser()" (Blueprint §1.3 & RK-08).',
        snippet: h.snippet,
      });
    }

    // 4. 禁止单段 route`${path}`（Forge route 模板会对插值段 URL 编码 `/` 和 `?`）
    for (const h of findMatches(cleanJs, /\broute`\$\{[^}]+\}`/)) {
      violations.push({
        rule: 'G-SINGLE-SEGMENT-ROUTE',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Single-segment route`${path}` URL-encodes "/" and "?" in Forge runtime — use segmented route`/rest/api/3/.../${id}`.',
        snippet: h.snippet,
      });
    }

    // 5. P1② 禁止 Jira 写路径：写 scope 字面、写参赋值/拼装、写方法调用。
    //    只拦截"写意图"本身，不误伤 sanitize 中的 delete / 守卫常量（那是移除代码）。
    for (const h of findMatches(cleanJs, /write:jira-work|\.(?:assignToAccountId|assignTopCandidate|postJiraComment)\s*=|\.assign(?:ToAccountId|TopCandidate)\s*\(|\.postJiraComment\s*\(/)) {
      violations.push({
        rule: 'G-JIRA-WRITE-PATH',
        severity: 'ERROR',
        file: filePath,
        line: h.line,
        message: 'Forbidden Jira write path or write scope — Dispatch is read-only (no live Jira writes).',
        snippet: h.snippet,
      });
    }
  }

  return violations;
}

function walkFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || /\.(bak|orig|rej)[-.]|[-.](bak|orig|rej)\./i.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (['.js', '.cjs', '.mjs', '.ts', '.yml', '.yaml'].includes(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

function scanDirectory(rootDir) {
  const absRoot = path.resolve(rootDir);
  const files = walkFiles(absRoot).filter((f) => {
    // 跳过扫描器自身以及测试夹具（测试会刻意构造违规字符串验证本扫描器）
    const rel = path.relative(absRoot, f).replace(/\\/g, '/');
    return rel !== 'scripts/static-guard.js' && !rel.startsWith('test/');
  });
  const violations = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(absRoot, file).replace(/\\/g, '/');
    violations.push(...scanText(rel, content));
  }
  return { rootDir: absRoot, filesScanned: files.length, violations };
}

if (require.main === module) {
  const target = process.argv[2] || path.resolve(__dirname, '..');
  const report = scanDirectory(target);
  console.log(`[static-guard] scanned ${report.filesScanned} file(s) in ${report.rootDir}`);
  if (report.violations.length === 0) {
    console.log('[static-guard] PASS — 0 violations found.');
    process.exit(0);
  }
  for (const v of report.violations) {
    console.error(`[${v.severity}] ${v.rule} @ ${v.file}:${v.line} — ${v.message}\n    > ${v.snippet}`);
  }
  process.exit(1);
}

module.exports = { scanDirectory, scanText, stripJsComments, stripYamlComments };
