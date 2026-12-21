# Dispatch

**Review-first dispatch for auditable AI workflows.**

> **Honesty Banner:** `Mock UI / Seeded Engine Output / DEMO DATA / no live Jira writes`
>
> **Status:** Read-only Atlassian Forge build for Codegeist 2026. The Forge Custom UI Issue Panel is **not yet verified on a live Jira site** and is presented as a conditional preview until real-device verification. Not claimed production-ready.

---

## Overview

Dispatch is a deterministic, read-only four-stage engineering workflow app for Jira Cloud built on **Atlassian Forge**. It combines a **Rovo Agent** (`Dispatch Commander`), a **Rovo MCP Server (Preview)** (`dispatch-mcp`), and a **Forge Custom UI Issue Panel** (`Dispatch Console`) around one shared set of four deterministic Forge actions—with **zero external LLM calls**, **zero external network egress**, and **zero Jira write scopes**.

### Four-Stage Auditable Workflow

1. **Stage 1 — Plan (`plan-task`)**: Reads Jira issue context, scores complexity (`S`/`M`/`L`/`XL`), builds a 4-stage DAG (`S1_PLAN` → `S4_VERIFY`) with acceptance criteria, optionally checks project workload, and persists state to Forge KVS.
2. **Stage 2 — Objection Review (`review-plan`)**: Runs 8 deterministic rules (`R1_NO_AC`–`R8_XL_UNSPLIT`) across `scope`, `dependency`, `workload`, `security`, and `testability`, returning structured findings, `riskScore`, and a deterministic `verdict` (`APPROVE` / `REVISE` / `BLOCK`).
3. **Stage 3 — Workload & Handoff (`check-workload`)**: Queries active non-Done issues via `POST /rest/api/3/search/jql` (`nextPageToken` + `isLast`, bounded sampling) and returns weighted load scores, red-line overload warnings (`score > 12`), and low-load assignee recommendations—read-only.
4. **Stage 4 — Final Acceptance (`acceptance-check`)**: Evaluates 5 automated gates (`G1_ASSIGNEE`–`G5_EVIDENCE`) separately from manual acceptance criteria (`MC-*`), produces a deterministic `evidenceCard` and copyable `suggestedCommentMarkdown`, and stops at `pending sign-off` (`PENDING_SIGNOFF`).

### Non-Negotiable Safety & Honesty Rules

- **Strict Read-Only Jira Boundary**: Minimal Forge scopes only—`storage:app`, `read:jira-work`, `read:jira-user`. All Jira API calls use `api.asUser().requestJira(...)` (strictly zero `asApp()` escalation). Assignment and comment outputs are copyable suggestions only; no Jira issues or comments are mutated.
- **Anti-Greenwashing Sign-Off Gate**: Manual criteria (`MC-*`) are permanently held at `NEEDS_HUMAN_VERIFY` and never auto-converted to `PASS`. Issues with `MC-*` items stop at `PENDING_SIGNOFF` (`pending sign-off`) awaiting human confirmation.
- **Optimistic-Locked KVS Storage**: KVS writes (`plan-task`, `review-plan`, `acceptance-check`) go through `kvsStore.updateRecord` with optional `expectedRevision` pre-check and write-back verification, returning `KVS_REVISION_CONFLICT` on mismatch with zero external side effects.

---

## Architecture & Minimal Dependencies

- **Runtime & Build**: Node.js (`>=18`) with **zero frontend UI frameworks** (vanilla JS/CSS Custom UI, zero inline `<script>`/`<style>` for strict Forge CSP) and **zero external LLM SDKs**.
- **Declared Packages** (`package.json`):
  - Runtime (`dependencies`): `@forge/api`, `@forge/bridge`, `@forge/kvs`, `@forge/resolver` (official Atlassian Forge SDKs only).
  - Build (`devDependencies`): `esbuild` (bundles `static/panel/bridgeEntry.js` and syncs `static/panel/build/`).
- **Manifest Modules** (`manifest.yml`):
  - `rovo:agent` (`dispatch-commander`, 3 conversation starters)
  - `rovo:mcp` (`dispatch-mcp`, **Preview**)
  - `action` (`plan-task`, `review-plan`, `check-workload`, `acceptance-check`)
  - `jira:issuePanel` (`dispatch-panel`, Custom UI `panel-ui` + 5-endpoint `@forge/resolver` handler `panelResolver.handler`)

```text
dispatch/
├── manifest.yml                 # Forge manifest (3 minimal scopes, Rovo Agent, Rovo MCP Preview, Panel)
├── package.json                 # Official @forge/* runtime deps + esbuild devDep + scripts
├── skill.md                     # External Rovo MCP (Preview) client skill & error code reference
├── scripts/
│   ├── build-panel.js           # esbuild Custom UI bundler -> static/panel/build/
│   ├── serve-panel-demo.js      # Local read-only preview server (127.0.0.1:4173)
│   └── static-guard.js          # Static guardrail scanner (no legacy search, no asApp, no write scopes)
├── src/
│   ├── actions.js               # 4 shared Forge action handlers & uniform JSON envelope
│   ├── panelResolver.js         # @forge/resolver 5-endpoint factory + read-only write-intent guard
│   ├── kvsStore.js              # Forge KVS optimistic locking (expectedRevision + read-back check)
│   ├── jiraClient.js            # asUser() segmented route client (read-only Jira v3 endpoints)
│   ├── plan.js / workload.js / review-plan.js / acceptance-check.js
│   └── loadGate.js / evidenceCard.js / panelState.js / panelMock.js / _shared.js
├── static/panel/                # Vanilla JS/CSS Custom UI + build/ output
└── test/                        # Node built-in test runner suite (node --test)
```

---

## Quick Start (Local Reproduction)

Run from the package root containing `manifest.yml` and `package.json`:

```sh
cd Dispatch-
npm ci
npm run build:panel
npm test
```

Launch the local read-only Custom UI preview (no Jira site or Forge credentials required):

```sh
cd Dispatch-
npm run demo
# Open http://127.0.0.1:4173 in your browser
```

Verify deterministic demo seed integrity:

```sh
cd Dispatch-
npm run check:demo-seed
```

---

## What's next (roadmap — not yet implemented)

Dispatch exists to surface tasks that look complete on the surface but still carry real delivery risk. The sole deployed build (production v2.2.0, read-only by design; no other deployed environment or version exists, and demo data is shown in walkthroughs) covers deterministic planning, rule-based plan review, workload scoring, Policy-Gated reassignment governance rules (design only — live Jira reassignment is not executed or publicly demonstrated), and five acceptance gates with human sign-off (with 147 of 147 read-only verification checks passing as a verification record for the read-only build only, not evidence of dynamic reassignment effectiveness). Planned next on the roadmap (not yet implemented), in order:

1. **Per-criterion evidence acceptance** — every acceptance criterion listed with its verifying evidence, result, and what is still missing, so "all subtasks done" can be distinguished from "the goal is actually met."
2. **Skill-aware assignment** — recommend owners by skill match, past delivery quality, and projected load, not availability alone.
3. **Review fix loop** — turn each finding into an adoptable edit, then re-review and show how the risk changed.
4. **Risk forecasting** — flag likely delays early, with the cause and the impact of each mitigation option.
5. **Retrospective learning** — surface which risks keep getting missed, which estimates keep slipping, and which rules produce noise, so the gates get sharper the longer a team uses them.

These are roadmap items, not shipped features. No effectiveness claims are made beyond verified read-only evidence.

---

## For Judges

- **Installation**: Use the installation link in the Devpost submission to install Dispatch into any Jira Cloud site.
- **Walkthrough Video**: https://youtu.be/Vdn86nohr4U
- **Demo Site**: https://one-atlas-thuz.atlassian.net (Jira Cloud site; Atlassian login and site access required — the video above shows the full walkthrough without login.)
- **Finding the Panel in Jira**: Jira Issue Panels are collapsed by default on first open—click **Apps → Dispatch Console** directly under the issue summary to expand the panel, or invoke `Dispatch Commander` in Rovo Chat / `dispatch-mcp` via **Rovo MCP (Preview)**.
- **Local Verification**: `npm test` runs static guardrails (`scripts/static-guard.js`) and **147/147 local mocked tests** covering all 4 action envelopes, KVS optimistic locking, red-line overload gating, `evidenceCard` generation, `MC-*` anti-greenwashing, and Custom UI build integrity.

> **Verification Boundary:** `Mock UI / Seeded Engine Output / DEMO DATA / no live Jira writes`. Local tests inject mocked Jira/KVS transports and do not assert live Forge site installation or production readiness.
