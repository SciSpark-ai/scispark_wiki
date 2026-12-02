<a id="top"></a>

<div align="center">

<img src="docs/assets/readme/brand-banner.png" alt="SciSpark — Discover. Connect. Explore." width="100%">

### Your research home for the AI era.

**SciSpark is a modular academic research workspace that keeps your papers, conversations, and knowledge together—with the tools and AI models you choose.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-716559?style=flat-square)](LICENSE)
[![Status: Developer preview](https://img.shields.io/badge/status-developer_preview-EA6B28?style=flat-square)](#current-status)
[![Local-first](https://img.shields.io/badge/storage-local_first-716559?style=flat-square)](#your-data-and-models)

[Core workspace](#core-workspace) · [Research tools](#research-tools) · [Bring your own skills](#bring-your-own-skills)<br>
[Getting started](#getting-started) · [Current status](#current-status) · [Development](#development)

</div>

---

Our vision is a Zotero-like research engine for the AI era: a lasting home for
your research, with tools, skills, and AI models you can choose and change.

Start with a personalized feed, paper digests, Sparky chat, and a linked wiki and
graph. Choose the tools, supported academic skills, and AI models that help you
research more efficiently. Customize your workflow as your needs evolve.

SciSpark provides the shared foundation: your papers, conversations, saved
results, and knowledge stay together in a local vault. Projects, History, and
shared progress tracking keep your work organized and easy to pick up again.

## Core workspace

These features are available by default, without installing research tools.
AI features use the connection you configure.

| Feature | What you can do |
|---|---|
| **Personalized Feed & Research Tracks** | Discover papers around your interests with venue-quality scoring and grounded recommendation reasons, switch between your unified feed and per-project Research Tracks, and optionally learn from feedback and your saved/read library. |
| **Paper reading and digests** | Open available Portable Document Format (PDF) and web full text via an automatic open-access resolution cascade across Unpaywall, OpenAlex, Europe PubMed Central (PMC), and supported scholarly publishers, highlight passages, and generate grounded digests. |
| **Sparky chat** | Discuss research with dual-source answers combining your saved knowledge base and recent searches, ask about the paper or passage you are reading, jump straight into paper discovery when your vault is empty, and return to saved conversations. |
| **Large Language Model (LLM) wiki** | Turn papers and notes into linked knowledge with source references, project-scoped filtering, editable pages, and undoable changes. |
| **Graph & Timeline** | Explore relationships, timelines, citations, and collaboration across your whole vault or filtered to a single project. |
| **Projects and History** | Organize parallel research directions with dedicated hubs linking directly to each project's Track feed, Wiki, and Graph, and revisit conversations, tool runs, results, and changes in History. |

### From a paper to your next question

```mermaid
flowchart LR
    D["Discover<br/>Personalized feed"] --> R["Read<br/>Papers and digests"]
    R --> S["Discuss<br/>Sparky"]
    S --> K["Connect<br/>Wiki and graph"]
    K --> Q["Develop<br/>Ideas and questions"]
    Q --> D
```

Open a paper from your feed, read its digest, and ask Sparky about a passage.
Keep useful findings in your wiki, explore their connections in the graph, and
bring the next question back to your research. Projects organize the work;
History lets you pick up where you left off.

Move between these activities as needed. Optional tools can support any stage:
find more papers, investigate a field, compare evidence, or develop an idea.

## Research tools

**Tools** is where you add and manage optional workflows. New profiles start with
the core workspace; existing profiles retain their built-in tools and saved work.

| Built-in tool | Purpose |
|---|---|
| **Trending** | Track multi-discipline topic activity and citation-anomaly-filtered breakout papers inferred from your profile and projects, with cached boards preserved during source outages. |
| **Find papers** | Search scholarly sources for a research question and bring results directly into your Sparky conversation. |
| **Deep review** | Turn an approved brief into a cited, versioned literature-review draft. |
| **Idea Spark** | Develop idea seeds and research proposals grounded in your knowledge base. |

Enable only what you want—either from **Tools** or via an inline one-click prompt where a workflow fits (such as an empty-vault chat notice, Trending, or Idea Spark). Pin frequently used tools to the sidebar, configure model overrides and usage limits, and disable a tool without losing its saved runs.

![Installed research tools: Trending, Find papers, Deep review, and Idea Spark, with pinned shortcuts in the sidebar](docs/assets/readme/tools-installed.png)

*Four built-in tools enabled in an example profile. Pin the ones you use most.*

### Choose a tool directly or ask Sparky

Open a tool from **Tools**, or describe what you want in Sparky. When your request
clearly matches one enabled, ready tool, Sparky can start it. When intent is
ambiguous or several tools fit, Sparky offers explicit inline actions—such as
**Find papers** or **Discuss in chat**—so you can switch between discovery and
discussion without leaving the conversation. Naming a tool selects that
implementation; if it needs setup, Sparky offers setup instead of silently
substituting another tool.

You can keep several tools for the same purpose—for example, the built-in Deep
review and an imported literature-review workflow. One chosen tool owns each run;
its supporting skills share the run's context and usage limits. Native Deep review
still asks you to approve its editable brief before research begins.

## Bring your own skills

Use **Add tools** to review and import supported research workflows from:

- A GitHub repository.
- A local folder or ZIP, including skills you downloaded or wrote yourself.
- Skills already installed in Codex, Claude Code, or another agent.

For installed agent skills, choose **Installed agents** under **Add tools**. SciSpark asks permission to inspect
selected locations. You choose which skills to import into the current profile.
SciSpark does not copy the agent's credentials or unrelated hooks. Discovery and
import do not start a research run.

Review the workflows, supporting resources, connections, and setup requirements
before confirming an import. Compatibility is checked separately: downloading a
tool or finding its `SKILL.md` does not make it runnable. Tools use SciSpark's shared
chat, results, and wiki surfaces; arbitrary third-party frontend pages are not supported.

**Add tools** includes reviewed integrations for OpenCite and a multi-skill
literature-review workflow from `neuromechanist/research-skills`. The latter
requires the exact OpenCite dependency to be imported separately. Their current
execution limits are described under [Current status](#current-status).

Updates are applied when you choose, with rollback available. Active runs retain
the versions and settings they started with.

### Saved progress and results

Accepted tool runs continue when you navigate away, reload, or close the browser,
provided the local SciSpark runtime stays running. Reopen a run through History
to follow progress. A stopped computer cannot continue local work; interrupted
runs retain their progress and may need an explicit recovery decision.

Run outputs are saved automatically. Reports, paper lists, citations, and supported
files can be previewed or downloaded. Use **Add to wiki** to keep useful results
in your knowledge base; an explicit request to update the wiki can authorize that
write as part of the run. Supported wiki changes can be undone.

Limits apply to the whole run, including supporting skills. Continue can add
allowance without resetting earlier usage. SciSpark asks before repeating uncertain
work that might consume more usage or duplicate a change.

## Getting started

Requirements: **Node.js 22.12+**, **npm**, and an Application Programming Interface (API) key (**Anthropic**, **OpenAI**, **Google Gemini**, or **OpenRouter**) or a signed-in local **Claude Code** / **Codex** Command Line Interface (CLI) connection for AI features. Local CLI engines automatically pass through local proxy and CLI configuration environment variables.

From your SciSpark source checkout:

```bash
npm install
npm run dev
```

Open **[http://127.0.0.1:3000](http://127.0.0.1:3000)**.

1. Create or select a local profile.
2. In **Settings → Connect your AI**, choose your connection and models.
3. Set your research interests and start your feed.
4. Open a paper, generate a digest, or ask Sparky about it.
5. Visit **Tools** when you want to add a research workflow.

For a production-mode local preview:

```bash
npm run build
npm run preview
```

The supplied server commands bind to loopback. This preview is intended for use
on your own computer, not as a shared public server.

## Your data and models

Each local profile has its own vault, research settings, AI connections, enabled
tools, and usage history. The default vault is `~/SciSpark/vault`; use
`SCISPARK_VAULT` to select another starting location. New profiles create separate
vaults. Logging out returns to the profile chooser without deleting saved work.
Local profiles do not provide encrypted storage or protection against other
people using the same computer.

The browser is the interface; the local runtime owns storage and AI requests.
Research is stored as Markdown, source assets, and structured records. Stored
provider keys are not returned to the browser.

Choose an API provider (**Anthropic**, **OpenAI**, **Google Gemini**, or **OpenRouter**) or a supported local subscription engine (**Claude Code** or **Codex** CLI). Tools inherit your selected models unless you configure an override. SciSpark does not silently switch providers or fall back from subscription usage to API billing. Subscription engines use their account limits; dollar costs are not reported for those calls.

### Local CLI compatibility

SciSpark uses a minimum-version policy for local subscription CLIs (older versions fail closed rather than running against unsupported flags or event formats):

| Engine | Minimum version | Sign-in requirement | Isolated binary override |
|---|---|---|---|
| **Codex CLI** | `>= 0.146.0` | Subscription login via `codex login` (ChatGPT) | `SCISPARK_CODEX_PATH` |
| **Claude Code CLI** | `>= 2.1.210` | Subscription login via `claude auth login` | `SCISPARK_CLAUDE_PATH` |

Set `SCISPARK_CODEX_PATH` or `SCISPARK_CLAUDE_PATH` to an absolute executable path when starting the server if you want SciSpark to use a pinned CLI binary without changing your global install. Local CLI runs inherit only an explicit allowlist of proxy, certificate, and CLI config variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) and never inherit API keys or shell hooks.

Local storage does not mean all computation is offline. Your selected scholarly sources and model providers receive the requests and context needed for the work you run. Feed and search support **arXiv**, **OpenAlex**, **Semantic Scholar**, and **PubMed**; full-text resolution adds **Unpaywall**, **Europe PMC**, and supported open-access scholarly publisher hosts through a sandboxed reader relay. Individual tools can have additional connection requirements.

## Current status

**Developer preview.** The core workspace, modular tools runtime, Research Tracks, multi-discipline Trending, dual-source Sparky chat, and open-access reader have passed automated unit tests, Chromium browser end-to-end checks in Continuous Integration (CI), and real-data multi-discipline validation against live scholarly sources and AI connections.

Imported command tools require verified operating-system-level isolation and a prepared environment:

- **Linux:** Real command isolation passes end to end in CI on Ubuntu 26.04 (`bubblewrap`, `apply-seccomp` Unix-socket blocking, default-deny filesystem reads, filtered proxy private-address blocking, output/timeout bounds, and process-namespace descendant cleanup). Host prerequisites are `bubblewrap`, `socat`, `ripgrep`, and `perl`; on Ubuntu 24.04+, AppArmor must also permit unprivileged user namespaces for `bubblewrap` and `apply-seccomp`.
- **macOS:** Seatbelt alone does not provide a verified kernel process-ownership boundary for detached descendants, so imported command tools (such as OpenCite) remain gated off on macOS.
- **Still unverified:** Windows command isolation, real end-to-end managed toolchain installation, and live imported-tool runs with real provider/source credentials. The imported literature-review evidence currently uses synthetic fixtures and does not establish real research quality.

See the [validation record](docs/testing/2026-10-05-modular-workspace.md) for recorded results, remaining gates, and screenshots, the [live-check protocol](docs/testing/modular-workspace-live-check.md) for separate integration acceptance, and the [CI guide](docs/testing/ci.md) for automated check coverage.

## Development

SciSpark uses Next.js App Router, React, TypeScript, Tailwind CSS, and a
filesystem-backed vault. Tools use versioned manifests, profile-specific settings,
server-owned workflow coordination, retained artifacts, and metered attempts.
Graph views use Sigma.js and Graphology; reading uses pdf.js and DOMPurify.

```bash
npm test
npx tsc --noEmit
npm run lint
npm run build

# Browser checks use a disposable vault.
npx playwright install chromium
npm run e2e
```

Live provider tests are separately gated and may consume paid or subscription
usage. They are not ordinary unit tests.

| Documentation | Purpose |
|---|---|
| [Feature guide](docs/FEATURE_GUIDE.md) | Current behavior, source access, tools, recovery, and usage controls. |
| [Modular workspace design](docs/superpowers/specs/2026-10-05-modular-workspace-design.md) | Product decisions, architecture, and current implementation boundaries. |
| [Validation evidence](docs/testing/2026-10-05-modular-workspace.md) | Reviewed commits, test results, screenshots, and open acceptance gates. |
| [Continuous integration](docs/testing/ci.md) | Automated CI jobs, required checks, and local reproduction commands. |
| [Engineering conventions](AGENTS.md) | Stack, commands, browser/server boundaries, and contribution rules. |
| [Design system](design.md) | SciSpark's visual and interaction conventions. |

When contributing, preserve source provenance, profile isolation, durable progress,
and undoable vault changes. Add focused regression tests for behavior changes and
use disposable data for browser checks.

## Acknowledgments and license

SciSpark builds on open research and software. Key contributions and references include:

- **LLM Wiki and Andrej Karpathy's LLM Wiki pattern:** references for a persistent, linked research knowledge base.
- **Ai2 ScholarQA:** an attributed TypeScript adaptation informs the native deep-review pipeline. Its [license](third_party/scholarqa/LICENSE) and [notice](third_party/scholarqa/NOTICE) are retained.
- **Microsoft ResearchStudio:** bundled ideation-pattern cards and research-idea disciplines, with [license](src/lib/spark/pattern-cards/LICENSE) and [notice](src/lib/spark/pattern-cards/NOTICE.md).
- **neuromechanist/research-skills and OpenCite:** pinned catalog resources and reviewed integrations, with their [research-skills license](src/lib/extensions/catalog/opencite/research-skills-LICENSE), [OpenCite license](src/lib/extensions/catalog/opencite/opencite-LICENSE), and [Humanizer attribution](src/lib/extensions/catalog/literature-review/humanizer/LICENSE).
- **PaperFlow and PAHF:** design references for research discovery and optional feedback learning.

SciSpark's original code and documentation are licensed under
[Apache-2.0](LICENSE). Third-party components retain their own licenses and notices.

Copyright 2026 SciSpark contributors.

[Back to top](#top)
