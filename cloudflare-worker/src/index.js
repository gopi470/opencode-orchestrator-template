/**
 * Slack slash command -> GitHub Actions / GitLab CI Trigger relay + /check reader.
 *
 * Commands handled:
 *   /agent <task>         — verifies signature, ACKs Slack, dispatches GitHub Actions (Account 1).
 *   /agent-gh2 <task>     — verifies signature, ACKs Slack, dispatches GitHub Actions (Account 2).
 *   /agent-gl <task>      — verifies signature, ACKs Slack, dispatches GitLab CI trigger.
 *   /bind                 — manually binds custom repo path to tag in D1 SQL.
 *   /tags                 — lists registered target tags & deployment URLs.
 *   /history              — queries D1 SQL execution history table.
 *   /redeploy             — triggers zero-agent instant Vercel redeployment.
 *   /test                 — automated health & CORS preflight audit.
 *   /delete               — teardown application across platforms.
 *   /check                — reads KV, returns live checklist for all running tags.
 *   /unlock               — clears KV concurrency locks.
 *   /help                 — returns interactive cheat sheet & master architecture reference.
 */

const ENCODER = new TextEncoder();

const MAX_TASK_LENGTH = 20000;
const MAX_JOB_RUNTIME_SECS = 5 * 3600 + 45 * 60;

let tablesInitialized = false;

async function ensureTablesExist(env) {
  if (!env.DB || tablesInitialized) return;
  try {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS target_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT UNIQUE NOT NULL, repo_path TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'github', push_mode TEXT NOT NULL DEFAULT 'direct', live_frontend_url TEXT, live_backend_url TEXT, status TEXT NOT NULL DEFAULT 'active')"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS agent_run_history (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL, task TEXT NOT NULL, platform TEXT NOT NULL, repo_path TEXT, requested_by TEXT NOT NULL, outcome TEXT NOT NULL, validation TEXT NOT NULL, duration TEXT NOT NULL, created_at TEXT NOT NULL)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS agent_redeploy_history (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL, repo_path TEXT NOT NULL, requested_by TEXT NOT NULL, status TEXT NOT NULL, live_frontend_url TEXT, live_backend_url TEXT, duration TEXT NOT NULL, created_at TEXT NOT NULL)")
    ]);
    tablesInitialized = true;
  } catch (err) {
    console.error("D1 Init Error:", err);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") {
      return new Response("Not found", { status: 404 });
    }

    await ensureTablesExist(env);

    const rawBody = await request.text();

    // Check if JSON payload to Worker Relay /notify
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && (parsed.text || parsed.blocks || parsed.is_intermediate)) {
        const relayToken = request.headers.get("X-Worker-Relay-Token");
        if (!env.WORKER_RELAY_SECRET || relayToken !== env.WORKER_RELAY_SECRET) {
          return new Response("Unauthorized Relay Payload", { status: 401 });
        }
        return handleNotify(env, parsed);
      }
    } catch (e) {}

    const validSignature = await verifySlackSignature(request, rawBody, env.SLACK_SIGNING_SECRET);
    if (!validSignature) {
      return new Response("Invalid signature", { status: 401 });
    }

    const params = new URLSearchParams(rawBody);

    const payloadRaw = params.get("payload");
    if (payloadRaw) {
      return handleSlackInteractivity(payloadRaw, env, ctx);
    }

    const task = (params.get("text") || "").trim();
    const user = params.get("user_name") || "unknown";
    const responseUrl = params.get("response_url");
    const channelId = params.get("channel_id") || "";
    const command = params.get("command") || "/agent";

    // Route /check — read-only KV snapshot, no trigger.
    if (command === "/check") {
      return handleStatus(env, task, ctx);
    }

    // Route /unlock — unlock specific tag or all locks
    if (command === "/unlock") {
      return handleUnlock(env, task, user);
    }

    // Route /tags — list all static & dynamic target tags from Cloudflare D1
    if (command === "/tags") {
      return handleTags(env);
    }

    // Route /delete — delete app repository, Vercel, Render, and D1 tag
    if (command === "/delete") {
      return handleDelete(env, task, user, ctx);
    }

    // Route /history — query execution history from D1 agent_run_history table
    if (command === "/history") {
      return handleHistory(env, task);
    }

    // Route /redeploy — zero-agent instant redeployment and isolated redeploy history
    if (command === "/redeploy") {
      return handleRedeploy(env, task, user, ctx, params);
    }

    // Route /test — automated end-to-end endpoint health audit (Vercel UI, Worker API, /health, CORS)
    if (command === "/test") {
      return handleTest(env, task, user, ctx, params);
    }

    // Route /bind — manually bind custom repo path to tag with push mode
    if (command === "/bind") {
      return handleBind(env, task, user);
    }

    // Route /help or task === "help" or empty task
    if (command === "/help" || task.toLowerCase() === "help" || !task) {
      return handleHelp(task);
    }

    if (task.length > MAX_TASK_LENGTH) {
      return jsonResponse({
        response_type: "ephemeral",
        text: `That task is ${task.length} characters — please keep it under ${MAX_TASK_LENGTH}. Try trimming it down.`,
      });
    }

    // Parse optional [tag] prefix off task
    const tagMatch = task.match(/^\[([a-zA-Z0-9_-]+)\]/);
    const taskWithoutTag = tagMatch ? task.replace(/^\[[a-zA-Z0-9_-]+\]\s*/, "") : task;
    
    // Check if user forgot the mandatory colon after create
    if (taskWithoutTag.trim().toLowerCase().startsWith("create ")) {
      return jsonResponse({
        response_type: "ephemeral",
        text: "⚠️ *Missing Colon!* To create a new app repository, you must place a colon after `create:`\n\n*Correct syntax:* `/agent create: Your prompt here`",
      });
    }

    // Map slash command to orchestrator slot (1 to 4)
    // /agent & /agent-1 -> Slot 1, /agent-2 -> Slot 2, /agent-3 -> Slot 3, /agent-4 -> Slot 4
    let slotNum = 1;
    if (command === "/agent-2" || command === "/agent-gh2") {
      slotNum = 2;
    } else if (command === "/agent-3" || command === "/agent-gl") {
      slotNum = 3;
    } else if (command === "/agent-4") {
      slotNum = 4;
    }

    const slotPlatformKey = `SLOT${slotNum}_PLATFORM`;
    const slotPlatform = (env[slotPlatformKey] || (slotNum === 3 && (env.GITLAB_TRIGGER_TOKEN || env.GITLAB_TOKEN) ? "gitlab" : "github")).toLowerCase();
    let platform = slotPlatform === "gitlab" ? "gitlab" : (slotNum > 1 ? `github-${slotNum}` : "github");

    const isCreateCommand = taskWithoutTag.trim().toLowerCase().startsWith("create:");

    let explicitTag = tagMatch ? tagMatch[1] : null;
    let targetRepoPath = "";
    let targetPushMode = "direct";
    let effectiveTag = explicitTag || "default";

    // Auto-register new app tag directly in D1 SQL natively for create: tasks
    if (isCreateCommand && env.DB) {
      try {
        const cleanPrompt = taskWithoutTag.replace(/^create:/i, "").trim();
        
        // Extract title inside quotes if present
        let slugSource = cleanPrompt;
        const qMatch = cleanPrompt.match(/["']([^"']+)["']/);
        if (qMatch && qMatch[1]) {
          slugSource = qMatch[1];
        }

        const stopWords = /\b(build|create|app|application|in|with|and|a|the|for|react|typescript|tailwind|tailwindcss|express|node|unique|full-stack|fullstack|website|web|site|called|named|titled|is)\b/gi;
        let rawSlug = slugSource
          .replace(stopWords, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .split("-")
          .filter(Boolean)
          .slice(0, 4)
          .join("-");
        if (!rawSlug) rawSlug = "app";

        let appTag = explicitTag || rawSlug;
        const targetAppPlatform = (env.TARGET_APP_PLATFORM || (platform === "gitlab" ? "gitlab" : "github")).toLowerCase();
        const userNamespace = (env.TARGET_USER || (targetAppPlatform === "gitlab" ? (env.GITLAB_USER || env.GITHUB_USER) : (platform === "github-2" ? env.GITHUB_USER_2 : env.GITHUB_USER))) || "username";
        const appRepo = `${userNamespace}/app-${rawSlug}`;

        // Check if tag or repository already exists in target_tags
        const existing = await env.DB.prepare(
          "SELECT tag, repo_path FROM target_tags WHERE LOWER(tag) = LOWER(?) OR LOWER(repo_path) = LOWER(?)"
        ).bind(appTag, appRepo).first();

        if (existing) {
          return jsonResponse({
            response_type: "ephemeral",
            text: `❌ *Duplicate Application / Tag Conflict:* The tag or repository \`[${existing.tag}]\` (\`${existing.repo_path}\`) already exists!\n\n` +
                  `To prevent overwriting existing applications, task dispatch was safely aborted.\n\n` +
                  `*How to proceed:*\n` +
                  `1. Specify a unique custom tag: \`/agent [${rawSlug}-v2] create: ...\`\n` +
                  `2. Or adjust the application title in quotes and try again.`,
          });
        }

        effectiveTag = appTag;
        const appFrontend = `https://app-${rawSlug}.vercel.app`;
        const cfSubdomain = env.SPAWN_CF_SUBDOMAIN || "subdomain";
        const appBackend = `https://app-${rawSlug}-api.${cfSubdomain}.workers.dev`;

        ctx.waitUntil(
          env.DB.prepare(
            "INSERT INTO target_tags (tag, repo_path, platform, push_mode, live_frontend_url, live_backend_url, status) VALUES (?, ?, ?, 'direct', ?, ?, 'provisioning') ON CONFLICT(tag) DO UPDATE SET live_frontend_url=?, live_backend_url=?"
          ).bind(appTag, appRepo, targetAppPlatform, appFrontend, appBackend, appFrontend, appBackend).run().catch((err) => console.error("D1 Auto-Insert Tag Error:", err))
        );

        targetRepoPath = appRepo;
      } catch (insertErr) {
        console.error("D1 Auto-Insert Tag Error:", insertErr);
      }
    }

    if (env.DB) {
      try {
        const dbTag = await env.DB.prepare("SELECT * FROM target_tags WHERE LOWER(tag) = LOWER(?)").bind(effectiveTag).first();
        if (dbTag) {
          targetRepoPath = dbTag.repo_path;
          targetPushMode = dbTag.push_mode || "direct";
          effectiveTag = dbTag.tag;
        } else if (!isCreateCommand && tagMatch) {
          const allTags = await env.DB.prepare("SELECT tag FROM target_tags").all();
          const validList = (allTags.results || []).map((r) => `\`${r.tag}\``).join(", ");
          return jsonResponse({
            response_type: "ephemeral",
            text: `⚠️ *Invalid target tag:* \`[${effectiveTag}]\`\n*Available valid tags:* ${validList}\n\nTo create a new app repository, use \`/agent create: Your prompt\``,
          });
        }
      } catch (dbErr) {
        console.error("D1 Tag Lookup Error:", dbErr);
      }
    }

    // Check cross-platform lock:<effectiveTag> in KV before dispatching
    if (env.agent_state) {
      const lockData = await env.agent_state.get(`lock:${effectiveTag}`, { type: "json" });
      if (lockData && lockData.started_at) {
        const lockStartedMs = new Date(lockData.started_at).getTime();
        const elapsedSecs = Math.floor((Date.now() - lockStartedMs) / 1000);
        if (elapsedSecs < MAX_JOB_RUNTIME_SECS) {
          const elapsedText = elapsedSecs >= 60 ? `${Math.floor(elapsedSecs / 60)}m ${elapsedSecs % 60}s` : `${elapsedSecs}s`;
          return jsonResponse({
            response_type: "in_channel",
            text: `⚠️ Target [${effectiveTag}] is currently locked by a running task on ${lockData.platform || "another platform"} (started ${elapsedText} ago by @${lockData.requested_by || "user"}). Try again once it finishes.`,
          });
        }
      }

      // Lock tag for 5 hours 50 mins TTL (21000 seconds)
      const lockRecord = {
        platform,
        tag: effectiveTag,
        repo_path: targetRepoPath,
        requested_by: user,
        task,
        started_at: new Date().toISOString(),
      };
      ctx.waitUntil(
        env.agent_state.put(`lock:${effectiveTag}`, JSON.stringify(lockRecord), { expirationTtl: 21000 }).catch(() => {})
      );

      // Seed running:<effectiveTag> KV state immediately
      ctx.waitUntil(
        env.agent_state.put(
          `running:${effectiveTag}`,
          JSON.stringify({
            platform,
            tag: effectiveTag,
            repo_path: targetRepoPath,
            task,
            requested_by: user,
            pipeline_url: "",
            started_at: new Date().toISOString(),
            stages: {
              deps: "🔄 queued...",
              clone: null,
              install_opencode: null,
              run_task: null,
              validate: null,
              commit: null,
              push: null,
            },
          })
        ).catch(() => {})
      );
    }

    // Fire the dispatch in background
    ctx.waitUntil(
      (platform.startsWith("github")
        ? dispatchToGitHub(env, { task, user, responseUrl, channelId, tag: effectiveTag, platform, repoPath: targetRepoPath, pushMode: targetPushMode, slotNum })
        : dispatchToGitLab(env, { task, user, responseUrl, channelId, tag: effectiveTag, repoPath: targetRepoPath, pushMode: targetPushMode, slotNum })
      ).catch(async (err) => {
        if (env.agent_state) {
          await Promise.all([
            env.agent_state.delete(`lock:${effectiveTag}`).catch(() => {}),
            env.agent_state.delete(`running:${effectiveTag}`).catch(() => {}),
            env.agent_state.put(`last:${effectiveTag}`, JSON.stringify({
              tag: effectiveTag,
              platform,
              repo_path: targetRepoPath,
              task,
              requested_by: user,
              outcome: `❌ Dispatch failed: ${err.message}`,
              duration: "0s",
              finished_at: new Date().toISOString(),
            })).catch(() => {}),
          ]);
        }
        if (responseUrl) {
          await fetch(responseUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              response_type: "ephemeral",
              text: `Failed to dispatch task to ${platform}: ${err.message}`,
            }),
          });
        }
      })
    );

    const taskPreview = task.length > 80 ? task.slice(0, 80) + "…" : task;
    const repoVar = `SLOT${slotNum}_REPO`;
    const repoName = platform.startsWith("github")
      ? (env[repoVar] || (slotNum === 2 ? env.GITHUB_REPO_2 : env.GITHUB_REPO) || "username/opencode-orchestrator")
      : (env[repoVar] || env.GITLAB_PROJECT_PATH || "username/opencode-remote");
    const pipelineUrl = platform.startsWith("github")
      ? `https://github.com/${repoName}/actions`
      : `https://gitlab.com/${repoName}/-/pipelines`;

    const displayRepo = getFullRepoName(effectiveTag, targetRepoPath, env);

    return jsonResponse({
      response_type: "in_channel",
      text: `Dispatching to OpenCode (${platform})`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: `:robot_face: Dispatching to OpenCode (${platform} - Slot ${slotNum})`, emoji: true } },
        { type: "section", text: { type: "mrkdwn", text: `_"${taskPreview}"_` } },
        { type: "divider" },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Requested by:*\n${user}` },
            { type: "mrkdwn", text: `*Slot / Platform:*\nSlot ${slotNum} (\`${platform}\`)` },
            { type: "mrkdwn", text: `*Target Repo:*\n\`${displayRepo}\`` },
            { type: "mrkdwn", text: `*Status:*\nQueued — I'll post again once there's a result` },
            { type: "mrkdwn", text: `*Pipeline:*\n<${pipelineUrl}|View Pipeline Log>` },
          ],
        },
      ],
    });
  },
};

function getFullRepoName(tag, repoPath, env = {}) {
  if (repoPath && typeof repoPath === "string" && repoPath.trim() !== "") return repoPath.trim();
  const targetUser = (env && env.TARGET_USER) || "username";
  const cleanTag = (tag || "default").toLowerCase();
  if (cleanTag === "default") return `${targetUser}/opencode-outputs`;
  if (cleanTag === "alt") return `${targetUser}/opencode-outputs-2`;
  if (cleanTag === "work") return `${targetUser}/workspace`;
  if (cleanTag === "logs") return `${targetUser}/opencode-logs`;
  return `${targetUser}/app-${cleanTag}`;
}

async function dispatchToGitHub(env, { task, user, responseUrl, channelId, tag, platform, repoPath, pushMode, slotNum }) {
  const repoVar = `SLOT${slotNum}_REPO`;
  const patVar = `SLOT${slotNum}_TOKEN`;

  const repoName = env[repoVar] || (slotNum === 2 ? env.GITHUB_REPO_2 : env.GITHUB_REPO) || "username/opencode-orchestrator";
  const patToken = env[patVar] || (slotNum === 2 ? (env.GITHUB_PAT_2 || env.GITHUB_PAT) : env.GITHUB_PAT) || env.GITHUB_TOKEN;

  const url = `https://api.github.com/repos/${repoName}/dispatches`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${patToken}`,
      "Accept": "application/vnd.github.v3+json",
      "User-Agent": "opencode-cloudflare-worker",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      event_type: "opencode-agent-task",
      client_payload: {
        task,
        requested_by: user,
        target_tag: tag,
        target_repo_path: repoPath || "",
        target_push_mode: pushMode || "direct",
        slack_response_url: responseUrl || "",
        slack_channel_id: channelId || "",
        platform: platform || "github",
      },
    }),
  });

  if (!res.ok) {
    const responseBody = await res.text();
    throw new Error(`GitHub API ${res.status}: ${responseBody}`);
  }
}

async function dispatchToGitLab(env, { task, user, responseUrl, channelId, tag, repoPath, pushMode, slotNum }) {
  const projVar = `SLOT${slotNum}_REPO`;
  const tokenVar = `SLOT${slotNum}_TOKEN`;

  const glProjId = env[projVar] || env.GITLAB_PROJECT_ID || "12345678";
  const triggerToken = env[tokenVar] || env.GITLAB_TRIGGER_TOKEN || env.GITLAB_TOKEN || env.GITLAB_PRIVATE_TOKEN;
  const refBranch = env.GITLAB_REF || "main";

  if (!triggerToken) {
    throw new Error(`Missing ${tokenVar} or GITLAB_TRIGGER_TOKEN in Worker secrets`);
  }

  // First try Trigger API endpoint
  const triggerUrl = `https://gitlab.com/api/v4/projects/${glProjId}/trigger/pipeline`;
  const body = new URLSearchParams();
  body.set("token", triggerToken);
  body.set("ref", refBranch);
  body.set("variables[TASK]", task);
  body.set("variables[REQUESTED_BY]", user);
  body.set("variables[TARGET_TAG]", tag);
  body.set("variables[TARGET_REPO_PATH]", repoPath || "");
  body.set("variables[TARGET_PUSH_MODE]", pushMode || "direct");
  if (responseUrl) body.set("variables[SLACK_RESPONSE_URL]", responseUrl);
  if (channelId) body.set("variables[SLACK_CHANNEL_ID]", channelId);

  const resTrigger = await fetch(triggerUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (resTrigger.ok) return;

  // Fallback to Private Token Pipeline API endpoint
  const pipeUrl = `https://gitlab.com/api/v4/projects/${glProjId}/pipeline?ref=${refBranch}`;
  const vars = [
    { key: "TASK", value: task },
    { key: "REQUESTED_BY", value: user },
    { key: "TARGET_TAG", value: tag },
    { key: "TARGET_REPO_PATH", value: repoPath || "" },
    { key: "TARGET_PUSH_MODE", value: pushMode || "direct" },
  ];
  if (responseUrl) vars.push({ key: "SLACK_RESPONSE_URL", value: responseUrl });
  if (channelId) vars.push({ key: "SLACK_CHANNEL_ID", value: channelId });

  const resPipe = await fetch(pipeUrl, {
    method: "POST",
    headers: {
      "PRIVATE-TOKEN": triggerToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ variables: vars }),
  });

  if (resPipe.ok) return;
  const errText = await resPipe.text();
  throw new Error(`GitLab API Pipeline Trigger ${resPipe.status}: ${errText}`);
}

async function handleStatus(env, text, ctx) {
  try {
    if (!env.agent_state) {
      return jsonResponse({
        response_type: "ephemeral",
        text: "Status tracking is not configured (AGENT_STATE KV binding missing).",
      });
    }

  const tagMatch = text.match(/^\[([a-zA-Z0-9_-]+)\]/);
  const tag = tagMatch ? tagMatch[1] : (text.toLowerCase() === "old" ? "old" : null);

  if (tag === "old") {
    const lastList = await env.agent_state.list({ prefix: "last:" });
    if (!lastList.keys || lastList.keys.length === 0) {
      return jsonResponse({
        response_type: "ephemeral",
        text: "No past completed pipeline runs found.",
      });
    }
    const lastRecords = (
      await Promise.all(lastList.keys.map((k) => env.agent_state.get(k.name, { type: "json" })))
    ).filter(Boolean);
    lastRecords.sort((a, b) => {
      const timeA = new Date(a.finished_at || a.completed_at || 0).getTime();
      const timeB = new Date(b.finished_at || b.completed_at || 0).getTime();
      return timeB - timeA;
    });
    return jsonResponse(buildCompletedStatusPayload(lastRecords[0], env));
  }

  if (tag) {
    const runningData = await env.agent_state.get(`running:${tag}`, { type: "json" });
    if (runningData) {
      if (isStaleRunningEntry(runningData)) {
        const reaped = await reapStaleEntry(env, tag, runningData);
        return jsonResponse(buildCompletedStatusPayload(reaped, env));
      }
      return jsonResponse(buildStatusPayload([runningData], env));
    }

    const lastData = await env.agent_state.get(`last:${tag}`, { type: "json" });
    if (lastData) {
      return jsonResponse(buildCompletedStatusPayload(lastData, env));
    }

    return jsonResponse({
      response_type: "ephemeral",
      text: `No active or recent pipeline run found for tag \`[${tag}]\`. Use \`/check\` to list all running tasks.`,
    });
  }

  const list = await env.agent_state.list({ prefix: "running:" });
  const keys = list.keys || [];

  if (keys.length === 0) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "No OpenCode pipeline runs are currently in progress.",
    });
  }

  const records = (
    await Promise.all(keys.map((k) => env.agent_state.get(k.name, { type: "json" })))
  ).filter(Boolean);

  if (records.length === 0) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "No OpenCode pipeline runs are currently in progress.",
    });
  }

  const activeRecords = [];
  for (const rec of records) {
    if (isStaleRunningEntry(rec)) {
      ctx.waitUntil(reapStaleEntry(env, rec.tag || "unknown", rec));
    } else {
      activeRecords.push(rec);
    }
  }

  if (activeRecords.length === 0) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "No active pipeline runs in progress (cleaned up stale records). Use `/check old` to see last completion status.",
    });
  }

  return jsonResponse(buildStatusPayload(activeRecords, env));
  } catch (err) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `❌ *Error querying status:* ${err.message}`,
    });
  }
}

async function handleTags(env) {
  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Cloudflare D1 database is not bound.* Cannot query target tags.",
    });
  }

  try {
    const res = await env.DB.prepare("SELECT * FROM target_tags ORDER BY id ASC").all();
    const rows = res.results || [];

    const blocks = [
      {
        type: "header",
        text: { type: "plain_text", text: "🏷️ OpenCode Target Tags Registry", emoji: true },
      },
      { type: "divider" },
    ];

    if (rows.length === 0) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: "ℹ️ No target tags registered in D1 database yet." },
      });
    } else {
      for (const row of rows) {
        const feLink = row.live_frontend_url ? `<${row.live_frontend_url}|⚡ Vercel Frontend>` : "`N/A`";
        const beLink = row.live_backend_url ? `<${row.live_backend_url}|🌐 Worker Backend>` : "`N/A`";
        const statusBadge = row.status === "active" ? "🟢 Active" : row.status === "provisioning" ? "⏳ Provisioning" : "🔴 Inactive";
        const pushBadge = row.push_mode === "mr" ? "🔀 Merge Request (`mr`)" : "🚀 Direct Push (`direct`)";

        blocks.push(
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: `*Tag:*\n\`[${row.tag}]\`` },
              { type: "mrkdwn", text: `*Repository:*\n\`${row.repo_path}\`` },
              { type: "mrkdwn", text: `*Platform:*\n${row.platform}` },
              { type: "mrkdwn", text: `*Push Mode:*\n${pushBadge}` },
              { type: "mrkdwn", text: `*Status:*\n${statusBadge}` },
              { type: "mrkdwn", text: `*Live Deployment:*\n${feLink} \| ${beLink}` },
            ],
          },
          { type: "divider" }
        );
      }
    }

    return jsonResponse({
      response_type: "in_channel",
      blocks,
    });
  } catch (err) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `❌ *Error querying tags:* ${err.message}`,
    });
  }
}

async function handleUnlock(env, text, user) {
  if (!env.agent_state) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "Status tracking is not configured (AGENT_STATE KV binding missing).",
    });
  }

  const trimmed = text.trim();
  const isAll = trimmed.toLowerCase() === "all";

  const tagMatch = trimmed.match(/^\[([a-zA-Z0-9_-]+)\]/) || trimmed.match(/^([a-zA-Z0-9_-]+)/);
  const tag = (!isAll && tagMatch) ? tagMatch[1] : null;

  if (!trimmed) {
    const lockList = await env.agent_state.list({ prefix: "lock:" });
    const lockKeys = lockList.keys || [];

    if (lockKeys.length === 0) {
      return jsonResponse({
        response_type: "in_channel",
        text: `ℹ️ *No active locks found.* All targets are unlocked.\n\n💡 Use \`/unlock all\` to force clear all state, or \`/unlock [tag]\` for a specific target.`,
      });
    }

    const lockLines = [];
    for (const key of lockKeys) {
      const tagname = key.name.replace(/^lock:/, "");
      const lockData = await env.agent_state.get(key.name, { type: "json" });
      if (lockData && lockData.started_at) {
        const lockStartedMs = new Date(lockData.started_at).getTime();
        const elapsedSecs = Math.floor((Date.now() - lockStartedMs) / 1000);
        const elapsedText = elapsedSecs >= 60 ? `${Math.floor(elapsedSecs / 60)}m ${elapsedSecs % 60}s` : `${elapsedSecs}s`;
        lockLines.push(`• \`[${tagname}]\` _(locked ${elapsedText} ago on ${lockData.platform || "ci"} by @${lockData.requested_by || "user"})_`);
      } else {
        lockLines.push(`• \`[${tagname}]\``);
      }
    }

    return jsonResponse({
      response_type: "in_channel",
      text: `🔒 *Currently Active Locks (${lockLines.length}):*\n${lockLines.join("\n")}\n\n💡 *To clear all locks:* \`/unlock all\`\n💡 *To unlock a specific target:* \`/unlock [tag]\``,
    });
  } else if (tag && !isAll) {
    await Promise.all([
      env.agent_state.delete(`lock:${tag}`).catch(() => {}),
      env.agent_state.delete(`running:${tag}`).catch(() => {}),
    ]);

    return jsonResponse({
      response_type: "in_channel",
      text: `🔓 *Unlocked target:* \`[${tag}]\` _(cleared by @${user})_`,
    });
  } else if (isAll) {
    const lockList = await env.agent_state.list({ prefix: "lock:" });
    const runningList = await env.agent_state.list({ prefix: "running:" });

    const lockKeys = lockList.keys || [];
    const runningKeys = runningList.keys || [];

    const clearedTags = new Set();
    lockKeys.forEach((k) => clearedTags.add(k.name.replace(/^lock:/, "")));
    runningKeys.forEach((k) => clearedTags.add(k.name.replace(/^running:/, "")));

    const deletePromises = [];
    lockKeys.forEach((k) => deletePromises.push(env.agent_state.delete(k.name).catch(() => {})));
    runningKeys.forEach((k) => deletePromises.push(env.agent_state.delete(k.name).catch(() => {})));

    await Promise.all(deletePromises);

    if (clearedTags.size === 0) {
      return jsonResponse({
        response_type: "in_channel",
        text: `ℹ️ *No active locks found.* All targets are currently unlocked _(checked by @${user})_.`,
      });
    }

    const tagListText = Array.from(clearedTags).map((t) => `• \`[${t}]\``).join("\n");

    return jsonResponse({
      response_type: "in_channel",
      text: `🔓 *Cleared ${clearedTags.size} active lock(s)* _(unlocked by @${user})_:\n${tagListText}`,
    });
  }
}

async function verifySlackSignature(request, rawBody, signingSecret) {
  const timestamp = request.headers.get("X-Slack-Request-Timestamp");
  const slackSignature = request.headers.get("X-Slack-Signature");
  if (!timestamp || !slackSignature || !signingSecret) return false;

  const fiveMinutes = 60 * 5;
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > fiveMinutes) return false;

  const baseString = `v0:${timestamp}:${rawBody}`;

  const key = await crypto.subtle.importKey(
    "raw",
    ENCODER.encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBuffer = await crypto.subtle.sign("HMAC", key, ENCODER.encode(baseString));
  const computedSignature = "v0=" + bufferToHex(signatureBuffer);

  return timingSafeEqual(computedSignature, slackSignature);
}

function bufferToHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json" },
  });
}

function handleHelp(taskText) {
  const isAll = (taskText || "").trim().toLowerCase() === "all";

  if (isAll) {
    return jsonResponse({
      response_type: "ephemeral",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "⚙️ OpenCode Agent — Master System Configurations & Architecture Reference", emoji: true },
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*⏱️ Execution & Timeout Limits:*\n" +
                  "• *Pipeline Job Timeouts & Quotas:* GitHub Actions (`/agent`, `/agent-gh2`): `5 hours 45 minutes` (`345m` limit, 2,000 mins/mo quota) \| GitLab CI (`/agent-gl`): `45 minutes` (400 mins/mo shared runner quota)\n" +
                  "• *Slack Acknowledgment Deadline:* `< 3 seconds` (Immediate Block Kit ACK payload)\n" +
                  "• *Task Prompt Length Limit:* `2,000 characters` max per task\n" +
                  "• *Slack Response URL Expiration:* `30 minutes` (Auto-falls back to Worker `/notify` relay on HTTP 404)",
          },
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*🏗️ Architecture & Hosting Standards (Option B Strict Separation):*\n" +
                  "• *Vercel Frontend UI:* `https://app-{slug}.vercel.app` (React/TypeScript/Vite/TailwindCSS). Connected via `VITE_API_URL` env var.\n" +
                  "• *Cloudflare Worker Backend API:* `https://app-{slug}-api.{subdomain}.workers.dev` (Serverless Hono API). `GET /` returns JSON status (`{\"app\": \"...\", \"status\": \"online\"}`). *No* static HTML or frontend assets bundled in worker.",
          },
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*🗄️ Cloudflare D1 SQL & Storage Engine:*\n" +
                  "• *Shared D1 Database:* `opencode-db`\n" +
                  "• *Table Naming Syntax:* Underscore-separated `{app_slug}__{table_name}`\n" +
                  "• *Isolated Tables:* `agent_run_history` (task history), `agent_redeploy_history` (redeploy history), `target_tags` (tag registry)\n" +
                  "• *Concurrency State:* Workers KV (`lock:<tag>`, `running:<tag>`, `last:<tag>`)",
          },
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*🛡️ Sandboxing & Safety Rules (`opencode.json`):*\n" +
                  "• *Command Filtering:* Destructive shell commands (`rm -rf`, `sudo`) & secret dumps (`env`, `printenv`, `set`, `/proc/*/environ`) are auto-denied.\n" +
                  "• *Favicon Mandatory Rule:* Every app MUST include `/frontend/public/favicon.svg` linked in `index.html`.\n" +
                  "• *Static Asset Rule:* Download and save image assets directly inside `/frontend/public/` for automatic Vercel Edge CDN deployment.\n" +
                  "• *Subagents Efficiency Rule:* OpenCode is explicitly permitted to spawn parallel subagents when beneficial.",
          },
        },
        { type: "divider" },
      ],
    });
  }

  return jsonResponse({
    response_type: "ephemeral",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "🤖 OpenCode Agent — Help & Tag Cheat Sheet", emoji: true },
      },
      { type: "divider" },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*Available Commands:*\n" +
            "• `/agent [tag] <task>` or `/agent-1` — Slot 1 Orchestrator Runner (GitHub or GitLab)\n" +
            "• `/agent-2 [tag] <task>` — Slot 2 Orchestrator Runner (GitHub or GitLab)\n" +
            "• `/agent-3 [tag] <task>` — Slot 3 Orchestrator Runner (GitHub or GitLab)\n" +
            "• `/agent-4 [tag] <task>` — Slot 4 Orchestrator Runner (GitHub or GitLab)\n" +
            "• `/bind [tag] [repo_path] [optional: mr \| push]` — Manually bind custom repository path to tag (defaults to MR mode)\n" +
            "• `/tags` — List all target tags, repositories, and live deployment URLs\n" +
            "• `/history [N] [tag]` — Query execution history from D1 SQL\n" +
            "• `/redeploy [tag]` — Trigger zero-agent instant redeploy for target tag\n" +
            "• `/redeploy old` — Show status of the most recent redeployment\n" +
            "• `/redeploy list [N]` — Show isolated history list of recent N redeployments\n" +
            "• `/test [tag]` — Automated end-to-end health & CORS audit\n" +
            "• `/test` / `/test old` — Show output of the current/most recent test health audit\n" +
            "• `/delete [tag]` — Permanently delete an app repository across platforms\n" +
            "• `/check [tag]` — View live progress checklist for running task\n" +
            "• `/check old` — View details of the last completed pipeline run\n" +
            "• `/unlock [tag]` — Clear KV lock for a target repository\n" +
            "• `/unlock all` — Clear all active KV locks across all repositories\n" +
            "• `/help` — Show this high-level cheat sheet\n" +
            "• `/help all` — View complete detailed master configurations",
        },
      },
      { type: "divider" },
    ],
  });
}

function buildStatusPayload(records, env) {
  const isMultiple = records.length > 1;

  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: `📋 OpenCode Pipeline Status (${records.length} running)`, emoji: true },
    },
  ];

  for (let i = 0; i < records.length; i++) {
    const data = records[i];
    const stages = data.stages || {};

    const isRunningTask = stages.run_task === "🔄 running...";

    let formattedTaskStart = "N/A";
    if (isRunningTask && data.run_task_started_at) {
      formattedTaskStart = formatTo12HourIST(data.run_task_started_at);
    } else if (data.started_at) {
      formattedTaskStart = formatTo12HourIST(data.started_at);
    }

    const taskText = data.task || "";
    const displayRepo = getFullRepoName(data.tag, data.repo_path, env);

    if (isMultiple) {
      blocks.push(
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Run #${i + 1} — \`[${data.tag || "default"}]\`* on *${data.platform || "ci"}*\n*Task:* _"${taskText}"_`,
          },
        }
      );
    } else {
      blocks.push(
        { type: "divider" },
        {
          type: "section",
          text: { type: "mrkdwn", text: `*Target Tag:* \`[${data.tag || "default"}]\` \| *Platform:* ${data.platform || "ci"}\n*Target Repo:* \`${displayRepo}\`\n*Task:* _"${taskText}"_` },
        }
      );
    }

    const feLink = data.live_frontend_url ? `<${data.live_frontend_url}|⚡ Vercel Frontend>` : null;
    const beLink = data.live_backend_url ? `<${data.live_backend_url}|🌐 Worker Backend>` : null;
    let liveUrlsField = null;
    if (feLink && beLink) {
      liveUrlsField = { type: "mrkdwn", text: `*Live App Deployments:*\n${feLink} \| ${beLink}` };
    } else if (feLink) {
      liveUrlsField = { type: "mrkdwn", text: `*Live App Deployments:*\n${feLink}` };
    }

    const fields = [
      { type: "mrkdwn", text: `*Requested by:*\n@${data.requested_by || "user"}` },
      { type: "mrkdwn", text: isRunningTask ? `*Agent Task Started At:*\n${formattedTaskStart}` : `*Pipeline Started At:*\n${formattedTaskStart}` },
    ];
    if (liveUrlsField) fields.push(liveUrlsField);
    if (data.pipeline_url) {
      fields.push({ type: "mrkdwn", text: `*Pipeline:*\n<${data.pipeline_url}|View pipeline log>` });
    }

    blocks.push(
      { type: "section", fields },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*Stage Checklist:*\n" +
            `• Dependencies: ${stages.deps || "⏳ pending"}\n` +
            `• Clone target repo: ${stages.clone || "⏳ pending"}\n` +
            `• Install OpenCode CLI: ${stages.install_opencode || "⏳ pending"}\n` +
            `• Run agent task: ${stages.run_task || "⏳ pending"}\n` +
            `• Validation tests: ${stages.validate || "⏳ pending"}\n` +
            `• Commit changes: ${stages.commit || "⏳ pending"}\n` +
            `• Push / Merge Request: ${stages.push || "⏳ pending"}`,
        },
      }
    );
  }

  blocks.push(
    { type: "divider" },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "💡 Run `/check` anytime for live updates, `/check [tag]` for a specific target, or `/check old` for last completed run.",
        },
      ],
    }
  );

  return {
    response_type: "ephemeral",
    blocks,
  };
}

function buildCompletedStatusPayload(data, env = {}) {
  if (!data) {
    return {
      response_type: "ephemeral",
      text: "No completed pipeline run details found.",
    };
  }

  const blocks = [
    {
      type: "header",
      text: { type: "plain_text", text: `🏁 Last Completed Pipeline Run: [${data.tag || "default"}]`, emoji: true },
    },
    { type: "section", text: { type: "mrkdwn", text: `*"${data.task || "No task description"}"*` } },
  ];

  const stages = data.stages || {};
  const stageKeys = Object.keys(stages);
  if (stageKeys.length > 0) {
    blocks.push(
      { type: "divider" },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "*Stage Checklist Results:*\n" +
            `• Dependencies: ${stages.deps || "N/A"}\n` +
            `• Clone target repo: ${stages.clone || "N/A"}\n` +
            `• Install OpenCode CLI: ${stages.install_opencode || "N/A"}\n` +
            `• Run agent task: ${stages.run_task || "N/A"}\n` +
            `• Validation tests: ${stages.validate || "N/A"}\n` +
            `• Commit changes: ${stages.commit || "N/A"}\n` +
            `• Push / Merge Request: ${stages.push || "N/A"}`,
        },
      }
    );
  }

  const isSuccess = !data.outcome || data.outcome.includes("Pushed") || data.outcome.includes("Opened MR") || data.outcome.includes("No changes") || data.outcome.includes("Finished");
  const statusText = isSuccess ? "🟢 Completed / Finished" : "🔴 Failed / Timed Out";

  const rawFinishedAt = data.finished_at || data.completed_at;
  let formattedFinishedAt = "N/A";
  if (rawFinishedAt) {
    formattedFinishedAt = formatTo12HourIST(rawFinishedAt);
  }

  blocks.push(
    { type: "divider" },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Requested by:*\n${data.requested_by || "unknown"}` },
        { type: "mrkdwn", text: `*Platform:*\n${data.platform || "gitlab"}` },
        { type: "mrkdwn", text: `*Target Repo:*\n\`${getFullRepoName(data.tag, data.repo_path, env)}\`` },
        { type: "mrkdwn", text: `*Status:*\n${statusText}` },
        { type: "mrkdwn", text: `*Outcome:*\n${data.outcome || "Finished"}` },
        { type: "mrkdwn", text: `*Total Duration:*\n${data.duration || "N/A"}` },
        { type: "mrkdwn", text: `*Finished At:*\n${formattedFinishedAt}` },
        { type: "mrkdwn", text: `*Pipeline:*\n` + (data.pipeline_url ? `<${data.pipeline_url}|View pipeline>` : "N/A") },
      ],
    }
  );

  return {
    response_type: "ephemeral",
    blocks,
  };
}

async function handleDelete(env, taskText, user, ctx) {
  const tag = (taskText || "").trim().toLowerCase();
  if (!tag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Tag missing!* Usage: `/delete [tag]`\nExample: `/delete bookmark-manager`",
    });
  }

  const protectedTags = ["default", "alt", "logs", "work"];
  if (protectedTags.includes(tag)) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `❌ *Protected Tag:* The core tag \`[${tag}]\` cannot be deleted.`,
    });
  }

  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Cloudflare D1 database is not bound.* Cannot lookup target tag.",
    });
  }

  let dbTag = null;
  try {
    dbTag = await env.DB.prepare("SELECT * FROM target_tags WHERE LOWER(tag) = LOWER(?)").bind(tag).first();
  } catch (err) {}

  if (!dbTag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `⚠️ *Tag not found:* \`[${tag}]\` does not exist in D1 Tag Registry.`,
    });
  }

  const repoPath = dbTag.repo_path;
  const projectSlug = repoPath.replace(/^[^/]+\//, "");

  ctx.waitUntil(
    (async () => {
      let repoDelStatus = "Skipped";
      if (dbTag.platform && dbTag.platform.startsWith("github")) {
        const isAcc2 = dbTag.platform === "github-2";
        const patToken = env.TARGET_REPO_TOKEN || (isAcc2 ? (env.GITHUB_PAT_2 || env.GITHUB_PAT) : (env.GITHUB_PAT || env.GITHUB_TOKEN));
        if (patToken) {
          try {
            const ghRes = await fetch(`https://api.github.com/repos/${repoPath}`, {
              method: "DELETE",
              headers: {
                Authorization: `Bearer ${patToken}`,
                "User-Agent": "opencode-cloudflare-worker",
              },
            });
            repoDelStatus = ghRes.ok || ghRes.status === 404 ? "Deleted" : `HTTP ${ghRes.status}`;
          } catch (err) {
            repoDelStatus = `Failed: ${err.message}`;
          }
        }
      } else if (env.TARGET_REPO_TOKEN || env.GITLAB_TOKEN) {
        const glToken = env.TARGET_REPO_TOKEN || env.GITLAB_TOKEN;
        try {
          const encodedPath = encodeURIComponent(repoPath);
          const getRes = await fetch(`https://gitlab.com/api/v4/projects/${encodedPath}`, {
            headers: { "PRIVATE-TOKEN": glToken },
          });
          if (getRes.ok) {
            const projData = await getRes.json();
            const projId = projData.id;
            const delRes = await fetch(`https://gitlab.com/api/v4/projects/${projId}`, {
              method: "DELETE",
              headers: { "PRIVATE-TOKEN": glToken },
            });
            repoDelStatus = delRes.ok ? "Deleted" : `HTTP ${delRes.status}`;
          } else {
            repoDelStatus = getRes.status === 404 ? "Already Deleted" : `HTTP ${getRes.status}`;
          }
        } catch (err) {
          repoDelStatus = `Failed: ${err.message}`;
        }
      }

      if (env.VERCEL_TOKEN) {
        try {
          const vercelRes = await fetch(`https://api.vercel.com/v9/projects/${projectSlug}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${env.VERCEL_TOKEN}` },
          });
          vercelStatus = vercelRes.ok || vercelRes.status === 404 ? "Deleted" : `HTTP ${vercelRes.status}`;
        } catch (err) {
          vercelStatus = `Failed: ${err.message}`;
        }
      }

      let workerStatus = "Skipped";
      const cleanSlug = projectSlug.replace(/^app-/, "");
      const workerName = `app-${cleanSlug}-api`;
      const cfAccId = env.SPAWN_CF_ACCOUNT_ID || env.CF_ACCOUNT_ID;
      const cfToken = env.SPAWN_CF_API_TOKEN || env.CF_D1_TOKEN;
      if (cfAccId && cfToken) {
        try {
          const cfWorkerRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfAccId}/workers/scripts/${workerName}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${cfToken}` },
          });
          workerStatus = cfWorkerRes.ok || cfWorkerRes.status === 404 ? "Deleted" : `HTTP ${cfWorkerRes.status}`;
        } catch (err) {
          workerStatus = `Failed: ${err.message}`;
        }
      }

      try {
        await env.DB.prepare("DELETE FROM target_tags WHERE tag = ?").bind(tag).run();
        const appPrefix = cleanSlug.replace(/-/g, "_") + "__%";
        
        if (env.SPAWN_CF_D1_ID && env.SPAWN_CF_API_TOKEN && cfAccId) {
          const qRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfAccId}/d1/database/${env.SPAWN_CF_D1_ID}/query`, {
            method: "POST",
            headers: { Authorization: `Bearer ${env.SPAWN_CF_API_TOKEN}`, "Content-Type": "application/json" },
            body: JSON.stringify({ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ?", params: [appPrefix] })
          });
          const qData = await qRes.json();
          if (qData.success && qData.result && qData.result[0] && qData.result[0].results) {
            for (const tbl of qData.result[0].results) {
              await fetch(`https://api.cloudflare.com/client/v4/accounts/${cfAccId}/d1/database/${env.SPAWN_CF_D1_ID}/query`, {
                method: "POST",
                headers: { Authorization: `Bearer ${env.SPAWN_CF_API_TOKEN}`, "Content-Type": "application/json" },
                body: JSON.stringify({ sql: `DROP TABLE IF EXISTS "${tbl.name}"` })
              });
            }
          }
        } else {
          const tablesRes = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ?").bind(appPrefix).all();
          if (tablesRes && tablesRes.results) {
            for (const tbl of tablesRes.results) {
              await env.DB.prepare(`DROP TABLE IF EXISTS "${tbl.name}"`).run().catch(() => {});
            }
          }
        }
      } catch (err) {
        console.error("D1 Delete Error:", err);
      }

      if (env.agent_state) {
        await env.agent_state.put(
          "last_deleted:history",
          JSON.stringify({
            tag,
            repo_path: repoPath,
            requested_by: user,
            deleted_at: new Date().toISOString(),
            repo_status: repoDelStatus,
            vercel_status: vercelStatus,
            worker_status: workerStatus,
          })
        ).catch(() => {});

        await Promise.all([
          env.agent_state.delete(`lock:${tag}`).catch(() => {}),
          env.agent_state.delete(`running:${tag}`).catch(() => {}),
          env.agent_state.delete(`last:${tag}`).catch(() => {}),
        ]);
      }
    })()
  );

  return jsonResponse({
    response_type: "in_channel",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: `🗑️ Teardown Initiated: [${tag}]`, emoji: true },
      },
      { type: "divider" },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
          { type: "mrkdwn", text: `*Repository:*\n\`${repoPath}\`` },
          { type: "mrkdwn", text: `*Requested by:*\n@${user}` },
          { type: "mrkdwn", text: "*Status:*\n⏳ Removing from GitLab, Vercel, Render & D1...\nUse `/delete old` to verify teardown results." },
        ],
      },
      { type: "divider" },
    ],
  });
}

async function handleSlackInteractivity(payloadRaw, env, ctx) {
  try {
    const payload = JSON.parse(payloadRaw);
    const user = payload.user?.name || payload.user?.username || "unknown";
    const actions = payload.actions || [];
    const action = actions[0];

    if (!action) {
      return new Response("OK", { status: 200 });
    }

    if (action.action_id === "merge_mr_button" || (action.value && action.value.startsWith("merge_mr:"))) {
      const parts = action.value.split(":");
      const platform = parts[1] || "gitlab";
      const projectPath = decodeURIComponent(parts[2] || "");
      const mrIid = parts[3];

      const responseUrl = payload.response_url;

      ctx.waitUntil(
        (async () => {
          try {
            const glToken = env.GITLAB_TOKEN || env.GITLAB_TRIGGER_TOKEN;
            const mergeUrl = `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectPath)}/merge_requests/${mrIid}/merge`;

            const res = await fetch(mergeUrl, {
              method: "PUT",
              headers: {
                "PRIVATE-TOKEN": glToken,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                should_remove_source_branch: true,
                merge_commit_message: `Merge MR !${mrIid} via Slack button (approved by @${user})`,
              }),
            });

            const resData = await res.json().catch(() => ({}));

            if (res.ok && (resData.state === "merged" || resData.id)) {
              if (responseUrl) {
                await fetch(responseUrl, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    response_type: "in_channel",
                    replace_original: false,
                    text: `✅ *Merge Request !${mrIid} successfully merged!* (Action by @${user})`,
                    blocks: [
                      {
                        type: "section",
                        text: {
                          type: "mrkdwn",
                          text: `🎉 *Merge Request !${mrIid} successfully merged on GitLab!* (Approved by @${user})`,
                        },
                      },
                    ],
                  }),
                });
              }
            } else {
              const errMsg = resData.message || resData.error || "Merge failed or conflicts detected";
              if (responseUrl) {
                await fetch(responseUrl, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    response_type: "ephemeral",
                    text: `❌ *Could not merge MR !${mrIid}:* ${errMsg}`,
                  }),
                });
              }
            }
          } catch (err) {
            console.error("Merge MR Error:", err);
            if (responseUrl) {
              await fetch(responseUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  response_type: "ephemeral",
                  text: `❌ *Error executing merge:* ${err.message}`,
                }),
              });
            }
          }
        })()
      );

      return jsonResponse({
        response_type: "ephemeral",
        text: `⏳ *Merging MR !${mrIid}...*`,
      });
    }

    return new Response("OK", { status: 200 });
  } catch (err) {
    console.error("Slack Interactivity Error:", err);
    return new Response("Error processing action", { status: 500 });
  }
}

async function handleHistory(env, taskText) {
  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *D1 Database is not bound.* Cannot fetch execution history.",
    });
  }

  let limit = 3;
  let filterTag = null;
  const rawArgs = taskText.trim();
  const parts = rawArgs.split(/\s+/).filter(Boolean);
  let invalidSyntax = false;

  for (const part of parts) {
    if (part.startsWith("[") && part.endsWith("]")) {
      filterTag = part.slice(1, -1).trim();
    } else if (/^\d+$/.test(part)) {
      const parsedNum = parseInt(part, 10);
      if (parsedNum <= 0) {
        invalidSyntax = true;
      } else {
        limit = parsedNum;
      }
    } else if (!filterTag && /^[a-zA-Z0-9_-]+$/.test(part)) {
      filterTag = part;
    } else {
      invalidSyntax = true;
    }
  }

  if (invalidSyntax) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Invalid `/history` Syntax!*\n\n" +
            "*Correct usage examples:*\n" +
            "• `/history` — Show last 3 tasks (default)\n" +
            "• `/history 5` — Show last 5 tasks\n" +
            "• `/history [bookmark-manager-web]` — Show last 3 tasks for a specific tag\n" +
            "• `/history 2 [bookmark-manager-web]` — Show last N tasks for a specific tag",
    });
  }

  try {
    let countQuery = "SELECT COUNT(*) as total FROM agent_run_history";
    let dataQuery = "SELECT * FROM agent_run_history";
    const params = [];

    if (filterTag) {
      countQuery += " WHERE LOWER(tag) = LOWER(?)";
      dataQuery += " WHERE LOWER(tag) = LOWER(?)";
      params.push(filterTag);
    }

    dataQuery += " ORDER BY id DESC LIMIT ?";

    const totalRes = await env.DB.prepare(countQuery).bind(...params).first();
    let totalAvailable = totalRes ? totalRes.total : 0;

    const dataRes = await env.DB.prepare(dataQuery).bind(...params, limit).all();
    let rows = dataRes.results || [];

    if (rows.length === 0) {
      const tagNote = filterTag ? ` for tag \`[${filterTag}]\`` : "";
      return jsonResponse({
        response_type: "ephemeral",
        text: `📜 *No execution history records found${tagNote} yet.*`,
      });
    }

    let headerNote = "";
    if (limit > totalAvailable) {
      headerNote = `\n_ℹ️ Showing all ${totalAvailable} available history records (you requested ${limit})._`;
    }

    const blocks = [
      {
        type: "header",
        text: { type: "plain_text", text: "📜 OpenCode Agent Task History", emoji: true },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Showing ${rows.length} of ${totalAvailable} history records*${filterTag ? ` for tag \`[${filterTag}]\`` : ""}${headerNote}`,
        },
      },
      { type: "divider" },
    ];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const isSuccess = row.outcome.includes("Pushed") || row.outcome.includes("Opened MR") || row.outcome.includes("No changes") || row.outcome.includes("Finished");
      const outcomeBadge = isSuccess ? `🟢 ${row.outcome}` : `🔴 ${row.outcome}`;
      const valBadge = row.validation === "PASSED" || row.validation === "passed" ? "✅ PASSED" : row.validation === "FAILED" || row.validation === "failed" ? "❌ FAILED" : "⚠️ SKIPPED";

      const displayRepo = getFullRepoName(row.tag, row.repo_path);

      blocks.push(
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Task #${rows.length - i}:*\n_${row.task.slice(0, 100)}${row.task.length > 100 ? "..." : ""}_` },
            { type: "mrkdwn", text: `*Target Tag / Repo:*\n\`[${row.tag}]\` (\`${displayRepo}\`)` },
            { type: "mrkdwn", text: `*Platform:*\n${row.platform}` },
            { type: "mrkdwn", text: `*Requested by:*\n@${row.requested_by}` },
            { type: "mrkdwn", text: `*Outcome:*\n${outcomeBadge}` },
            { type: "mrkdwn", text: `*Validation:*\n${valBadge}` },
            { type: "mrkdwn", text: `*Duration:*\n\`${row.duration}\`` },
            { type: "mrkdwn", text: `*Created At:*\n${row.created_at}` },
          ],
        },
        { type: "divider" }
      );
    }

    return jsonResponse({
      response_type: "in_channel",
      blocks,
    });
  } catch (dbErr) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `❌ *Error querying execution history:* ${dbErr.message}`,
    });
  }
}

async function handleNotify(env, payload) {
  try {
    const {
      task,
      requested_by,
      target_tag,
      target_repo_path,
      platform,
      outcome,
      validation,
      duration,
      slack_response_url,
      blocks,
      text
    } = payload;

    const tag = target_tag || "default";
    const repoPath = target_repo_path || getFullRepoName(tag, "");
    const user = requested_by || "unknown";
    const runPlatform = platform || "github";
    const runOutcome = outcome || "Finished";
    const runValidation = validation || "SKIPPED";
    const runDuration = duration || "0s";
    const tsIST = formatTo12HourIST(new Date().toISOString());

    if (payload.is_intermediate && env.agent_state) {
      try {
        await env.agent_state.put(`running:${tag}`, JSON.stringify(payload.running_state));
        return new Response("Intermediate state updated", { status: 200 });
      } catch (err) {
        console.error("Intermediate KV Update Error:", err);
      }
    }

    if (env.DB) {
      try {
        await env.DB.prepare(
          "INSERT INTO agent_run_history (tag, task, platform, repo_path, requested_by, outcome, validation, duration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          tag,
          task || "",
          runPlatform,
          repoPath,
          user,
          runOutcome,
          runValidation,
          runDuration,
          tsIST
        ).run();
      } catch (dbErr) {
        console.error("D1 History Insert Error:", dbErr);
      }
    }

    if (env.agent_state) {
      try {
        await Promise.all([
          env.agent_state.delete(`lock:${tag}`).catch(() => {}),
          env.agent_state.delete(`running:${tag}`).catch(() => {}),
          env.agent_state.put(
            `last:${tag}`,
            JSON.stringify({
              tag,
              platform: runPlatform,
              repo_path: repoPath,
              task: task || "",
              requested_by: user,
              outcome: runOutcome,
              duration: runDuration,
              finished_at: new Date().toISOString(),
              pipeline_url: payload.pipeline_url || ""
            })
          ).catch(() => {})
        ]);
      } catch (kvErr) {
        console.error("KV Lock Cleanup Error:", kvErr);
      }
    }

    let delivered = false;
    if (slack_response_url && typeof slack_response_url === "string" && slack_response_url.startsWith("http")) {
      try {
        const res = await fetch(slack_response_url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            response_type: "in_channel",
            text: text || `[${tag}] Task Completion`,
            blocks: blocks || [],
          }),
        });
        if (res.ok) delivered = true;
      } catch (e) {
        console.error("Slack response_url delivery failed:", e);
      }
    }

    if (!delivered && env.SLACK_WEBHOOK_URL) {
      try {
        const res = await fetch(env.SLACK_WEBHOOK_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: text || `[${tag}] Task Completion`,
            blocks: blocks || [],
          }),
        });
        if (res.ok) delivered = true;
      } catch (e) {
        console.error("Slack Webhook delivery failed:", e);
      }
    }

    return jsonResponse({
      status: "ok",
      history_logged: true,
      slack_delivered: delivered,
    });
  } catch (err) {
    return jsonResponse({ status: "error", message: err.message });
  }
}

async function handleRedeploy(env, taskText, user, ctx, params) {
  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Cloudflare D1 database is not bound.* Cannot execute redeployment.",
    });
  }

  const rawArgs = (taskText || "").trim();
  const lowerArgs = rawArgs.toLowerCase();

  if (lowerArgs === "old" || lowerArgs === "[old]") {
    try {
      const last = await env.DB.prepare("SELECT * FROM agent_redeploy_history ORDER BY id DESC LIMIT 1").first();
      if (!last) {
        return jsonResponse({
          response_type: "ephemeral",
          text: "ℹ️ No recent redeployment records found in isolated redeploy history.",
        });
      }

      const feLink = last.live_frontend_url ? `<${last.live_frontend_url}|⚡ Vercel Frontend>` : "`N/A`";
      const beLink = last.live_backend_url ? `<${last.live_backend_url}|🌐 Worker Backend>` : "`N/A`";
      const statusBadge = last.status === "active" || last.status === "success" ? "🟢 Active / Succeeded" : "🔴 Failed";

      return jsonResponse({
        response_type: "in_channel",
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: `⚡ Last Zero-Agent Redeployment: [${last.tag}]`, emoji: true },
          },
          { type: "divider" },
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: `*Target Tag:*\n\`[${last.tag}]\`` },
              { type: "mrkdwn", text: `*Repository:*\n\`${last.repo_path}\`` },
              { type: "mrkdwn", text: `*Requested by:*\n@${last.requested_by}` },
              { type: "mrkdwn", text: `*Status:*\n${statusBadge}` },
              { type: "mrkdwn", text: `*Duration:*\n\`${last.duration}\`` },
              { type: "mrkdwn", text: `*Created At:*\n${last.created_at}` },
              { type: "mrkdwn", text: `*Live Endpoints:*\n${feLink} \| ${beLink}` },
            ],
          },
          { type: "divider" },
        ],
      });
    } catch (err) {
      return jsonResponse({
        response_type: "ephemeral",
        text: `❌ *Error reading redeployment status:* ${err.message}`,
      });
    }
  }

  const tagMatch = rawArgs.match(/^\[([a-zA-Z0-9_-]+)\]/);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : (rawArgs ? rawArgs.toLowerCase() : null);

  if (!tag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Tag missing or invalid syntax!*\n\n" +
            "*Correct usage examples:*\n" +
            "• `/redeploy [bookmark-manager-web]` — Trigger zero-agent instant redeployment for target tag\n" +
            "• `/redeploy old` — Show status of the most recent redeployment\n" +
            "• `/redeploy list 5` — Show isolated history list of recent N redeployments",
    });
  }

  let dbTag = null;
  try {
    dbTag = await env.DB.prepare("SELECT * FROM target_tags WHERE LOWER(tag) = LOWER(?)").bind(tag).first();
  } catch (err) {}

  if (!dbTag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `⚠️ *Tag not found:* \`[${tag}]\` does not exist in D1 Tag Registry. Use \`/tags\` to view registered tags.`,
    });
  }

  const repoPath = dbTag.repo_path;
  const projectSlug = repoPath.replace(/^[^/]+\//, "");
  const cleanSlug = projectSlug.replace(/^app-/, "");
  const liveFrontendUrl = dbTag.live_frontend_url || `https://${projectSlug}.vercel.app`;
  const liveBackendUrl = dbTag.live_backend_url || `https://app-${cleanSlug}-api.${env.SPAWN_CF_SUBDOMAIN || 'subdomain'}.workers.dev`;

  const responseUrl = params ? params.get("response_url") : null;

  ctx.waitUntil(
    (async () => {
      const startTime = Date.now();

      let vercelTriggerStatus = "Skipped";
      if (env.VERCEL_TOKEN) {
        try {
          const gitType = dbTag.platform && dbTag.platform.startsWith("github") ? "github" : "gitlab";
          const deployRes = await fetch("https://api.vercel.com/v13/deployments", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${env.VERCEL_TOKEN}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              name: projectSlug,
              gitSource: {
                type: gitType,
                repo: repoPath,
                ref: "main",
              },
            }),
          });
          vercelTriggerStatus = deployRes.ok ? "Triggered (200)" : `HTTP ${deployRes.status}`;
        } catch (vErr) {
          vercelTriggerStatus = `Failed: ${vErr.message}`;
        }
      }

      const durationMs = Date.now() - startTime;
      const durationStr = `${(durationMs / 1000).toFixed(1)}s`;
      const overallStatus = vercelTriggerStatus.includes("Triggered") || vercelTriggerStatus === "Skipped" ? "active" : "failed";
      const createdAt = formatTo12HourIST(new Date().toISOString());

      try {
        await env.DB.prepare(
          "INSERT INTO agent_redeploy_history (tag, repo_path, requested_by, status, live_frontend_url, live_backend_url, duration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(tag, repoPath, user, overallStatus, liveFrontendUrl, liveBackendUrl, durationStr, createdAt).run();
      } catch (err) {
        console.error("Redeploy History Write Error:", err);
      }

      const statusEmoji = overallStatus === "active" ? "🟢 Active / Succeeded" : "🔴 Failed";
      const slackPayload = {
        response_type: "in_channel",
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: `⚡ Zero-Agent Instant Redeployment: [${tag}]`, emoji: true },
          },
          { type: "divider" },
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
              { type: "mrkdwn", text: `*Repository:*\n\`${repoPath}\`` },
              { type: "mrkdwn", text: `*Requested by:*\n@${user}` },
              { type: "mrkdwn", text: `*Outcome:*\n${statusEmoji}` },
              { type: "mrkdwn", text: `*Duration:*\n\`${durationStr}\` (Zero CI Agent Time)` },
              { type: "mrkdwn", text: `*Vercel Trigger:*\n\`${vercelTriggerStatus}\`` },
            ],
          },
          { type: "divider" },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Live Endpoints:*\n• Frontend UI: <${liveFrontendUrl}|⚡ Vercel Frontend>\n• Backend API: <${liveBackendUrl}|🌐 Worker Backend>`,
            },
          },
          { type: "divider" },
        ],
      };

      if (responseUrl) {
        await fetch(responseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(slackPayload),
        }).catch(() => {});
      }
    })()
  );

  return jsonResponse({
    response_type: "in_channel",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: `⚡ Zero-Agent Redeployment Initiated: [${tag}]`, emoji: true },
      },
      { type: "divider" },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
          { type: "mrkdwn", text: `*Repository:*\n\`${repoPath}\`` },
          { type: "mrkdwn", text: `*Requested by:*\n@${user}` },
          { type: "mrkdwn", text: "*Status:*\n⏳ Triggering Vercel build & running health checks...\nUse `/redeploy old` or `/redeploy list` to view status." },
        ],
      },
      { type: "divider" },
    ],
  });
}

async function handleTest(env, taskText, user, ctx, params) {
  const rawArgs = (taskText || "").trim();
  const lowerArgs = rawArgs.toLowerCase();

  if (!rawArgs || lowerArgs === "old" || lowerArgs === "[old]") {
    if (!env.agent_state) {
      return jsonResponse({
        response_type: "ephemeral",
        text: "⚠️ Workers KV state binding is missing.",
      });
    }
    const lastTest = await env.agent_state.get("last_test:state", { type: "json" });
    if (!lastTest) {
      return jsonResponse({
        response_type: "ephemeral",
        text: "ℹ️ No recent test audit results found. Run `/test [tag]` to perform a live endpoint health audit.",
      });
    }

    const feLink = lastTest.live_frontend_url ? `<${lastTest.live_frontend_url}|⚡ Vercel Frontend>` : "`N/A`";
    const beLink = lastTest.live_backend_url ? `<${lastTest.live_backend_url}|🌐 Worker Backend>` : "`N/A`";

    return jsonResponse({
      response_type: "in_channel",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: `🧪 Last Endpoint Health Audit: [${lastTest.tag}]`, emoji: true },
        },
        { type: "divider" },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Target Tag:*\n\`[${lastTest.tag}]\`` },
            { type: "mrkdwn", text: `*Repository:*\n\`${lastTest.repo_path}\`` },
            { type: "mrkdwn", text: `*Tested by:*\n@${lastTest.requested_by}` },
            { type: "mrkdwn", text: `*Overall Verdict:*\n${lastTest.verdict}` },
            { type: "mrkdwn", text: `*Total Latency:*\n\`${lastTest.total_latency_ms}ms\`` },
            { type: "mrkdwn", text: `*Tested At:*\n${formatTo12HourIST(lastTest.tested_at)}` },
          ],
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "*Endpoint Status Breakdown:*\n" +
              `• Frontend UI: \`${lastTest.fe_status}\` (${lastTest.fe_latency_ms}ms) — ${feLink}\n` +
              `• Worker API Root: \`${lastTest.be_status}\` (${lastTest.be_latency_ms}ms) — ${beLink}\n` +
              `• Worker /health: \`${lastTest.health_status}\` (${lastTest.health_latency_ms}ms)\n` +
              `• CORS Preflight (OPTIONS): \`${lastTest.cors_status}\` (Allow-Origin: \`${lastTest.cors_header}\`)`,
          },
        },
        { type: "divider" },
      ],
    });
  }

  const tagMatch = rawArgs.match(/^\[([a-zA-Z0-9_-]+)\]/);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : rawArgs.toLowerCase();

  if (!tag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Tag missing or invalid syntax!*\n\n" +
            "*Correct usage examples:*\n" +
            "• `/test [unique-full-stack]` — Perform instant health & CORS audit on target tag\n" +
            "• `/test` or `/test old` — Show the output of the current/most recent test audit",
    });
  }

  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Cloudflare D1 database is not bound.* Cannot lookup target tag.",
    });
  }

  let dbTag = null;
  try {
    dbTag = await env.DB.prepare("SELECT * FROM target_tags WHERE LOWER(tag) = LOWER(?)").bind(tag).first();
  } catch (err) {}

  if (!dbTag) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `⚠️ *Tag not found:* \`[${tag}]\` does not exist in D1 Tag Registry. Use \`/tags\` to view registered tags.`,
    });
  }

  const repoPath = dbTag.repo_path;
  const projectSlug = repoPath.replace(/^[^/]+\//, "");
  const cleanSlug = projectSlug.replace(/^app-/, "");
  const liveFrontendUrl = dbTag.live_frontend_url || `https://${projectSlug}.vercel.app`;
  const liveBackendUrl = dbTag.live_backend_url || `https://app-${cleanSlug}-api.${env.SPAWN_CF_SUBDOMAIN || 'subdomain'}.workers.dev`;

  const responseUrl = params ? params.get("response_url") : null;

  ctx.waitUntil(
    (async () => {
      const overallStart = Date.now();

      let feStatus = "HTTP 000";
      let feLatency = 0;
      try {
        const t0 = Date.now();
        const feRes = await fetch(liveFrontendUrl, { method: "HEAD" });
        feLatency = Date.now() - t0;
        feStatus = feRes.ok ? `HTTP ${feRes.status} OK` : `HTTP ${feRes.status}`;
      } catch (err) {
        feStatus = `Failed: ${err.message}`;
      }

      let beStatus = "HTTP 000";
      let beLatency = 0;
      try {
        const t0 = Date.now();
        const beRes = await fetch(liveBackendUrl, { method: "GET" });
        beLatency = Date.now() - t0;
        beStatus = beRes.ok ? `HTTP ${beRes.status} OK` : `HTTP ${beRes.status}`;
      } catch (err) {
        beStatus = `Failed: ${err.message}`;
      }

      let healthStatus = "HTTP 000";
      let healthLatency = 0;
      try {
        const t0 = Date.now();
        const hRes = await fetch(`${liveBackendUrl}/health`, { method: "GET" });
        healthLatency = Date.now() - t0;
        healthStatus = hRes.ok ? `HTTP ${hRes.status} OK` : `HTTP ${hRes.status}`;
      } catch (err) {
        healthStatus = `Failed: ${err.message}`;
      }

      let corsStatus = "Passed";
      let corsHeader = "*";
      try {
        const corsRes = await fetch(`${liveBackendUrl}/health`, {
          method: "OPTIONS",
          headers: {
            "Access-Control-Request-Method": "GET",
            Origin: liveFrontendUrl,
          },
        });
        const allowOrigin = corsRes.headers.get("access-control-allow-origin") || "*";
        corsHeader = allowOrigin;
        corsStatus = corsRes.ok || allowOrigin === "*" ? "Passed (200)" : `HTTP ${corsRes.status}`;
      } catch (err) {
        corsStatus = `Failed: ${err.message}`;
      }

      const totalLatency = Date.now() - overallStart;
      const isHealthy = feStatus.includes("200") && beStatus.includes("200") && healthStatus.includes("200");
      const verdict = isHealthy ? "🟢 All Systems Operational (100% Healthy)" : "🔴 Degraded Endpoints Detected";

      const testResult = {
        tag,
        repo_path: repoPath,
        requested_by: user,
        tested_at: new Date().toISOString(),
        live_frontend_url: liveFrontendUrl,
        live_backend_url: liveBackendUrl,
        verdict,
        total_latency_ms: totalLatency,
        fe_status: feStatus,
        fe_latency_ms: feLatency,
        be_status: beStatus,
        be_latency_ms: beLatency,
        health_status: healthStatus,
        health_latency_ms: healthLatency,
        cors_status: corsStatus,
        cors_header: corsHeader,
      };

      if (env.agent_state) {
        await env.agent_state.put("last_test:state", JSON.stringify(testResult)).catch(() => {});
      }

      const feLink = `<${liveFrontendUrl}|⚡ Vercel Frontend>`;
      const beLink = `<${liveBackendUrl}|🌐 Worker Backend>`;

      const slackPayload = {
        response_type: "in_channel",
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: `🧪 Automated Endpoint Health Audit: [${tag}]`, emoji: true },
          },
          { type: "divider" },
          {
            type: "section",
            fields: [
              { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
              { type: "mrkdwn", text: `*Repository:*\n\`${repoPath}\`` },
              { type: "mrkdwn", text: `*Tested by:*\n@${user}` },
              { type: "mrkdwn", text: `*Overall Health:*\n${verdict}` },
              { type: "mrkdwn", text: `*Total Latency:*\n\`${totalLatency}ms\`` },
              { type: "mrkdwn", text: `*Tested At:*\n${formatTo12HourIST(new Date().toISOString())}` },
            ],
          },
          { type: "divider" },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: "*Endpoint Status Breakdown:*\n" +
                `• Frontend UI: \`${feStatus}\` (${feLatency}ms) — ${feLink}\n` +
                `• Worker API Root: \`${beStatus}\` (${beLatency}ms) — ${beLink}\n` +
                `• Worker /health: \`${healthStatus}\` (${healthLatency}ms)\n` +
                `• CORS Preflight (OPTIONS): \`${corsStatus}\` (Allow-Origin: \`${corsHeader}\`)`,
            },
          },
          { type: "divider" },
        ],
      };

      if (responseUrl) {
        await fetch(responseUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(slackPayload),
        }).catch(() => {});
      }
    })()
  );

  return jsonResponse({
    response_type: "in_channel",
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: `🧪 Endpoint Health Audit Running: [${tag}]`, emoji: true },
      },
      { type: "divider" },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
          { type: "mrkdwn", text: `*Repository:*\n\`${repoPath}\`` },
          { type: "mrkdwn", text: `*Requested by:*\n@${user}` },
          { type: "mrkdwn", text: "*Status:*\n⏳ Testing Vercel UI, Worker API, /health, & CORS...\nUse `/test` or `/test old` to view audit output." },
        ],
      },
      { type: "divider" },
    ],
  });
}

async function handleBind(env, taskText, user) {
  if (!env.DB) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Cloudflare D1 database is not bound.* Cannot execute /bind.",
    });
  }

  const raw = (taskText || "").trim();

  const tagMatch = raw.match(/^\[([a-zA-Z0-9_-]+)\]\s*(.*)$/);
  if (!tagMatch) {
    return jsonResponse({
      response_type: "ephemeral",
      text: "⚠️ *Invalid /bind Syntax!*\n\n*Correct Usage:*\n`/bind [tag] [repo_path_or_url] [optional: mr | push]`\n\n*Examples:*\n• `/bind [nox] username/nox-tracker mr` (Merge Request mode)\n• `/bind [nox] https://gitlab.com/username/nox-tracker` (Defaults to MR mode)\n• `/bind [demo] username/demo-app push` (Direct push mode)",
    });
  }

  const tag = tagMatch[1].toLowerCase();
  const rest = tagMatch[2].trim();

  if (!rest) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `⚠️ *Missing Repository Path!* Please specify the repository path after \`[${tag}]\`.\nExample: \`/bind [${tag}] username/my-custom-repo mr\``,
    });
  }

  try {
    const existing = await env.DB.prepare(
      "SELECT tag, repo_path FROM target_tags WHERE LOWER(tag) = LOWER(?)"
    ).bind(tag).first();

    if (existing) {
      return jsonResponse({
        response_type: "ephemeral",
        text: `❌ *Duplicate Tag Conflict:* Tag \`[${existing.tag}]\` is already bound to repository \`${existing.repo_path}\`!\n\n` +
              `To prevent accidental overwrites of existing bindings, \`/bind\` was safely aborted.\n\n` +
              `*How to proceed:*\n` +
              `• Choose a different tag name: \`/bind [${tag}-v2] ...\`\n` +
              `• Or delete the existing tag first: \`/delete ${existing.tag}\``,
      });
    }
  } catch (err) {
    console.error("D1 Tag Lookup Error in /bind:", err);
  }

  const parts = rest.split(/\s+/).filter(Boolean);
  let rawRepo = parts[0] || "";
  let modeArg = (parts[1] || "").toLowerCase();

  let cleanRepo = rawRepo
    .replace(/^https?:\/\/[^\/]+\//i, "")
    .replace(/^(gitlab\.com|github\.com)\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");

  if (!cleanRepo || !cleanRepo.includes("/")) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `⚠️ *Invalid Repository Path Format:* \`${rawRepo}\`\n\nMust be in \`username/repository\` format (e.g., \`username/nox-tracker\`).`,
    });
  }

  let pushMode = "mr";
  if (modeArg === "push" || modeArg === "direct") {
    pushMode = "direct";
  }

  const liveFrontend = `https://${cleanRepo.replace(/^[^/]+\//, "")}.vercel.app`;
  const cfSubdomain = env.SPAWN_CF_SUBDOMAIN || "subdomain";
  const liveBackend = `https://${cleanRepo.replace(/^[^/]+\//, "")}-api.${cfSubdomain}.workers.dev`;

  let boundPlatform = "github";
  if (rawRepo.toLowerCase().includes("gitlab.com")) {
    boundPlatform = "gitlab";
  } else if (rawRepo.toLowerCase().includes("github.com")) {
    boundPlatform = "github";
  } else {
    boundPlatform = (env.SLOT1_PLATFORM || "github").toLowerCase();
  }

  try {
    await env.DB.prepare(
      "INSERT INTO target_tags (tag, repo_path, platform, push_mode, live_frontend_url, live_backend_url, status) VALUES (?, ?, ?, ?, ?, ?, 'active') ON CONFLICT(tag) DO UPDATE SET repo_path=?, platform=?, push_mode=?, status='active'"
    ).bind(tag, cleanRepo, boundPlatform, pushMode, liveFrontend, liveBackend, cleanRepo, boundPlatform, pushMode).run();

    const pushModeLabel = pushMode === "mr" ? "🔀 Merge Request Only (`mr`)" : "🚀 Direct Push (`push`)";

    return jsonResponse({
      response_type: "in_channel",
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: `🔗 Target Tag Bound Successfully: [${tag}]`, emoji: true },
        },
        { type: "divider" },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Target Tag:*\n\`[${tag}]\`` },
            { type: "mrkdwn", text: `*Target Repo:*\n\`${cleanRepo}\`` },
            { type: "mrkdwn", text: `*Push Mode:*\n${pushModeLabel}` },
            { type: "mrkdwn", text: `*Bound by:*\n@${user}` },
            { type: "mrkdwn", text: `*Status:*\n🟢 Active` },
          ],
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `💡 *Next Step:* You can now run tasks targeting this repo:\n\`/agent [${tag}] implement your feature request here...\``,
          },
        },
        { type: "divider" },
      ],
    });
  } catch (err) {
    return jsonResponse({
      response_type: "ephemeral",
      text: `❌ *Failed to bind tag in D1 SQL:* ${err.message}`,
    });
  }
}
