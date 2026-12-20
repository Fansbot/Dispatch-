# Dispatch MCP Skill (`dispatch-mcp`)

Use the **Dispatch** Forge MCP server to run a deterministic 4-stage engineering workflow directly against Jira Cloud:

`Stage 1: Plan (plan-task)` -> `Stage 2: Objection Review (review-plan)` -> `Stage 3: Workload & Handoff (check-workload)` -> `Stage 4: Final Acceptance (acceptance-check)`

All 4 tools execute inside Atlassian Forge with **zero external LLM calls** and **strict `asUser()` Jira permissions**.

## Connection Setup (`TODO: [待核查-M5]`)

- **MCP Server**: `dispatch-mcp` (`Dispatch Task Tools`)
- **Endpoint URL**: [待核查-M5] — endpoint not yet verified; fill in from Forge Developer Console / Rovo Studio after D6 real-device test. No endpoint value is asserted here.
- **Auth**: Atlassian OAuth (`asUser()`); tool calls inherit the signed-in Jira user's permissions.

## Available Tools (4 Shared Forge Actions)

> **Note (`[待核查-M2]`)**: Tool names below match `manifest.yml` `modules.action[].key`. Some MCP hosts may prefix server tags (e.g. `dispatch-mcp:plan-task`); check `tools/list` output on first connect.

| Tool | Verb | Purpose | Key Inputs (all scalar) |
|---|---|---|---|
| `check-workload` | `GET` (read-only) | Query active non-Done Jira issues via `/rest/api/3/search/jql`, compute weighted load, return top 3 low-load candidates | `projectKey`, `issueKey`, `assigneeFilterCsv`, `maxIssues` (10-200), `includeUnassigned` |
| `plan-task` | `CREATE` | Read Jira issue, classify category & complexity (`S/M/L/XL`), build 4-stage DAG (`S1_PLAN`..`S4_VERIFY`) + initial AC, optionally look up workload & save to KVS | `issueKey`, `projectKey`, `goalOverride`, `teamRolesCsv`, `includeWorkload` (default `true`), `persist` (default `true`), `expectedRevision` |
| `review-plan` | `UPDATE` | Run 8 deterministic objection rules (`R1_NO_AC`..`R8_XL_UNSPLIT`) against saved KVS plan or `planJson` + live Jira blockers/timestamps | `issueKey`, `planJson`, `strictness` (`standard`/`strict`), `focusAreasCsv`, `persist` (default `true`), `expectedRevision` |
| `acceptance-check` | `UPDATE` | Run 5 automated gates (`G1_ASSIGNEE`..`G5_EVIDENCE`) + manual criteria (`MC-*`), return `PASS`/`CONDITIONAL_PASS`/`FAIL` and `suggestedCommentMarkdown` | `issueKey`, `checklistCsv`, `requireAllSubtasksDone` (default `true`), `persist` (default `true`), `expectedRevision` |

### Inputs added in Panel R2 (all optional)

| Tool | Input | Type | Required | Semantics |
|---|---|---|---|---|
| `plan-task` | `projectKey` | string | No | Jira project key (e.g. `PROJ`); resolved in order `projectKey` -> `issueKey` -> Jira issue context -> `issueKey` argument, and used for the workload lookup, the plan and the KVS record. |
| `plan-task` | `expectedRevision` | integer | No | Expected KVS revision for the persisted plan. On mismatch the write is rejected with `KVS_REVISION_CONFLICT` and no KVS data is changed. Only consulted when `persist` is `true`. |
| `review-plan` | `expectedRevision` | integer | No | Same optimistic lock for the appended review report (`KVS_REVISION_CONFLICT` on mismatch). Only consulted when `persist` is `true`. |
| `acceptance-check` | `expectedRevision` | integer | No | Same optimistic lock for the acceptance snapshot and stage update (`KVS_REVISION_CONFLICT` on mismatch). Only consulted when `persist` is `true`. |

> **Note**: `expectedRevision` guards the KVS optimistic-lock write. This build performs no Jira writes, so a `KVS_REVISION_CONFLICT` response has no external side effects to undo. On conflict, reload the latest state and retry with its `revision`.

## Recommended 4-Stage Workflow

1. **Plan**: Call `plan-task` with `{ "issueKey": "DISP-1", "includeWorkload": true, "persist": true }`.
2. **Objection Review**: Call `review-plan` with `{ "issueKey": "DISP-1", "strictness": "standard" }` (use `"strict"` for High/Highest priority or security/migration work).
   - If `verdict == "BLOCK"` (`P0 > 0`): stop handoff, resolve findings, and re-run review.
   - If `verdict == "REVISE"`: address `P1` findings; run `check-workload` if `R4_NO_OWNER` or `R4_OVERLOADED_OWNER` fired.
3. **Workload Handoff**: Call `check-workload` (`GET`) with `{ "projectKey": "DISP" }` to verify team capacity and pick an owner.
4. **Acceptance Sign-Off**: Call `acceptance-check` with `{ "issueKey": "DISP-1", "persist": true }`.
   - If `decision == "FAIL"`: report `blockingFailures` and keep issue open (`REWORK_REQUIRED`).
   - If `decision == "CONDITIONAL_PASS"`: list every `NEEDS_HUMAN_VERIFY` item for human confirmation.

## Non-Negotiable Safety & Honesty Rules

1. **Never fabricate Jira data**: Quote exact keys, scores, and `evidence` fields from the JSON envelope (`schemaVersion: "1.0"`).
2. **Never turn `NEEDS_HUMAN_VERIFY` into `PASS`**: Manual criteria (`MC-*`) and unverified gates MUST stay pending human confirmation.
3. **Never override `verdict` or `decision`**: Report `APPROVE`/`REVISE`/`BLOCK` and `PASS`/`CONDITIONAL_PASS`/`FAIL` verbatim.
4. **No Jira writes in this build**: Dispatch is read-only. Do not call Jira write endpoints; return copyable suggestion text (e.g. `suggestedCommentMarkdown`) instead of mutating Jira.
5. **Surface degradation explicitly**: Whenever `degraded: true` or `warnings.length > 0`, show all warnings and any copyable suggestion text.

## Example Prompts

- *"Check team workload for project DISP before assigning DISP-12."*
- *"Plan DISP-12 with Dispatch, then run a strict objection review on the plan."*
- *"Run acceptance-check on DISP-12 with extra checklist item 'Benchmark p95 < 200ms'."*

## Read-Only Scope, Preview Status & Error Codes

- **Scopes**: `storage:app`, `read:jira-work`, `read:jira-user` only — **no Jira write scope, no live Jira writes** in this build.
- **Preview markers**: the Rovo MCP server is `(Preview)`; the Issue Panel is **not yet verified on a live Jira site** and stays a conditional demo flow until real-device verification.
- Deterministic results are LOCAL MOCK / Seeded Engine Output; no tool mutates Jira. Assignment and comment output is copyable suggestion text only.

### Mock response envelope (shape only; endpoint URL stays `[待核查-M5]`, unchanged)

```json
{
  "schemaVersion": "1.0",
  "ok": true,
  "action": "plan-task",
  "data": { "planId": "plan-LOCAL-1-LOCALMOCK", "assignmentApplied": false },
  "kvsRecord": { "revision": 1, "stage": "PLANNED" },
  "warnings": ["LOCAL MOCK: write intent withheld — read-only build; no Jira assignment write was simulated."],
  "meta": { "issueKey": "LOCAL-1", "kvsKey": "dispatch:issue:LOCAL-1" }
}
```

> No endpoint value is asserted here; the `[待核查-M5]` placeholder is left untouched (拍板项 ②A).

### Error codes (from `src/_shared.js` `ERROR_CODES`)

| Code | Meaning | Retryable |
|---|---|---|
| `INVALID_INPUT` | Bad issueKey / parameter | no |
| `ISSUE_NOT_FOUND` | Issue missing or not visible to the signed-in user | no |
| `PERMISSION_DENIED` | Insufficient read permission, or write intent withheld | no |
| `PLAN_NOT_FOUND` | Run `plan-task` first before reviewing | no |
| `JIRA_RATE_LIMITED` | Jira read rate limit reached | yes |
| `JIRA_API_ERROR` | Transient Jira read failure | yes |
| `KVS_UNAVAILABLE` | Storage temporarily unavailable | yes |
| `KVS_REVISION_CONFLICT` | Optimistic-lock mismatch; reload latest state and retry | yes |
| `INTERNAL_ERROR` | Unexpected internal error | no |

`KVS_REVISION_CONFLICT` is a local KVS optimistic-lock guard: `expectedRevision` is consumed only by `kvsStore.updateRecord(..., { expectedRevision })` and never enters a Jira transport payload or URL. The user-facing text is `Latest state loaded—review it and retry on the latest revision.` — no internal field names are exposed. Any write-intent payload (`assignToAccountId` / `assignTopCandidate` / `postJiraComment`) is withheld with `PERMISSION_DENIED` before an action runs.
