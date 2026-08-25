# 🛠️ OpenCode Agent Orchestrator — Master Setup Guide

This zero-assumption master guide walks you step-by-step through setting up your own self-hosted **OpenCode Agent Orchestrator** instance across 1 to 4 orchestrator runners.

> [!NOTE]
> - 📖 **Architecture Overview**: For the full architecture diagram and 4-slot breakdown, see **[README.md](README.md)**.
> - 📄 **Environment Schema**: For the complete environment variable configuration template, see **[.env.example](.env.example)**.

---

## ⚙️ Choose Your Setup Configuration

Before configuring environment variables, select the deployment architecture that fits your setup:

### 1️⃣ Single Cloudflare Account Setup *(Simplest & Quickest)*
- **Use Case**: Best for developers or single-account Cloudflare setups.
- **How It Works**: Everything (Worker Relay, D1 SQL `opencode-db`, Workers KV `agent_state`, and dynamically spawned Hono Worker APIs `app-*-api`) runs under **Account 1 (`CF_ACCOUNT_ID`)**.
- **Token Permissions**: Your Account 1 API Token (`CF_D1_TOKEN` / `CF_KV_TOKEN`) **MUST have `Workers Scripts:Edit`**, `D1:Edit`, and `Workers KV Storage:Edit` permissions.
- **Configuration**: Leave `SPAWN_CF_*` variables empty (system automatically uses Account 1).

### 2️⃣ Dual Cloudflare Accounts Setup *(Optional - For Clutter-Free Isolation)*
- **Use Case**: Best for users who need a clutter-free working environment by isolating central infrastructure (Account 1: Relay Worker, D1 SQL Database, Workers KV) from spawned application backend Workers (Account 2).
- **Single Central Database Architecture (By Default)**:
  - **Account 1**: Hosts the single central Cloudflare D1 SQL database (`opencode-db`), Workers KV (`agent_state`), and Worker Relay script.
  - **Account 2**: Dynamically hosts spawned full-stack Hono Worker REST API scripts (`app-*-api.workers.dev`). 
- **Optional D1 Persistence in Account 2**: If you want spawned apps to use a database, you must manually create a single shared D1 database in Account 2 (e.g. `opencode-apps-db`) and provide its ID as `SPAWN_CF_D1_ID`. The system will automatically deploy apps to this Account 2 database and handle cross-account REST API teardowns during `/delete`.
- **Token Permissions**:
  - `CF_D1_TOKEN` / `CF_KV_TOKEN`: `D1:Edit` & `Workers KV Storage:Edit` on **Account 1**.
  - `SPAWN_CF_API_TOKEN`: `Workers Scripts:Edit` on **Account 2**.
- **Configuration**: Set `SPAWN_CF_ACCOUNT_ID`, `SPAWN_CF_API_TOKEN`, and `SPAWN_CF_SUBDOMAIN`.

### 3️⃣ Orchestrator Runners *(1 to 4 Slots)*
- **Slot 1 (`SLOT1_*`)**: **Required** — Primary runner repository (handles `/agent` & `/agent-1`).
- **Slots 2–4 (`SLOT2_*`, `SLOT3_*`, `SLOT4_*`)**: **Optional** — Additional parallel runners across GitHub or GitLab.

### 4️⃣ Target Output Git Accounts *(Flexible App Codebase Destination)*
- **Flexible Destination**: Output repositories (`app-*`, `opencode-outputs`, etc.) do **not** need to reside in an orchestrator account. They can be created on **any Git account** (either an existing orchestrator account or a completely separate new account/org).
- **Commit Attribution**: Commits reflect `TARGET_USER_NAME` and `TARGET_USER_EMAIL` so the target repository owner receives full contribution graph credit.
- **Required Token**: Requires `TARGET_REPO_TOKEN` with write and repository creation permissions on the target Git account.

---

## 🔑 Master Token & Variable Catalog

Below is the complete reference catalog of all environment variables used in the OpenCode Orchestrator platform, formatted with **generic variable names** for maximum platform flexibility:

| Variable Name | Scope / Purpose | Description | Where to Add It |
| :--- | :--- | :--- | :--- |
| **`SLACK_SIGNING_SECRET`** | Slack App | Slack App ➔ Basic Information ➔ App Credentials | Cloudflare Worker Secret |
| **`SLACK_WEBHOOK_URL`** | Slack App | Slack App ➔ Incoming Webhooks URL | Cloudflare Worker Secret & CI Secrets |
| **`WORKER_RELAY_URL`** | Worker | The live `https://<your-worker-subdomain>.workers.dev/` URL of your deployed Slack Worker. **CRITICAL for Dual Account setups and intermediate stage updates!** | CI Secrets |
| **`WORKER_RELAY_SECRET`** | Worker | Security token to authenticate CI orchestrator webhooks hitting the `/notify` endpoint. **You must generate this yourself** (e.g., using a random password generator or `openssl rand -hex 32`). Must match in CI and Worker. | Cloudflare Worker Secret & CI Secrets |
| **`VERCEL_TOKEN`** | Vercel | Vercel Account Settings ➔ Tokens (Frontend Edge Deployment) | Cloudflare Worker Secret & CI Secrets |
| **`CF_ACCOUNT_ID`** | Cloudflare (Acc 1) | Account 1 ID (Relay Worker & D1 Database) | `wrangler.jsonc` & CI Secrets |
| **`CF_D1_ID`** | Cloudflare (Acc 1) | D1 SQL Database UUID (`opencode-db`) | `wrangler.jsonc` & CI Secrets |
| **`CF_D1_TOKEN`** | Cloudflare (Acc 1) | API Token with **D1:Edit** & **Workers KV Storage:Edit** permissions. *(CRITICAL: For single account setups with no Account 2, this token MUST also have **Workers Scripts:Edit** permission so it can deploy spawned Hono Workers!)* | CI Secrets |
| **`CF_KV_NAMESPACE_ID`**| Cloudflare (Acc 1) | Workers KV Namespace UUID (`agent_state`) | `wrangler.jsonc` & CI Secrets |
| **`CF_KV_TOKEN`** | Cloudflare (Acc 1) | API Token with **Workers KV Storage:Edit** permissions | CI Secrets |
| **`SPAWN_CF_ACCOUNT_ID`**| Cloudflare (Acc 2) | Account 2 ID *(Optional — if omitted, system falls back to Account 1)* | Cloudflare Worker Secret & CI Secrets |
| **`SPAWN_CF_API_TOKEN`** | Cloudflare (Acc 2) | Account 2 API Token with **Workers Scripts:Edit** AND **D1:Edit** permissions *(Optional)* | Cloudflare Worker Secret & CI Secrets |
| **`SPAWN_CF_D1_ID`** | Cloudflare (Acc 2) | Account 2 D1 SQL Database UUID for spawned apps *(Optional)* | Cloudflare Worker Secret & CI Secrets |
| **`SPAWN_CF_D1_TOKEN`** | Cloudflare (Acc 2) | Account 2 API Token with **D1:Edit** permission *(Optional, can use SPAWN_CF_API_TOKEN instead)* | CI Secrets (Optional) |
| **`SPAWN_CF_KV_TOKEN`** | Cloudflare (Acc 2) | Account 2 API Token with **Workers KV Storage:Edit** permission *(Optional)* | CI Secrets (Optional) |
| **`SPAWN_CF_SUBDOMAIN`** | Cloudflare (Acc 2) | Account 2 Workers Subdomain (e.g. `mycompany`) *(Optional)* | Cloudflare Worker Secret |
| **`TARGET_APP_PLATFORM`**| Target App Repo | Target output platform override | Cloudflare Worker Secret |
| **`TARGET_USER`** | Target App Repo | Target username/handle for repository creation | Cloudflare Worker Secret & CI Secrets |
| **`TARGET_USER_NAME`** | Target App Repo | Actual Full Name (e.g., "John Doe") for git commits. **Do NOT use a generic username here (some will confuse with username), this is for commit authorship and must be your actual Full Name.** | CI Secrets |
| **`TARGET_USER_EMAIL`**| Target App Repo | Verified email for git commits (for contribution credit) | CI Secrets |
| **`TARGET_REPO_TOKEN`**| Target App Repo | Generic PAT token used to clone, push, and open PRs/MRs on target repos | Cloudflare Worker Secret & CI Secrets |
| **`SLOTx_PLATFORM`** | Orchestrator Slot | Target platform for Slot x (where `x` can be 1, 2, 3, or 4: `'github'` or `'gitlab'`) | Cloudflare Worker Secret |
| **`SLOTx_REPO`** | Orchestrator Slot | Target repository path for Slot x (where `x` can be 1, 2, 3, or 4: `owner/repo-name` or GitLab Project ID) | Cloudflare Worker Secret |
| **`SLOTx_TOKEN`** | Orchestrator Slot | **Trigger Token required by Worker** to fire Slot x CI run (where `x` can be 1, 2, 3, or 4: GitHub PAT or GitLab Trigger Token / PAT) | Cloudflare Worker Secret |
| **`OPENCODE_API_KEY`** | OpenCode AI *(Optional)* | **Completely Optional**. API key from [opencode.ai](https://opencode.ai). If omitted, OpenCode AI operates seamlessly using local CLI engine fallback without breaking. | CI/CD Secrets *(Optional)* |

---

## 🛠️ Step-by-Step Deployment Instructions

### Step 1: Cloudflare Setup (Worker Relay, D1 Database & KV)

> [!IMPORTANT]
> 💡 **Single vs Dual Cloudflare Account Setup**:
> - **Single Account Setup**: If you do not provide a second Cloudflare account (`SPAWN_CF_*`), the system **automatically uses Account 1 (`CF_ACCOUNT_ID`)** to deploy spawned Hono Worker REST APIs!
> - **Permissions Warning**: For Single Account setups, your Account 1 API Token (`CF_D1_TOKEN` / `CF_KV_TOKEN`) **MUST have `Workers Scripts:Edit` permission** in addition to `D1:Edit` & `Workers KV Storage:Edit`.

1. Open terminal inside `cloudflare-worker/`:
   ```bash
   cd cloudflare-worker
   npm install
   ```

2. Create D1 SQL database & Workers KV namespace under Account 1:
   ```bash
   npx wrangler d1 create opencode-db
   npx wrangler kv namespace create agent_state
   ```

3. Copy the returned `database_id` and `kv_namespace_id` into `cloudflare-worker/wrangler.jsonc`.

4. Deploy Worker Relay to Account 1:
   ```bash
   npx wrangler deploy
   ```

5. Set production Worker Secrets:
   ```bash
   # Slack Secrets
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put SLACK_WEBHOOK_URL
   npx wrangler secret put WORKER_RELAY_SECRET

   # Vercel Deployment Secret
   npx wrangler secret put VERCEL_TOKEN

   # Generic Target App Platform Credentials
   npx wrangler secret put TARGET_APP_PLATFORM
   npx wrangler secret put TARGET_USER
   npx wrangler secret put TARGET_REPO_TOKEN

   # Slot 1 Orchestrator Configuration
   npx wrangler secret put SLOT1_PLATFORM
   npx wrangler secret put SLOT1_REPO
   npx wrangler secret put SLOT1_TOKEN
   ```

---

### Step 1B: Setting Up Second Cloudflare Account (Optional — Dual Account Setup)

If you choose **Option 2 (Dual Cloudflare Accounts Setup)** to host spawned backend Worker APIs on a separate Cloudflare account:

1. **Get Account 2 Account ID**: Log in to [dash.cloudflare.com](https://dash.cloudflare.com) under Account 2 ➔ Copy **Account ID** from the right sidebar (`SPAWN_CF_ACCOUNT_ID`).
2. **Create Account 2 API Token**: Go to **My Profile** ➔ **API Tokens** ➔ **Create Token** ➔ Select **Edit Cloudflare Workers** template (`Account - Workers Scripts: Edit` permission) AND explicitly add `Account - D1: Edit` permission ➔ Copy Token (`SPAWN_CF_API_TOKEN`).
3. **Create Shared D1 Database (If apps need DB)**: Run `npx wrangler d1 create opencode-apps-db` while authenticated as Account 2, and copy the `database_id` (`SPAWN_CF_D1_ID`).
4. **Get Account 2 Workers Subdomain**: Go to **Workers & Pages** in Account 2 ➔ Copy your Workers subdomain (e.g., `mycompany` from `mycompany.workers.dev`) (`SPAWN_CF_SUBDOMAIN`).
5. **Save Account 2 Secrets**:
   ```bash
   npx wrangler secret put SPAWN_CF_ACCOUNT_ID
   npx wrangler secret put SPAWN_CF_API_TOKEN
   npx wrangler secret put SPAWN_CF_D1_ID
   npx wrangler secret put SPAWN_CF_SUBDOMAIN
   ```
   *(Also add `SPAWN_CF_ACCOUNT_ID`, `SPAWN_CF_API_TOKEN`, `SPAWN_CF_D1_ID`, and `SPAWN_CF_SUBDOMAIN` to your CI/CD secrets).*

---

### Step 1C: Vercel Account & Token Setup (Frontend Edge Deployment)

To allow OpenCode to automatically scaffold and deploy frontend UIs (like React/Vite) to Vercel, you need to connect your Vercel account to your target Git platform and generate an API token.

1. **Bind Git Provider to Vercel**: 
   - Log in to your [Vercel account](https://vercel.com).
   - Go to **Settings** ➔ **Login Connections** (or **Git Connections** in the account settings).
   - Connect the specific GitHub or GitLab account that you will be using as your Target App Repository (the account defined by `TARGET_USER`). Ensure Vercel has permissions to access repositories created by this account.
2. **Generate Vercel API Token**:
   - Go to **Account Settings** ➔ **Tokens** (or navigate to `https://vercel.com/account/tokens`).
   - Click **Create** to generate a new token.
   - Name the token (e.g., `OpenCode Agent Deployer`), set the scope to your personal account or team, and set no expiration (or a suitable expiration).
   - Copy the generated token. This will be your `VERCEL_TOKEN` in the next steps.

---

### Step 2: CI/CD Pipeline Secrets Setup

In your Orchestrator repository Settings ➔ **Secrets**:

Add the following environment secrets:
1. `SLACK_WEBHOOK_URL`
2. `WORKER_RELAY_URL` (The `https://...workers.dev/` URL of your deployed Slack Worker)
3. `WORKER_RELAY_SECRET` (The custom password/token you generated to secure your webhook payload)
4. `VERCEL_TOKEN`
5. `CF_ACCOUNT_ID`
6. `CF_D1_ID`
7. `CF_D1_TOKEN`
8. `CF_KV_NAMESPACE_ID`
9. `CF_KV_TOKEN`
10. `SPAWN_CF_ACCOUNT_ID` *(Optional)*
11. `SPAWN_CF_API_TOKEN` *(Optional)*
12. `SPAWN_CF_D1_ID` *(Optional)*
13. `SPAWN_CF_SUBDOMAIN` *(Optional)*
14. `TARGET_REPO_TOKEN`
15. `TARGET_USER_NAME`
16. `TARGET_USER_EMAIL`
17. `OPENCODE_API_KEY` *(Optional)*

---

### Step 3: Slack App & Slash Commands Setup

1. Go to [api.slack.com/apps](https://api.slack.com/apps) ➔ Select your App.
2. Go to **Slash Commands** ➔ Set **Request URL** for ALL commands to your deployed Worker URL:
   `https://<your-worker-subdomain>.workers.dev/`
3. Register `/agent`, `/agent-1`, `/agent-2`, `/agent-3`, `/agent-4`, `/bind`, `/tags`, `/history`, `/redeploy`, `/test`, `/delete`, `/check`, `/unlock`, `/help`.
4. Go to **Interactivity & Shortcuts**, toggle **ON**, set **Request URL** to `https://<your-worker-subdomain>.workers.dev/` and click **Save Changes**.
5. **Turn on Webhooks (Critical to overcome the 30-minute Slack timeout flaw):**
   - Go to **Incoming Webhooks** in the sidebar.
   - Toggle **Activate Incoming Webhooks** to **ON**.
   - Click **Add New Webhook to Workspace** and select the channel where you want the orchestrator to post completion results if tasks take longer than 30 minutes.
   - Copy the generated Webhook URL. This is your `SLACK_WEBHOOK_URL` secret.

---

### Step 4: Initializing Default Target Repositories & D1 SQL Tags

1. **Create the 2 Default Repositories**: On your target GitHub or GitLab account, create two new repositories:
   - **`opencode-outputs`** (for general non-monorepo outputs & scratch files)
   - **`opencode-logs`** (for execution trajectory logs)

2. **Bind the Repositories**: Once your Cloudflare Worker Relay and Slack App are set up, run these two commands in Slack:

```text
/bind default YOUR_TARGET_USERNAME/opencode-outputs push
/bind logs YOUR_TARGET_USERNAME/opencode-logs push
```
- **`default` tag**: Binds any general task (`/agent <task>`) to `YOUR_TARGET_USERNAME/opencode-outputs`.
- **`logs` tag**: Binds log archive tasks to `YOUR_TARGET_USERNAME/opencode-logs`.

---

### Step 5: Run Your First Task!

In Slack, run:
```text
/agent create: Build a todo app in React, TypeScript, TailwindCSS, and Hono Worker with D1 persistence
```

1. Slack sends request to Cloudflare Worker Relay.
2. Relay validates request signature, reserves tag lock in KV, auto-inserts record into D1 SQL `target_tags`, and dispatches to CI pipeline.
3. CI runner executes OpenCode AI agent.
4. Agent builds app, deploys frontend to Vercel and backend to Cloudflare Account 2, pushes code to target repository, and opens PR/MR!

---

## 📜 Project Origin

Created and designed by **Gopinath S**:

- **GitHub Profile**: [@gopi470](https://github.com/gopi470)
- **GitLab Profile**: [@gopi470](https://gitlab.com/gopi470)

