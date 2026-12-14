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

function createTask(store, title = "Test task") {
    return store.createTask({
        title,
        purpose: "Verify the task state manager",
        scope: "State manager behavior",
        taskType: "Feature",
        repository: "owner/repo",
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

test("five gates contain all 37 formal conditions", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.deepEqual(task.gates.map((gate) => gate.conditions.length), [9, 7, 7, 8, 6]);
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

test("agent cannot evaluate human C-05", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.evaluateCondition(task.id, "C-05", "PASSED", "AI evidence", "", "agent:test"), /human approval/i);
});

test("human approval and no-PR C-06 N/A can complete a task", (t) => {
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
    const criterion = store.getTask(task.id).acceptanceCriteria[0];
    store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
    const completion = store.approveCompletion(task.id, "Human approved", "human");
    assert.equal(completion.stage, "DONE");
});

test("human rejection keeps task in APPROVAL", (t) => {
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
    const result = store.rejectCompletion(task.id, "Changes are insufficient", "human");
    assert.equal(result.stage, "APPROVAL");
    assert.equal(result.status, "WAITING_FOR_USER");
});

test("linked PR merge confirmation sets C-06 and enables completion", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    store.linkPr(task.id, "https://github.com/owner/repo/pull/123", "human");
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    store.transition(task.id, "APPROVAL", "", "agent:test");
    const criterion = store.getTask(task.id).acceptanceCriteria[0];
    store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
    store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
    store.approveCompletion(task.id, "Human approved", "human");
    const result = store.confirmPrMerged(task.id, "Merged on GitHub", "human");
    assert.equal(result.prMerged, true);
    assert.equal(result.gates.find((gate) => gate.id === "completion").conditions.find((condition) => condition.id === "C-06").evaluation, "PASSED");
});

test("mechanical PR status sync records C-06 and can complete", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    store.linkPr(task.id, "https://github.com/owner/repo/pull/123", "human");
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    store.transition(task.id, "APPROVAL", "", "agent:test");
    const criterion = store.getTask(task.id).acceptanceCriteria[0];
    store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
    store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
    store.approveCompletion(task.id, "Human approved", "human");
    const result = store.syncPrStatus(task.id, {
        source: "gh",
        checkedAt: "2026-12-12T12:00:00.000Z",
        merged: true,
        mergedAt: "2026-12-12T12:00:00.000Z",
        mergeCommitSha: "abc123",
        error: "",
    });
    assert.equal(result.stage, "DONE");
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

test("board is read-only without task creation, approval, or operation forms", () => {
    const html = readFileSync(new URL("./board.html", import.meta.url), "utf8");
    assert.ok(!html.includes('data-action="new-task"'));
    assert.ok(!html.includes('id="approval-form"'));
    assert.ok(!html.includes('id="merge-form"'));
    assert.ok(!html.includes("<h2>Actions</h2>"));
    assert.ok(!html.includes("decision-resolve-form"));
    assert.ok(!html.includes("edit-task-form"));
    assert.ok(!html.includes("acceptance-edit-form"));
    assert.ok(!html.includes("archive-task"));
    assert.ok(!html.includes("delete-task"));
    assert.ok(!html.includes("<form"));
    assert.ok(html.includes('data-action="definitions"'));
    assert.ok(html.includes('data-action="archived-view"'));
});

test("only DONE tasks can be archived", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    assert.throws(() => store.archiveTask(task.id, "human"), /Only DONE tasks/i);
});

test("record_change invalidates C-05 and C-06 after human completion", (t) => {
    const { store } = temporaryStore(t);
    const task = createTask(store);
    store.linkPr(task.id, "https://github.com/owner/repo/pull/123", "human");
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    store.transition(task.id, "APPROVAL", "", "agent:test");
    const criterion = store.getTask(task.id).acceptanceCriteria[0];
    store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
    store.evaluateCondition(task.id, "C-04", "PASSED", "Evidence", "", "agent:test");
    store.approveCompletion(task.id, "Human approved", "human");
    store.confirmPrMerged(task.id, "Merged", "human");
    const changed = store.recordChange(task.id, "Post-approval code changed", "agent:test");
    const completion = changed.gates.find((gate) => gate.id === "completion");
    assert.equal(changed.humanApproval, null);
    assert.equal(completion.conditions.find((condition) => condition.id === "C-05").evaluation, "PENDING");
    assert.equal(completion.conditions.find((condition) => condition.id === "C-06").evaluation, "PENDING");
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
    const task = createTask(store);
    passGate(store, task.id, "planning");
    store.transition(task.id, "IMPLEMENTING", "", "agent:test");
    passGate(store, task.id, "implementation");
    store.transition(task.id, "VERIFYING", "", "agent:test");
    passGate(store, task.id, "verification");
    store.transition(task.id, "REVIEWING", "", "agent:test");
    passGate(store, task.id, "review");
    store.transition(task.id, "APPROVAL", "", "agent:test");
    const criterion = store.getTask(task.id).acceptanceCriteria[0];
    store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
    store.approveCompletion(task.id, "Human approved", "human");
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

test("relinking a PR invalidates final approval and prevents completion until reapproved", (t) => {
    const { store } = temporaryStore(t);
    for (const method of ["linkPr", "updateTask"]) {
        const task = createTask(store, method);
        store.linkPr(task.id, "https://github.com/owner/repo/pull/123", "human");
        passGate(store, task.id, "planning");
        store.transition(task.id, "IMPLEMENTING", "", "agent:test");
        passGate(store, task.id, "implementation");
        store.transition(task.id, "VERIFYING", "", "agent:test");
        passGate(store, task.id, "verification");
        store.transition(task.id, "REVIEWING", "", "agent:test");
        passGate(store, task.id, "review");
        store.transition(task.id, "APPROVAL", "", "agent:test");
        const criterion = store.getTask(task.id).acceptanceCriteria[0];
        store.evaluateCriterion(task.id, criterion.id, "PASSED", "Passed", "Evidence", "agent:test");
        store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
        assert.equal(store.approveCompletion(task.id, "Human approved", "human").stage, "APPROVAL");

        const prUrl = "https://github.com/owner/repo/pull/456";
        const changed = method === "linkPr"
            ? store.linkPr(task.id, prUrl, "human")
            : store.updateTask(task.id, { prUrl }, "human");
        assert.equal(changed.humanApproval, null);
        const c05 = changed.gates.find((gate) => gate.id === "completion").conditions.find((condition) => condition.id === "C-05");
        assert.equal(c05.evaluation, "PENDING");
        store.evaluateCondition(task.id, "C-04", "PASSED", "PR summary and verification recorded", "", "agent:test");
        assert.equal(store.syncPrStatus(task.id, { source: "gh", merged: true }).stage, "APPROVAL");
        const result = store.transition(task.id, "DONE", "", "agent:test");
        assert.equal(result.accepted, false);
        assert.ok(result.unmet.some((condition) => condition.id === "C-05"));
        assert.equal(store.approveCompletion(task.id, "New PR approved", "human").stage, "DONE");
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
