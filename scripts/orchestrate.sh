#!/bin/bash
# ==============================================================================
# OpenCode Post-Agent Orchestrator Script
# Handles testing, builds, commits, git pushes, Cloudflare Worker API deployments,
# Vercel Frontend deployments, and D1 SQL state updates.
# ==============================================================================

set -euo pipefail

log() {
  echo "[orchestrate] $(date +'%H:%M:%S') $1"
}

FAILURES=()

record_failure() {
  FAILURES+=("$1")
  log "ERROR: $1"
}

# --- Helper functions ------------------------------------
_stage_elapsed() {
  local s=$(( $(date +%s) - $1 ))
  if [ $s -ge 60 ]; then echo "$(( s/60 ))m $(( s%60 ))s"; else echo "${s}s"; fi
}

kv_update_stage() {
  local stage_name="$1" stage_val="$2"

  case "$stage_name" in
    validate) _S_VALIDATE="$stage_val" ;;
    commit)   _S_COMMIT="$stage_val" ;;
    push)     _S_PUSH="$stage_val" ;;
  esac

  local json_payload
  json_payload=$(cat <<EOF
{
  "platform": "${PLATFORM:-ci}",
  "tag": "${TARGET_TAG:-default}",
  "repo_path": "${TARGET_REPO_PATH:-}",
  "task": $(echo "$TASK" | jq -R .),
  "requested_by": "${REQUESTED_BY:-user}",
  "pipeline_url": "${PIPELINE_URL:-}",
  "started_at": "${JOB_STARTED_AT:-$(date -u +"%Y-%m-%dT%H:%M:%SZ")}",
  "run_task_started_at": "${_RUN_TASK_STARTED_AT:-}",
  "stages": {
    "deps": "✅ pre-baked",
    "clone": "✅ cached",
    "install_opencode": "✅ done",
    "run_task": "✅ done",
    "validate": ${_S_VALIDATE:+\"$_S_VALIDATE\"},
    "commit": ${_S_COMMIT:+\"$_S_COMMIT\"},
    "push": ${_S_PUSH:+\"$_S_PUSH\"}
  }
}
EOF
)
  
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



post_to_slack_worker() {
  local payload="$1"
  local worker_url="${WORKER_RELAY_URL:-}"

  if [ -n "$worker_url" ]; then
    log "Forwarding task completion notification to Worker Relay -> $worker_url"
    curl -sf -X POST "$worker_url" \
      -H "Content-Type: application/json" \
      -H "X-Worker-Relay-Token: ${WORKER_RELAY_SECRET:-}" \
      -d "$payload" > /dev/null || true
  fi
}

post_to_slack() {
  local payload="$1"
  post_to_slack_worker "$payload"

  if [ -n "${SLACK_RESPONSE_URL:-}" ]; then
    log "Posting results back to Slack via response_url..."
    if ! curl -sf -X POST "${SLACK_RESPONSE_URL}" \
      -H "Content-Type: application/json" \
      -d "$payload" > /dev/null; then
      log "WARNING: response_url POST failed or expired."
    fi
  elif [ -n "${SLACK_WEBHOOK_URL:-}" ]; then
    log "Posting results back to Slack via webhook..."
    curl -sf -X POST "${SLACK_WEBHOOK_URL}" \
      -H "Content-Type: application/json" \
      -d "$payload" > /dev/null || true
  fi
}

log "Starting orchestration phase..."

cd "$TARGET_DIR"

T_VALIDATE=$(date +%s)
kv_update_stage "validate" "🔄 running..."
VALIDATION_STATUS="SKIPPED"
if [ -f "package.json" ]; then
  if grep -q '"test":' package.json; then
    log "Installing dependencies before test..."
    npm install --silent || true
    log "Running npm test..."
    if npm test; then
      VALIDATION_STATUS="PASSED"
    else
      VALIDATION_STATUS="FAILED"
      record_failure "npm test failed"
    fi
  fi
fi

# Auto-deploy backend Cloudflare Worker if /backend directory exists
if [ -d "backend" ]; then
  log "Deploying Hono backend service to Cloudflare Workers..."
  (
    cd backend
    export CLOUDFLARE_ACCOUNT_ID="${SPAWN_CF_ACCOUNT_ID:-${CF_ACCOUNT_ID:-}}"
    export CLOUDFLARE_API_TOKEN="${SPAWN_CF_API_TOKEN:-${CF_D1_TOKEN:-}}"
    export TARGET_CF_D1_ID="${SPAWN_CF_D1_ID:-${CF_D1_ID:-}}"
    
    if [ -n "$TARGET_CF_D1_ID" ]; then
      if [ -f "wrangler.toml" ]; then
        sed -i "s/YOUR_D1_DATABASE_ID_HERE/$TARGET_CF_D1_ID/g" wrangler.toml
      elif [ -f "wrangler.json" ]; then
        sed -i "s/YOUR_D1_DATABASE_ID_HERE/$TARGET_CF_D1_ID/g" wrangler.json
      elif [ -f "wrangler.jsonc" ]; then
        sed -i "s/YOUR_D1_DATABASE_ID_HERE/$TARGET_CF_D1_ID/g" wrangler.jsonc
      fi
    fi

    if [ -f "package.json" ]; then
      npm install --silent || true
    fi
    npx wrangler deploy
  ) || {
    VALIDATION_STATUS="FAILED"
    record_failure "Cloudflare worker deploy failed"
  }
fi
kv_update_stage "validate" "✅ $(_stage_elapsed $T_VALIDATE)"

T_COMMIT=$(date +%s)
kv_update_stage "commit" "🔄 running..."
git add -A

CHANGES_EXIST=false
if ! git diff --cached --quiet; then
  CHANGES_EXIST=true
fi

if [ "$CHANGES_EXIST" = true ]; then
  COMMIT_MSG="feat(opencode): ${TASK:0:72}

Requested-by: ${REQUESTED_BY}
Branch: ${BRANCH_NAME}"

  git commit -m "$COMMIT_MSG"
  log "Committed changes."
else
  log "No file changes detected."
fi
kv_update_stage "commit" "✅ $(_stage_elapsed $T_COMMIT)"

T_PUSH=$(date +%s)
kv_update_stage "push" "🔄 running..."

PUSH_SUCCESS=false
MR_CREATED=false
MR_URL=""

# Select correct PAT/Token (generic TARGET_REPO_TOKEN with platform fallbacks)
PAT_TO_USE="${TARGET_REPO_TOKEN:-${GITHUB_PAT:-${GITHUB_TOKEN:-}}}"
if [ "${PLATFORM:-}" = "github-2" ]; then
  PAT_TO_USE="${TARGET_REPO_TOKEN:-${GITHUB_PAT_2:-${PAT_TO_USE}}}"
fi
GL_TOKEN_TO_USE="${TARGET_REPO_TOKEN:-${GITLAB_TOKEN:-}}"

IS_GITLAB_TARGET=false
if [[ "${TARGET_REPO_PATH:-}" =~ gitlab\.com ]] || [ "${PLATFORM:-}" = "gitlab" ]; then
  IS_GITLAB_TARGET=true
fi

DEFAULT_BRANCH="${TARGET_DEFAULT_BRANCH:-$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@^refs/remotes/origin/@@' || echo "main")}"

if ! git remote get-url origin >/dev/null 2>&1; then
  log "Setting up origin remote..."
  if [ -n "$TARGET_REPO_PATH" ]; then
    if [ "$IS_GITLAB_TARGET" = true ]; then
      CLEAN_PATH=$(echo "$TARGET_REPO_PATH" | sed -E 's|https?://gitlab\.com/||; s|\.git$||')
      REMOTE_URL="https://oauth2:${GL_TOKEN_TO_USE}@gitlab.com/${CLEAN_PATH}.git"
    else
      CLEAN_PATH=$(echo "$TARGET_REPO_PATH" | sed -E 's|https?://github\.com/||; s|\.git$||')
      REMOTE_URL="https://x-access-token:${PAT_TO_USE}@github.com/${CLEAN_PATH}.git"
      REPO_NAME=$(echo "$CLEAN_PATH" | awk -F/ '{print $2}')
      log "Attempting to auto-create GitHub repository $REPO_NAME..."
      curl -sf -X POST -H "Authorization: Bearer ${PAT_TO_USE}" -H "Content-Type: application/json" https://api.github.com/user/repos -d "{\"name\":\"$REPO_NAME\", \"private\":true}" > /dev/null || true
    fi
    git remote add origin "$REMOTE_URL"
  fi
fi

if [ "$CHANGES_EXIST" = true ]; then
  if [ "$PUSH_MODE" = "mr" ]; then
    log "Pushing branch $BRANCH_NAME to origin..."
    if git push origin "$BRANCH_NAME"; then
      PUSH_SUCCESS=true
      if [ "$IS_GITLAB_TARGET" = true ] && [ -n "${GL_TOKEN_TO_USE:-}" ]; then
        log "Opening GitLab Merge Request..."
        MR_TITLE="opencode: ${TASK:0:72}"
        MR_BODY="Task requested by @${REQUESTED_BY:-user}:\n\n${TASK}"
        CLEAN_TARGET_PATH=$(echo "${TARGET_REPO_PATH:-${GITLAB_PROJECT_ID:-}}" | sed -E 's|https?://gitlab\.com/||; s|\.git$||')
        ENCODED_PATH=$(echo -n "${CLEAN_TARGET_PATH}" | jq -sRr @uri)
        
        MR_JSON=$(jq -n \
          --arg sb "$BRANCH_NAME" \
          --arg tb "$DEFAULT_BRANCH" \
          --arg title "$MR_TITLE" \
          --arg desc "$MR_BODY" \
          '{source_branch: $sb, target_branch: $tb, title: $title, description: $desc, remove_source_branch: true}')

        MR_RESP=$(curl -sf -X POST \
          "https://gitlab.com/api/v4/projects/${ENCODED_PATH}/merge_requests" \
          -H "PRIVATE-TOKEN: ${GL_TOKEN_TO_USE}" \
          -H "Content-Type: application/json" \
          -d "$MR_JSON")
        MR_URL=$(echo "$MR_RESP" | jq -r '.web_url // empty')
        MR_IID=$(echo "$MR_RESP" | jq -r '.iid // empty')
        [ -n "$MR_URL" ] && MR_CREATED=true
      elif [ "${PLATFORM:-}" =~ ^github ] || [ -n "${PAT_TO_USE:-}" ]; then
        log "Opening GitHub Pull Request..."
        PR_TITLE="opencode: ${TASK:0:72}"
        PR_BODY="Task requested by @${REQUESTED_BY:-user}:\n\n${TASK}"
        
        PR_JSON=$(jq -n \
          --arg title "$PR_TITLE" \
          --arg head "$BRANCH_NAME" \
          --arg base "$DEFAULT_BRANCH" \
          --arg body "$PR_BODY" \
          '{title: $title, head: $head, base: $base, body: $body}')

        PR_RESP=$(curl -sf -X POST \
          "https://api.github.com/repos/${TARGET_REPO_PATH:-${GITHUB_REPOSITORY}}/pulls" \
          -H "Authorization: Bearer ${PAT_TO_USE}" \
          -H "Content-Type: application/json" \
          -d "$PR_JSON")
        MR_URL=$(echo "$PR_RESP" | jq -r '.html_url // empty')
        MR_IID=$(echo "$PR_RESP" | jq -r '.number // empty')
        [ -n "$MR_URL" ] && MR_CREATED=true
      fi
    else
      record_failure "git push failed"
    fi
  else
    log "Direct push mode active. Pushing directly to ${DEFAULT_BRANCH}..."
    if git push origin "$BRANCH_NAME:$DEFAULT_BRANCH"; then
      PUSH_SUCCESS=true
    else
      record_failure "git push to ${DEFAULT_BRANCH} failed"
    fi
  fi
fi
kv_update_stage "push" "✅ $(_stage_elapsed $T_PUSH)"

if [ "$PUSH_SUCCESS" = true ] && [ -n "${VERCEL_TOKEN:-}" ] && [ -n "${TARGET_REPO_PATH:-}" ]; then
  log "Triggering Vercel deployment & project auto-creation..."
  PROJECT_SLUG=$(echo "$TARGET_REPO_PATH" | awk -F/ '{print $2}')
  GIT_TYPE="github"
  if [ "$IS_GITLAB_TARGET" = true ]; then
    GIT_TYPE="gitlab"
  fi
  if [ -d "frontend" ]; then
    log "Detected frontend directory, configuring Vercel rootDirectory..."
    VERCEL_JSON=$(jq -n \
      --arg name "$PROJECT_SLUG" \
      --arg type "$GIT_TYPE" \
      --arg repo "$TARGET_REPO_PATH" \
      --arg ref "$DEFAULT_BRANCH" \
      '{name: $name, projectSettings: {rootDirectory: "frontend"}, gitSource: {type: $type, repo: $repo, ref: $ref}}')
  else
    VERCEL_JSON=$(jq -n \
      --arg name "$PROJECT_SLUG" \
      --arg type "$GIT_TYPE" \
      --arg repo "$TARGET_REPO_PATH" \
      --arg ref "$DEFAULT_BRANCH" \
      '{name: $name, gitSource: {type: $type, repo: $repo, ref: $ref}}')
  fi
    
  curl -sf -X POST \
    "https://api.vercel.com/v13/deployments" \
    -H "Authorization: Bearer ${VERCEL_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$VERCEL_JSON" > /dev/null || true
fi

JOB_END=$(date +%s)
JOB_START_VAL="${JOB_START_TIME:-$JOB_END}"
JOB_DURATION_SECS=$(( JOB_END - JOB_START_VAL ))
if [ $JOB_DURATION_SECS -ge 60 ]; then
  DURATION_STR="$(( JOB_DURATION_SECS / 60 ))m $(( JOB_DURATION_SECS % 60 ))s"
else
  DURATION_STR="${JOB_DURATION_SECS}s"
fi

if [ ${#FAILURES[@]} -eq 0 ]; then
  if [ "$CHANGES_EXIST" = true ]; then
    if [ "$MR_CREATED" = true ]; then
      OUTCOME="Opened MR (!${MR_IID})"
    else
      OUTCOME="Pushed to ${DEFAULT_BRANCH}"
    fi
  else
    OUTCOME="No changes needed"
  fi
else
  OUTCOME="Failed: ${FAILURES[*]}"
fi

NOTIFY_PAYLOAD=$(jq -n \
  --arg task "$TASK" \
  --arg requested_by "${REQUESTED_BY:-user}" \
  --arg target_tag "${TARGET_TAG}" \
  --arg target_repo_path "${TARGET_REPO_PATH:-}" \
  --arg platform "${PLATFORM:-ci}" \
  --arg outcome "${OUTCOME}" \
  --arg validation "${VALIDATION_STATUS}" \
  --arg duration "${DURATION_STR}" \
  --arg slack_response_url "${SLACK_RESPONSE_URL:-}" \
  --arg pipeline_url "${PIPELINE_URL:-}" \
  '{task: $task, requested_by: $requested_by, target_tag: $target_tag, target_repo_path: $target_repo_path, platform: $platform, outcome: $outcome, validation: $validation, duration: $duration, slack_response_url: $slack_response_url, pipeline_url: $pipeline_url}')

post_to_slack_worker "$NOTIFY_PAYLOAD"

log "Orchestration phase complete. Outcome: ${OUTCOME}"
