# 5-Persona Live Sandbox & Real-Data UAT Runbook

The 5-Persona Live Sandbox runs SciSpark Paper Manager against **100% real scholarly APIs** (arXiv, OpenAlex, PubMed, Semantic Scholar), a **real AI connection** (your local Claude Code / Codex CLI subscription or an explicit API key), and a **real browser**, while keeping all vaults and profile registries strictly isolated inside a disposable temporary directory.

There is **no fake or 0-cost mock LLM fallback**. Both interactive testing (`npm run sandbox:up`) and automated browser UAT (`npm run sandbox:uat`) fail closed if no real AI connection is configured.

---

## 1. The 5 Virtual Researcher Personas (五位虚拟学者画像)

Persona definitions live in [scripts/sandbox/personas.json](../../scripts/sandbox/personas.json) and are validated against strict Zod schemas in [src/lib/sandbox/personas.ts](../../src/lib/sandbox/personas.ts). Together they cover five distinct disciplines, career stages, UI themes, viewport widths, and product risk areas:

| Persona ID | Virtual Researcher | Discipline & Career Stage (学科与阶段) | Pre-Seeded Vault State | Key Journeys & Assertions Tested |
| --- | --- | --- | --- | --- |
| `mech-undergrad` | **Alex Chen** | Mechanical Physics · Senior Undergraduate Researcher (机械物理 · 毕业论文高年级本科生) | **True cold start**: `0` pages, `0` projects; sources `arxiv, openalex, s2`; `light` theme; balanced diversity | Empty-KB `/chat` Discuss safety (zero bogus `"Save to knowledge base"` button, zero dead `/papers` link, visible inline `"Find papers for this question"` CTA) → real search → open & save 1st paper → follow-up Discuss citing saved paper → first Home Feed refresh |
| `neuro-phd` | **Lin Wei (林伟)** | Computational Neuroscience · 2nd-Year PhD Candidate (计算神经科学 · 博二，中英双语) | `3` seeded pages (2 papers + 1 concept `temporal-response-functions`), `2` projects (`Auditory Attention & Neural Decoding`, `Spiking Neural Networks`); bilingual EN/ZH fields & topics; sources `arxiv, openalex, pubmed, s2`; `light` theme | Home Feed **Research tracks** switcher (`All` + 2 projects) & per-track Feed refresh → `/trending` Neuroscience discipline inference (not defaulting to CS) & breakout citation sanity → `/viz?project=...` & `/wiki?project=...` cross-surface track filtering without Graph crashes |
| `biochem-postdoc` | **Dr. Priya Nair** | Biochemistry · Postdoctoral Fellow (生物化学 / 结构酶学 · 博士后) | `3` high-standing cryo-EM / enzymology paper pages, `1` project (`Allosteric Cryo-EM Enzymology`); sources `pubmed, openalex, arxiv, s2`; `light` theme; focused diversity | Home Feed wall-clock latency, venue quality screening (suppressing low-tier / campus bulletins), expanded `"Why this paper?"` non-templated grounded reasons → save top paper → `/paper/[key]` single clean digest check → `/reader` full-text view |
| `psych-clinician` | **Dr. Sofia Morales** | Psychiatry · Clinical Researcher, MD-PhD Attending (精神病学 · 临床研究主治医师) | `2` clinical TMS/iTBS papers + `1` concept page (`wiki/concepts/tms-depression-efficacy.md` with clinical notes), `1` project (`Accelerated TMS for TRD`); sources `pubmed, openalex, s2`; `dark` theme; `mobile-and-desktop` | Dark mode verification → `/chat` **Find papers** on accelerated iTBS trials → same-session **Discuss** follow-up comparing new trials against saved KB conclusions (checking dual KB + search citations) → `390×844` mobile horizontal-overflow audit across `/`, `/chat`, `/profile`, `/wiki` |
| `math-pi` | **Prof. Henrik Lindqvist** | Mathematics · Principal Investigator / Professor (基础数学 / 几何分析与随机偏微分方程 · 教授/PI) | `2` math paper pages (SPDEs + 4D Ricci flow), `2` projects (`Stochastic PDEs`, `Ricci Flow & Curvature`); sources `arxiv, openalex, s2`; `dark` theme; exploratory diversity | `/trending` pure Mathematics discipline inference & clean breakouts → `/spark` Quick Spark ideation → `/profile` dark-mode edit readability, `/history`, and Settings **Spend & budget** (`SpendPanel`) |

---

## 2. Safety & Isolation Guarantees

1. **Disposable Temp Storage Only**:
   - Every run allocates a fresh directory under the OS temporary directory (`<tmpdir>/scispark-persona-sandbox-*`) containing `default-vault/` and `profiles/`.
   - The child Next.js process is launched with explicit `SCISPARK_VAULT`, `SCISPARK_PROFILES_DIR`, `SCISPARK_SCHEDULER=off`, and `NEXT_TELEMETRY_DISABLED=1`, completely decoupled from your personal SciSpark data.
   - `assertSafeSandboxRoot` ([scripts/sandbox/runtime.mjs](../../scripts/sandbox/runtime.mjs) and [src/lib/sandbox/personas.ts](../../src/lib/sandbox/personas.ts)) refuses filesystem roots (`/`), `$HOME`, any `~/SciSpark*` directory, `SCISPARK_VAULT`, `SCISPARK_PROFILES_DIR`, the repository root, and arbitrary paths outside `tmpdir()` unless explicitly named `*scispark-persona-sandbox*`.
   - Cleanup runs automatically on exit (`SIGINT`/`SIGTERM` in `sandbox:up`, `finally` in `sandbox:uat`) unless `--keep` is specified, and re-validates `assertSafeSandboxRoot` before deleting.
2. **Real User Vault Never Mutated**:
   - Your personal `~/SciSpark/vault` and profile registry are never written to.
   - When `--copy-ai-from-vault` is passed, `runtime.mjs` performs a **read-only** scan of your local SciSpark settings (including `SCISPARK_VAULT`, `~/SciSpark/vault`, and local profile vaults) in memory and seeds the copied AI config (and optional Semantic Scholar key) solely into the disposable `/tmp` sandbox profiles.
3. **Per-Profile Spend Caps**:
   - Every seeded profile is configured with `dailyBudgetUsd` set to `--budget <usd>` (default **`$1.50` USD per profile per day**), enforced by SciSpark's normal spend-metering gate.
4. **Secret Redaction**:
   - `redactSecrets` / `redactReportSecrets` scrub both explicit runtime keys (`apiKey`, `s2ApiKey`, including URL-encoded forms) and generic secret patterns (`sk-ant-*`, `sk-or-v1-*`, `sk-proj-*`, `sk-*`, `AIza*`, `Bearer …`, `x-api-key` / `api_key` / `apiKey`) from console error output, `metrics.json`, and `report.md`.

---

## 3. Mode A — Interactive Human Sandbox (`npm run sandbox:up`)

Use Mode A to manually explore SciSpark across all 5 pre-seeded researcher personas in your own browser.

### Quick Start Commands

Choose **one** real AI connection method:

```sh
# 1. Local Claude Code CLI subscription (recommended if signed in locally)
npm run sandbox:up -- --engine claude-code

# 2. Local Codex CLI subscription
npm run sandbox:up -- --engine codex

# 3. Explicit API provider + key via environment variables
SCISPARK_SANDBOX_PROVIDER=anthropic SCISPARK_SANDBOX_API_KEY=sk-ant-... \
  npm run sandbox:up

#    (Also accepts LIVE_LLM_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY,
#     OPENROUTER_API_KEY, GEMINI_API_KEY / GOOGLE_API_KEY, and optional S2_API_KEY)

# 4. Read-only copy of AI (+ optional S2) settings from your existing local vault
npm run sandbox:up -- --copy-ai-from-vault
```

Connection resolution order (first match wins): (1) `--engine` / `SCISPARK_SANDBOX_ENGINE`, (2) `SCISPARK_SANDBOX_API_KEY` / `LIVE_LLM_API_KEY` or explicit `--provider`, (3) explicit `--copy-ai-from-vault` (takes precedence over ambient shell provider keys), (4) ambient provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`).

Seed a subset of personas, raise the per-profile cap, or preserve the `/tmp` directory after exit:

```sh
npm run sandbox:up -- --engine codex --persona neuro-phd,math-pi
npm run sandbox:up -- --copy-ai-from-vault --budget 2.0 --keep
```

### Shared CLI Flags (`sandbox:up`)

| Flag | Default | Description |
| --- | --- | --- |
| `--engine <claude-code\|codex>` | — | Use local Claude Code or Codex CLI subscription (or set `SCISPARK_SANDBOX_ENGINE`). |
| `--copy-ai-from-vault` | `false` | Read-only copy of AI and optional Semantic Scholar key from your existing local SciSpark vault/profiles. |
| `--provider <anthropic\|openai\|openrouter\|google>` | auto / env | Direct API provider override (paired with API key env var; or set `SCISPARK_SANDBOX_PROVIDER`). |
| `--base-url <url>` | — | Optional OpenAI-compatible or OpenRouter base URL (or `SCISPARK_SANDBOX_BASE_URL`). |
| `--strong-model <model>` | provider default | Override strong-tier model ID (or `SCISPARK_SANDBOX_STRONG_MODEL`). |
| `--fast-model <model>` | provider default | Override fast-tier model ID (or `SCISPARK_SANDBOX_FAST_MODEL`). |
| `--persona <id[,id...]>` | all 5 | Comma-separated or repeatable persona IDs (`mech-undergrad`, `neuro-phd`, `biochem-postdoc`, `psych-clinician`, `math-pi`). |
| `--budget <usd>` | `1.5` | Per-profile daily budget cap in USD (`> 0`). |
| `--port <port>` | random free port | Loopback port on `127.0.0.1`. |
| `--dir <path>` | `<tmpdir>/scispark-persona-sandbox-*` | Custom disposable sandbox directory (validated by `assertSafeSandboxRoot`). |
| `--dev` | `false` | Force `next dev` instead of serving an existing `.next` production build via `next start`. |
| `--keep` | `false` | Keep the disposable sandbox directory on disk when exiting. |
| `-h`, `--help` | — | Print CLI usage and available personas, then exit `0` offline. |

### Switching Profiles in the Browser

1. Wait for the terminal banner showing `Open in browser: http://127.0.0.1:<port>` and the per-persona checklist.
2. Open that URL. Because seeding revokes its temporary sessions when finished, SciSpark opens cleanly on the **Choose your profile** screen listing all seeded personas.
3. Click any persona card (e.g., *Alex Chen* for cold start or *Lin Wei (林伟)* for bilingual multi-track research) to enter that isolated vault.
4. To test another persona, click the **Profile menu** in the sidebar and sign out / switch profile to return to the chooser.
5. Press `Ctrl+C` in the terminal to stop the server and automatically delete the temporary `/tmp` sandbox directory (unless `--keep` was passed).

---

## 4. Mode B — Automated Real-Data Playwright UAT (`npm run sandbox:uat`)

Use Mode B to run a full end-to-end Chromium browser sweep across the 5 personas, capture quantitative telemetry and screenshots, and generate a first-person LLM-as-Persona critique report.

### Prerequisites

- Playwright Chromium installed (`npx playwright install chromium`).
- For faster startup and production-accurate routing, build once with `npm run build` (if `.next/BUILD_ID` exists, the runner starts `next start`; otherwise it falls back to `next dev`, or pass `--dev` to force `next dev`).

### Quick Start Commands

```sh
# Single persona smoke UAT using local Claude Code subscription
npm run sandbox:uat -- --engine claude-code --persona mech-undergrad --budget 1.0

# Full 5-persona UAT with Anthropic API key and fixed output directory
SCISPARK_SANDBOX_PROVIDER=anthropic SCISPARK_SANDBOX_API_KEY=sk-ant-... \
  npm run sandbox:uat -- --budget 1.5 --out test-results/uat-latest

# Watch Chromium live in headed mode and keep the disposable vault for post-run inspection
npm run sandbox:uat -- --copy-ai-from-vault --headed --keep

# Telemetry & screenshots only (skip LLM-as-Persona critique step)
npm run sandbox:uat -- --engine claude-code --skip-judge
```

### Additional Flags (`sandbox:uat`)

In addition to all AI connection and sandbox flags listed in Mode A:

| Flag | Default | Description |
| --- | --- | --- |
| `--out <dir>` | `test-results/persona-uat-<YYYYMMDD-HHMMSS>` | Output directory for `report.md`, `metrics.json`, and `screenshots/`. |
| `--headed` | `false` | Launch Chromium visibly instead of headless. |
| `--skip-judge` | `false` | Skip the LLM-as-Persona qualitative critique call (`scripts/sandbox/evaluate.mjs`). |

Each persona runs in its own isolated Playwright browser context (`1440×900` desktop, plus `390×844` mobile audit for `psych-clinician`), logging in through the real Profile Chooser UI so cookies and state never bleed across personas. The process exits with code `0` when zero personas fail, or code `1` if any persona records a `FAIL` status.

### Generated Artifacts

Every UAT run writes the following redacted outputs into `<outDir>`:

```text
<outDir>/
├── report.md                      # Human-readable executive scorecard + per-persona deep dives
├── metrics.json                   # Complete machine-readable telemetry + aggregated summary
└── screenshots/
    ├── mech-undergrad/
    │   ├── 01-chat-coldstart-welcome.png
    │   ├── 02-empty-kb-notice.png
    │   └── ...
    ├── neuro-phd/
    ├── biochem-postdoc/
    ├── psych-clinician/
    └── math-pi/
```

- **`metrics.json`** captures:
  - Per-persona step results (`name`, `status` `pass|warn|fail|skipped`, `durationMs`, `detail`).
  - **Feed telemetry**: wall-clock `durationMs`, `itemCount`, `lowQualityVenueCount` (campus/student bulletins), `templatedReasonCount`, and sample ranked papers with venues, scores, and `"Why this paper?"` reasons.
  - **Discuss telemetry**: empty-KB guard checks (`emptyKbHasSaveButton`, `emptyKbHasLegacyPapersLink`, `emptyKbActionFound`), dual-source citation counts (`dualSourceCitedKb`, `dualSourceCitedSearch`), and answer excerpt.
  - **Trending telemetry**: inferred disciplines, topic count, breakout count, `anomalousBreakoutCount` (e.g., implausibly huge citations on recent dates or pre-window years), and breakout samples.
  - **UI & runtime telemetry**: `consoleErrors`, `httpErrors` (`>= 400`, excluding expected cold-start `/api/vault/file` 404 probes), `desktopOverflow`, `mobileOverflow`, and relative screenshot paths.
  - **Usage telemetry**: actual spend (`totalUsd`), call count, and subscription billing mode read from `/api/usage`.
  - **Summary aggregates**: `personaCounts`, `stepCounts`, Feed latency `p50` / `max`, total spend/calls, and automated cross-persona `recurringIssues` (`high` / `medium`).
- **`report.md`** formats:
  1. Run header (run ID, redacted AI summary, budget cap, scorecard totals, Feed p50/max latency, spend, runtime error signals).
  2. **Executive Scorecard** table across all executed personas.
  3. **Prioritized Cross-Persona Findings** (`[HIGH]` / `[MEDIUM]`).
  4. **Per-Persona Deep Dives** including step tables, real retrieved papers/venues/reasons, Discuss citations, Trending breakouts, UI/error details, clickable screenshot links, and **Virtual Researcher Feedback (First-Person)** (`verdict`, `strengths`, `painPoints`, `topFixes`) generated by [scripts/sandbox/evaluate.mjs](../../scripts/sandbox/evaluate.mjs) using your real AI connection (90s timeout, strictly grounded in observed telemetry, degrading gracefully on `--skip-judge` or evaluator error).

### Turning UAT Findings Into Permanent Regressions

1. **Triage `report.md` top-down**: start with `[HIGH]` items in **Prioritized Cross-Persona Findings** and any persona row marked `FAIL` or `WARN`, then inspect the linked `screenshots/<personaId>/*.png` and raw payload in `metrics.json`.
2. **Reproduce interactively**: re-run just the affected persona with `--headed --keep` (or launch `npm run sandbox:up -- --persona <id> --keep`) to inspect the exact disposable vault files and browser DevTools state.
3. **Lock in a deterministic automated test**:
   - Backend / ranking / parsing / citation logic → add a focused unit test under `src/lib/.../__tests__/` (mocking network/LLM boundaries so CI stays offline and zero-cost).
   - UI state / layout / routing → add a component test under `src/components/.../__tests__/` or a disposable-vault Playwright spec under `e2e/`.
4. **Re-verify live**: run `npm run sandbox:uat -- --persona <id>` against the real stack and confirm the step status, telemetry counts, and persona critique clear cleanly before merging.

---

## 5. Offline Sanity Checks (Zero Cost)

To verify the sandbox framework itself without spending tokens or hitting external APIs:

```sh
# Schema, path-safety, redaction, runtime, and report unit tests
npx vitest run src/lib/sandbox/__tests__/personas.test.ts src/lib/sandbox/__tests__/report.test.ts

# Syntax and offline CLI help checks
node --check scripts/sandbox/runtime.mjs \
  && node --check scripts/sandbox/up.mjs \
  && node --check scripts/sandbox/evaluate.mjs \
  && node --check scripts/sandbox/run-live-uat.mjs
node scripts/sandbox/up.mjs --help
node scripts/sandbox/run-live-uat.mjs --help
```
