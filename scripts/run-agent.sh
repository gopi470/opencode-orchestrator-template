#!/bin/bash
# ==============================================================================
# OpenCode Agent Runner Script (Unattended CI Pipeline Execution)
# Runs OpenCode CLI in auto-mode with multi-model failover support.
# ==============================================================================

set -euo pipefail

if [ -z "${TASK:-}" ]; then
  echo "TASK is not set" >&2
  exit 1
fi

if [ -z "${TARGET_DIR:-}" ]; then
  echo "TARGET_DIR is not set" >&2
  exit 1
fi

if [ -z "${PUSH_MODE:-}" ]; then
  echo "PUSH_MODE is not set" >&2
  exit 1
fi

# --- State helpers ------------------------------------
_S_INSTALL_OC=""   # empty = pending | "🔄 running..." = active | "✅ Xm Ys" = done
_S_RUN_TASK=""
_RUN_TASK_STARTED_AT=""
_S_VALIDATE=""
_S_COMMIT=""
_S_PUSH=""

_stage_elapsed() {
  local s=$(( $(date +%s) - $1 ))
  if [ $s -ge 60 ]; then echo "$(( s/60 ))m $(( s%60 ))s"; else echo "${s}s"; fi
}

kv_update_stage() {
  [ -z "${CF_KV_TOKEN:-}" ] && return 0
  local stage_name="$1" stage_val="$2"
  case "$stage_name" in
    install_opencode) _S_INSTALL_OC="$stage_val" ;;
    run_task)         _S_RUN_TASK="$stage_val" ;;
    validate)         _S_VALIDATE="$stage_val" ;;
    commit)           _S_COMMIT="$stage_val" ;;
    push)             _S_PUSH="$stage_val" ;;
  esac

  local json_payload
  json_payload=$(jq -n \
    --arg platform "${PLATFORM:-ci}" \
    --arg tag "${TARGET_TAG:-default}" \
    --arg repo_path "${TARGET_REPO_PATH:-}" \
    --arg task "$TASK" \
    --arg requested_by "${REQUESTED_BY:-user}" \
    --arg pipeline_url "${PIPELINE_URL:-}" \
    --arg started_at "${JOB_STARTED_AT:-$(date -u +"%Y-%m-%dT%H:%M:%SZ")}" \
    --arg run_task_started_at "${_RUN_TASK_STARTED_AT:-}" \
    --arg s_install "${_S_INSTALL_OC:-null}" \
    --arg s_run_task "${_S_RUN_TASK:-null}" \
    --arg s_validate "${_S_VALIDATE:-null}" \
    --arg s_commit "${_S_COMMIT:-null}" \
    --arg s_push "${_S_PUSH:-null}" \
    '{
      platform: $platform,
      tag: $tag,
      repo_path: $repo_path,
      task: $task,
      requested_by: $requested_by,
      pipeline_url: $pipeline_url,
      started_at: $started_at,
      run_task_started_at: $run_task_started_at,
      stages: {
        deps: "✅ pre-baked",
        clone: "✅ cached",
        install_opencode: (if $s_install == "null" then null else $s_install end),
        run_task: (if $s_run_task == "null" then null else $s_run_task end),
        validate: (if $s_validate == "null" then null else $s_validate end),
        commit: (if $s_commit == "null" then null else $s_commit end),
        push: (if $s_push == "null" then null else $s_push end)
      }
    }')
  if [ -n "${WORKER_RELAY_URL:-}" ]; then
    local notify_payload
    notify_payload=$(jq -n \
      --arg target_tag "${TARGET_TAG:-default}" \
      --argjson state "$json_payload" \
      '{is_intermediate: true, target_tag: $target_tag, running_state: $state}')
    
    curl -sf -X POST "$WORKER_RELAY_URL" \
      -H "Content-Type: application/json" \
      -H "X-Worker-Relay-Token: ${WORKER_RELAY_SECRET:-}" \
      -d "$notify_payload" > /dev/null || true
  fi
}

export PATH="$HOME/.opencode/bin:$PATH"

T_STAGE=$(date +%s)
kv_update_stage "install_opencode" "🔄 running..."
if ! command -v opencode &> /dev/null; then
  echo "Installing OpenCode CLI..."
  curl -fsSL https://opencode.ai/install.sh | bash
  export PATH="$HOME/.opencode/bin:$PATH"
fi
kv_update_stage "install_opencode" "✅ $(_stage_elapsed $T_STAGE)"

cd "$TARGET_DIR"

GIT_USER_NAME="${TARGET_USER_NAME:-${GIT_USER_NAME_1:-${GITHUB_USER_NAME:-${GITLAB_USER_NAME:-OpenCode Agent}}}}"
GIT_USER_EMAIL="${TARGET_USER_EMAIL:-${GIT_USER_EMAIL_1:-${GITHUB_USER_EMAIL:-${GITLAB_USER_EMAIL:-agent@local}}}}"

if [ ! -d ".git" ]; then
  git init -b main
  git config user.name "$GIT_USER_NAME"
  git config user.email "$GIT_USER_EMAIL"
  git commit --allow-empty -m "Initial commit"
fi

git config user.name "$GIT_USER_NAME"
git config user.email "$GIT_USER_EMAIL"
export GIT_AUTHOR_NAME="$GIT_USER_NAME"
export GIT_AUTHOR_EMAIL="$GIT_USER_EMAIL"
export GIT_COMMITTER_NAME="$GIT_USER_NAME"
export GIT_COMMITTER_EMAIL="$GIT_USER_EMAIL"

git checkout -b "$BRANCH_NAME"

echo "== Writing restrictive-but-usable opencode.json =="
cat > opencode.json << 'EOF'
{
  "$schema": "https://opencode.ai/config.json",
  "permission": {
    "edit": "allow",
    "bash": {
      "*": "allow",
      "rm -rf *": "deny",
      "sudo *": "deny",
      "git push *": "allow"
    }
  }
}
EOF

T_STAGE=$(date +%s)
_RUN_TASK_STARTED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
kv_update_stage "run_task" "🔄 running..."

SCAFFOLD_INSTRUCTIONS=""
if [[ "${TASK}" =~ ^(\[[a-zA-Z0-9_-]+\][[:space:]]*)?[Cc][Rr][Ee][Aa][Tt][Ee]: ]]; then
  SCAFFOLD_INSTRUCTIONS="

MANDATORY FULL-STACK MONOREPO SCAFFOLDING INSTRUCTIONS:
1. You MUST scaffold a clean full-stack monorepo with separate /frontend and /backend directories.
2. /frontend directory: Scaffold a complete web UI using TypeScript (.tsx, .ts), TailwindCSS (postcss.config.js, tailwind.config.js), and React/Vite. Include src/config.ts with: export const API_BASE_URL = import.meta.env?.VITE_API_URL || 'http://localhost:8787';
3. /backend directory: Scaffold the backend service as a Cloudflare Worker API using Hono (hono framework) in src/index.ts so it deploys serverlessly to Cloudflare Workers. Include app.use('*', cors({ origin: '*' })), a GET /health endpoint returning { status: 'ok' }, and a GET / root endpoint returning JSON status: { app: 'app-name', status: 'online', database: 'D1 SQLite' }. STRICT SEPARATION RULE: Do NOT bundle, copy, or serve frontend static assets inside /backend (no env.ASSETS, no static HTML). Vercel serves the UI, while the Cloudflare Worker serves ONLY pure REST API JSON.
4. DATABASE ENGINE & EDGE CASE INSTRUCTIONS:
   - Analyze if the user's task requires data persistence (e.g. users, posts, comments, todos, e-commerce, feedback, bookmarks, notes).
   - IF DATABASE NEEDED: Use Cloudflare D1 SQLite database (env.DB) bound to the worker.
     a. Access D1 database using optional chaining c.env?.DB (never c.env.DB directly) so unconfigured local runs handle fallback safely.
     b. Prefix table names with {app_slug}__{table_name} replacing all hyphens with underscores (e.g. bookmark_manager__bookmarks). SQLite table names CANNOT contain hyphens!
     c. Execute table creation queries on worker startup/middleware (collapsed to a single line without raw newlines, e.g. CREATE TABLE IF NOT EXISTS...) so tables bootstrap automatically.
     d. Provide a local in-memory fallback array for local CI tests if c.env?.DB is absent.
     e. In wrangler.jsonc or wrangler.toml, configure the D1 database binding 'DB' with database_name 'opencode-db' and database_id EXACTLY set to the placeholder string 'YOUR_D1_DATABASE_ID_HERE'. The orchestrator will dynamically inject the real ID during deployment.
   - IF DATABASE NOT NEEDED: Keep backend lightweight with Hono.
5. Ensure both /frontend and /backend have complete package.json files (backend package.json MUST include "hono" in dependencies and "@cloudflare/workers-types", "typescript", "wrangler": "^4.0.0" in devDependencies), src/index.ts, and wrangler.jsonc or wrangler.toml ready for wrangler deployment.
6. LOCAL TEST CLEANUP RULE: When testing local background servers (e.g. wrangler dev), save the background PID (e.g. npx wrangler dev & PID=\$!) and terminate using kill \$PID or fuser -k 8787/tcp. Never use pkill -f 'wrangler dev' as it matches its own shell command line and causes subshell timeouts!
7. FAVICON MANDATORY RULE: Always create a clean, themed favicon asset in /frontend/public/favicon.svg (or favicon.ico) and link it in index.html as <link rel=\"icon\" type=\"image/svg+xml\" href=\"/favicon.svg\" /> so the app web UI never shows a missing icon or 404.
8. ASSET & IMAGE HANDLING RULE: If the application or task requires static image assets (e.g. hero graphics, illustrations, icons, avatars, mock items), you can download and save images directly into /frontend/public/ (or /frontend/public/images/). Vercel automatically deploys, caches, and serves all assets in /frontend/public/ across its global Edge CDN with optimal performance.
9. SUBAGENT EFFICIENCY RULE: You are permitted to spawn and delegate tasks to subagents if doing so speeds up task execution or improves implementation efficiency (e.g. concurrent frontend UI design and backend Hono API endpoint development).
"
fi

FULL_TASK="${TASK}${SCAFFOLD_INSTRUCTIONS}

You are running non-interactively in an unattended CI pipeline. There is no
human available to respond to questions or confirm plans. Do not propose a
plan and stop — execute the task directly: make the file/code changes now.

ADDITIONAL SYSTEM MANDATES:
- FAVICON MANDATORY RULE: Always create and link a valid favicon (e.g. public/favicon.svg) in index.html.
- ASSET & IMAGE HANDLING RULE: You can download and save images directly into frontend/public/ (or frontend/public/images/). Vercel automatically deploys, caches, and serves all assets in public/ on its Edge CDN in production.
- SUBAGENTS PERMISSION: You can spawn multiple subagents if necessary to make task execution faster and more efficient."

MODELS=("opencode/big-pickle" "opencode/hy3-free" "opencode/mimo-v2.5-free" "opencode/nemotron-3.5-lightning-free" "opencode/laguna-s-2.1-free")
RUN_SUCCESS=false

for model in "${MODELS[@]}"; do
  echo "== Running OpenCode Agent with model: ${model} =="
  
  set +e
  opencode run "$FULL_TASK" --model "$model" --auto 2>&1 | tee opencode-output.log
  EXIT_CODE=${PIPESTATUS[0]}
  set -e

  if [ $EXIT_CODE -eq 0 ]; then
    RUN_SUCCESS=true
    echo "✅ OpenCode run completed successfully using model: ${model}"
    break
  else
    if grep -q -iE "(rate limit|429|quota exceeded|service unavailable|provider error)" opencode-output.log 2>/dev/null; then
      echo "⚠️ Model ${model} hit rate limit / provider error. Switching to next fallback model..."
    else
      echo "⚠️ Model ${model} failed with exit code $EXIT_CODE. Wiping dirty state and trying next fallback model..."
      git clean -fdx
      git reset --hard HEAD
    fi
  fi
done

if [ "$RUN_SUCCESS" = false ]; then
  echo "❌ All OpenCode fallback models failed!" >&2
  exit 1
fi

kv_update_stage "run_task" "✅ $(_stage_elapsed $T_STAGE)"
rm -f opencode.json
