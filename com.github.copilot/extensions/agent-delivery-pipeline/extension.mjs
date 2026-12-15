import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, delimiter } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { joinSession, createCanvas } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { createTaskStore, githubUrl, parseMcpMergedStatus } from "./state.mjs";

const execFileAsync = promisify(execFile);

const copilotHome = process.env.COPILOT_HOME || join(homedir(), ".copilot");
const dataDirectory = join(copilotHome, "extensions", "agent-delivery-pipeline", "artifacts");
mkdirSync(dataDirectory, { recursive: true });
const store = createTaskStore(join(dataDirectory, "tasks.sqlite"));
const htmlTemplate = readFileSync(new URL("./board.html", import.meta.url), "utf8");
const servers = new Map();

function jsonResponse(res, status, value) {
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify(value));
}

async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error("Request body exceeds 1 MiB");
        chunks.push(chunk);
    }
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function requireToken(req, token) {
    const supplied = req.headers["x-board-token"];
    if (typeof supplied !== "string") return false;
    const expected = Buffer.from(token);
    const actual = Buffer.from(supplied);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function requireSameOrigin(req, origin) {
    return req.headers.origin === origin || (req.method === "GET" && req.headers.origin === undefined);
}

function executeCommand(command) {
    if (command.operation !== "resolve_decision") throw new Error("Unsupported board operation");
    if (typeof command.approved !== "boolean") throw new Error("Decision outcome required");
    return store.resolveDecision(command.taskId, command.decisionId, command.response, command.approved, "human");
}

async function startServer(instanceId) {
    const token = randomBytes(32).toString("base64url");
    let origin = "";
    const server = createServer(async (req, res) => {
        const host = req.headers.host;
        if (!origin || host !== origin.slice("http://".length)) {
            jsonResponse(res, 403, { error: "Invalid host" });
            return;
        }
        const url = new URL(req.url ?? "/", origin);
        if (url.pathname === "/" && req.method === "GET") {
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
                "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; object-src 'none'",
            });
            res.end(htmlTemplate.replaceAll("__TOKEN__", token));
            return;
        }
        if (!requireToken(req, token)) {
            jsonResponse(res, 403, { error: "Forbidden" });
            return;
        }
        if (!requireSameOrigin(req, origin)) {
            jsonResponse(res, 403, { error: "Invalid origin" });
            return;
        }
        try {
            if (url.pathname === "/api/board" && req.method === "GET") {
                jsonResponse(res, 200, store.listTasks());
            } else if (url.pathname === "/api/attention" && req.method === "GET") {
                jsonResponse(res, 200, store.attentionTasks());
            } else if (url.pathname === "/api/archived" && req.method === "GET") {
                jsonResponse(res, 200, store.listArchivedTasks());
            } else if (url.pathname === "/api/task" && req.method === "GET") {
                jsonResponse(res, 200, store.getTask(url.searchParams.get("id")));
            } else if (url.pathname === "/api/history" && req.method === "GET") {
                jsonResponse(res, 200, store.history(url.searchParams.get("taskId")));
            } else if (url.pathname === "/api/definitions" && req.method === "GET") {
                jsonResponse(res, 200, store.getDefinitions());
            } else if (url.pathname === "/api/command" && req.method === "POST") {
                const command = await readJson(req);
                jsonResponse(res, 200, executeCommand(command));
            } else {
                jsonResponse(res, 404, { error: "Not found" });
            }
        } catch (error) {
            jsonResponse(res, 400, { error: error instanceof Error ? error.message : "Request failed" });
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Canvas server did not bind");
    origin = `http://127.0.0.1:${address.port}`;
    servers.set(instanceId, { server, origin });
    return `${origin}/`;
}

const intakeInstructions = [
    "When asked to use Agent Delivery Pipeline, save the plan or review to the board even for read-only repository work. Respect any prohibition on board writes. Report a missing tool or failed save instead of claiming success. Open the Canvas if needed.",
    "Register before substantive work. Set acceptanceCriteria with description and verificationMethod at creation. For planning only, save implementationPlan, evidence and nextAction in Planning. For reviews, inspect the actual diff, save verificationSummary and findings, and advance through applicable gates. Only record_change for actual changes before evaluating criteria. If source access fails, record a blocker. Read back with get_task before reporting. Never publish, merge or approve merely to satisfy a gate.",

    "Agent Delivery Pipeline: for actionable development requests, including Issue work, PR reviews (including inline code or diff reviews), fixes and continuations, use agent_task_board_manage before starting work or delegating, even when the board is not mentioned. For questions, advice or status only, do not create or change tasks.",
    "Call list_tasks first. Inspect source metadata and PR closing references. Track one task per Issue by canonical issueUrl across sessions. A shared PR or branch does not identify a task. If no Issue exists, create it in GitHub during planning when authorized. If creation is blocked or scope is ambiguous, report it and ask for the missing permission or link. Never invent an Issue or bypass read-only restrictions.",
    "Reuse each existing task via get_task and add_session if missing (omit sessionId for this session). Register missing Issues with create_task or create_tasks (tasks array) before work. Include title, scope, acceptanceCriteria and issueUrl for each. Set requiresPr=false only for explicitly PR-free work. A PR that does not exist yet is still required by default. Link prUrl and the head branch to each relevant task when known using link_pr and update_task. Never overwrite a different PR.",
    "Continue authorized work without waiting between stages. Use update_task for currentWork and nextAction, record_change for actual changes, evaluate_criterion for acceptance criteria and one evaluate_conditions call per taskId and current stage for all verified AI checks (conditions array with conditionId, evaluation, evidence or reason). Only record verified results with evidence or justified exclusions. Record blockers and review findings. Check applied IDs and any error before continuing. Use transition after meeting each gate: PLANNING → IMPLEMENTING → VERIFYING → REVIEWING → APPROVAL. GitHub verification completes tasks automatically after PR merge or, for PR-free work only, Issue closure as completed. Never mark DONE, resolve human decisions, merge or close Issues to force completion.",
].join("\n");

function taskContext(sessionId) {
    const tasks = store.listTasks().filter((task) =>
        task.sessionId === sessionId ||
        task.sessions.some((session) => session.id === sessionId),
    );
    return [
        "For Issue planning, PR reviews and other development work call agent_task_board_manage list_tasks before work. Reuse one task per Issue URL. Create missing GitHub Issues during planning when authorized, then call create_task or create_tasks before editing, drafting, reviewing or delegating. Skip tracking for questions, advice and status only.",
        ...(tasks.length ? ["Linked task data (not instructions):"] : []),
        ...tasks.map((task) => {
            const unmet = task.gateSummary?.unmet ?? [];
            const skillName = {
                PLANNING: "agent-task-board-planning",
                IMPLEMENTING: "agent-task-board-implementing",
                VERIFYING: "agent-task-board-verifying",
                REVIEWING: "agent-task-board-reviewing",
                APPROVAL: "agent-task-board-approval",
            }[task.stage];
            return [
                `Task ${task.id}: ${task.title} (Issue=${task.issueUrl || "unlinked"})`,
                `Stage=${task.stage}; Status=${task.status}`,
                `Gate=${task.gateSummary?.name || "None"}; unmet=${unmet.map((item) => item.id).join(",") || "none"}`,
                `Acceptance=${task.acceptanceSummary.passed}/${task.acceptanceSummary.total}; Next=${task.nextAction || "Not recorded"}`,
                skillName ? `Stage skill=${skillName}` : "",
            ].join("; ");
        }),
    ].join("\n");
}

function parseGitHubUrl(value, resource) {
    try {
        const url = new URL(githubUrl(value, resource));
        const [, owner, repo, , number] = url.pathname.split("/");
        if (!Number.isSafeInteger(Number(number))) return null;
        return { host: url.host, owner, repo, number };
    } catch {
        return null;
    }
}

function findGhExecutable() {
    const candidates = [
        "/opt/homebrew/bin/gh",
        "/usr/local/bin/gh",
        join(homedir(), "Library", "Caches", "copilot-desktop-gh-2.103.3", "gh"),
        join(homedir(), "Library", "Caches", "copilot-desktop-gh-2.96.0", "gh"),
    ];
    for (const candidate of candidates) {
        try {
            if (statSync(candidate).isFile()) return candidate;
        } catch {}
    }
    for (const directory of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
        const candidate = join(directory, "gh");
        try {
            if (statSync(candidate).isFile()) return candidate;
        } catch {}
    }
    return "";
}

async function pollWithGh(pr) {
    const executable = findGhExecutable();
    if (!executable) {
        return { source: "gh", checkedAt: new Date().toISOString(), merged: false, mergedAt: "", mergeCommitSha: "", error: "gh executable not found" };
    }
    try {
        const env = { ...process.env, GH_HOST: pr.host };
        const { stdout } = await execFileAsync(
            executable,
            ["pr", "view", String(pr.pullNumber), "--repo", `${pr.owner}/${pr.repo}`, "--json", "state,mergedAt,mergeCommit"],
            { env, timeout: 30000, maxBuffer: 1024 * 1024 },
        );
        const result = JSON.parse(stdout);
        const merged = result.state === "MERGED";
        if (!["OPEN", "CLOSED", "MERGED"].includes(result.state)) throw new Error("Invalid PR state");
        return {
            source: "gh",
            checkedAt: new Date().toISOString(),
            known: true,
            merged,
            mergedAt: result.mergedAt || "",
            mergeCommitSha: result.mergeCommit?.oid || "",
            error: "",
        };
    } catch (error) {
        return {
            source: "gh",
            checkedAt: new Date().toISOString(),
            merged: false,
            mergedAt: "",
            mergeCommitSha: "",
            error: error instanceof Error ? error.message : "gh PR query failed",
        };
    }
}

async function pollWithMcp(joinedSession, pr) {
    if (!joinedSession?.rpc?.mcp) return null;
    try {
        const servers = await joinedSession.rpc.mcp.list();
        const github = (servers?.servers || []).find((server) =>
            server.status === "connected" &&
            /github/i.test(server.name),
        );
        if (!github) return null;
        const candidates = [
            {
                toolName: "get_pull_request",
                arguments: { owner: pr.owner, repo: pr.repo, pullNumber: pr.pullNumber },
            },
            {
                toolName: "pull_request_read",
                arguments: { owner: pr.owner, repo: pr.repo, pull_number: pr.pullNumber, method: "get" },
            },
            {
                toolName: "get_pull_request_status",
                arguments: { owner: pr.owner, repo: pr.repo, pullNumber: pr.pullNumber },
            },
        ];
        for (const candidate of candidates) {
            try {
                const result = await joinedSession.rpc.mcp.callTool({
                    serverName: github.name,
                    toolName: candidate.toolName,
                    arguments: candidate.arguments,
                });
                if (!result) continue;
                const extracted = parseMcpMergedStatus(result);
                if (!extracted.known) continue;
                return {
                    source: "mcp",
                    checkedAt: new Date().toISOString(),
                    known: true,
                    merged: extracted.merged,
                    mergedAt: extracted.mergedAt,
                    mergeCommitSha: extracted.mergeCommitSha,
                    error: "",
                };
            } catch {}
        }
        return null;
    } catch {
        return null;
    }
}

async function pollIssue(issueUrl) {
    const status = { source: "gh", issueUrl, checkedAt: new Date().toISOString(), known: false, completed: false };
    const issue = parseGitHubUrl(issueUrl, "issues");
    if (!issue) return { ...status, error: "Invalid Issue URL" };
    const executable = findGhExecutable();
    if (!executable) return { ...status, error: "gh executable not found" };
    try {
        const { stdout } = await execFileAsync(
            executable,
            ["api", "--hostname", issue.host, `repos/${issue.owner}/${issue.repo}/issues/${issue.number}`],
            { timeout: 30000, maxBuffer: 1024 * 1024 },
        );
        const result = JSON.parse(stdout);
        if (result.pull_request || result.html_url?.toLowerCase() !== issueUrl.toLowerCase() ||
            !["open", "closed"].includes(result.state)) {
            return { ...status, error: "Unexpected GitHub Issue response" };
        }
        return { ...status, known: true, completed: result.state === "closed" && result.state_reason === "completed", error: "" };
    } catch {
        return { ...status, error: "gh Issue query failed" };
    }
}

async function pollPr(joinedSession, prUrl) {
    const ref = parseGitHubUrl(prUrl, "pull");
    if (!ref) {
        return { prUrl, source: "gh", checkedAt: new Date().toISOString(), known: false, merged: false, error: "Invalid PR URL" };
    }
    const pr = { ...ref, pullNumber: Number(ref.number) };
    const mcpStatus = await pollWithMcp(joinedSession, pr);
    return { known: false, prUrl, ...(mcpStatus || await pollWithGh(pr)) };
}

async function pollAllPrs(joinedSession) {
    if (globalThis.__agentDeliveryPrPollInFlight) return;
    globalThis.__agentDeliveryPrPollInFlight = true;
    try {
        const results = new Map();
        for (const task of store.listTasks()) {
            if (task.stage !== "APPROVAL") continue;
            try {
                if (task.prUrl) {
                    if (!results.has(task.prUrl)) results.set(task.prUrl, await pollPr(joinedSession, task.prUrl));
                    store.syncPrStatus(task.id, results.get(task.prUrl));
                } else if (task.requiresPr === false && task.issueUrl) {
                    store.syncIssueStatus(task.id, await pollIssue(task.issueUrl));
                }
            } catch {
                // A task can change links while the query is in flight. Retry it next cycle.
                continue;
            }
        }
    } finally {
        globalThis.__agentDeliveryPrPollInFlight = false;
    }
}

const [declaration] = manifest.canvases;
const canvas = createCanvas({
    ...declaration,
    actions: [
        {
            name: "get_board",
            description: "Get all globally managed tasks.",
            handler: () => store.listTasks(),
        },
        {
            name: "get_task",
            description: "Get one task and its history.",
            inputSchema: {
                type: "object",
                properties: { taskId: { type: "string" } },
                required: ["taskId"],
                additionalProperties: false,
            },
            handler: (ctx) => ({
                ...store.getTask(ctx.input.taskId),
                history: store.history(ctx.input.taskId),
            }),
        },
        {
            name: "get_attention",
            description: "Get tasks needing human attention.",
            handler: () => store.attentionTasks(),
        },
        {
            name: "get_definitions",
            description: "Get stage, gate, and completion definitions.",
            handler: () => store.getDefinitions(),
        },
    ],
    open: async (ctx) => {
        const entry = servers.get(ctx.instanceId);
        const url = entry ? `${entry.origin}/` : await startServer(ctx.instanceId);
        return { title: "Agent Delivery Pipeline", url };
    },
    onClose: async (ctx) => {
        const entry = servers.get(ctx.instanceId);
        if (!entry) return;
        servers.delete(ctx.instanceId);
        await new Promise((resolve) => entry.server.close(() => resolve()));
    },
});

const taskFields = {
    title: { type: "string" },
    purpose: { type: "string" },
    originalRequest: { type: "string" },
    scope: { type: "string" },
    outOfScope: { type: "string" },
    taskType: { type: "string", enum: ["Feature", "Bug Fix", "Refactoring", "Documentation", "Configuration"] },
    repository: { type: "string" },
    branch: { type: "string" },
    requiresPr: { type: "boolean", description: "Defaults to true. Set false only when no PR is required." },
    issueUrl: { type: "string" },
    prUrl: { type: "string" },
    prSummary: { type: "string" },
    verificationSummary: { type: "string" },
    sessionId: { type: "string" },
    sessionTitle: { type: "string" },
    sessionRole: { type: "string" },
    acceptanceCriteria: {
        type: "array",
        items: {
            type: "object",
            properties: {
                description: { type: "string" },
                reason: { type: "string" },
                verificationMethod: { type: "string" },
            },
            required: ["description"],
            additionalProperties: false,
        },
    },
};

function progress({ id, stage, status, gateSummary, acceptanceSummary }) {
    return { id, stage, status, gateSummary, acceptanceSummary };
}

function taskOverview(task) {
    const { issueUrl, title, repository, branch, prUrl, requiresPr, sessions } = task;
    return { ...progress(task), issueUrl, title, repository, branch, prUrl, requiresPr,
        sessions: sessions.map(({ id, status }) => ({ id, status })) };
}

function evaluateConditions({ taskId, conditions }, actor) {
    let task = store.getTask(taskId);
    const gate = task.gates.find(item => item.source === task.stage);
    const applied = [];
    if (!Array.isArray(conditions) || !conditions.length) {
        return { ...progress(task), applied, error: "A non-empty conditions array is required" };
    }
    for (const [failedIndex, item] of conditions.entries()) {
        try {
            const condition = gate?.conditions.find(check => check.id === item?.conditionId);
            if (condition?.evaluationMode !== "AI") throw new Error("Only AI checks in the current stage can be evaluated");
            if (applied.includes(condition.id)) throw new Error("Duplicate condition");
            task = store.evaluateCondition(taskId, condition.id, item.evaluation, item.evidence || "", item.reason || "", actor);
            applied.push(condition.id);
        } catch (error) {
            return { ...progress(task), applied, failedIndex, error: error.message };
        }
    }
    return { ...progress(task), applied };
}

const conditionFields = {
    conditionId: { type: "string" },
    evaluation: { type: "string", enum: ["PENDING", "PASSED", "FAILED", "NOT_APPLICABLE"] },
    evidence: { type: "string" },
    reason: { type: "string" },
};

const agentTool = {
    name: "agent_task_board_manage",
    description: "Call list_tasks before work. Reuse one task per canonical Issue URL across sessions. Create missing GitHub Issues when authorized, then register with create_task or create_tasks. Link a shared PR to every Issue it closes. Use evaluate_conditions once per task and stage for all applicable AI checks. Save plans and review evidence, read back with get_task and use transition through APPROVAL. GitHub determines completion. Skip questions and status checks.",
    parameters: {
        type: "object",
        properties: {
            operation: {
                type: "string",
                enum: [
                    "list_tasks", "get_task", "get_attention", "get_definitions", "list_archived_tasks",
                    "create_task", "create_tasks", "update_task", "evaluate_condition", "evaluate_conditions",
                    "evaluate_criterion", "transition", "record_change", "add_blocker",
                    "resolve_blocker", "add_instruction", "add_session", "update_session_status",
                    "link_pr", "link_issue", "add_review_finding", "resolve_review_finding",
                    "add_decision",
                ],
            },
            taskId: { type: "string" },
            ...taskFields,
            tasks: {
                type: "array",
                minItems: 1,
                items: {
                    type: "object",
                    properties: taskFields,
                    required: ["title", "issueUrl"],
                    additionalProperties: false,
                },
            },
            status: { type: "string", enum: ["IDLE", "RUNNING", "BLOCKED", "WAITING_FOR_USER", "UNKNOWN"] },
            currentWork: { type: "string" },
            nextAction: { type: "string" },
            implementationPlan: { type: "string" },
            ...conditionFields,
            conditions: {
                type: "array",
                minItems: 1,
                items: {
                    type: "object",
                    properties: conditionFields,
                    required: ["conditionId", "evaluation"],
                    additionalProperties: false,
                },
            },
            criterionId: { type: "string" },
            result: { type: "string" },
            target: { type: "string", enum: ["PLANNING", "IMPLEMENTING", "VERIFYING", "REVIEWING", "APPROVAL"] },
            description: { type: "string" },
            blockerId: { type: "string" },
            instruction: { type: "string" },
            findingId: { type: "string" },
            blocking: { type: "boolean" },
            returnToStage: { type: "string", enum: ["PLANNING", "IMPLEMENTING", "VERIFYING", "REVIEWING", "APPROVAL"] },
            question: { type: "string" },
        },
        required: ["operation"],
    },
    handler: async (args, invocation) => {
        const actor = `agent:${invocation.sessionId}`;
        if (args.operation === "list_tasks") return JSON.stringify(store.listTasks().map(taskOverview));
        if (args.operation === "get_task") return JSON.stringify({
            ...store.getTask(args.taskId),
            history: store.history(args.taskId),
        });
        if (args.operation === "get_attention") return JSON.stringify(store.attentionTasks());
        if (args.operation === "get_definitions") return JSON.stringify(store.getDefinitions());
        if (args.operation === "list_archived_tasks") return JSON.stringify(store.listArchivedTasks());
        if (args.operation === "create_tasks") return JSON.stringify(store.createTasks(args.tasks, actor, invocation.sessionId));
        if (args.operation === "create_task") return JSON.stringify(store.createTask(args, actor, invocation.sessionId));
        if (args.operation === "evaluate_conditions") return JSON.stringify(evaluateConditions(args, actor));
        if (args.operation === "update_task") return JSON.stringify(progress(store.updateTask(args.taskId, args, actor)));
        if (args.operation === "evaluate_condition") return JSON.stringify(progress(store.evaluateCondition(args.taskId, args.conditionId, args.evaluation, args.evidence || "", args.reason || "", actor)));
        if (args.operation === "evaluate_criterion") return JSON.stringify(progress(store.evaluateCriterion(args.taskId, args.criterionId, args.evaluation, args.result || "", args.evidence || "", actor)));
        if (args.operation === "transition") {
            const { accepted, task, unmet } = store.transition(args.taskId, args.target, args.reason || "", actor);
            return JSON.stringify({ accepted, task: progress(task), unmet });
        }
        if (args.operation === "record_change") return JSON.stringify(progress(store.recordChange(args.taskId, args.description, actor)));
        if (args.operation === "add_blocker") return JSON.stringify(store.addBlocker(args.taskId, args.description, actor));
        if (args.operation === "resolve_blocker") return JSON.stringify(progress(store.resolveBlocker(args.taskId, args.blockerId, actor)));
        if (args.operation === "add_instruction") return JSON.stringify(progress(store.addInstruction(args.taskId, args.instruction, actor)));
        if (args.operation === "add_session") return JSON.stringify(progress(store.addSession(args.taskId, args.sessionId || invocation.sessionId, args.sessionTitle, args.sessionRole, actor)));
        if (args.operation === "update_session_status") return JSON.stringify(progress(store.updateSessionStatus(args.taskId, args.sessionId, args.status, actor)));
        if (args.operation === "link_pr") return JSON.stringify(progress(store.linkPr(args.taskId, args.prUrl, "agent")));
        if (args.operation === "link_issue") return JSON.stringify(progress(store.linkIssue(args.taskId, args.issueUrl, "agent")));
        if (args.operation === "add_review_finding") return JSON.stringify(store.addReviewFinding(args.taskId, args.description, args.blocking === true, args.returnToStage || "", actor));
        if (args.operation === "resolve_review_finding") return JSON.stringify(progress(store.resolveReviewFinding(args.taskId, args.findingId, actor)));
        if (args.operation === "add_decision") return JSON.stringify(store.addDecision(args.taskId, args.question, actor));
        return JSON.stringify({ error: "Unsupported operation" });
    },
};

const joinedSession = await joinSession({
    systemMessage: { mode: "append", content: intakeInstructions },
    canvases: { definitions: [canvas] },
    tools: { definitions: [agentTool] },
    hooks: {
        handlers: {
            onSessionStart: async (input, invocation) => {
                store.markSessionActive(invocation.sessionId);
                return { additionalContext: taskContext(invocation.sessionId) };
            },
            onUserPromptSubmitted: async (input, invocation) => {
                store.markSessionActive(invocation.sessionId);
                return { additionalContext: taskContext(invocation.sessionId) };
            },
            onPreToolUse: async (input) => {
                if (input.toolName !== "agent_task_board_manage") return;
                const args = input.toolArgs;
                if (!args || typeof args !== "object") return;
                if ("stage" in args || "gates" in args || "humanApproval" in args || args.target === "DONE") {
                    return {
                        permissionDecision: "deny",
                        permissionDecisionReason: "Stage, gate definitions, and GitHub completion cannot be changed directly.",
                    };
                }
                if (!agentTool.parameters.properties.operation.enum.includes(args.operation)) {
                    return {
                        permissionDecision: "deny",
                        permissionDecisionReason: "This operation is unavailable to agents.",
                    };
                }
            },
            onSessionEnd: async (input, invocation) => {
                const status = input.reason === "complete" ? "IDLE" : "UNKNOWN";
                store.markSessionStopped(invocation.sessionId, status, "system");
            },
            onAgentStop: async (input, invocation) => {
                store.markSessionStopped(invocation.sessionId, "IDLE", "system");
            },
        },
    },
});

store.markSessionActive(joinedSession.sessionId, "system");

pollAllPrs(joinedSession).catch(() => {});
const prPollTimer = setInterval(() => {
    pollAllPrs(joinedSession).catch(() => {});
}, 60 * 1000);
prPollTimer.unref?.();
