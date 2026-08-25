# 📖 OpenCode Agent Orchestrator — Usage Guide & Slack Cheat Sheet

Welcome to the **OpenCode Agent Orchestrator** usage guide! This guide provides comprehensive instructions, pro tips, best practices, and a complete cheat sheet for interacting with your AI coding agent via Slack.

> [!NOTE]
> 📖 **Quick Links**:
> - High-level overview & ASCII architecture diagram: **[README.md](README.md)**
> - Step-by-step setup guide & token catalog: **[SETUP.md](SETUP.md)**
> - Extended technical deep dive: **[READMEext.md](READMEext.md)**
> - Prompt engineering rules & agent directives: **[PROMPT_RULES.md](PROMPT_RULES.md)**

---

## 📑 Table of Contents

- [💬 Slack Commands Reference Cheat Sheet](#-slack-commands-reference-cheat-sheet)
- [💡 Pro Tips for Writing Efficient Slack Prompts](#-pro-tips-for-writing-efficient-slack-prompts)
- [🚀 Recommendations for Maximizing Agent Efficiency](#-recommendations-for-maximizing-agent-efficiency)
- [🛡️ Operational Safety & Concurrency Guidelines](#-operational-safety--concurrency-guidelines)
- [📜 Project Origin](#-project-origin)

---

## 💬 Slack Commands Reference Cheat Sheet

Your Cloudflare Worker Relay handles **14 Slack Slash Commands**, providing complete control over your automated AI pipelines:

| Slash Command | Description | Example Usage |
| :--- | :--- | :--- |
| **`/agent <task>`** | Triggers Primary Orchestrator Runner (**Slot 1**). | `/agent create: Build a todo app in React & Hono` |
| **`/agent-1 <task>`** | Alias for Slot 1 Orchestrator Runner. | `/agent-1 [default] Fix formatting in main.tsx` |
| **`/agent-2 <task>`** | Triggers Secondary Orchestrator Runner (**Slot 2**). | `/agent-2 [my-app] Add dark mode toggle` |
| **`/agent-3 <task>`** | Triggers Third Orchestrator Runner (**Slot 3**). | `/agent-3 [my-app] Add user login endpoint` |
| **`/agent-4 <task>`** | Triggers Fourth Orchestrator Runner (**Slot 4**). | `/agent-4 create: Build a weather dashboard` |
| **`/bind [tag] [repo_path] [mode]`** | Binds a target tag to a Git repository path (`push` or `mr`). | `/bind my-app username/app-todo-app direct` |
| **`/tags`** | Lists all registered application tags, repository paths, and live Vercel & Worker URLs. | `/tags` |
| **`/history [tag]`** | Queries execution run history from D1 SQL `agent_run_history` table. | `/history` or `/history my-app` |
| **`/redeploy [tag]`** | Triggers an instant, zero-agent redeployment of Vercel UI and Cloudflare Worker API. | `/redeploy my-app` |
| **`/test [tag]`** | Automated end-to-end health audit (Vercel UI, Worker API, `/health`, CORS). | `/test my-app` |
| **`/delete [tag]`** | Teardowns application across Target Repo, Vercel, Cloudflare Workers, and D1 SQL. | `/delete my-app` |
| **`/check [tag]`** | Reads Workers KV `agent_state` and returns live pipeline checklist & stage progress. | `/check` or `/check my-app` |
| **`/unlock [tag|all]`** | Clears Workers KV concurrency locks if a job was cancelled manually. | `/unlock my-app` or `/unlock all` |
| **`/help`** | Displays interactive cheat sheet & architecture reference card in Slack. | `/help` |

---

## 💡 Pro Tips for Writing Efficient Slack Prompts

### 1️⃣ Creating New Full-Stack Applications (`create:` Syntax)
To scaffold a brand new full-stack application from scratch, use the `create:` prefix:

```slack
/agent create: Build a movie discovery app titled "CinePulse" with search, genre filters, and bookmarking
```

- **App Slug Extraction**: OpenCode automatically extracts a clean slug (e.g. `app-cinepulse`) from your prompt or title in quotes.
- **Auto-Registration**: Registers `cinepulse` tag in Cloudflare D1 SQL database.
- **Auto-Repository Creation**: Creates target repo `YOUR_USERNAME/app-cinepulse` on GitHub or GitLab.
- **Edge Deployment**: Deploys frontend UI to `https://app-cinepulse.vercel.app` and backend Hono REST API to `https://app-cinepulse-api.subdomain.workers.dev`.

---

### 2️⃣ Updating Existing Applications (`[tag]` Syntax)
To send follow-up tasks to an existing application, prefix your prompt with `[tag]`:

```slack
/agent [cinepulse] Add a dark mode toggle to the navigation bar and save preference in localStorage
```

- OpenCode resolves `[cinepulse]` from Cloudflare D1 SQL, clones `YOUR_USERNAME/app-cinepulse`, executes your task, and updates the repository!

---

### 3️⃣ General Workspace / Scratch Tasks
To perform non-monorepo tasks, documentation updates, or code analysis, omit `create:` and `[tag]`:

```slack
/agent Write a comprehensive API documentation guide for the payment gateway module
```

- OpenCode targets your default repository (`YOUR_USERNAME/opencode-outputs`) registered under the `default` tag.

---

### 4️⃣ Pull Request / Merge Request Mode vs Direct Push Mode
By default, OpenCode pushes directly to `main` for fast iteration. To isolate changes on a feature branch and open a PR/MR:

```slack
/bind cinepulse YOUR_USERNAME/app-cinepulse mr
```

Now, future `/agent [cinepulse]` tasks will push to `agent/task-<timestamp>` branch, open a GitHub PR / GitLab MR, and post a **`🔀 Merge PR Now`** button directly into Slack!

---

## 🚀 Recommendations for Maximizing Agent Efficiency

1. **Be Specific in Requirements**: Detail desired features, libraries, or design aesthetics (e.g. *"Use TailwindCSS with glassmorphic dark theme and Lucide icons"*).
2. **Title Your App in Quotes**: Place app names in quotes (`create: Build a "Task Master" app`) to guarantee exact slug naming (`app-task-master`).
3. **Check Live Progress**: Run `/check` while an agent task is running to inspect real-time stage progress (`install_opencode`, `run_task`, `validate`, `commit`, `push`).
4. **Audit Health After Creation**: Run `/test [tag]` after app creation to verify Vercel UI load, backend Worker CORS preflight, and `/health` endpoint status.
5. **Use Multi-Runner Slots for Parallel Tasks**: Use `/agent-1` for frontend tasks while running `/agent-2` or `/agent-3` for separate app updates simultaneously!

---

## 🛡️ Operational Safety & Concurrency Guidelines

- **Per-Repository Locking**: The Worker Relay enforces strict concurrency locks per target tag (`lock:<tag>` in Workers KV). Two tasks targeting the same repository will queue safely without git conflicts.
- **Non-Interactive CI Mode**: OpenCode runs unattended inside CI. Prompts should give clear, unambiguous instructions rather than asking open-ended questions.
- **Secret Protection**: OpenCode CLI configuration denies `env`, `printenv`, `set`, and secret dumping commands to prevent token leaks in build logs.

---

## 📜 Project Origin

Created and designed by **Gopinath S**:

- **GitHub Profile**: [@gopi470](https://github.com/gopi470)
- **GitLab Profile**: [@gopi470](https://gitlab.com/gopi470)
