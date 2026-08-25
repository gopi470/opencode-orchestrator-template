# 🤖 OpenCode Agent Orchestrator — Shared Template

An autonomous, multi-platform coding agent orchestrator powered by **Slack**, **Cloudflare Workers**, **Cloudflare D1 SQL**, **Vercel**, and **CI/CD Orchestrator Runners**.

This repository is a clean, standalone template for deploying your own self-hosted OpenCode Agent pipeline.

---

## 🎯 Architecture Diagram & Multi-Slot System

The OpenCode Worker Relay features a **platform-agnostic 4-slot system** (`/agent`, `/agent-1`, `/agent-2`, `/agent-3`, `/agent-4`):

```
┌───────────────────────────────────────────────────────────┐
│              Slack App (14 Slash Commands)                │
│           /agent, /bind, /tags, /history, ...             │
└─────────────────────────────┬─────────────────────────────┘
                              │
                              ▼
┌───────────────────────────────────────────────────────────┐
│          Cloudflare Worker Relay (CF Account 1)           │
│            - D1 SQL Database (opencode-db)                │
│            - Workers KV Lock (agent_state)                │
└───────┬───────────────┬───────────────┬───────────────┬───┘
        │               │               │               │
        ▼ (Slot 1)      ▼ (Slot 2)      ▼ (Slot 3)      ▼ (Slot 4)
┌──────────────┐┌──────────────┐┌──────────────┐┌──────────────┐
│ Orchestrator ││ Orchestrator ││ Orchestrator ││ Orchestrator │
│   Runner 1   ││   Runner 2   ││   Runner 3   ││   Runner 4   │
└──────┬───────┘└──────┬───────┘└──────┬───────┘└──────┬───────┘
       │               │               │               │
       └───────────────┴───────┬───────┴───────────────┘
                               │ Pushes code & opens PR/MR
                               ▼
┌───────────────────────────────────────────────────────────┐
│          Target Application Output Repositories           │
│         (Can be any orchestrator Git account or           │
│           a completely separate new Git account)          │
└─────────────────────────────┬─────────────────────────────┘
                              │ Deploys Frontend to Edge CDN
                              │ & Backend to CF Account 2
                              ▼
┌───────────────────────────────────────────────────────────┐
│            Live Production Edge Deployments               │
│            - Frontend: app-*.vercel.app                   │
│            - Backend:  app-*-api.workers.dev              │
└───────────────────────────────────────────────────────────┘
```

### 🔀 4-Orchestrator Slot System Breakdown & Worker Trigger Tokens

| Slash Command | Slot | Worker Secrets Required | Trigger Token Type (`SLOTx_TOKEN`) | Description |
| :--- | :--- | :--- | :--- | :--- |
| **`/agent`** / **`/agent-1`** | **Slot 1** | `SLOT1_PLATFORM`, `SLOT1_REPO`, `SLOT1_TOKEN` | GitHub PAT (`repo`,`workflow`) or GitLab Trigger Token / PAT | Primary Orchestrator Runner. Works out of the box with just 1 connected orchestrator. |
| **`/agent-2`** | **Slot 2** | `SLOT2_PLATFORM`, `SLOT2_REPO`, `SLOT2_TOKEN` | GitHub PAT (`repo`,`workflow`) or GitLab Trigger Token / PAT | Secondary Orchestrator Runner (e.g. 2nd Account or Provider). |
| **`/agent-3`** | **Slot 3** | `SLOT3_PLATFORM`, `SLOT3_REPO`, `SLOT3_TOKEN` | GitHub PAT (`repo`,`workflow`) or GitLab Trigger Token / PAT | Third Orchestrator Runner. |
| **`/agent-4`** | **Slot 4** | `SLOT4_PLATFORM`, `SLOT4_REPO`, `SLOT4_TOKEN` | GitHub PAT (`repo`,`workflow`) or GitLab Trigger Token / PAT | Fourth Orchestrator Runner. |

> 💡 **Modular & Optional Slots**:
> - **Single Orchestrator**: If you only connect 1 orchestrator, simply set `SLOT1_PLATFORM`, `SLOT1_REPO`, `SLOT1_TOKEN` and run `/agent`!
> - **Multi-Orchestrator**: Connect up to 4 orchestrators simultaneously. Each slot (`SLOT1` to `SLOT4`) can be configured independently for any provider.
> 
> ❓ **Does the target application output Git account need to reside in one of the orchestrator accounts itself?**
> - **Not necessarily!** The output Git account can be a completely separate/new Git account (e.g. a team or client organization) or one of the existing orchestrator Git accounts itself.
> - In either case, the orchestrator pipeline simply requires the appropriate target repository authentication token (`TARGET_REPO_TOKEN` or platform-specific PAT/Token with repository creation & write permissions).

---

## ⚡ Key Features

- **Slack-Driven Control**: Run autonomous tasks directly from Slack via `/agent` to `/agent-4`.
- **Dynamic Platform Auto-Matching**: Automatically provisions and manages repositories under your configured target platform.
- **Full-Stack Monorepo Auto-Scaffolding**: Automatically provisions and deploys React/Vite/TailwindCSS frontends to **Vercel Edge CDN** and Hono serverless REST APIs to **Cloudflare Workers** with **Cloudflare D1 SQLite** persistence.
- **Custom Repo Tag Binding**: Manually bind any existing repository using `/bind [tag] username/repo-name [mr|push]`.
- **Merge Request (MR) / Pull Request (PR) Safety**: Supports MR/PR mode to isolate AI changes on feature branches and generate a Slack `🔀 Merge MR Now` button.
- **360-Degree Teardown**: Teardown applications across Target Repositories, Vercel, Cloudflare Workers, and D1 SQL using `/delete [tag]`.
- **Automated Health Audits**: Instant health & CORS preflight testing via `/test [tag]`.

---

## 🚀 Setup & Installation

All setup instructions for configuring 1 to 4 orchestrator slots are documented in **[SETUP.md](SETUP.md)**.

👉 **[Click here to view SETUP.md](SETUP.md)** to get started!

---

## 📜 Credits & Project Origin

Created and designed by **Gopinath S**:

- **GitHub Profiles**: [@gopi591](https://github.com/gopi591) \| [@gopi470](https://github.com/gopi470)
- **GitLab Profile**: [@gopi470](https://gitlab.com/gopi470)
- **Original Repositories**:
  - 🐙 **GitHub Account 1**: [gopi591/opencode-orchestrator](https://github.com/gopi591/opencode-orchestrator)
  - 🐙 **GitHub Account 2**: [gopi470/opencode-orchestrator-2](https://github.com/gopi470/opencode-orchestrator-2)
  - 🦊 **GitLab**: [gopi470/opencode-remote](https://gitlab.com/gopi470/opencode-remote)
