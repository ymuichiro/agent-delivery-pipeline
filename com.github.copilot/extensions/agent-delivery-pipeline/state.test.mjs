import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createTaskStore, parseMcpMergedStatus } from "./state.mjs";

function temporaryStore(t) {
    const directory = mkdtempSync(join(tmpdir(), "agent-delivery-pipeline-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const store = createTaskStore(join(directory, "tasks.sqlite"));
    t.after(() => store.close());
    return { store, databasePath: join(directory, "tasks.sqlite") };
}

let issueNumber = 0;
const prUrl = "https://github.com/owner/repo/pull/123";

function createTask(store, title = "Test task", options = {}) {
    return store.createTask({
        title,
        purpose: "Verify the task state manager",
        scope: "State manager behavior",
        taskType: "Feature",
        repository: "owner/repo",
        issueUrl: `https://github.com/owner/repo/issues/${++issueNumber}`,
        ...options,
        acceptanceCriteria: [{
            description: "The state transition is enforced",
            reason: "Required by the formal specification",
            verificationMethod: "Node behavior test",
        }],
    }, "agent:test", "session:test");
}

function passGate(store, taskId, gateId) {
    const task = store.getTask(taskId);
    const gate = task.gates.find((item) => item.id === gateId);
    for (const condition of gate.conditions) {
        const evaluation = condition.id === "P-04" ? "NOT_APPLICABLE" : "PASSED";
        const evidence = evaluation === "PASSED" ? `Evidence for ${condition.id}` : "";
        const reason = evaluation === "NOT_APPLICABLE" ? "No out-of-scope item applies" : "";
        store.evaluateCondition(taskId, condition.id, evaluation, evidence, reason, "agent:test");
    }
}

test("global task store creates, updates, and deletes tasks", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.equal(store.listTasks().length, 1);

    const updated = store.updateTask(task.id, {
        title: "Updated task",
        stage: "DONE",
        nextAction: "Continue implementation",
    }, "agent:test");
    assert.equal(updated.title, "Updated task");
    assert.equal(updated.stage, "PLANNING");
    assert.equal(store.getTask(task.id).nextAction, "Continue implementation");

    assert.equal(store.deleteTask(task.id, "human").deleted, true);
    assert.equal(store.listTasks().length, 0);
});

test("five gates contain all 36 formal conditions", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.deepEqual(task.gates.map((gate) => gate.conditions.length), [9, 7, 7, 8, 5]);
    assert.deepEqual(task.gates.map((gate) => gate.id), ["planning", "implementation", "verification", "review", "completion"]);
});

test("stage transition rejects Planning Gate before evaluation", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    const result = store.transition(task.id, "IMPLEMENTING", "Ready", "agent:test");
    assert.equal(result.accepted, false);
    assert.equal(store.getTask(task.id).stage, "PLANNING");
    assert.ok(result.unmet.length > 0);
});

test("Planning Gate passes and transitions to IMPLEMENTING", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    const result = store.transition(task.id, "IMPLEMENTING", "Plan complete", "agent:test");
    assert.equal(result.accepted, true);
    assert.equal(store.getTask(task.id).stage, "IMPLEMENTING");
});

test("Implementation Gate rejects until all conditions are passed", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    const result = store.transition(task.id, "VERIFYING", "", "agent:test");
    assert.equal(result.accepted, false);
    assert.equal(store.getTask(task.id).stage, "IMPLEMENTING");
});

test("Implementation and Verification gates can pass in sequence", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    assert.equal(store.transition(task.id, "VERIFYING", "", "agent:test").accepted, true);
    passGate(store, task.id, "verification");
    assert.equal(store.transition(task.id, "REVIEWING", "", "agent:test").accepted, true);
});

test("Review Gate can pass and enter APPROVAL", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    assert.equal(store.transition(task.id, "APPROVAL", "", "agent:test").accepted, true);
});

test("returning to an earlier stage requires a reason", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    assert.throws(() => store.transition(task.id, "PLANNING", "", "agent:test"), /reason is required/i);
    assert.equal(store.transition(task.id, "PLANNING", "Scope changed", "agent:test").accepted, true);
});

test("record_change invalidates downstream verification and approval", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.recordChange(task.id, "Updated implementation", "agent:test");
    const updated = store.getTask(task.id);
    assert.equal(updated.stage, "VERIFYING");
    assert.equal(updated.gates.find((gate) => gate.id === "verification").conditions.every((condition) => condition.evaluation === "PENDING"), true);
});

test("blocker registration blocks work and resolution restores running state", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    const blocked = store.addBlocker(task.id, "Test environment unavailable", "agent:test");
    assert.equal(blocked.status, "BLOCKED");
    const blocker = store.getTask(task.id).blockers[0];
    const resolved = store.resolveBlocker(task.id, blocker.id, "agent:test");
    assert.equal(resolved.status, "RUNNING");
});

test("blocking review finding returns task to IMPLEMENTING", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    const result = store.addReviewFinding(task.id, "Implementation defect", true, "IMPLEMENTING", "agent:test");
    assert.equal(result.stage, "IMPLEMENTING");
    assert.equal(result.reviewFindings[0].blocking, true);
});

test("PASS evaluation requires evidence", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.evaluateCondition(task.id, "P-01", "PASSED", "", "", "agent:test"), /requires evidence/i);
});

test("NOT_APPLICABLE requires a reason", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.evaluateCondition(task.id, "P-04", "NOT_APPLICABLE", "", "", "agent:test"), /requires a reason/i);
});

function prepareCompletion(store, task) {
    for (const [gate, target] of [
        ["planning", "IMPLEMENTING"], ["implementation", "VERIFYING"],
        ["verification", "REVIEWING"], ["review", "APPROVAL"],
    ]) {
        passGate(store, task.id, gate);
        assert.equal(store.transition(task.id, target, "", "agent:test").accepted, true);
    }
    store.evaluateCriterion(task.id, task.acceptanceCriteria[0].id, "PASSED", "Passed", "Evidence", "agent:test");
    if (task.prUrl) store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
}

function merge(store, task) {
    return store.syncPrStatus(task.id, { source: "gh", known: true, merged: true, prUrl: task.prUrl });
}

function completeIssue(store, task) {
    return store.syncIssueStatus(task.id, { source: "gh", known: true, completed: true, issueUrl: task.issueUrl });
}

test("Issue identity is required and a batch cannot partially register duplicate Issues", (t) => {
    const { store } = temporaryStore(t);
    const first = { title: "First", issueUrl: "https://github.com/owner/repo/issues/1" };
    const second = { title: "Second", issueUrl: "https://github.com/owner/repo/issues/2" };
    for (const issueUrl of ["", prUrl, "https://example.com/owner/repo/issues/2"]) {
        assert.throws(() => store.createTask({ title: "Invalid", issueUrl }, "agent:test"));
    }
    assert.throws(() => store.createTasks([first, { ...first, issueUrl: "https://github.com/OWNER/Repo/issues/1/" }], "agent:test"));
    assert.equal(store.listTasks().length, 0);
    const original = store.createTask(first, "agent:test");
    assert.throws(() => store.createTasks([second, first], "agent:test"));
    assert.throws(() => store.linkIssue(original.id, second.issueUrl, "agent:test"));
    assert.throws(() => store.updateTask(original.id, { issueUrl: second.issueUrl }, "agent:test"));
    assert.deepEqual(store.listTasks().map(task => task.issueUrl), [first.issueUrl]);
});

test("C-05 is removed and C-06 cannot be self-certified or skipped", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.equal(task.requiresPr, true);
    assert.throws(() => completeIssue(store, task), /mode/i);
    assert.ok(task.gates.at(-1).conditions.every(condition => condition.id !== "C-05"));
    assert.throws(() => store.evaluateCondition(task.id, "C-05", "PASSED", "Evidence", "", "agent:test"));
    for (const evaluation of ["PASSED", "NOT_APPLICABLE"]) {
        assert.throws(() => store.evaluateCondition(task.id, "C-06", evaluation, "Evidence", "Skip", "agent:test"));
    }
    prepareCompletion(store, task);
    assert.equal(store.transition(task.id, "DONE", "", "agent:test").accepted, false);
});

test("an explicit no-PR task needs verified Issue completion", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store, "Investigation", { requiresPr: false });
    prepareCompletion(store, task);
    for (const [known, completed] of [[false, true], [true, false]]) {
        store.syncIssueStatus(task.id, { source: "gh", issueUrl: task.issueUrl, known, completed });
        assert.equal(store.transition(task.id, "DONE", "", "agent:test").accepted, false);
    }
    assert.equal(completeIssue(store, task).stage, "DONE");
});

test("one merged PR completes each ready Issue independently, respecting open decisions", (t) => {
    const { store } = temporaryStore(t);
    const first = createTask(store, "First", { prUrl });
    const second = createTask(store, "Second", { prUrl });
    prepareCompletion(store, first);
    prepareCompletion(store, second);
    const pending = store.addDecision(second.id, "Which behavior?", "agent:test");
    const decisionId = pending.decisions[0].id;
    assert.equal(merge(store, first).stage, "DONE");
    assert.equal(merge(store, second).stage, "APPROVAL");
    assert.throws(() => store.resolveDecision(second.id, decisionId, "OK", true, "agent:test"));
    store.resolveDecision(second.id, decisionId, "Keep behavior", true, "human");
    assert.equal(merge(store, second).stage, "DONE");
});

test("rejecting a decision invalidates the plan and blocks stale approval", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store, "Pending", { requiresPr: false });
    prepareCompletion(store, task);
    const [decision] = store.addDecision(task.id, "Use this proposal?", "agent:test").decisions;
    assert.equal(completeIssue(store, task).stage, "APPROVAL");
    const rejected = store.resolveDecision(task.id, decision.id, "Revise the proposal", false, "human");
    assert.equal(rejected.stage, "PLANNING");
    assert.equal(rejected.acceptanceCriteria[0].evaluation, "PENDING");
    assert.throws(() => store.resolveDecision(task.id, decision.id, "Override", true, "human"), /already resolved/i);
});

function simulateLegacyTask(databasePath, task, decision) {
    const db = new DatabaseSync(databasePath);
    const legacy = JSON.parse(db.prepare("SELECT data FROM tasks WHERE id = ?").get(task.id).data);
    delete legacy.issueUrl;
    delete legacy.requiresPr;
    legacy.humanApproval = { decision };
    legacy.gates.at(-1).conditions.push({ id: "C-05", evaluation: decision === "APPROVED" ? "PASSED" : "FAILED", required: true });
    db.prepare("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(legacy), task.id);
    db.close();
}

test("legacy rejected work returns to planning while finished work stays done", (t) => {
    const { store, databasePath } = temporaryStore(t);
    const rejected = createTask(store, "Rejected", { prUrl });
    const done = createTask(store, "Done", { prUrl });
    prepareCompletion(store, rejected);
    prepareCompletion(store, done);
    assert.equal(merge(store, done).stage, "DONE");
    simulateLegacyTask(databasePath, rejected, "REJECTED");
    simulateLegacyTask(databasePath, done, "APPROVED");
    assert.equal(store.getTask(rejected.id).stage, "PLANNING");
    assert.equal(store.getTask(done.id).stage, "DONE");
});

test("legacy unlinked tasks drop C-05 and need a real Issue before completion", (t) => {
    const { store, databasePath } = temporaryStore(t);
    const task = createTask(store, "Legacy", { prUrl });
    prepareCompletion(store, task);
    simulateLegacyTask(databasePath, task, "APPROVED");
    const restored = store.getTask(task.id);
    assert.equal(restored.requiresPr, true);
    assert.ok(restored.gates.at(-1).conditions.every(condition => condition.id !== "C-05"));
    assert.equal(merge(store, restored).stage, "APPROVAL");
    store.linkIssue(task.id, task.issueUrl, "agent:test");
    assert.equal(merge(store, task).stage, "DONE");
});

test("Definition update creates a new version without changing existing task snapshots", (t) => {
    const { store } = temporaryStore(t);
    const oldTask = createTask(store);
    const definitions = store.getDefinitions();
    const next = {
        ...definitions,
        commonDefinitionOfDone: ["Custom common rule"],
    };
    const updated = store.updateDefinitions(next, "human");
    const newTask = createTask(store, "New task");
    assert.equal(oldTask.definitionVersion, 1);
    assert.equal(updated.version, 2);
    assert.equal(newTask.definitionVersion, 2);
    assert.deepEqual(newTask.commonDefinitionOfDone, ["Custom common rule"]);
});

test("Acceptance Criteria changes require human approval", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.updateAcceptanceCriteria(task.id, [{
        description: "New criterion",
        reason: "Requested",
        verificationMethod: "Test",
    }], "Agent proposed change", "agent:test"), /human approval/i);
});

test("restored board exposes all six stages and hides no-task cards", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    for (const stage of ["PLANNING", "IMPLEMENTING", "VERIFYING", "REVIEWING", "APPROVAL", "DONE"]) {
        assert.ok(html.includes(stage));
    }
    assert.ok(html.includes("Needs Attention"));
    assert.ok(html.includes("${group.length ? `"));
});

test("board retains the attached v8 split-view design", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(html.includes(".app.has-detail{grid-template-columns:minmax(0,.88fr) minmax(0,1.12fr)}"));
    assert.ok(html.includes(".task-item{position:relative}"));
    assert.ok(html.includes(".task-links{"));
    assert.ok(html.includes(".session-link"));
    assert.ok(!html.includes(".kanban{"));
});

test("board keeps uniform task-card padding", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(html.includes(".task{width:100%;display:block;position:relative;padding:12px 14px"));
    assert.ok(!html.includes("padding-bottom:5px"));
    assert.ok(!html.includes(".has-detail .task{padding:10px"));
});

test("board exposes decision resolution without manual completion or merge overrides", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(!html.includes('data-action="new-task"'));
    assert.ok(!html.includes('id="approval-form"'));
    assert.ok(!html.includes('id="merge-form"'));
    assert.ok(!html.includes("<h2>Actions</h2>"));
    assert.ok(html.includes('<form data-decision='));
    assert.ok(html.includes('operation: "resolve_decision"'));
    assert.ok(!html.includes("edit-task-form"));
    assert.ok(!html.includes("acceptance-edit-form"));
    assert.ok(!html.includes("archive-task"));
    assert.ok(!html.includes("delete-task"));
    assert.equal(html.match(/<form /g).length, 1);
    assert.ok(html.includes('data-action="definitions"'));
    assert.ok(html.includes('data-action="archived-view"'));
});

test("only DONE tasks can be archived", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.archiveTask(task.id, "human"), /Only DONE tasks/i);
});

test("record_change invalidates C-06 after a merge", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store, "Merged", { prUrl });
    prepareCompletion(store, task);
    assert.equal(merge(store, task).stage, "DONE");
    const changed = store.recordChange(task.id, "Post-merge code changed", "agent:test");
    const completion = changed.gates.find(gate => gate.id === "completion");
    assert.equal(completion.conditions.find(condition => condition.id === "C-06").evaluation, "PENDING");
});

test("new definition conditions are retained while existing snapshots stay stable", (t) => {
    const { store } = temporaryStore(t);
    const oldTask = createTask(store, "Old snapshot");
    const definitions = store.getDefinitions();
    const custom = structuredClone(definitions);
    custom.gates[0].conditions.push({
        id: "P-10",
        text: "Custom planning condition",
        required: true,
        evaluationMode: "AI",
        evaluation: "PENDING",
        evidence: "",
        reason: "",
        evaluatedBy: "",
        evaluatedAt: "",
        changeRevision: null,
        criteriaVersion: null,
    });
    store.updateDefinitions(custom, "human");
    const newTask = createTask(store, "New snapshot");
    assert.ok(store.getTask(oldTask.id).gates.find((gate) => gate.id === "planning").conditions.every((condition) => condition.id !== "P-10"));
    assert.ok(store.getTask(newTask.id).gates.find((gate) => gate.id === "planning").conditions.some((condition) => condition.id === "P-10"));
});

test("task session fallback and session status are linked", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.equal(store.getTask(task.id).sessions.length, 1);
    store.markSessionStopped("session:test", "IDLE", "system");
    assert.equal(store.getTask(task.id).sessions[0].status, "IDLE");
    assert.equal(store.getTask(task.id).status, "IDLE");
    store.markSessionActive("session:test", "system");
    assert.equal(store.getTask(task.id).sessions[0].status, "RUNNING");
    assert.equal(store.getTask(task.id).status, "RUNNING");
});

test("one unresolved blocker keeps task BLOCKED", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    store.addBlocker(task.id, "First blocker", "agent:test");
    store.addBlocker(task.id, "Second blocker", "agent:test");
    const blockers = store.getTask(task.id).blockers;
    store.resolveBlocker(task.id, blockers[0].id, "agent:test");
    assert.equal(store.getTask(task.id).status, "BLOCKED");
});

test("AI delete is rejected", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.deleteTask(task.id, "agent:test"), /human/i);
});

test("scope changes return task to Planning and invalidate gates", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    const updated = store.updateTask(task.id, { scope:"New scope" }, "human");
    assert.equal(updated.stage, "PLANNING");
    assert.equal(store.getTask(task.id).gates.find((gate) => gate.id === "planning").conditions.every((condition) => condition.evaluation === "PENDING"), true);
});

test("updateTask rejects direct Acceptance Criteria changes", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.updateTask(task.id, {
        acceptanceCriteria:[{ description:"New", reason:"New", verificationMethod:"Test" }],
    }, "human"), /updateAcceptanceCriteria/i);
});

test("NOT_APPLICABLE conditions are excluded from Gate summary total", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    store.transition(task.id, "APPROVAL", "", "agent:test");
    const approval = store.getTask(task.id);
    const gateSummary = approval.gateSummary;
    assert.equal(gateSummary.total, 4);
});

test("MCP parser distinguishes open and merged nested results", () => {
    assert.deepEqual(parseMcpMergedStatus({ merged:false, mergedAt:null, state:"OPEN" }), {
        known:true, merged:false, mergedAt:"", mergeCommitSha:"",
    });
    assert.deepEqual(parseMcpMergedStatus({ content:[{ type:"text", text:'{"state":"MERGED","merged":true,"mergedAt":"2026-01-01T00:00:00Z"}' }] }), {
        known:true, merged:true, mergedAt:"2026-01-01T00:00:00Z", mergeCommitSha:"",
    });
    assert.equal(parseMcpMergedStatus({ content:[{ type:"text", text:"not PR data" }] }).known, false);
});

test("manual archive excludes task from board and includes it in archive view", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store, "Archive", { requiresPr: false });
    prepareCompletion(store, task);
    assert.equal(completeIssue(store, task).stage, "DONE");
    store.archiveTask(task.id, "human");
    assert.equal(store.listTasks().some((item) => item.id === task.id), false);
    assert.equal(store.listArchivedTasks().some((item) => item.id === task.id), true);
});

test("board polling preserves detail drafts, scroll, details, and hidden visibility", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(html.includes('document.addEventListener("visibilitychange"'));
    assert.ok(html.includes("setInterval"));
    assert.ok(html.includes("3000"));
    assert.ok(html.includes("captureDetailDraft"));
    assert.ok(html.includes("openDetails"));
    assert.ok(html.includes("snapshot.scrollTop"));
});

test("board uses session deep link icons and has archived-task UI", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(html.includes("ghapp://sessions/"));
    assert.ok(!html.includes("Session${sessions.length"));
    assert.ok(html.includes("archivedView"));
    assert.ok(html.includes("/api/archived"));
});

test("DONE tasks older than seven days are auto-archived", (t) => {
    const { store, databasePath } = temporaryStore(t);
    const task = createTask(store);
    const db = new DatabaseSync(databasePath);
    const row = db.prepare("SELECT data FROM tasks WHERE id = ?").get(task.id);
    const persisted = JSON.parse(row.data);
    persisted.stage = "DONE";
    persisted.status = "IDLE";
    persisted.completedAt = "2020-01-01T00:00:00.000Z";
    persisted.updatedAt = "2020-01-01T00:00:00.000Z";
    db.prepare("UPDATE tasks SET stage = ?, status = ?, updated_at = ?, data = ? WHERE id = ?")
        .run("DONE", "IDLE", persisted.updatedAt, JSON.stringify(persisted), task.id);
    db.close();
    assert.equal(store.listTasks().some((item) => item.id === task.id), false);
    assert.equal(store.listArchivedTasks().some((item) => item.id === task.id), true);
});

test("unresolved records prevent passage of their corresponding gate conditions", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    passGate(store, task.id, "planning");
    const pending = store.addDecision(task.id, "Which behavior is required?", "agent:test");
    store.evaluateCondition(task.id, "P-09", "PASSED", "Plan reviewed", "", "agent:test");
    const planning = store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    assert.equal(planning.accepted, false);
    assert.ok(planning.unmet.some((condition) => condition.id === "P-09"));
    store.resolveDecision(task.id, pending.decisions[0].id, "Use the existing behavior", true, "human");
    store.evaluateCondition(task.id, "P-09", "PASSED", "Decision resolved", "", "agent:test");

    // An implementation blocker is not an additional Planning Gate condition.
    const blocked = store.addBlocker(task.id, "Implementation environment unavailable", "agent:test");
    assert.equal(store.transition(task.id, "IMPLEMENTING", "", "agent:test").accepted, true);
    passGate(store, task.id, "implementation");
    const implementation = store.transition(task.id, "VERIFYING", "", "agent:test");
    assert.equal(implementation.accepted, false);
    assert.ok(implementation.unmet.some((condition) => condition.id === "I-05"));
    store.resolveBlocker(task.id, blocked.blockers[0].id, "agent:test");
    store.evaluateCondition(task.id, "I-05", "PASSED", "Blocker resolved", "", "agent:test");
    assert.equal(store.transition(task.id, "VERIFYING", "", "agent:test").accepted, true);
    passGate(store, task.id, "verification");
    assert.equal(store.transition(task.id, "REVIEWING", "", "agent:test").accepted, true);

    const finding = store.addReviewFinding(task.id, "Blocking review issue", true, "REVIEWING", "agent:test");
    passGate(store, task.id, "review");
    const review = store.transition(task.id, "APPROVAL", "", "agent:test");
    assert.equal(review.accepted, false);
    assert.ok(review.unmet.some((condition) => condition.id === "R-06"));
    store.resolveReviewFinding(task.id, finding.reviewFindings[0].id, "agent:test");
    store.evaluateCondition(task.id, "R-06", "PASSED", "Finding resolved", "", "agent:test");
    assert.equal(store.transition(task.id, "APPROVAL", "", "agent:test").accepted, true);
});

test("blocking review findings cannot advance a task past its current stage", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.addReviewFinding(task.id, "Finding", true, "APPROVAL", "agent:test"), /cannot advance/i);
    assert.throws(() => store.addReviewFinding(task.id, "Finding", true, "", "agent:test"), /cannot advance/i);
    assert.equal(store.getTask(task.id).stage, "PLANNING");
    assert.equal(store.getTask(task.id).reviewFindings.length, 0);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    const result = store.addReviewFinding(task.id, "Implementation defect", true, "IMPLEMENTING", "agent:test");
    assert.equal(result.stage, "IMPLEMENTING");
});

test("relinking a PR prevents stale merge evidence from completing work", (t) => {
    const { store } = temporaryStore(t);
    for (const method of ["linkPr", "updateTask"]) {
        const task = createTask(store, method, { prUrl });
        prepareCompletion(store, task);
        const replacement = "https://github.com/owner/repo/pull/456";
        const changed = method === "linkPr"
            ? store.linkPr(task.id, replacement, "agent:test")
            : store.updateTask(task.id, { prUrl: replacement }, "agent:test");
        store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
        assert.equal(merge(store, task).stage, "APPROVAL");
        assert.equal(store.getTask(task.id).stage, "APPROVAL");
        assert.equal(merge(store, changed).stage, "DONE");
    }
});

test("MCP errors and unstructured error text cannot confirm a PR merge", () => {
    const mergedText = '{"state":"MERGED","merged":true}';
    const content = [{ type: "text", text: mergedText }];
    for (const response of [
        { isError: true, content },
        { error: { state: "MERGED" } },
        { success: false, result: { content } },
        { result: { isError: true, content } },
        { content: [{ type: "text", text: `Error retrieving PR: ${mergedText}` }] },
        { message: mergedText },
    ]) {
        assert.equal(parseMcpMergedStatus(response).known, false);
    }
    assert.equal(parseMcpMergedStatus({ result: { content } }).merged, true);
    assert.equal(parseMcpMergedStatus({ structuredContent: { merged: true, state: "closed" } }).merged, true);
    assert.equal(parseMcpMergedStatus({ content: [{ type: "text", text: '{"state":"closed","merged":false}' }] }).merged, false);
});

test("a legacy writer cannot erase a verified DONE merge or restore it to pending work", (t) => {
    const { store, databasePath } = temporaryStore(t);
    const task = createTask(store, "Restore merge evidence", { prUrl });
    prepareCompletion(store, task);
    const done = merge(store, task);
    assert.equal(done.stage, "DONE");
    const db = new DatabaseSync(databasePath);
    t.after(() => db.close());
    // Original completion history did not yet include the URL.
    db.prepare("UPDATE history SET detail = json_remove(detail, '$.prUrl') WHERE task_id = ? AND action = 'pr_status_synced_and_completed'").run(task.id);
    const write = db.prepare("UPDATE tasks SET stage = ?, data = ? WHERE id = ?");
    const legacy = JSON.parse(db.prepare("SELECT data FROM tasks WHERE id = ?").get(task.id).data);
    delete legacy.prPoll.known;
    write.run("DONE", JSON.stringify(legacy), task.id);
    assert.equal(store.getTask(task.id).prPoll.known, true);
    // A newer reader may already have persisted false after the older writer.
    legacy.prPoll.known = legacy.prPoll.merged = legacy.prMerged = false;
    write.run("DONE", JSON.stringify(legacy), task.id);
    const [restored] = store.listTasks();
    assert.equal(restored.prMerged, true);
    assert.equal(restored.gates.at(-1).conditions.find(item => item.id === "C-06").evaluation, "PASSED");
    assert.equal(restored.completedAt, done.completedAt);
    legacy.stage = "APPROVAL";
    write.run("APPROVAL", JSON.stringify(legacy), task.id);
    assert.equal(store.getTask(task.id).prMerged, false);
    assert.equal(store.transition(task.id, "DONE").accepted, false);
    legacy.stage = "DONE";
    legacy.prPoll.checkedAt = "2020-01-01T00:00:00Z";
    write.run("DONE", JSON.stringify(legacy), task.id);
    assert.equal(store.getTask(task.id).prMerged, false);
});
