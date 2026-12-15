import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Capture the actual extension registration without a Desktop process or an SDK install.
test("Issue-based intake from a fresh session through a linked PR", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "adp-intake-"));
    const previous = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = home;
    t.after(() => {
        if (previous === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = previous;
        rmSync(home, { recursive: true, force: true });
    });
    const sdk = "data:text/javascript," + encodeURIComponent(`
        export let registration;
        export const createCanvas = options => options;
        export function joinSession(options) {
            registration = options;
            return { sessionId: "first" };
        }
    `);
    const gh = "data:text/javascript," + encodeURIComponent(`
        export const calls = [];
        export const issue = { html_url: "https://github.com/example/demo/issues/9", state: "closed", state_reason: "not_planned" };
        export const pr = { state: "CLOSED" };
        export function execFile() {}
        execFile[Symbol.for("nodejs.util.promisify.custom")] = async (_, args) => {
            calls.push(args);
            return { stdout: JSON.stringify(args[0] === "api" ? issue : pr) };
        };
    `);
    const resolver = registerHooks({
        resolve(name, context, next) {
            if (name === "@microsoft/copilot-sdk/extension") return { url: sdk, shortCircuit: true };
            if (name === "node:child_process") return { url: gh, shortCircuit: true };
            return next(name, context);
        },
    });
    let poll;
    const interval = t.mock.method(globalThis, "setInterval", callback => {
        poll = callback;
        return {};
    });
    try {
        await import("./extension.mjs");
    } finally {
        interval.mock.restore();
        resolver.deregister();
    }
    const { registration } = await import(sdk);
    assert.equal(registration.systemMessage.mode, "append");
    // Check operation and field names rather than specific prompt sentences.
    for (const term of ["issueUrl", "implementationPlan", "nextAction", "prUrl", "add_session", "verificationSummary", "get_task"]) {
        assert.ok(registration.systemMessage.content.includes(term), `Missing guidance for ${term}`);
    }
    assert.match(registration.systemMessage.content, /reuse|existing task/i);
    const hooks = registration.hooks.handlers;
    const tool = registration.tools.definitions.find(item => item.name === "agent_task_board_manage");
    const call = async (operation, args = {}, sessionId = "first") =>
        JSON.parse(await tool.handler({ operation, ...args }, { sessionId }));

    // The hooks supply instructions. Only explicit tool calls should create records.
    const start = await hooks.onSessionStart({}, { sessionId: "first" });
    const prompt = await hooks.onUserPromptSubmitted({ prompt: "Fix issue #7" }, { sessionId: "first" });
    for (const { additionalContext } of [start, prompt]) {
        assert.match(additionalContext, /Issue/i);
        assert.match(additionalContext, /list_tasks/);
        assert.match(additionalContext, /create_task/);
    }
    assert.deepEqual(await call("list_tasks"), []);

    const repository = "example/demo";
    const issueUrl = "https://github.com/example/demo/issues/7";
    const prUrl = "https://github.com/example/demo/pull/12";
    const { id: taskId, acceptanceCriteria } = await call("create_task", {
        repository, issueUrl, title: "Fix import",
        acceptanceCriteria: [{ description: "Identify failing input", verificationMethod: "Inspect fixture" }],
    });
    const implementationPlan = "Reject invalid headers before parsing rows.";
    await call("update_task", { taskId, implementationPlan, nextAction: "Review the parser change" });
    const evidence = "Fixture line 1 has a missing header";
    await call("evaluate_criterion", {
        taskId, criterionId: acceptanceCriteria[0].id, evaluation: "PASSED", evidence,
    });
    const second = { sessionId: "second" };
    const unrelated = await hooks.onSessionStart({}, second);
    assert.ok(!unrelated.additionalContext.includes(taskId));
    await call("add_session", { taskId }, second.sessionId);
    await call("update_task", { taskId, branch: "fix/import" }, second.sessionId);
    await call("link_pr", { taskId, prUrl }, second.sessionId);
    const linked = await hooks.onUserPromptSubmitted({ prompt: "Continue the fix" }, second);
    assert.ok(linked.additionalContext.includes(taskId));
    assert.match(linked.additionalContext, /PLANNING/);
    const tasks = await call("list_tasks");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, taskId);
    assert.equal(tasks[0].issueUrl, issueUrl);
    assert.equal(tasks[0].branch, "fix/import");
    assert.equal(tasks[0].prUrl, prUrl);
    assert.equal(tasks[0].stage, "PLANNING");
    assert.equal(tasks[0].requiresPr, true);
    assert.deepEqual(tasks[0].sessions.map(session => session.id), ["first", "second"]);
    for (const field of ["gates", "history", "acceptanceCriteria", "implementationPlan"]) {
        assert.ok(!(field in tasks[0]), `list_tasks should omit ${field}`);
    }
    await assert.rejects(call("create_task", {
        repository, issueUrl, title: "Duplicate", branch: "docs/import",
        prUrl: "https://github.com/example/demo/pull/13",
    }, "third"));
    const [other, investigation] = await call("create_tasks", { tasks: [
        { repository, title: "Document import format", issueUrl: "https://github.com/example/demo/issues/8", prUrl },
        { repository, title: "Investigate failures", issueUrl: "https://github.com/example/demo/issues/9", requiresPr: false,
          acceptanceCriteria: [{ description: "Find cause", verificationMethod: "Inspect logs" }] },
    ] }, "third");
    assert.equal(other.prUrl, prUrl);
    assert.equal(investigation.requiresPr, false);
    assert.equal((await call("list_tasks")).length, 3);
    const original = await call("get_task", { taskId }, second.sessionId);
    assert.equal(original.prUrl, prUrl);
    assert.equal(original.implementationPlan, implementationPlan);
    assert.equal(original.acceptanceCriteria[0].evidence, evidence);
    assert.equal(original.acceptanceCriteria[0].evaluation, "PASSED");
    assert.deepEqual(original.sessions.map(session => session.id), ["first", "second"]);
    assert.deepEqual(other.sessions.map(session => session.id), ["third"]);
    const third = await hooks.onSessionStart({}, { sessionId: "third" });
    assert.ok(third.additionalContext.includes(other.id));
    assert.ok(!third.additionalContext.includes(taskId));

    // A batch retains successful writes, identifies the first failure and skips later items.
    const schema = tool.parameters.properties;
    assert.ok(schema.operation.enum.includes("evaluate_conditions"));
    assert.equal(schema.conditions.type, "array");
    const partial = await call("evaluate_conditions", { taskId: other.id, conditions: [
        { conditionId: "P-04", evaluation: "NOT_APPLICABLE", reason: "No exclusions" },
        { conditionId: "P-02", evaluation: "PASSED" },
        { conditionId: "P-03", evaluation: "PASSED", evidence },
    ] });
    assert.deepEqual(partial.applied, ["P-04"]);
    assert.equal(partial.failedIndex, 1);
    assert.match(partial.error, /evidence/i);
    const saved = await call("get_task", { taskId: other.id });
    const planning = saved.gates[0].conditions;
    assert.equal(planning.find(item => item.id === "P-04").reason, "No exclusions");
    for (const id of ["P-02", "P-03"]) {
        assert.equal(planning.find(item => item.id === id).evaluation, "PENDING");
    }
    const future = await call("evaluate_conditions", { taskId: other.id, conditions: [
        { conditionId: "I-01", evaluation: "PASSED", evidence },
    ] });
    assert.deepEqual(future.applied, []);
    assert.ok(future.error);

    const pending = await call("add_decision", { taskId, question: "Use the new parser?" });
    const command = { operation: "resolve_decision", taskId, decisionId: pending.decisions[0].id,
        response: "Keep the existing parser", approved: false };
    const [canvas] = registration.canvases.definitions;
    const instance = { instanceId: "decision-test" };
    const { url } = await canvas.open(instance);
    t.after(() => canvas.onClose(instance));
    const html = await (await fetch(url)).text();
    const token = html.match(/const token = "([^"]+)"/)[1];
    const request = (body, origin) => fetch(new URL("/api/command", url), {
        method: "POST", headers: { origin, "x-board-token": token, "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    const origin = new URL(url).origin;
    assert.equal((await request(command, "https://example.com")).status, 403);
    assert.equal((await request({ operation: "confirm_pr_merged", taskId }, origin)).status, 400);
    assert.equal((await request(command, origin)).status, 200);
    const [resolved] = (await call("get_task", { taskId })).decisions;
    assert.equal(resolved.status, "RESOLVED");
    assert.equal(resolved.approved, false);
    assert.equal(resolved.response, command.response);

    assert.equal((await call("approve_completion", { taskId })).error, "Unsupported operation");
    for (const toolArgs of [command, { operation: "update_task", stage: "DONE" }]) {
        const result = await hooks.onPreToolUse({ toolName: tool.name, toolArgs });
        assert.equal(result.permissionDecision, "deny");
    }

    // Drive the real timer callback with local GitHub CLI responses.
    const { calls, issue, pr } = await import(gh);
    const previousPath = process.env.PATH;
    writeFileSync(join(home, "gh"), "test stub");
    process.env.PATH = home;
    t.after(() => { process.env.PATH = previousPath; });
    for (const task of [original, investigation]) {
        const taskId = task.id;
        for (const [index, target] of ["IMPLEMENTING", "VERIFYING", "REVIEWING", "APPROVAL"].entries()) {
            const conditions = task.gates[index].conditions.map(({ id }) => ({ conditionId: id, evaluation: "PASSED", evidence }));
            const batch = await call("evaluate_conditions", { taskId, conditions });
            assert.equal(batch.id, taskId);
            assert.deepEqual(batch.applied, conditions.map(item => item.conditionId));
            assert.ok(!batch.error && !batch.gates && !batch.history);
            assert.equal(batch.stage, task.gates[index].source);
            assert.equal((await call("transition", { taskId, target })).accepted, true);
        }
        const mechanical = await call("evaluate_conditions", { taskId, conditions: [
            { conditionId: "C-06", evaluation: "PASSED", evidence },
        ] });
        assert.deepEqual(mechanical.applied, []);
        assert.ok(mechanical.error);
        await call("evaluate_criterion", { taskId, criterionId: task.acceptanceCriteria[0].id, evaluation: "PASSED", evidence });
        if (task.prUrl) await call("evaluate_condition", { taskId, conditionId: "C-04", evaluation: "PASSED", evidence });
    }
    const tick = async () => {
        poll();
        await new Promise(resolve => setImmediate(resolve));
        return Promise.all([original, investigation].map(async task => (await call("get_task", { taskId: task.id })).stage));
    };
    assert.deepEqual(await tick(), ["APPROVAL", "APPROVAL"]);
    assert.ok(calls.some(args => args.includes("repos/example/demo/issues/9")));
    assert.ok(calls.some(args => args.includes("12") && args.includes("example/demo")));
    issue.state_reason = "completed";
    issue.pull_request = {};
    assert.deepEqual(await tick(), ["APPROVAL", "APPROVAL"]);
    delete issue.pull_request;
    pr.state = "MERGED";
    assert.deepEqual(await tick(), ["DONE", "DONE"]);
});
