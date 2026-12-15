import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Capture the actual extension registration without a Desktop process or an SDK install.
test("merge-unit intake from a fresh session through a linked PR", async (t) => {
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
    const resolver = registerHooks({
        resolve(name, context, next) {
            if (name === "@microsoft/copilot-sdk/extension") return { url: sdk, shortCircuit: true };
            return next(name, context);
        },
    });
    try {
        await import("./extension.mjs");
    } finally {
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
        assert.match(additionalContext, /merge/i);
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
    const other = await call("create_task", {
        repository, issueUrl, title: "Document import format",
        branch: "docs/import", prUrl: "https://github.com/example/demo/pull/13",
    }, "third");
    assert.notEqual(other.id, taskId);
    assert.equal((await call("list_tasks")).filter(task => task.issueUrl === issueUrl).length, 2);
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

    for (const toolArgs of [{ operation: "approve_completion" }, { operation: "update_task", stage: "DONE" }]) {
        const result = await hooks.onPreToolUse({ toolName: tool.name, toolArgs });
        assert.equal(result.permissionDecision, "deny");
    }
});
