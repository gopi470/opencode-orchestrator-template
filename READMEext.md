# 📘 OpenCode Agent Orchestrator — Extended Technical Deep Dive & Master Reference

An autonomous, multi-platform coding agent orchestrator system powered by **Slack**, **Cloudflare Worker Relay**, **Cloudflare D1 SQL**, **Cloudflare Workers KV**, **Vercel Edge CDN**, and **CI/CD Orchestrator Runners** (GitHub Actions & GitLab CI).

This document serves as the extended technical specification for the OpenCode Orchestrator platform.

> [!NOTE]
> 📖 **Quick Links**:
> - Overview & Architecture Diagram: **[README.md](README.md)**
> - Step-by-Step Setup & Master Token Catalog: **[SETUP.md](SETUP.md)**
> - Slack Commands Reference & Pro Tips: **[USAGE.md](USAGE.md)**
> - Prompt Engineering Rules: **[PROMPT_RULES.md](PROMPT_RULES.md)**

---

## 📑 Table of Contents

- [🧠 Architecture & Execution Mechanics](#-architecture--execution-mechanics)
  - [End-to-End System Execution Flow](#end-to-end-system-execution-flow)
  - [Detailed Command Handler Mechanics](#detailed-command-handler-mechanics)
- [🔀 4-Slot Orchestrator Dispatch Engine](#-4-slot-orchestrator-dispatch-engine)
- [🗄️ Database & State Storage Architecture](#️-database--state-storage-architecture)
  - [Cloudflare D1 SQL Database Architecture (`opencode-db`)](#cloudflare-d1-sql-database-architecture-opencode-db)
  - [Cloudflare Workers KV State Engine (`agent_state`)](#cloudflare-workers-kv-state-engine-agent_state)
- [🏗️ Full-Stack Monorepo Scaffolding & Edge Deployments](#️-full-stack-monorepo-scaffolding--edge-deployments)
  - [Monorepo Directory Hierarchy](#monorepo-directory-hierarchy)
  - [Frontend-to-Backend Configuration Pattern](#frontend-to-backend-configuration-pattern)
  - [Backend Hono REST API & D1 SQLite Pattern](#backend-hono-rest-api--d1-sqlite-pattern)
- [🤖 Multi-Model Failover & CI Execution Engine](#-multi-model-failover--ci-execution-engine)
  - [Model Priority Order](#model-priority-order)
  - [Rate Limit Detection & Automatic Recovery](#rate-limit-detection--automatic-recovery)
- [🔍 Automated Health Audit & CORS Engine (`/test`)](#-automated-health-audit--cors-engine-test)
- [🗑️ 360-Degree Teardown Protocol (`/delete`)](#️-360-degree-teardown-protocol-delete)
- [🛡️ Security Architecture & Restricted Shell Policy](#️-security-architecture--restricted-shell-policy)
  - [Slack Signature Verification Protocol](#slack-signature-verification-protocol)
  - [Restricted Shell Permission Policy](#restricted-shell-permission-policy)
- [🌐 Environment Variable & Secret Propagation Map](#-environment-variable--secret-propagation-map)
- [Notes & Limitations](#notes--limitations)
- [FAQ](#faq)
- [📜 Project Origin](#-project-origin)

---

## 🧠 Architecture & Execution Mechanics

### End-to-End System Execution Flow

- **Stage 1: Slack Request & Worker Relay Validation**:
  - Slack user sends a slash command (`/agent`, `/agent-1..4`, `/bind`, `/tags`, `/test`, etc.).
  - Cloudflare Worker Relay intercepts the HTTP POST payload and verifies the `X-Slack-Signature` using HMAC SHA-256 with `SLACK_SIGNING_SECRET`.
  - Parses tag brackets `[tag]` and `create:` prompts.
  - Acquires `lock:<tag>` in Workers KV to prevent concurrent runs on the same repository.
  - Auto-inserts tag record into Cloudflare D1 SQL database (`opencode-db`) for new app creation tasks.
  - Dispatches an HTTP trigger payload to the designated Orchestrator Runner Slot (1 to 4).
  - Returns an immediate acknowledgment response back to Slack within 3 seconds.

- **Stage 2: CI/CD Orchestrator Runner Execution**:
  - The runner pipeline (GitHub Actions or GitLab CI) receives the dispatch payload.
  - Clones the target repository dynamically using `TARGET_REPO_TOKEN`.
  - Configures git commit identity using `TARGET_USER_NAME` and `TARGET_USER_EMAIL`.
  - Executes `scripts/run-agent.sh`, installing OpenCode CLI and invoking the AI agent with multi-model failover.

- **Stage 3: Testing, Deployment & Code Push**:
  - Executes `scripts/orchestrate.sh`, running unit tests (`npm test`).
  - Deploys Hono REST API Worker to Cloudflare Workers.
  - Commits and pushes code to the target repository (or opens a PR/MR if `push_mode='mr'`).
  - Records execution metadata in D1 SQL `agent_run_history`.
  - Releases Workers KV lock and posts the final outcome card to Slack.

---

### Detailed Command Handler Mechanics

- **`/agent [tag] <task>`**:
  - Resolves target tag (defaults to `default`).
  - Verifies tag lock status in Workers KV; aborts with a busy message if currently locked.
  - Reserves `lock:<tag>` (TTL: 5 hours 50 minutes) and seeds real-time progress checklist.
  - Dispatches task payload to designated runner slot.

- **`/agent create: <prompt>`**:
  - Sanitizes prompt title and extracts title inside quotes (`"App Name"`).
  - Generates clean application slug (`app-name`) and tag (`name`).
  - Checks D1 SQL `target_tags` for collisions; appends numeric suffix (`-2`, `-3`) if collision detected.
  - Registers tag record in D1 SQL with status `provisioning`.
  - Dispatches task with full-stack monorepo scaffolding directives to runner.

- **`/bind [tag] <repo_path> [push|mr]`**:
  - Maps custom tag to target repository path (e.g. `username/app-todo`).
  - Sets push mode (`direct` for `main` branch, or `mr` for Pull/Merge Requests).
  - Stores mapping in D1 SQL `target_tags`.

- **`/tags`**:
  - Queries D1 SQL `target_tags` table.
  - Returns an interactive list of active tags, repository paths, push modes, and live Vercel & Worker URLs.

- **`/history [tag]`**:
  - Queries D1 SQL `agent_run_history` table (sorted by timestamp descending).
  - Returns formatted run history logs including outcome, duration, and task prompt.

- **`/redeploy [tag]`**:
  - Performs a zero-agent, instant redeployment.
  - Clones repository, runs `vercel --prod` for frontend, and `wrangler deploy` for backend Worker without invoking AI models.

- **`/test [tag]`**:
  - Triggers an automated 4-point HTTP health and CORS audit.

- **`/delete [tag]`**:
  - Initiates a 360-degree teardown across Git repository, Vercel Edge project, Cloudflare Worker API, and D1 SQL registry.

- **`/check [tag]`**:
  - Reads Workers KV `running:<tag>` snapshot without triggering pipeline jobs.
  - Displays live checklist of active pipeline stages.

- **`/unlock [tag|all]`**:
  - Deletes Workers KV locks for specified tag or all active tags.

---

## 🔀 4-Slot Orchestrator Dispatch Engine

The Cloudflare Worker Relay maps incoming slash commands to 4 independent Orchestrator Runners:

- **Slot 1 (`SLOT1_*`)**: Triggered by `/agent` and `/agent-1`. Handles primary runner pipeline.
- **Slot 2 (`SLOT2_*`)**: Triggered by `/agent-2` or `/agent-gh2`. Handles secondary runner pipeline.
- **Slot 3 (`SLOT3_*`)**: Triggered by `/agent-3` or `/agent-gl`. Handles third runner pipeline.
- **Slot 4 (`SLOT4_*`)**: Triggered by `/agent-4`. Handles fourth runner pipeline.

Each slot is configured independently with its own platform (`github` or `gitlab`), repository path (`SLOTx_REPO`), and trigger token (`SLOTx_TOKEN`).

---

## 🗄️ Database & State Storage Architecture

### Cloudflare D1 SQL Database Architecture (`opencode-db`)

The central Cloudflare D1 SQL database (`opencode-db`) on Account 1 manages all system metadata using two primary tables:

1. **`target_tags` Table**:
   - **`tag`**: Primary key string identifying the application tag (e.g. `todo-app`).
   - **`repo_path`**: Full repository path on GitHub or GitLab (e.g. `username/app-todo-app`).
   - **`platform`**: Hosting platform (`github` or `gitlab`).
   - **`push_mode`**: Push strategy (`direct` for main branch, or `mr` for Pull/Merge Requests).
   - **`live_frontend_url`**: Live production Vercel UI endpoint.
   - **`live_backend_url`**: Live production Cloudflare Worker API endpoint.
   - **`status`**: Lifecycle state (`active`, `provisioning`, `deleting`).
   - **`created_at`**: Creation ISO timestamp.

2. **`agent_run_history` Table**:
   - **`id`**: Auto-incrementing primary key integer.
   - **`tag`**: Target application tag.
   - **`task`**: Exact task prompt executed by the agent.
   - **`platform`**: Orchestrator runner platform.
   - **`repo_path`**: Target repository path.
   - **`requested_by`**: Slack handle of requesting user.
   - **`outcome`**: Execution status (`success`, `validation_failed`, `error`).
   - **`validation`**: Result of automated testing (`npm test`).
   - **`duration`**: Total execution duration string (e.g. `3m 45s`).
   - **`created_at`**: Run completion ISO timestamp.

---

### Cloudflare Workers KV State Engine (`agent_state`)

The Workers KV namespace (`agent_state`) maintains distributed high-speed keyspace state:

- **`lock:<tag>` Keyspace**:
  - Stores active concurrency lock metadata (`started_at`, `platform`, `requested_by`, `task`).
  - Enforces per-repository serialization with an automatic expiration TTL of 5 hours 50 minutes (21,000 seconds).
- **`running:<tag>` Keyspace**:
  - Stores real-time JSON checklist tracking pipeline stages: `deps` (container environment), `clone` (git repository clone), `install_opencode` (CLI installation), `run_task` (AI model execution), `validate` (unit testing), `commit` (git commit), and `push` (code push / PR creation).
- **`last:<tag>` Keyspace**:
  - Stores summary object of the most recently completed pipeline execution for instant status retrieval.

---

## 🏗️ Full-Stack Monorepo Scaffolding & Edge Deployments

### Monorepo Directory Hierarchy

When a `create:` task is executed, OpenCode scaffolds a full-stack monorepo:

- **`/frontend` Directory**:
  - **`src/App.tsx`**: React application component with TypeScript support.
  - **`src/config.ts`**: API Base URL configuration module.
  - **`public/favicon.svg`**: Mandatory themed favicon SVG asset.
  - **`package.json`**: Dependencies including React, Vite, and TailwindCSS.
  - **Deployment**: Deployed directly to Vercel Edge CDN (`https://app-{slug}.vercel.app`).

- **`/backend` Directory**:
  - **`src/index.ts`**: Serverless REST API using Hono framework.
  - **`wrangler.jsonc`**: Cloudflare Worker configuration with D1 SQLite database binding (`env.DB`).
  - **`package.json`**: Dependencies including Hono, `@cloudflare/workers-types`, and Wrangler.
  - **Deployment**: Deployed directly to Cloudflare Workers (`https://app-{slug}-api.{subdomain}.workers.dev`).

---

### Frontend-to-Backend Configuration Pattern

- The frontend UI resolves its backend API endpoint by reading `VITE_API_URL` from environment variables, falling back to local development server URL `http://localhost:8787` when running locally.

---

### Backend Hono REST API & D1 SQLite Pattern

- The backend service instantiates a Hono REST API app with CORS middleware enabled for all origins (`*`).
- Provides a GET `/health` endpoint returning `{ status: "ok" }`.
- Accesses Cloudflare D1 SQLite database using optional chaining (`c.env?.DB`) to support both D1 production persistence and local in-memory fallback arrays during test runs.

---

## 🤖 Multi-Model Failover & CI Execution Engine

### Model Priority Order

`scripts/run-agent.sh` executes OpenCode CLI with automatic multi-model failover:

1. **`opencode/big-pickle`**: Primary high-capacity coding model.
2. **`opencode/hy3-free`**: Secondary fallback model.
3. **`opencode/mimo-v2.5-free`**: Third fallback model.
4. **`opencode/nemotron-3.5-lightning-free`**: Fourth fallback model.
5. **`opencode/laguna-s-2.1-free`**: Fifth fallback model.

---

### Rate Limit Detection & Automatic Recovery

- During agent execution, `scripts/run-agent.sh` monitors output logs for provider rate limits, quota exhaustion, or service unavailability.
- If a model encounters a rate limit or 429 error, the runner script automatically catches the failure, logs a warning, and switches to the next fallback model in the priority queue without failing the pipeline run.

---

## 🔍 Automated Health Audit & CORS Engine (`/test`)

The `/test [tag]` command triggers an automated 4-point HTTP validation loop:

1. **Vercel Frontend UI Audit**: Sends HTTP GET request to `live_frontend_url`; verifies `HTTP 200/304` response.
2. **Worker REST API Status**: Sends HTTP GET request to `live_backend_url`; verifies `HTTP 200` JSON response.
3. **`/health` Endpoint Check**: Sends HTTP GET request to `${live_backend_url}/health`; verifies `{"status":"ok"}` response payload.
4. **CORS Preflight Headers Audit**: Sends HTTP OPTIONS preflight request with `Origin` header; verifies `Access-Control-Allow-Origin: *` response header.

---

## 🗑️ 360-Degree Teardown Protocol (`/delete`)

The `/delete [tag]` command executes a 360-degree teardown sequence:

1. **Git Repository Teardown**: Sends DELETE request to GitHub REST API (`/repos/{owner}/{repo}`) or GitLab REST API (`/projects/{id}`) to remove target codebase repository.
2. **Vercel Project Teardown**: Sends DELETE request to Vercel REST API (`/v9/projects/{project_name}`) to remove production frontend project.
3. **Cloudflare Worker API Teardown**: Sends DELETE request to Cloudflare REST API (`/accounts/{account_id}/workers/scripts/{script_name}`) to remove backend Worker REST API script.
4. **D1 SQL Tag Cleanup**: Executes DELETE statement in Cloudflare D1 SQL `target_tags` table to remove tag registration.

---

## 🛡️ Security Architecture & Restricted Shell Policy

### Slack Signature Verification Protocol

- Every incoming HTTP request to the Cloudflare Worker Relay is authenticated using HMAC SHA-256 signatures (`X-Slack-Signature` and `X-Slack-Request-Timestamp`).
- Replay attacks are prevented by checking request timestamps against a 5-minute validity window.

---

### Restricted Shell Permission Policy

Before executing OpenCode CLI, `scripts/run-agent.sh` writes a restrictive `opencode.json` policy manifest to enforce strict security boundaries:

- **Allowed Actions**: File editing, file creation, code generation, `git push`.
- **Denied Commands**: Destructive system operations (`rm -rf *`, `sudo *`), environment secret inspection (`env`, `printenv`, `set`), and process environment file reads (`cat /proc/*/environ`).

---

## 🌐 Environment Variable & Secret Propagation Map

| Environment Variable | Configured In | Consumed By | Purpose |
| :--- | :--- | :--- | :--- |
| `SLACK_SIGNING_SECRET` | Worker Secrets | Worker Relay (`index.js`) | Validates Slack HTTP request signatures. |
| `SLACK_WEBHOOK_URL` | Worker & CI Secrets | Worker Relay & `orchestrate.sh` | Posts live updates and completion cards to Slack. |
| `VERCEL_TOKEN` | Worker & CI Secrets | Worker Relay & `orchestrate.sh` | Deploys frontend UIs to Vercel & teardowns Vercel projects. |
| `CF_ACCOUNT_ID` | `wrangler.jsonc` & CI Secrets | Worker Relay & `orchestrate.sh` | Account 1 ID for Relay Worker & central D1 SQL database. |
| `CF_D1_ID` | `wrangler.jsonc` & CI Secrets | Worker Relay & `orchestrate.sh` | Cloudflare D1 SQL database UUID (`opencode-db`). |
| `CF_D1_TOKEN` | CI Secrets | `run-agent.sh` & `orchestrate.sh` | API Token for Account 1 D1 SQL & Workers KV access. |
| `CF_KV_NAMESPACE_ID` | `wrangler.jsonc` & CI Secrets | Worker Relay & `orchestrate.sh` | Cloudflare Workers KV namespace UUID (`agent_state`). |
| `CF_KV_TOKEN` | CI Secrets | `run-agent.sh` & `orchestrate.sh` | API Token for Account 1 Workers KV state updates. |
| `SPAWN_CF_ACCOUNT_ID` | Worker & CI Secrets | Worker Relay & `orchestrate.sh` | Account 2 ID for hosting spawned backend REST API Workers. |
| `SPAWN_CF_API_TOKEN` | Worker & CI Secrets | Worker Relay & `orchestrate.sh` | Account 2 API Token with `Workers Scripts:Edit` permission. |
| `SPAWN_CF_SUBDOMAIN` | Worker & CI Secrets | Worker Relay & `orchestrate.sh` | Account 2 Workers subdomain (e.g. `app-*-api.subdomain.workers.dev`). |
| `TARGET_REPO_TOKEN` | Worker & CI Secrets | Runner Workflows & `orchestrate.sh` | Token used to clone, push, and open PRs/MRs on target repos. |
| `TARGET_USER_NAME` | CI Secrets | `run-agent.sh` & `orchestrate.sh` | Git author name for target repository commits. |
| `TARGET_USER_EMAIL` | CI Secrets | `run-agent.sh` & `orchestrate.sh` | Git author email for target repository commit attribution. |
| `SLOTx_PLATFORM` | Worker Secrets | Worker Relay (`index.js`) | Specifies platform (`github` or `gitlab`) for Runner Slot x. |
| `SLOTx_REPO` | Worker Secrets | Worker Relay (`index.js`) | Target repository path for Runner Slot x. |
| `SLOTx_TOKEN` | Worker Secrets | Worker Relay (`index.js`) | Trigger Token used by Worker to fire CI run on Slot x. |

---

## Notes & Limitations

- **Pipeline Execution Time Limits**: GitHub Actions allows up to 6 hours per job run. GitLab CI allows up to 5 hours 45 minutes depending on runner configuration.
- **Concurrent Job Locks**: Concurrency locks are held per target tag in Workers KV (`lock:<tag>`). Two tasks targeting different tags run completely in parallel across slots.
- **Non-Interactive CI Execution**: OpenCode runs unattended inside CI pipelines. Prompts should provide unambiguous, complete instructions.

---

## FAQ

- **Q: How does the system handle database migrations for spawned apps?**
  - **A:** Hono REST API Workers boot table creation queries automatically on startup, ensuring tables are bootstrapped on first request.
- **Q: Can target repositories reside on a different Git account from the orchestrators?**
  - **A:** Yes! Target output repositories can be created on any Git account (e.g. client or team accounts). Setting `TARGET_USER_NAME` and `TARGET_USER_EMAIL` ensures commit activity registers on the target account owner's profile.
- **Q: What happens if an agent run fails during unit testing?**
  - **A:** `scripts/orchestrate.sh` captures test failures, logs the error, posts a diagnostic failure message to Slack, and releases the KV lock safely.

---

## 📜 Project Origin

Created and designed by **Gopinath S**:

- **GitHub Profile**: [@gopi470](https://github.com/gopi470)
- **GitLab Profile**: [@gopi470](https://gitlab.com/gopi470)