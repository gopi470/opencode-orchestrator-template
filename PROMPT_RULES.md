# OpenCode Agent — Prompt Engineering & Execution Rules

This document outlines the operational rules, safety boundaries, full-stack architecture standards, and slash command syntax for OpenCode Agent.

> [!NOTE]
> **Documentation References**:
> - Overview & Architecture Diagram: **[README.md](README.md)**
> - Step-by-Step Setup Guide & Token Catalog: **[SETUP.md](SETUP.md)**
> - Slack Commands Cheat Sheet & Pro Tips: **[USAGE.md](USAGE.md)**
> - Extended Technical Deep Dive: **[READMEext.md](READMEext.md)**

---

## Core Operating Directives

### 1. Autonomous Execution Principles
- The OpenCode agent runs inside an isolated, unattended CI container (GitHub Actions or GitLab CI).
- **Zero Human Interaction**: The agent cannot ask clarifying questions or wait for approval. All prompts must be 100% self-contained and actionable.
- **Permission Safety**: Destructive system commands (`rm -rf /`, `sudo`) and secret dumps (`env`, `printenv`, `set`, `cat /proc/*/environ`) are auto-rejected by `opencode.json` rules.

### 2. Full-Stack Tech Stack Specification (`/agent create:`)
When invoking `/agent create: [Task Description]`, the pipeline automatically provisions and deploys a full-stack production web application:

- **Frontend Tech Stack (Vercel Edge CDN)**:
  - **Default**: **React + TypeScript + Vite + TailwindCSS** (scaffolded in `/frontend`).
  - **Framework Agnostic Support**: Vercel auto-detects and builds any frontend framework requested in user prompts (React, Next.js, Vue/Nuxt, Svelte/SvelteKit, or Vanilla HTML/CSS/JS).
  - **Hosting & Strict Architecture Separation**:
    - **Vercel Frontend** (`https://app-{slug}.vercel.app`): Serves the web UI. Reads API endpoint URL from `import.meta.env?.VITE_API_URL || 'http://localhost:8787'`.
    - **Cloudflare Worker Backend** (`https://app-{slug}-api.{subdomain}.workers.dev`): Pure serverless REST API service using Hono in TypeScript. `GET /health` returns `{"status":"ok"}`. **Never** bundle, copy, or serve frontend static assets inside `/backend` (no `env.ASSETS` / no static HTML on worker).
- **Mandatory Favicon Rule**: Every app MUST create a themed favicon asset (`/frontend/public/favicon.svg`) and link it in `index.html` (`<link rel="icon" type="image/svg+xml" href="/favicon.svg" />`).
- **Static Assets & Image Handling Rule**: If an application requires static images, hero banners, or media assets, OpenCode can download and store images directly inside `/frontend/public/` (or `/frontend/public/images/`). Vercel's Edge CDN automatically bundles and serves assets in production.
- **Subagent Efficiency Permission**: OpenCode is permitted to spawn subagents whenever delegation speeds up task execution or improves implementation efficiency.

---

## Database Engine & Edge Case Rules

1. **Cloudflare D1 SQLite Database (`c.env?.DB`)**:
   - Access D1 database using optional chaining `c.env?.DB` (never `c.env.DB` directly) so local test runs handle fallback safely.
   - **Table Naming Convention**: Prefix table names with `{app_slug}__{table_name}` replacing hyphens with underscores (e.g. `bookmark_manager__bookmarks`). SQLite table names CANNOT contain hyphens!
   - **Automatic Bootstrapping**: Execute table creation queries on worker startup/middleware (collapsed to a single line without raw newlines, e.g. `CREATE TABLE IF NOT EXISTS...`).
   - **In-Memory Fallback**: Provide a local in-memory fallback array for local CI tests if `c.env?.DB` is absent.

---

## Model Failover Loop Rules

`scripts/run-agent.sh` executes OpenCode CLI with automatic multi-model failover:

- **Model Sequence**: `opencode/big-pickle` ➔ `opencode/hy3-free` ➔ `opencode/mimo-v2.5-free` ➔ `opencode/nemotron-3.5-lightning-free` ➔ `opencode/laguna-s-2.1-free`.
- **Rate Limit Recovery**: Regex pattern matching (`rate limit|429|quota exceeded|service unavailable|provider error`) triggers automatic model failover without failing the runner pipeline.

---

## Tag Protection, Duplicate Guard & Auto-Disambiguation Rules

### 1. Duplicate-Create Guard (`/agent [tag] create:`)
- If a user attempts to run `/agent [tag] create: ...` using a tag bracket that **already exists** in D1 SQL, the Cloudflare Worker halts execution immediately.
- Returns an ephemeral Slack warning asking the user to choose a unique custom tag or use `/agent [tag]` to update the existing repository.

### 2. Strict Duplicate Guard for Implicit `create:` (`/agent create:`)
- When a user runs a default `/agent create: [prompt]` without explicit tag brackets:
  - The worker generates a slug (e.g. `bookmark-manager`).
  - If `bookmark-manager` ALREADY exists in D1 SQL, the system **safely aborts** to prevent accidental repository overwrites.
  - Returns an ephemeral Slack warning instructing the user to specify a unique tag or adjust the prompt phrasing.

### 3. Exact Case-Insensitive Tag Resolution
- Tag lookups in Cloudflare D1 SQL database (`opencode-db`) use exact case-insensitive matching (`WHERE LOWER(tag) = LOWER(?)`).

---

## Slash Command Quick Reference

| Command | Category | Description |
| :--- | :--- | :--- |
| **`/agent [tag] <task>`** / **`/agent-1`** | Slot 1 Runner | Triggers Primary Orchestrator Runner (**Slot 1**). |
| **`/agent-2 [tag] <task>`** | Slot 2 Runner | Triggers Secondary Orchestrator Runner (**Slot 2**). |
| **`/agent-3 [tag] <task>`** | Slot 3 Runner | Triggers Third Orchestrator Runner (**Slot 3**). |
| **`/agent-4 [tag] <task>`** | Slot 4 Runner | Triggers Fourth Orchestrator Runner (**Slot 4**). |
| **`/agent create: <task>`** | Full-Stack Scaffolding | Auto-provisions new Git repo + scaffolds React/Hono monorepo + deploys Vercel UI & Worker API. |
| **`/bind [tag] [repo] [push\|mr]`** | Repo Tag Binding | Binds custom repository path to tag in D1 SQL (`direct` or `mr` mode). |
| **`/tags`** | Registry List | Lists active target tags, repositories, push modes, and live Vercel & Worker URLs. |
| **`/history [tag]`** | D1 History Query | Queries execution history from D1 SQL `agent_run_history` table. |
| **`/redeploy [tag]`** | Zero-Agent Redeploy | Triggers instant Vercel rebuild & Cloudflare deploy without consuming CI runner quota. |
| **`/test [tag]`** | Endpoint Health Audit | Performs instant end-to-end health & CORS audit on Vercel UI, Worker API, `/health`, and CORS headers. |
| **`/delete [tag]`** | 360-Degree Teardown | Deletes target repository on Git, Vercel project, Cloudflare Worker API, and D1 SQL tag record. |
| **`/unlock [tag\|all]`** | Concurrency Lock Clear | Clears active Workers KV locks (`lock:<tag>`, `running:<tag>`). |
| **`/check [tag]`** | Live Progress Checklist | Displays real-time step-by-step progress checklist for active runs. |
| **`/help`** | Interactive Cheat Sheet | Displays high-level cheat sheet listing all slash commands and usage examples. |

---

## Project Origin

Created and designed by **Gopinath S**:

- **GitHub Profile**: [@gopi470](https://github.com/gopi470)
- **GitLab Profile**: [@gopi470](https://gitlab.com/gopi470)
