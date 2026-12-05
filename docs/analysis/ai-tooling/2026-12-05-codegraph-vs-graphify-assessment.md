# CodeGraph vs. Graphify — Technical Assessment & Implementation Proposal

> **Date:** 2026-12-05
> **Repositories Evaluated:**
> - [`colbymchenry/codegraph`](https://github.com/colbymchenry/codegraph) (`v1.6.7`, MIT, TypeScript + Rust kernel)
> - [`Graphify-Labs/graphify`](https://github.com/Graphify-Labs/graphify) (`v0.9.126`, Apache-2.0, Python)
> **Target Workspace:** `Just_Management` (React 19 + Vite 7 + TanStack Router/Query + Express 4 + Prisma 6 + Azure PostgreSQL)

---

## 1. Executive Decision

**Primary Recommendation:** Implement **`colbymchenry/codegraph` (upgrade `1.1.6` -> `v1.6.7`)** as the primary, always-on code intelligence layer for `Just_Management`.

**Secondary / Optional Complement:** Adopt **`Graphify-Labs/graphify`** **only on-demand** (CLI-only, `--code-only` + selective `docs/`/`sql` mapping with `.graphifyignore`) if the team wants visual architecture maps (`graph.html`), SQL/PostgreSQL schema graphs, or `gh` PR conflict triage. Do **not** install both tools' always-on instruction blocks or MCP query directives simultaneously.

### Why `codegraph` Wins for Daily Development in `Just_Management`
1. **Already 70% wired, currently dormant:** `codegraph` (`1.1.6`) is already installed globally on this workstation, configured in `~/.gemini/GEMINI.md` and Antigravity's MCP server list, and `.codegraph/` is already ignored in [`.gitignore`](../../../.gitignore). However, `codegraph status` reports `[!] Not initialized`, so agents currently get zero graph acceleration and fall back to grep/read loops.
2. **Exact framework fit:** `codegraph` natively extracts **Express** route-to-handler chains (including custom router variable names) and **TanStack Router** routes + `navigates` edges (`createRoute`, `navigate({ to })`, `<Link to>`), matching `Just_Management`'s actual full-stack request flow (`UI -> TanStack Router/Hooks -> rest-repositories.ts -> Express -> Services -> Prisma`).
3. **Edit-loop safety (sub-second staleness detection):** During active coding, `codegraph` incrementally updates via OS file watching (`ReadDirectoryChangesW` on Windows) and emits explicit per-file staleness banners telling agents when to `Read` a recently modified file.
4. **Aligned with existing token-efficiency goals:** `codegraph_explore` returns line-numbered, edit-ready verbatim source plus call paths and blast radius in a single call, eliminating duplicate `read_file`/`grep` discovery loops. Its `CODEGRAPH_EXPLORE_MAX_CHARS` cap directly mitigates multi-turn residual context bloat identified in [ai-usage-efficiency.md](ai-usage-efficiency.md) and [token-cost-optimization-elaborated.md](token-cost-optimization-elaborated.md).

---

## 2. Workspace Baseline & Environment Reality Check

Observed directly from `Just_Management` (`git ls-files` and local CLI checks on `2026-12-05`):

| Metric / State | Observed Value | Implication |
|---|---|---|
| **Tracked files** | **948** total (`169 .ts`, `114 .tsx`, `23 .sql`, `204 .md`, `387 .json`, `8 .csv`) | 283 TypeScript/TSX files are the core code surface |
| **Directory composition** | `.omo/` (413), `backend/` (179), `frontend/` (163), `docs/` (149) | `.omo/` is gitignored in `.gitignore` yet still has 413 git-tracked files; `docs/` + `.omo/` `.md`/`.json` files would cause heavy noise/LLM cost if fed unfiltered to a multimodal grapher |
| **Local `codegraph`** | `1.1.6` at `AppData\Roaming\npm\codegraph.ps1`; `status`: **Not initialized** | Outdated vs `v1.6.7` (misses Rust kernel improvements, Express custom-router fix, TanStack Router `navigates` edges, JS/TS object-field search, and `CODEGRAPH_EXPLORE_MAX_CHARS`) |
| **Local `graphify`** | Not installed (`uv.exe` and Python `3.13.3` are available) | Would require `uv tool install "graphifyy[mcp,sql]"` + `.graphifyignore` setup |
| **Active AI harnesses** | Antigravity, OpenCode, Codex CLI, Gemini CLI | Both repos support all four; `codegraph` has a single unified MCP tool (`codegraph_explore`) + Codex `UserPromptSubmit` hook |

---

## 3. Side-by-Side Technical Comparison

| Dimension | `colbymchenry/codegraph` (`v1.6.7`) | `Graphify-Labs/graphify` (`v0.9.126`) |
|---|---|---|
| **GitHub Traction / License** | 79,566 stars, 5,322 forks, MIT | 157,124 stars, 15,111 forks, Apache-2.0 |
| **Core Architecture** | **Rust tree-sitter kernel** (20 languages + WASM fallback) -> local **SQLite + FTS5** (`.codegraph/codegraph.db`) | **Python tree-sitter** (~40 languages) + NetworkX + Leiden/Louvain clustering -> `graph.json`, `GRAPH_REPORT.md`, `graph.html` |
| **Primary Strength** | Surgical, line-numbered verbatim context + call paths + blast radius during live coding | Holistic architecture understanding across code, Markdown docs, SQL/Postgres DDL, PDFs, images, and PRs |
| **Express & TanStack Router** | **First-class framework awareness** (`Express` routes/middleware + `TanStack Router` route trees & `navigates` edges) | Generic JS/TS AST (`imports`, `calls`, `inherits`, `INFERRED` cross-file edges); no router navigation graph |
| **SQL / Prisma / Docs** | Does **not** index `.md`, `.json`, or `.prisma`/`.sql` DDL | Strong support: `tree-sitter-sql` (`[sql]`), live Postgres introspection (`[postgres]`), `markdown_resolution.py` for `docs/` |
| **Sync / Freshness** | Native OS watcher (2s debounce) + connect-time catch-up + **per-file staleness banners** | Manual (`graphify update`), git commit/checkout hooks (`graphify hook install`), or `graphify watch` (3s debounce, full graph export) |
| **MCP Tool Surface** | **1 primary tool (`codegraph_explore`)** (reduces tool-selection mispicks and schema preamble weight; other tools unlisted unless opted in) | **9+ MCP tools** (`query_graph`, `affected`, `shortest_path`, `get_node`, `get_neighbors`, `get_community`, `god_nodes`, `get_section`, `graph_stats`, plus PR tools) |
| **Token Dynamics** | **88% fewer tool calls / 62% fewer tokens** per discovery query; **watch residual occupancy** in long multi-turn sessions (`CODEGRAPH_EXPLORE_MAX_CHARS` caps payload size) | **0 LLM credits** for `--code-only` AST build; **high LLM token burn** if Pass 3 runs on `Just_Management`'s 204 `.md` + 387 `.json` files without strict `.graphifyignore` |
| **Test Selection / CI** | `codegraph affected --stdin --cross-tier` traces client HTTP calls to Express routes -> affected Vitest suites | `graphify affected` + `graphify prs` (PR triage & worktree subsystem conflict detection) |
| **Privacy / Telemetry** | 100% local; anonymous usage telemetry is **opt-out** (`codegraph telemetry off`) | 100% local for code AST; **zero telemetry**; local query log at `~/.cache/graphify-queries.log` (opt-out) |

---

## 4. Critical Risks & Caveats Identified

1. **Do NOT run both as competing always-on assistants:** Graphify's own documentation explicitly warns against putting two unconditional graph-first instruction blocks in `AGENTS.md` / `GEMINI.md`, which causes tool thrashing and preamble bloat.
2. **Stale `codegraph` binary (`1.1.6` vs `1.6.7`):** Running `codegraph init` with `1.1.6` misses major TypeScript/Express/TanStack Router upgrades (especially v1.6.6–1.6.7 object/settings field indexing, Express custom router recognition, and `CODEGRAPH_EXPLORE_MAX_CHARS`). Upgrade first.
3. **Graphify corpus explosion without `.graphifyignore`:** Because `.omo/` still has 413 git-tracked files and `docs/` has 149 files, running `/graphify .` without `--code-only` or `.graphifyignore` would trip Graphify's `FILE_COUNT_UPPER = 500` warning and spend substantial LLM tokens indexing historical session artifacts.
4. **`codegraph` residual context occupancy:** As documented in `codegraph`'s own `residual-context-occupancy.md`, returning dense verbatim code keeps ~80% more retrieval tokens resident in long multi-turn chats. Pairing `codegraph` with `CODEGRAPH_EXPLORE_MAX_CHARS` and `Just_Management`'s existing Fresh Session Handoff protocol eliminates this downside.

---

## 5. Proposed Implementation Plan (Phased)

### Phase 1 — Upgrade & Activate `codegraph` (Recommended Immediate Action)
1. **Upgrade CLI to `v1.6.7+`:**
   ```powershell
   codegraph upgrade
   # or: npm i -g @colbymchenry/codegraph@latest
   codegraph --version
   ```
2. **Set privacy & context-budget defaults:**
   ```powershell
   codegraph telemetry off
   ```
   Configure `CODEGRAPH_EXPLORE_MAX_CHARS=8000` (or `12000`) in agent/MCP environment if multi-turn context occupancy grows too fast.
3. **Add a project-root `codegraph.json`** to keep noise out and prevent helper scripts from outranking `backend/src/` and `frontend/src/`:
   ```json
   {
     "exclude": [
       ".omo/",
       "dist/",
       "test_reports/",
       ".playwright-mcp/",
       "backend/imports/"
     ],
     "deprioritize": [
       "scripts/",
       "backend/scripts/",
       "docs/"
     ]
   }
   ```
4. **Refresh agent wiring & build index:**
   ```powershell
   codegraph install   # refresh Antigravity, OpenCode, Codex, Gemini CLI configs
   codegraph init      # builds .codegraph/codegraph.db (already in .gitignore)
   codegraph status
   ```

### Phase 2 — Streamline Daily Workflows with `codegraph`
- **Targeted test execution:** Pipe changed files into `codegraph affected` to run only impacted Vitest specs during feature work (e.g., `Just_Automate` sync or Clerk cutover):
  ```powershell
  git diff --name-only | codegraph affected --stdin --cross-tier --quiet
  ```
- **Architecture hygiene checks:** Run `codegraph cycles` before PRs to catch unintended circular imports in `frontend/src/` or `backend/src/`.
- **Keep `AGENTS.md` / `GEMINI.md` lean:** Rely on the existing marker-fenced `<!-- CODEGRAPH_START -->` block without adding duplicate graph instructions.

### Phase 3 — Optional On-Demand `graphify` (Only If Needed for Architecture/SQL/PR Maps)
Only proceed if the team wants visual subsystem exploration (`graph.html`), SQL schema mapping (`backend/prisma/migrations/*.sql`), or multi-PR conflict triage (`graphify prs --conflicts`) to replace the retired `.codeboarding/` / `.understand-anything/` artifacts:
1. Install with SQL extra: `uv tool install "graphifyy[sql]"` (skip `[mcp]` initially so it does not compete with `codegraph_explore`).
2. Add `graphify-out/` to `.gitignore` and create a strict `.graphifyignore` excluding `.omo/`, `package.json`, `docs/archive/`, `test_reports/`, `.playwright-mcp/`, and `backend/imports/`.
3. Run `graphify extract . --code-only` on-demand when onboarding or auditing database/architecture boundaries, keeping `codegraph` as the sole always-on coding tool.
