# OpenCode Agent — Prompt Engineering & Execution Rules

This document outlines the operational rules, safety boundaries, full-stack architecture standards, and slash command syntax for OpenCode Agent.

---

## 🎯 Core Operating Directives

### 1. Autonomous Execution Principles
- The OpenCode agent runs inside an isolated, unattended CI container (GitHub Actions or GitLab CI).
- **Zero Human Interaction**: The agent cannot ask clarifying questions or wait for approval. All prompts must be 100% self-contained and actionable.
- **Permission Safety**: Destructive commands (`rm -rf /`, `sudo`) and secret dumps (`env`, `cat /proc/*/environ`) are auto-rejected by `opencode.json` rules.

### 2. Full-Stack Tech Stack Specification (`/agent create:`)
When invoking `/agent create: [Task Description]`, the pipeline automatically provisions and deploys a full-stack production web application:

- **Frontend Tech Stack (Agnostic & Flexible on Vercel)**:
  - **Default**: **React + TypeScript + Vite + TailwindCSS** (scaffolded in `/frontend`).
  - **Framework Agnostic Support**: Vercel auto-detects and builds any frontend framework requested in user prompts (React, Next.js, Vue/Nuxt, Svelte/SvelteKit, or Vanilla HTML/CSS/JS).
  - **Hosting & Strict Architecture Separation**:
  - **Vercel Frontend** (`https://app-{slug}.vercel.app`): Serves the complete web UI. Connected to backend via `VITE_API_URL` environment variable.
  - **Cloudflare Worker Backend** (`https://app-{slug}-api.{subdomain}.workers.dev`): Pure serverless REST API service using Hono in TypeScript. `GET /` returns JSON status (`{"app": "app-{slug}", "status": "online", "database": "D1 SQLite"}`). **Never** bundle, copy, or serve frontend static assets inside `/backend` (no `env.ASSETS` / no static HTML on worker).
- **Mandatory Favicon Rule**: Every app MUST create a themed favicon asset (`/frontend/public/favicon.svg`) and link it in `index.html` (`<link rel="icon" type="image/svg+xml" href="/favicon.svg" />`).
- **Static Assets & Image Handling Rule**: If an application or task requires static images, icons, hero banners, or media assets, OpenCode can download and store images directly inside `/frontend/public/` (or `/frontend/public/images/`). Vercel's deployment pipeline automatically bundles, deploys, and serves all assets in `/frontend/public/` on Vercel's global Edge CDN in production with optimal performance.
- **Subagent Efficiency Permission**: OpenCode can spawn multiple subagents whenever subagent delegation speeds up task execution or improves implementation efficiency.

---

## 🛡️ Tag Protection, Duplicate Guard & Auto-Disambiguation Rules

### 1. Duplicate-Create Guard (`/agent [tag] create:`)
- If a user attempts to run `/agent [tag] create: ...` using a tag bracket that **already exists** in D1 SQL, the Cloudflare Worker halts execution immediately.
- Returns an ephemeral Slack warning: `⚠️ *[tag] already exists* → username/app-... Use /agent [tag] deploy: <task> to update it instead of create:.`
- Completely prevents accidental re-scaffolding, repo overwrites, or waste of CI runner quota.

### 2. Auto-Disambiguation Suffix for Implicit `create:` (`/agent create:`)
- When a user runs a default `/agent create: [prompt]` without explicit tag brackets:
  - The worker generates a slug (e.g. `bookmark-manager-web`).
  - If `bookmark-manager-web` ALREADY exists in D1 SQL, the system automatically appends `-2`, `-3`, etc. (`bookmark-manager-web-2`).
  - Provisions a clean, isolated repository (`username/app-bookmark-manager-web-2`).

### 3. 100% Exact Case-Insensitive Tag Resolution
- Tag lookups in Cloudflare D1 SQL database (`opencode-db`) use **exact case-insensitive matching**: `WHERE LOWER(tag) = LOWER(?)`.

---

## 🛠️ Slash Command Quick Reference

| `/agent [tag] <task>` / `/agent-1` | Slot 1 Runner | Slot 1 Orchestrator Runner (GitHub or GitLab). |
| `/agent-2 [tag] <task>` | Slot 2 Runner | Slot 2 Orchestrator Runner (GitHub or GitLab). |
| `/agent-3 [tag] <task>` | Slot 3 Runner | Slot 3 Orchestrator Runner (GitHub or GitLab). |
| `/agent-4 [tag] <task>` | Slot 4 Runner | Slot 4 Orchestrator Runner (GitHub or GitLab). |
| `/agent create: <task>` | Full-Stack Scaffolding | Auto-provisions new GitLab/GitHub repo + scaffolds React/Hono monorepo + deploys Vercel UI & Worker API. |
| `/agent [tag] deploy: <task>` | App Deployment | Redeploys app builds to Vercel and Cloudflare Workers. |
| `/bind [tag] [repo] [mr\|push]` | Manual Repo Tag Binding | Manually binds custom repository path to tag in D1 SQL (defaults to MR mode). Rejects duplicate tag conflicts. |
| `/tags` | Registry List | Lists all static & dynamic target tags, repositories, push modes, and live URLs from D1 SQL. |
| `/history [N] [tag]` | D1 History Query | Queries execution history from D1 SQL `agent_run_history` table (e.g., `/history 5`, `/history [bookmark]`). |
| `/redeploy [tag]` | Zero-Agent Redeploy | Triggers instant Vercel rebuild & Cloudflare health check without consuming CI runner quota. |
| `/redeploy old` | Redeploy Status | Shows status of the most recent zero-agent redeployment. |
| `/redeploy list [N]` | Redeploy History | Lists recent zero-agent redeployments with Vercel & Worker links. |
| `/test [tag]` | Endpoint Health Audit | Performs instant end-to-end health & CORS audit on Vercel UI, Worker API, `/health`, and CORS headers. |
| `/test` / `/test old` | Health Audit Output | Displays output of the currently running or most recent test health audit from Workers KV. |
| `/delete [tag]` | 360-Degree Teardown | Deletes target repository on GitLab, frontend project on Vercel, Cloudflare Worker script on Cloudflare Workers, drops app D1 SQL tables (`clean_slug__*`), and clears KV locks. |
| `/delete old` | Teardown History | Displays details of the most recently deleted application and per-platform teardown verification. |
| `/unlock [tag\|all]` | Concurrency Lock Clear | Itemizes and clears stuck Workers KV locks (`lock:<tag>`, `running:<tag>`). |
| `/check [tag\|old]` | Live Progress Checklist | Displays step-by-step progress checklists with Target Repo path and timestamps for active runs. |
| `/help` | Interactive Cheat Sheet | Displays high-level cheat sheet listing all slash commands, target tags, and usage examples. |
| `/help all` | Master Config Reference | Displays complete details of system configurations, timeouts, D1 schemas, & security rules. |
