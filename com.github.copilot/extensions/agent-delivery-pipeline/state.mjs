import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const STAGE_DEFINITIONS = [
    { id: "PLANNING", name: "Planning", purpose: "Clarify requirements, scope, acceptance criteria, and verification method." },
    { id: "IMPLEMENTING", name: "Implementing", purpose: "Complete the agreed implementation." },
    { id: "VERIFYING", name: "Verifying", purpose: "Verify that acceptance criteria and existing behavior are satisfied." },
    { id: "REVIEWING", name: "Reviewing", purpose: "Review the complete change for correctness and quality." },
    { id: "APPROVAL", name: "Completion", purpose: "Await GitHub confirmation and remaining gate checks." },
    { id: "DONE", name: "Done", purpose: "The task is complete." },
];
export const STAGES = STAGE_DEFINITIONS.map((stage) => stage.id);
export const STATUSES = ["IDLE", "RUNNING", "BLOCKED", "WAITING_FOR_USER", "UNKNOWN"];
export const EVALUATIONS = ["PENDING", "PASSED", "FAILED", "NOT_APPLICABLE"];
const ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function parseMcpMergedStatus(result) {
    const visit = (value) => {
        if (typeof value === "string") {
            try {
                return visit(JSON.parse(value));
            } catch {
                return null;
            }
        }
        if (!value || typeof value !== "object" || value.isError === true || value.error || value.success === false) return null;
        if (Array.isArray(value)) {
            for (const item of value) {
                const extracted = visit(item);
                if (extracted) return extracted;
            }
            return null;
        }
        const state = String(value.state ?? value.mergeState ?? "").toUpperCase();
        if (value.merged === true || value.merged === false || ["MERGED", "OPEN", "CLOSED"].includes(state) || Boolean(value.mergedAt)) {
            return {
                known: true,
                merged: value.merged === true || state === "MERGED" || Boolean(value.mergedAt),
                mergedAt: value.mergedAt || "",
                mergeCommitSha: value.mergeCommit?.oid || value.mergeCommitSha || value.merge_commit_sha || "",
            };
        }
        if (value.type === "text") return visit(value.text);
        return visit(value.structuredContent) || visit(value.content) || visit(value.result);
    };
    return visit(result) || { known: false, merged: false, mergedAt: "", mergeCommitSha: "" };
}

const DEFAULT_COMMON_DOD = [
    "The change matches the agreed scope and Acceptance Criteria.",
    "Required verification is performed and evidence is recorded.",
    "Unresolved blockers, risks, and decisions are visible.",
];

const DEFAULT_TASK_TYPE_DOD = {
    Feature: ["The requested behavior is implemented.", "The new behavior is verified."],
    "Bug Fix": ["The defect is reproduced.", "The fix prevents the defect from recurring."],
    Refactoring: ["Existing external behavior is preserved.", "Relevant existing tests pass."],
    Documentation: ["The documentation matches the actual specification and implementation.", "Related references are updated."],
    Configuration: ["The configuration change is valid.", "The expected runtime behavior is verified."],
};

const GATE_DEFINITIONS = [
    {
        id: "planning",
        name: "Planning Gate",
        description: "Confirm what to implement and how completion will be verified.",
        source: "PLANNING",
        target: "IMPLEMENTING",
        humanApprovalRequired: false,
        conditions: [
            ["P-01", "Purpose and expected outcome are clear", "AI"],
            ["P-02", "Existing specifications, implementation, and constraints are reviewed", "AI"],
            ["P-03", "Scope is clear", "AI"],
            ["P-04", "Out-of-scope items are clear", "AI"],
            ["P-05", "Task-specific Acceptance Criteria are defined", "AI"],
            ["P-06", "Acceptance Criteria are concrete and verifiable", "AI"],
            ["P-07", "Applicable common and task-type completion rules are confirmed", "AI"],
            ["P-08", "Implementation plan and verification method are defined", "AI"],
            ["P-09", "No unresolved requirement-sensitive decision remains", "AI"],
        ],
    },
    {
        id: "implementation",
        name: "Implementation Gate",
        description: "Confirm the agreed implementation is complete.",
        source: "IMPLEMENTING",
        target: "VERIFYING",
        humanApprovalRequired: false,
        conditions: [
            ["I-01", "All planned implementation work is complete", "AI"],
            ["I-02", "Each Acceptance Criterion has corresponding changes", "AI"],
            ["I-03", "Related code, configuration, and documentation changes are complete", "AI"],
            ["I-04", "No unnecessary out-of-scope change was added", "AI"],
            ["I-05", "No unimplemented work or blocker remains", "AI"],
            ["I-06", "Implemented changes are recorded", "AI"],
            ["I-07", "Verification can be run", "AI"],
        ],
    },
    {
        id: "verification",
        name: "Verification Gate",
        description: "Confirm implementation satisfies requirements and completion criteria.",
        source: "VERIFYING",
        target: "REVIEWING",
        humanApprovalRequired: false,
        conditions: [
            ["V-01", "Every Acceptance Criterion is evaluated", "AI"],
            ["V-02", "Evidence is recorded for every Acceptance Criterion", "AI"],
            ["V-03", "Required verification is performed", "AI"],
            ["V-04", "Applicable tests, builds, lint, and type checks pass", "AI"],
            ["V-05", "Affected existing behavior is checked", "AI"],
            ["V-06", "No unresolved verification failure remains", "AI"],
            ["V-07", "Verification corresponds to the current change", "AI"],
        ],
    },
    {
        id: "review",
        name: "Review Gate",
        description: "Review the complete change and resolve blocking review findings.",
        source: "REVIEWING",
        target: "APPROVAL",
        humanApprovalRequired: false,
        conditions: [
            ["R-01", "The complete change is reviewed", "AI"],
            ["R-02", "The request, Acceptance Criteria, and implementation align", "AI"],
            ["R-03", "Existing design and coding conventions are followed", "AI"],
            ["R-04", "No unnecessary complexity or unrelated change remains", "AI"],
            ["R-05", "Security, maintainability, and reliability risks are checked", "AI"],
            ["R-06", "Blocking review findings are resolved", "AI"],
            ["R-07", "Review results and dispositions are recorded", "AI"],
            ["R-08", "Post-review verification remains valid", "AI"],
        ],
    },
    {
        id: "completion",
        name: "Completion Gate",
        description: "Verify PR merge or, for work without a PR, Issue completion.",
        source: "APPROVAL",
        target: "DONE",
        humanApprovalRequired: false,
        conditions: [
            ["C-01", "Prior gates are complete", "MECHANICAL"],
            ["C-02", "Required Acceptance Criteria are achieved", "MECHANICAL"],
            ["C-03", "No unresolved blocker remains", "MECHANICAL"],
            ["C-04", "PR summary and verification are recorded", "AI"],
            ["C-06", "GitHub confirms PR merge or Issue completion for work without a PR", "MECHANICAL"],
        ],
    },
];

const now = () => new Date().toISOString();
const parse = (value) => JSON.parse(value);
const clone = (value) => structuredClone(value);

function requireText(value, label) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
    return value.trim();
}

function optionalText(value) {
    return typeof value === "string" ? value.trim() : "";
}

export function githubUrl(value, kind) {
    const text = requireText(value, kind === "issues" ? "issueUrl" : "prUrl");
    if (!URL.canParse(text)) throw new Error("URL must be a valid HTTPS URL");
    const url = new URL(text);
    if (url.protocol !== "https:") throw new Error("URL must use HTTPS");
    const match = /^\/([\w-]+)\/([\w.-]+)\/(issues|pull)\/0*([1-9]\d*)\/?$/i.exec(url.pathname);
    if (url.host !== "github.com" || url.username || url.password || match?.[3].toLowerCase() !== kind) {
        throw new Error(`A valid GitHub ${kind === "issues" ? "issueUrl" : "prUrl"} is required`);
    }
    return `https://github.com/${match[1]}/${match[2]}/${kind}/${match[4]}`.toLowerCase();
}

function legacyIssueUrl(value) {
    try {
        return githubUrl(value, "issues");
    } catch {
        return "";
    }
}

function instantiateGates() {
    return GATE_DEFINITIONS.map((gate) => ({
        id: gate.id,
        name: gate.name,
        description: gate.description,
        source: gate.source,
        target: gate.target,
        humanApprovalRequired: gate.humanApprovalRequired,
        conditions: gate.conditions.map(([id, text, evaluationMode]) => ({
            id,
            text,
            required: true,
            evaluationMode,
            evaluation: "PENDING",
            evidence: "",
            reason: "",
            evaluatedBy: "",
            evaluatedAt: "",
            changeRevision: null,
            criteriaVersion: null,
        })),
    }));
}

function cloneDefinitions(definitions) {
    return {
        version: definitions.version,
        commonDefinitionOfDone: clone(definitions.commonDefinitionOfDone),
        taskTypeDefinitionsOfDone: clone(definitions.taskTypeDefinitionsOfDone),
        gates: mergeGateSnapshots(definitions.gates),
        stages: clone(STAGE_DEFINITIONS),
        statuses: clone(STATUSES),
    };
}

function defaultDefinitions() {
    return {
        version: 1,
        commonDefinitionOfDone: clone(DEFAULT_COMMON_DOD),
        taskTypeDefinitionsOfDone: clone(DEFAULT_TASK_TYPE_DOD),
        gates: instantiateGates(),
    };
}

function validateDefinitions(definitions) {
    if (!definitions || !Array.isArray(definitions.gates) || definitions.gates.length !== 5) {
        throw new Error("Exactly five gate definitions are required");
    }
    if (!Array.isArray(definitions.commonDefinitionOfDone)) {
        throw new Error("Common Definition of Done is required");
    }
    if (!definitions.taskTypeDefinitionsOfDone || typeof definitions.taskTypeDefinitionsOfDone !== "object") {
        throw new Error("Task Type Definitions of Done are required");
    }
    for (const gate of definitions.gates) {
        const expected = GATE_DEFINITIONS.find((item) => item.id === gate.id);
        if (!expected) throw new Error(`Unknown gate "${gate.id}"`);
        if (gate.source !== expected.source || gate.target !== expected.target) {
            throw new Error(`Gate "${gate.id}" source and target cannot be changed`);
        }
        if (typeof gate.name !== "string" || !gate.name.trim()) throw new Error(`Gate "${gate.id}" name is required`);
        if (typeof gate.description !== "string" || !gate.description.trim()) throw new Error(`Gate "${gate.id}" description is required`);
        if (!Array.isArray(gate.conditions) || gate.conditions.length === 0) throw new Error(`Gate "${gate.id}" conditions are required`);
        const ids = new Set();
        for (const condition of gate.conditions) {
            if (!condition || typeof condition.id !== "string" || !condition.id.trim()) throw new Error(`Gate "${gate.id}" condition ID is required`);
            if (typeof condition.text !== "string" || !condition.text.trim()) throw new Error(`Gate "${gate.id}" condition text is required`);
            if (ids.has(condition.id)) throw new Error(`Duplicate condition "${condition.id}"`);
            ids.add(condition.id);
        }
    }
    return true;
}

function makeCriteria(criteria) {
    if (!Array.isArray(criteria)) return [];
    return criteria.map((criterion, index) => ({
        id: `AC-${String(index + 1).padStart(3, "0")}`,
        description: requireText(criterion.description, "criterion description"),
        reason: optionalText(criterion.reason),
        verificationMethod: optionalText(criterion.verificationMethod),
        evaluation: "PENDING",
        result: "",
        evidence: "",
        evaluatedBy: "",
        evaluatedAt: "",
        criteriaVersion: null,
    }));
}

function mergeGateSnapshots(existingGates) {
    const existingById = new Map((Array.isArray(existingGates) ? existingGates : []).map((gate) => [gate.id, gate]));
    return GATE_DEFINITIONS.map((defaultGate) => {
        const existingGate = existingById.get(defaultGate.id);
        const existingConditions = new Map(
            Array.isArray(existingGate?.conditions) ? existingGate.conditions.map((condition) => [condition.id, condition]) : [],
        );
        const conditions = [];
        for (const existingCondition of Array.isArray(existingGate?.conditions) ? existingGate.conditions : []) {
            if (existingCondition.id === "C-05") continue;
            if (defaultGate.conditions.some(([id]) => id === existingCondition.id)) continue;
            conditions.push({
                id: existingCondition.id,
                text: existingCondition.text,
                required: existingCondition.required ?? true,
                evaluationMode: existingCondition.evaluationMode || "AI",
                evaluation: existingCondition.evaluation || "PENDING",
                evidence: optionalText(existingCondition.evidence),
                reason: optionalText(existingCondition.reason),
                evaluatedBy: optionalText(existingCondition.evaluatedBy),
                evaluatedAt: optionalText(existingCondition.evaluatedAt),
                changeRevision: existingCondition.changeRevision ?? null,
                criteriaVersion: existingCondition.criteriaVersion ?? null,
            });
        }
        for (const [id, text, evaluationMode] of defaultGate.conditions) {
            const existingCondition = existingConditions.get(id);
            conditions.push({
                id,
                text: id === "C-06" ? text : existingCondition?.text || text,
                required: id === "C-06" || (existingCondition?.required ?? true),
                evaluationMode: id === "C-06" ? evaluationMode : existingCondition?.evaluationMode || evaluationMode,
                evaluation: existingCondition?.evaluation || "PENDING",
                evidence: optionalText(existingCondition?.evidence),
                reason: optionalText(existingCondition?.reason),
                evaluatedBy: optionalText(existingCondition?.evaluatedBy),
                evaluatedAt: optionalText(existingCondition?.evaluatedAt),
                changeRevision: existingCondition?.changeRevision ?? null,
                criteriaVersion: existingCondition?.criteriaVersion ?? null,
            });
        }
        return {
            id: defaultGate.id,
            name: existingGate?.name || defaultGate.name,
            description: defaultGate.id === "completion" ? defaultGate.description : existingGate?.description || defaultGate.description,
            source: defaultGate.source,
            target: defaultGate.target,
            humanApprovalRequired: defaultGate.humanApprovalRequired,
            conditions,
        };
    });
}

function invalidateFrom(task, stageId) {
    const stageIndex = STAGES.indexOf(stageId);
    for (const gate of task.gates) {
        if (STAGES.indexOf(gate.source) >= stageIndex) {
            for (const condition of gate.conditions) {
                condition.evaluation = "PENDING";
                condition.evidence = "";
                condition.reason = "";
                condition.evaluatedBy = "";
                condition.evaluatedAt = "";
            }
        }
    }
    resetVerification(task);
}

function resetVerification(task) {
    task.issuePoll = { known: false, completed: false };
    task.prMerged = false;
    task.prPoll = { known: false, merged: false };
    task.completedAt = "";
}

function rejectPlan(task) {
    invalidateFrom(task, "PLANNING");
    task.stage = "PLANNING";
    task.nextAction = "Revise the plan in light of the rejected decision.";
    task.acceptanceCriteria = task.acceptanceCriteria.map((criterion) => ({
        ...criterion, evaluation: "PENDING", result: "", evidence: "", evaluatedBy: "", evaluatedAt: "",
    }));
}

function normalizeTask(task, definitions) {
    task.gates = mergeGateSnapshots(task.gates);
    task.taskType = optionalText(task.taskType) || "Feature";
    task.commonDefinitionOfDone = Array.isArray(task.commonDefinitionOfDone)
        ? task.commonDefinitionOfDone
        : clone(definitions.commonDefinitionOfDone);
    task.taskTypeDefinitionOfDone = Array.isArray(task.taskTypeDefinitionOfDone)
        ? task.taskTypeDefinitionOfDone
        : clone(definitions.taskTypeDefinitionsOfDone[task.taskType] || []);
    task.definitionVersion = task.definitionVersion ?? definitions.version;
    task.acceptanceCriteria = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [];
    task.blockers = Array.isArray(task.blockers) ? task.blockers : [];
    task.decisions = Array.isArray(task.decisions) ? task.decisions : [];
    task.instructions = Array.isArray(task.instructions) ? task.instructions : [];
    task.reviewFindings = Array.isArray(task.reviewFindings) ? task.reviewFindings : [];
    task.agreedChanges = Array.isArray(task.agreedChanges) ? task.agreedChanges : [];
    task.sessions = Array.isArray(task.sessions) ? task.sessions : [];
    if (task.sessionId && !task.sessions.some((session) => session.id === task.sessionId)) {
        task.sessions.push({
            id: task.sessionId,
            title: "Development session",
            role: "development",
            status: task.status === "RUNNING" ? "RUNNING" : "UNKNOWN",
            lastActivityAt: task.lastActivityAt || task.updatedAt || now(),
        });
    }
    task.changeRevision = task.changeRevision ?? 0;
    task.criteriaVersion = task.criteriaVersion ?? 1;
    if (task.stage === "APPROVAL" && task.humanApproval?.decision === "REJECTED") {
        rejectPlan(task);
        task.status = statusAfterTaskChecks(task);
    }
    delete task.humanApproval;
    task.issueUrl = legacyIssueUrl(task.issueUrl) || optionalText(task.issueUrl);
    task.requiresPr = task.requiresPr !== false || Boolean(task.prUrl);
    task.issuePoll ??= { known: false, completed: false };
    task.prMerged = task.prPoll?.known === true && task.prPoll.merged === true && !task.prPoll.error;
    task.prPoll = {
        source: optionalText(task.prPoll?.source) || "not-started",
        checkedAt: optionalText(task.prPoll?.checkedAt),
        known: task.prPoll?.known === true,
        merged: task.prMerged,
        mergedAt: optionalText(task.prPoll?.mergedAt),
        mergeCommitSha: optionalText(task.prPoll?.mergeCommitSha),
        error: optionalText(task.prPoll?.error),
    };
    task.completedAt = optionalText(task.completedAt);
    task.archived = task.archived ?? false;
    task.archivedAt = optionalText(task.archivedAt);
    task.archiveReason = optionalText(task.archiveReason);
    task.manuallyArchived = task.manuallyArchived ?? false;
    task.prSummary = optionalText(task.prSummary);
    task.verificationSummary = optionalText(task.verificationSummary);
    task.sessionId = optionalText(task.sessionId);
    task.currentWork = optionalText(task.currentWork);
    task.nextAction = optionalText(task.nextAction);
    task.implementationPlan = optionalText(task.implementationPlan);
    task.updatedAt = optionalText(task.updatedAt) || now();
    task.lastActivityAt = optionalText(task.lastActivityAt) || task.updatedAt;
    syncMechanicalCompletion(task);
    return task;
}

function unmetConditions(task, gate) {
    return gate.conditions.filter((condition) => {
        if (!condition.required) return false;
        if (condition.evaluation === "PENDING" || condition.evaluation === "FAILED") return true;
        if (condition.evaluation === "NOT_APPLICABLE" && !condition.reason.trim()) return true;
        if (condition.evaluation === "PASSED" && !condition.evidence.trim()) return true;
        return false;
    });
}

function gateIsPassed(task, gate) {
    return unmetConditions(task, gate).length === 0 &&
        gate.conditions.some((condition) => condition.required) &&
        gate.conditions.every((condition) => !condition.required || ["PASSED", "NOT_APPLICABLE"].includes(condition.evaluation));
}

function summarize(task) {
    const gate = task.gates.find((item) => item.source === task.stage) ?? null;
    const passed = gate
        ? gate.conditions.filter((condition) => condition.evaluation === "PASSED").length
        : 0;
    const total = gate
        ? gate.conditions.filter((condition) => condition.evaluation !== "NOT_APPLICABLE").length
        : 0;
    const blockers = task.blockers.filter((blocker) => !blocker.resolvedAt);
    const waiting = task.decisions.filter((decision) => decision.status === "PENDING");
    const reviewBlocking = task.reviewFindings.filter((finding) => finding.blocking && !finding.resolvedAt);
    const acceptancePassed = (task.acceptanceCriteria ?? []).filter((criterion) => criterion.evaluation === "PASSED").length;
    let attentionReason = "";
    if (blockers.length) attentionReason = blockers[0].description;
    else if (waiting.length) attentionReason = waiting[0].question;
    else if (reviewBlocking.length) attentionReason = reviewBlocking[0].description;
    else if (task.status === "UNKNOWN") attentionReason = "Execution state needs to be confirmed.";
    else if (task.status === "BLOCKED") attentionReason = "An unresolved blocker is stopping work.";
    else if (task.stage === "APPROVAL") attentionReason = "GitHub confirmation or remaining completion checks are pending.";
    return {
        ...task,
        gateSummary: gate ? {
            id: gate.id,
            name: gate.name,
            passed,
            total,
            unmet: unmetConditions(task, gate).map((condition) => ({ id: condition.id, text: condition.text })),
        } : null,
        acceptanceSummary: {
            passed: acceptancePassed,
            total: (task.acceptanceCriteria ?? []).length,
        },
        attention: task.status === "BLOCKED" ||
            task.status === "WAITING_FOR_USER" ||
            task.status === "UNKNOWN" ||
            task.stage === "APPROVAL" ||
            blockers.length > 0 ||
            waiting.length > 0 ||
            reviewBlocking.length > 0,
        attentionReason,
    };
}

function getCondition(task, conditionId) {
    for (const gate of task.gates) {
        const condition = gate.conditions.find((item) => item.id === conditionId);
        if (condition) return { gate, condition };
    }
    return null;
}

function statusAfterTaskChecks(task) {
    if (task.blockers.some((blocker) => !blocker.resolvedAt)) return "BLOCKED";
    if (task.decisions.some((decision) => decision.status === "PENDING")) return "WAITING_FOR_USER";
    if (task.reviewFindings.some((finding) => finding.blocking && !finding.resolvedAt)) return "BLOCKED";
    if (task.stage === "APPROVAL") return "WAITING_FOR_USER";
    if (task.stage === "DONE") return "IDLE";
    if (task.sessions.length > 0) {
        if (task.sessions.some((session) => session.status === "RUNNING")) return "RUNNING";
        if (task.sessions.every((session) => session.status === "IDLE")) return "IDLE";
        if (task.sessions.every((session) => session.status === "UNKNOWN")) return "UNKNOWN";
    }
    return task.status === "UNKNOWN" ? "UNKNOWN" : "RUNNING";
}

function syncMechanicalCompletion(task) {
    const currentGate = task.gates.find((gate) => gate.source === task.stage);
    const unresolvedReasons = {
        "P-09": task.decisions.some((decision) => decision.status === "PENDING") ? "A human decision remains unresolved." : "",
        "I-05": task.blockers.some((blocker) => !blocker.resolvedAt) ? "An unresolved blocker remains." : "",
        "R-06": task.reviewFindings.some((finding) => finding.blocking && !finding.resolvedAt) ? "A blocking review finding remains." : "",
    };
    for (const condition of currentGate?.conditions ?? []) {
        const reason = unresolvedReasons[condition.id];
        if (reason && ["PASSED", "NOT_APPLICABLE"].includes(condition.evaluation)) {
            condition.evaluation = "PENDING";
            condition.evidence = "";
            condition.reason = reason;
            condition.evaluatedBy = "";
            condition.evaluatedAt = "";
        }
    }

    const completion = task.gates.find((gate) => gate.id === "completion");
    if (!completion) return;
    const conditionById = new Map(completion.conditions.map((condition) => [condition.id, condition]));

    const priorGateComplete = GATE_DEFINITIONS
        .filter((gate) => gate.id !== "completion")
        .every((gateDefinition) => {
            const gate = task.gates.find((item) => item.id === gateDefinition.id);
            return gate && gateIsPassed(task, gate);
        });
    const c01 = conditionById.get("C-01");
    c01.evaluation = priorGateComplete ? "PASSED" : "PENDING";
    c01.evidence = priorGateComplete ? "All prior gates are complete." : "";
    c01.reason = priorGateComplete ? "" : "One or more prior gates is incomplete.";
    c01.evaluatedBy = priorGateComplete ? "system" : "";
    c01.evaluatedAt = priorGateComplete ? now() : "";

    const criteria = task.acceptanceCriteria ?? [];
    const c02 = conditionById.get("C-02");
    if (criteria.length > 0 && criteria.every((criterion) => criterion.evaluation === "PASSED")) {
        c02.evaluation = "PASSED";
        c02.evidence = "All required Acceptance Criteria are passed.";
        c02.reason = "";
        c02.evaluatedBy = "system";
        c02.evaluatedAt = now();
    } else {
        c02.evaluation = "PENDING";
        c02.evidence = "";
        c02.reason = "One or more required Acceptance Criteria are incomplete.";
        c02.evaluatedBy = "";
        c02.evaluatedAt = "";
    }

    const c03 = conditionById.get("C-03");
    const blocked = task.blockers.some((item) => !item.resolvedAt) ||
        task.decisions.some((item) => item.status === "PENDING") ||
        task.reviewFindings.some((item) => item.blocking && !item.resolvedAt);
    c03.evaluation = blocked ? "PENDING" : "PASSED";
    c03.evidence = blocked ? "" : "No unresolved blocker remains.";
    c03.reason = blocked ? "An unresolved blocker, decision or blocking review finding remains." : "";
    c03.evaluatedBy = blocked ? "" : "system";
    c03.evaluatedAt = blocked ? "" : now();

    const c04 = conditionById.get("C-04");
    if (!optionalText(task.prUrl)) {
        c04.evaluation = "NOT_APPLICABLE";
        c04.evidence = "";
        c04.reason = "No PR is linked.";
        c04.evaluatedBy = "system";
        c04.evaluatedAt = now();
    }

    const c06 = conditionById.get("C-06");
    const issue = legacyIssueUrl(task.issueUrl);
    const verified = issue && (task.requiresPr
        ? task.prUrl && task.prMerged
        : !task.prUrl && task.issuePoll.known && task.issuePoll.completed && !task.issuePoll.error);
    c06.evaluation = verified ? "PASSED" : "PENDING";
    c06.evidence = verified ? (task.requiresPr ? `Merged: ${task.prUrl}` : `Completed: ${issue}`) : "";
    c06.reason = verified ? "" : !issue ? "Link a GitHub Issue."
        : task.requiresPr ? "Target PR merge is unconfirmed." : "Issue completion is unconfirmed.";
    c06.evaluatedBy = verified ? "system" : "";
    c06.evaluatedAt = verified ? (task.requiresPr ? task.prPoll : task.issuePoll).checkedAt : "";
}

function tryAutoComplete(task) {
    if (task.stage !== "APPROVAL") return false;
    syncMechanicalCompletion(task);
    const completion = task.gates.find((gate) => gate.id === "completion");
    if (!completion || !gateIsPassed(task, completion)) return false;
    task.stage = "DONE";
    task.status = "IDLE";
    task.completedAt = task.completedAt || now();
    task.nextAction = "Completed.";
    return true;
}

export function createTaskStore(databasePath) {
    const db = new DatabaseSync(databasePath);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            stage TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            at TEXT NOT NULL,
            actor TEXT NOT NULL,
            action TEXT NOT NULL,
            detail TEXT NOT NULL
        );
    `);

    function transaction(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
            const result = fn();
            db.exec("COMMIT");
            return result;
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    function getDefinitions() {
        const row = db.prepare("SELECT value FROM metadata WHERE key = 'definitions'").get();
        if (!row) {
            const definitions = defaultDefinitions();
            db.prepare("INSERT INTO metadata (key, value) VALUES ('definitions', ?)").run(JSON.stringify(definitions));
            return cloneDefinitions(definitions);
        }
        return cloneDefinitions(parse(row.value));
    }

    function readStoredTask(row) {
        const task = parse(row.data);
        // Older clients omit known on save, even when the merge check completed the task.
        // Only restore a matching system check on an already completed task.
        if (task.stage === "DONE" && task.prUrl && task.prPoll?.checkedAt && task.prPoll.known !== true) {
            const entry = db.prepare(`
                SELECT detail FROM history
                WHERE task_id = ? AND actor = 'system'
                  AND action IN ('pr_status_synced_and_completed', 'pr_status_synced')
                ORDER BY id DESC LIMIT 1
            `).get(task.id);
            const check = entry && parse(entry.detail);
            if (check?.known === true && check.merged === true && !check.error &&
                check.checkedAt === task.prPoll.checkedAt && (!check.prUrl || check.prUrl === task.prUrl)) {
                task.prPoll = check;
            }
        }
        return normalizeTask(task, getDefinitions());
    }

    function getTaskOrThrow(taskId) {
        const row = db.prepare("SELECT data FROM tasks WHERE id = ?").get(taskId);
        if (!row) throw new Error(`Task "${taskId}" was not found`);
        return readStoredTask(row);
    }

    function saveTask(task, actor, action, detail = {}) {
        if (action !== "transition_rejected" && tryAutoComplete(task)) detail = { ...detail, autoCompleted: true };
        task.updatedAt = now();
        task.lastActivityAt = task.updatedAt;
        db.prepare("UPDATE tasks SET stage = ?, status = ?, updated_at = ?, data = ? WHERE id = ?")
            .run(task.stage, task.status, task.updatedAt, JSON.stringify(task), task.id);
        db.prepare("INSERT INTO history (task_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)")
            .run(task.id, task.updatedAt, actor, action, JSON.stringify(detail));
    }

    function persistNormalizedTask(task) {
        db.prepare("UPDATE tasks SET stage = ?, status = ?, updated_at = ?, data = ? WHERE id = ?")
            .run(task.stage, task.status, task.updatedAt, JSON.stringify(task), task.id);
    }

    function refreshStaleTasks() {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const rows = db.prepare("SELECT data FROM tasks WHERE status = 'RUNNING'").all();
        for (const row of rows) {
            const task = readStoredTask(row);
            if (Date.parse(task.lastActivityAt) < cutoff) {
                task.status = "UNKNOWN";
                task.nextAction = "Confirm execution state and resume or stop this task.";
                saveTask(task, "system", "stale_status", { staleAfterHours: 24 });
            }
        }
    }

    function refreshArchiveTasks() {
        const cutoff = Date.now() - ARCHIVE_AFTER_MS;
        const rows = db.prepare("SELECT data FROM tasks WHERE stage = 'DONE'").all();
        for (const row of rows) {
            const task = readStoredTask(row);
            if (task.archived) continue;
            if (!task.completedAt) {
                task.completedAt = task.updatedAt || task.createdAt || now();
                task.lastActivityAt = task.completedAt;
                saveTask(task, "system", "completed_at_backfilled", { completedAt: task.completedAt });
            }
            if (Date.parse(task.completedAt) < cutoff) {
                task.archived = true;
                task.archivedAt = now();
                task.archiveReason = "completed_over_7_days";
                task.manuallyArchived = false;
                task.lastActivityAt = task.archivedAt;
                saveTask(task, "system", "auto_archived", {
                    completedAt: task.completedAt,
                    archivedAt: task.archivedAt,
                });
            }
        }
    }

    function uniqueIssueUrl(value, task = null) {
        const issueUrl = githubUrl(value, "issues");
        const current = legacyIssueUrl(task?.issueUrl);
        if (current && current !== issueUrl) throw new Error("A task cannot change its Issue");
        for (const row of db.prepare("SELECT id, json_extract(data, '$.issueUrl') AS url FROM tasks").iterate()) {
            if (row.id !== task?.id && legacyIssueUrl(row.url) === issueUrl) {
                throw new Error(`Issue ${issueUrl} already has task ${row.id}`);
            }
        }
        return issueUrl;
    }

    function createTask(input, actor = "agent", sessionId = "") {
        return createTasks([input], actor, sessionId)[0];
    }

    function createTasks(inputs, actor = "agent", sessionId = "") {
        if (!Array.isArray(inputs) || !inputs.length) throw new Error("A non-empty array of tasks is required");
        return transaction(() => inputs.map((input) => {
            if ("requiresPr" in input && typeof input.requiresPr !== "boolean") throw new Error("requiresPr must be boolean");
            if (input.requiresPr === false && optionalText(input.prUrl)) throw new Error("A task with requiresPr=false cannot link a PR");
            const definitions = getDefinitions();
            const createdAt = now();
            const taskType = optionalText(input.taskType) || "Feature";
            if (!Object.hasOwn(definitions.taskTypeDefinitionsOfDone, taskType)) {
                throw new Error(`Unsupported task type "${taskType}"`);
            }
            const task = {
                id: randomUUID(),
                title: requireText(input.title, "title"),
                purpose: optionalText(input.purpose),
                originalRequest: optionalText(input.originalRequest) || requireText(input.title, "title"),
                scope: optionalText(input.scope),
                outOfScope: optionalText(input.outOfScope),
                taskType,
                repository: optionalText(input.repository),
                branch: optionalText(input.branch),
                issueUrl: uniqueIssueUrl(input.issueUrl),
                requiresPr: input.requiresPr !== false,
                issuePoll: { known: false, completed: false },
                prUrl: optionalText(input.prUrl) ? githubUrl(input.prUrl, "pull") : "",
                prMerged: false,
                prPoll: { source: "not-started", checkedAt: "", merged: false, mergedAt: "", mergeCommitSha: "", error: "" },
                prSummary: optionalText(input.prSummary),
                verificationSummary: optionalText(input.verificationSummary),
                sessionId: optionalText(input.sessionId) || optionalText(sessionId),
                sessions: optionalText(input.sessionId) || optionalText(sessionId)
                    ? [{
                        id: optionalText(input.sessionId) || optionalText(sessionId),
                        title: "Development session",
                        role: "development",
                        status: "RUNNING",
                        lastActivityAt: createdAt,
                    }]
                    : [],
                stage: "PLANNING",
                status: actor === "human" ? "IDLE" : "RUNNING",
                currentWork: optionalText(input.currentWork),
                nextAction: optionalText(input.nextAction) || "Review the plan.",
                implementationPlan: optionalText(input.implementationPlan),
                acceptanceCriteria: makeCriteria(input.acceptanceCriteria),
                commonDefinitionOfDone: clone(definitions.commonDefinitionOfDone),
                taskTypeDefinitionOfDone: clone(definitions.taskTypeDefinitionsOfDone[taskType] || []),
                definitionVersion: definitions.version,
                gates: mergeGateSnapshots(definitions.gates),
                blockers: [],
                decisions: [],
                instructions: [],
                reviewFindings: [],
                agreedChanges: [],
                completedAt: "",
                archived: false,
                archivedAt: "",
                archiveReason: "",
                manuallyArchived: false,
                changeRevision: 0,
                criteriaVersion: 1,
                createdAt,
                updatedAt: createdAt,
                lastActivityAt: createdAt,
            };
            db.prepare("INSERT INTO tasks (id, stage, status, updated_at, data) VALUES (?, ?, ?, ?, ?)")
                .run(task.id, task.stage, task.status, task.updatedAt, JSON.stringify(task));
            db.prepare("INSERT INTO history (task_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)")
                .run(task.id, createdAt, actor, "created", JSON.stringify({ definitionVersion: task.definitionVersion }));
            return summarize(task);
        }));
    }

    function listTasks() {
        return transaction(() => {
            refreshStaleTasks();
            refreshArchiveTasks();
            return db.prepare("SELECT data FROM tasks ORDER BY updated_at DESC").all()
                .map((row) => {
                    const task = readStoredTask(row);
                    persistNormalizedTask(task);
                    return summarize(task);
                })
                .filter((task) => !task.archived);
        });
    }

    function getTask(taskId) {
        return transaction(() => {
            refreshStaleTasks();
            refreshArchiveTasks();
            return summarize(getTaskOrThrow(taskId));
        });
    }

    function updateTask(taskId, changes, actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            if ("requiresPr" in changes && changes.requiresPr !== task.requiresPr) throw new Error("requiresPr cannot change after creation");
            if ("acceptanceCriteria" in changes) {
                throw new Error("Acceptance Criteria must be changed with updateAcceptanceCriteria");
            }
            const scopeFields = ["purpose", "scope", "outOfScope", "originalRequest", "taskType"];
            const scopeChanged = scopeFields.some((field) =>
                field in changes && optionalText(changes[field]) !== optionalText(task[field]),
            );
            if (scopeChanged && actor !== "human" && String(actor).startsWith("agent:")) {
                throw new Error("Scope or purpose changes require human approval");
            }
            for (const field of [
                "title", "purpose", "scope", "outOfScope", "originalRequest", "repository", "branch",
                "issueUrl", "prUrl", "currentWork", "nextAction", "implementationPlan",
                "status", "prSummary", "verificationSummary",
            ]) {
                if (!(field in changes)) continue;
                if (field === "issueUrl") {
                    task.issueUrl = uniqueIssueUrl(changes.issueUrl, task);
                } else if (field === "prUrl") {
                    setPr(task, changes.prUrl);
                } else if (field === "status") {
                    if (!STATUSES.includes(changes[field])) throw new Error(`Invalid status "${changes[field]}"`);
                    task.status = changes[field];
                } else if (field === "title") {
                    task.title = requireText(changes[field], "title");
                } else {
                    task[field] = optionalText(changes[field]);
                }
            }
            if ("taskType" in changes) {
                const taskType = requireText(changes.taskType, "taskType");
                const definitions = getDefinitions();
                if (!Object.hasOwn(definitions.taskTypeDefinitionsOfDone, taskType)) throw new Error(`Unsupported task type "${taskType}"`);
                task.taskType = taskType;
                task.taskTypeDefinitionOfDone = clone(definitions.taskTypeDefinitionsOfDone[taskType] || []);
            }
            if (scopeChanged) {
                invalidateFrom(task, "PLANNING");
                task.stage = "PLANNING";
                task.status = "RUNNING";
                task.completedAt = "";
                task.nextAction = "Re-evaluate scope and Acceptance Criteria.";
            }
            syncMechanicalCompletion(task);
            saveTask(task, actor, "updated", changes);
            return summarize(task);
        });
    }

    function evaluateCondition(taskId, conditionId, evaluation, evidence = "", reason = "", actor = "agent") {
        if (!EVALUATIONS.includes(evaluation)) throw new Error(`Invalid evaluation "${evaluation}"`);
        if (evaluation === "NOT_APPLICABLE" && !reason.trim()) throw new Error("NOT_APPLICABLE requires a reason");
        if (evaluation === "PASSED" && !evidence.trim()) throw new Error("PASSED requires evidence");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const found = getCondition(task, conditionId);
            if (!found) throw new Error(`Condition "${conditionId}" was not found`);
            if (found.condition.evaluationMode === "HUMAN" && actor !== "human" && actor !== "system") {
                throw new Error(`Condition "${conditionId}" requires human approval`);
            }
            if (found.condition.evaluationMode === "MECHANICAL" && actor !== "system") {
                throw new Error(`Condition "${conditionId}" is mechanically evaluated`);
            }
            found.condition.evaluation = evaluation;
            found.condition.evidence = evaluation === "NOT_APPLICABLE" ? "" : optionalText(evidence);
            found.condition.reason = optionalText(reason);
            found.condition.evaluatedBy = actor;
            found.condition.evaluatedAt = now();
            found.condition.changeRevision = task.changeRevision;
            found.condition.criteriaVersion = task.criteriaVersion;
            syncMechanicalCompletion(task);
            saveTask(task, actor, "condition_evaluated", { conditionId, evaluation });
            return summarize(task);
        });
    }

    function evaluateCriterion(taskId, criterionId, evaluation, result = "", evidence = "", actor = "agent") {
        if (!EVALUATIONS.includes(evaluation)) throw new Error(`Invalid evaluation "${evaluation}"`);
        if (evaluation === "PASSED" && !evidence.trim()) throw new Error("PASSED requires evidence");
        if (evaluation === "NOT_APPLICABLE" && !result.trim()) throw new Error("NOT_APPLICABLE requires a reason");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const criterion = task.acceptanceCriteria.find((item) => item.id === criterionId);
            if (!criterion) throw new Error(`Acceptance criterion "${criterionId}" was not found`);
            criterion.evaluation = evaluation;
            criterion.result = optionalText(result);
            criterion.evidence = optionalText(evidence);
            criterion.evaluatedBy = actor;
            criterion.evaluatedAt = now();
            criterion.criteriaVersion = task.criteriaVersion;
            syncMechanicalCompletion(task);
            saveTask(task, actor, "criterion_evaluated", { criterionId, evaluation });
            return summarize(task);
        });
    }

    function updateAcceptanceCriteria(taskId, criteria, reason, actor = "human") {
        if (actor !== "human") throw new Error("Acceptance Criteria changes require human approval");
        if (!Array.isArray(criteria) || criteria.length === 0) throw new Error("At least one Acceptance Criterion is required");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.acceptanceCriteria = makeCriteria(criteria);
            task.acceptanceCriteria = task.acceptanceCriteria.map((criterion) => ({
                ...criterion,
                criteriaVersion: task.criteriaVersion + 1,
            }));
            task.criteriaVersion += 1;
            task.decisions.push({
                id: randomUUID(),
                type: "ACCEPTANCE_CRITERIA",
                question: optionalText(reason) || "Acceptance Criteria changed.",
                status: "RESOLVED",
                approved: true,
                response: optionalText(reason),
                createdAt: now(),
                resolvedAt: now(),
            });
            task.stage = "PLANNING";
            task.status = "RUNNING";
            invalidateFrom(task, "PLANNING");
            for (const gate of task.gates) {
                for (const condition of gate.conditions) {
                    condition.criteriaVersion = task.criteriaVersion;
                }
            }
            saveTask(task, actor, "acceptance_criteria_updated", { reason, criteriaVersion: task.criteriaVersion });
            return summarize(task);
        });
    }

    function transition(taskId, target, reason = "", actor = "agent") {
        if (!STAGES.includes(target)) throw new Error(`Invalid target stage "${target}"`);
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const currentIndex = STAGES.indexOf(task.stage);
            const targetIndex = STAGES.indexOf(target);
            if (targetIndex === currentIndex) {
                saveTask(task, actor, "transition_rejected", { target, reason: "Target is the current stage." });
                return { accepted: false, task: summarize(task), unmet: [{ id: "STAGE", text: "Target is the current stage." }] };
            }
            if (targetIndex > currentIndex + 1) {
                const result = { accepted: false, task: summarize(task), unmet: [{ id: "STAGE", text: "Stages can only advance one gate at a time." }] };
                saveTask(task, actor, "transition_rejected", { target, reason: "Stage skipped." });
                return result;
            }
            if (targetIndex < currentIndex) {
                if (!reason.trim()) throw new Error("A reason is required when returning to an earlier stage");
                invalidateFrom(task, target);
                task.stage = target;
                task.status = target === "APPROVAL" ? "WAITING_FOR_USER" : "RUNNING";
                if (targetIndex <= STAGES.indexOf("VERIFYING")) {
                    task.acceptanceCriteria = task.acceptanceCriteria.map((criterion) => ({
                        ...criterion,
                        evaluation: "PENDING",
                        result: "",
                        evidence: "",
                        evaluatedBy: "",
                        evaluatedAt: "",
                    }));
                }
                syncMechanicalCompletion(task);
                saveTask(task, actor, "transitioned", { from: STAGE_DEFINITIONS[currentIndex].id, to: target, reason, returnToStage: true });
                return { accepted: true, task: summarize(task), unmet: [] };
            }
            const sourceGate = task.gates.find((gate) => gate.source === task.stage);
            syncMechanicalCompletion(task);
            if (!sourceGate || !gateIsPassed(task, sourceGate)) {
                const unmet = unmetConditions(task, sourceGate).map((condition) => ({ id: condition.id, text: condition.text }));
                saveTask(task, actor, "transition_rejected", { from: task.stage, to: target, reason: "Gate conditions were unmet.", unmet });
                return { accepted: false, task: summarize(task), unmet };
            }
            task.stage = target;
            task.status = target === "DONE" ? "IDLE" : target === "APPROVAL" ? "WAITING_FOR_USER" : "RUNNING";
            if (target === "DONE") task.completedAt = now();
            task.nextAction = target === "DONE" ? "Completed." : `${STAGE_DEFINITIONS[targetIndex].name} stage started.`;
            saveTask(task, actor, "transitioned", { from: STAGE_DEFINITIONS[currentIndex].id, to: target, reason });
            return { accepted: true, task: summarize(task), unmet: [] };
        });
    }

    function recordChange(taskId, description, actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.changeRevision += 1;
            task.acceptanceCriteria = task.acceptanceCriteria.map((criterion) => ({
                ...criterion,
                evaluation: "PENDING",
                result: "",
                evidence: "",
                evaluatedBy: "",
                evaluatedAt: "",
            }));
            invalidateFrom(task, "VERIFYING");
            if (STAGES.indexOf(task.stage) >= STAGES.indexOf("VERIFYING")) {
                task.stage = "VERIFYING";
                task.status = "RUNNING";
            }
            syncMechanicalCompletion(task);
            saveTask(task, actor, "change_recorded", { description: requireText(description, "description"), changeRevision: task.changeRevision });
            return summarize(task);
        });
    }

    function addBlocker(taskId, description, actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.blockers.push({
                id: randomUUID(),
                description: requireText(description, "description"),
                createdAt: now(),
                resolvedAt: "",
            });
            task.status = "BLOCKED";
            syncMechanicalCompletion(task);
            saveTask(task, actor, "blocker_added", { description });
            return summarize(task);
        });
    }

    function resolveBlocker(taskId, blockerId, actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const blocker = task.blockers.find((item) => item.id === blockerId);
            if (!blocker) throw new Error(`Blocker "${blockerId}" was not found`);
            blocker.resolvedAt = now();
            task.status = statusAfterTaskChecks(task);
            syncMechanicalCompletion(task);
            saveTask(task, actor, "blocker_resolved", { blockerId });
            return summarize(task);
        });
    }

    function addInstruction(taskId, instruction, actor = "human") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.instructions.push({
                id: randomUUID(),
                instruction: requireText(instruction, "instruction"),
                createdAt: now(),
                deliveredAt: "",
            });
            saveTask(task, actor, "instruction_added", { instruction });
            return summarize(task);
        });
    }

    function addSession(taskId, sessionId, title = "Development session", role = "development", actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const id = requireText(sessionId, "sessionId");
            if (!task.sessions.some((item) => item.id === id)) {
                task.sessions.push({
                    id,
                    title: optionalText(title) || "Development session",
                    role: optionalText(role) || "development",
                    status: "UNKNOWN",
                    lastActivityAt: now(),
                });
            }
            task.sessionId = task.sessionId || id;
            saveTask(task, actor, "session_linked", { sessionId: id });
            return summarize(task);
        });
    }

    function updateSessionStatus(taskId, sessionId, status, actor = "agent") {
        if (!STATUSES.includes(status)) throw new Error(`Invalid status "${status}"`);
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const session = task.sessions.find((item) => item.id === sessionId);
            if (!session) throw new Error(`Session "${sessionId}" was not found`);
            session.status = status;
            session.lastActivityAt = now();
            task.lastActivityAt = now();
            task.status = statusAfterTaskChecks(task);
            saveTask(task, actor, "session_status_updated", { sessionId, status });
            return summarize(task);
        });
    }

    function markSessionStatus(sessionId, status, actor = "system") {
        if (!STATUSES.includes(status)) throw new Error(`Invalid status "${status}"`);
        const id = optionalText(sessionId);
        if (!id) return [];
        return transaction(() => {
            const rows = db.prepare("SELECT data FROM tasks").all();
            const changed = [];
            for (const row of rows) {
                const task = readStoredTask(row);
                if (!task.sessions.some((session) => session.id === id) &&
                    task.sessionId !== id) {
                    continue;
                }
                if (!task.sessions.some((session) => session.id === id)) {
                    task.sessions.push({
                        id,
                        title: "Development session",
                        role: "development",
                        status,
                        lastActivityAt: now(),
                    });
                } else {
                    const session = task.sessions.find((item) => item.id === id);
                    session.status = status;
                    session.lastActivityAt = now();
                }
                task.sessionId = task.sessionId || id;
                task.lastActivityAt = now();
                task.status = statusAfterTaskChecks(task);
                saveTask(task, actor, "session_status_updated", { sessionId: id, status });
                changed.push(summarize(task));
            }
            return changed;
        });
    }

    function markSessionActive(sessionId, actor = "system") {
        return markSessionStatus(sessionId, "RUNNING", actor);
    }

    function markSessionStopped(sessionId, status = "IDLE", actor = "system") {
        return markSessionStatus(sessionId, status, actor);
    }

    function setPr(task, value) {
        const prUrl = optionalText(value) ? githubUrl(value, "pull") : "";
        if (task.prUrl === prUrl) return;
        if (!task.requiresPr) throw new Error("A task with requiresPr=false cannot link a PR");
        if (task.stage === "DONE") throw new Error("Reopen the task before changing its PR");
        task.prUrl = prUrl;
        task.prMerged = false;
        task.prPoll = { known: false, merged: false };
        Object.assign(getCondition(task, "C-04").condition, {
            evaluation: "PENDING", evidence: "", reason: "", evaluatedBy: "", evaluatedAt: "",
        });
        syncMechanicalCompletion(task);
    }

    function linkPr(taskId, prUrl, actor = "human") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            setPr(task, prUrl);
            saveTask(task, actor, "pr_linked", { prUrl: task.prUrl });
            return summarize(task);
        });
    }

    function linkIssue(taskId, issueUrl, actor = "human") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.issueUrl = uniqueIssueUrl(issueUrl, task);
            saveTask(task, actor, "issue_linked", { issueUrl: task.issueUrl });
            return summarize(task);
        });
    }

    function addReviewFinding(taskId, description, blocking, returnToStage = "", actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const finding = {
                id: randomUUID(),
                description: requireText(description, "review finding"),
                blocking: blocking === true,
                returnToStage: optionalText(returnToStage),
                createdAt: now(),
                resolvedAt: "",
            };
            task.reviewFindings.push(finding);
            if (finding.blocking) {
                const target = STAGES.includes(finding.returnToStage) ? finding.returnToStage : "IMPLEMENTING";
                if (STAGES.indexOf(target) > STAGES.indexOf(task.stage)) {
                    throw new Error("A review finding cannot advance the task to a later stage");
                }
                task.stage = target;
                task.status = "RUNNING";
                task.nextAction = "Resolve the blocking review finding.";
                invalidateFrom(task, target);
            }
            syncMechanicalCompletion(task);
            saveTask(task, actor, "review_finding_added", finding);
            return summarize(task);
        });
    }

    function resolveReviewFinding(taskId, findingId, actor = "agent") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const finding = task.reviewFindings.find((item) => item.id === findingId);
            if (!finding) throw new Error(`Review finding "${findingId}" was not found`);
            finding.resolvedAt = now();
            task.status = statusAfterTaskChecks(task);
            syncMechanicalCompletion(task);
            saveTask(task, actor, "review_finding_resolved", { findingId });
            return summarize(task);
        });
    }

    function addDecision(taskId, question, actor = "human") {
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            task.decisions.push({
                id: randomUUID(),
                type: "GENERAL",
                question: requireText(question, "decision question"),
                status: "PENDING",
                approved: null,
                response: "",
                createdAt: now(),
                resolvedAt: "",
            });
            task.status = "WAITING_FOR_USER";
            syncMechanicalCompletion(task);
            saveTask(task, actor, "decision_added", { question });
            return summarize(task);
        });
    }

    function resolveDecision(taskId, decisionId, response, approved, actor = "human") {
        if (actor !== "human") throw new Error("Human decisions require human resolution");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            const decision = task.decisions.find((item) => item.id === decisionId);
            if (!decision) throw new Error(`Decision "${decisionId}" was not found`);
            if (decision.status !== "PENDING") throw new Error("Decision already resolved");
            if (typeof approved !== "boolean") throw new Error("A boolean decision is required");
            decision.status = "RESOLVED";
            decision.approved = approved === true;
            decision.response = requireText(response, "decision response");
            decision.resolvedAt = now();
            if (!approved) rejectPlan(task);
            task.status = statusAfterTaskChecks(task);
            syncMechanicalCompletion(task);
            saveTask(task, actor, "decision_resolved", { decisionId, approved });
            return summarize(task);
        });
    }

    function syncGitHubStatus(taskId, poll, actor, isPr) {
        if (actor !== "system") throw new Error("GitHub verification requires a system check");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            if (task.requiresPr !== isPr) throw new Error("Unexpected GitHub verification mode");
            const urlKey = isPr ? "prUrl" : "issueUrl";
            const kind = isPr ? "pull" : "issues";
            if (githubUrl(poll?.[urlKey], kind) !== githubUrl(task[urlKey], kind)) return summarize(task);
            const key = isPr ? "prPoll" : "issuePoll";
            const previous = task[key];
            const known = poll.known === true && !poll.error;
            const result = {
                source: optionalText(poll.source) || "github",
                checkedAt: optionalText(poll.checkedAt) || now(),
                known,
                error: optionalText(poll.error),
            };
            if (isPr) {
                result.merged = known && poll.merged === true;
                result.mergedAt = optionalText(poll.mergedAt);
                result.mergeCommitSha = optionalText(poll.mergeCommitSha);
                task.prMerged = result.merged;
            } else {
                result.completed = known && poll.completed === true;
            }
            task[key] = result;
            syncMechanicalCompletion(task);
            const completed = tryAutoComplete(task);
            if (!completed && Object.keys(result).every((field) => field === "checkedAt" || previous[field] === result[field])) {
                persistNormalizedTask(task);
            } else {
                const action = isPr ? "pr_status_synced" : "issue_status_synced";
                saveTask(task, actor, completed ? action + "_and_completed" : action, { ...result, [urlKey]: task[urlKey] });
            }
            return summarize(task);
        });
    }

    function syncIssueStatus(taskId, poll, actor = "system") {
        return syncGitHubStatus(taskId, poll, actor, false);
    }

    function syncPrStatus(taskId, poll, actor = "system") {
        return syncGitHubStatus(taskId, poll, actor, true);
    }

    function updateDefinitions(changes, actor = "human") {
        if (actor !== "human") throw new Error("Gate definitions can only be edited by a human");
        return transaction(() => {
            const current = getDefinitions();
            const next = {
                version: current.version + 1,
                commonDefinitionOfDone: Array.isArray(changes.commonDefinitionOfDone)
                    ? changes.commonDefinitionOfDone.map((item) => requireText(item, "Common Definition of Done"))
                    : clone(current.commonDefinitionOfDone),
                taskTypeDefinitionsOfDone: changes.taskTypeDefinitionsOfDone
                    ? clone(changes.taskTypeDefinitionsOfDone)
                    : clone(current.taskTypeDefinitionsOfDone),
                gates: Array.isArray(changes.gates) ? clone(changes.gates) : clone(current.gates),
            };
            validateDefinitions(next);
            for (const items of Object.values(next.taskTypeDefinitionsOfDone)) {
                if (!Array.isArray(items) || items.length === 0) throw new Error("Task Type Definitions of Done must not be empty");
            }
            db.prepare("UPDATE metadata SET value = ? WHERE key = 'definitions'")
                .run(JSON.stringify(next));
            db.prepare("INSERT INTO history (task_id, at, actor, action, detail) VALUES ('', ?, ?, 'definitions_updated', ?)")
                .run(now(), actor, JSON.stringify({ version: next.version }));
            return cloneDefinitions(next);
        });
    }

    function listArchivedTasks() {
        return transaction(() => {
            refreshStaleTasks();
            refreshArchiveTasks();
            return db.prepare("SELECT data FROM tasks ORDER BY updated_at DESC").all()
                .map((row) => summarize(readStoredTask(row)))
                .filter((task) => task.archived);
        });
    }

    function archiveTask(taskId, actor = "human") {
        if (actor !== "human") throw new Error("Manual archive requires a human operation");
        return transaction(() => {
            const task = getTaskOrThrow(taskId);
            if (task.stage !== "DONE") throw new Error("Only DONE tasks can be archived");
            task.archived = true;
            task.archivedAt = now();
            task.archiveReason = "manual";
            task.manuallyArchived = true;
            saveTask(task, actor, "manually_archived", { archivedAt: task.archivedAt });
            return summarize(task);
        });
    }

    function deleteTask(taskId, actor = "human") {
        if (actor !== "human") throw new Error("Manual delete requires a human operation");
        return transaction(() => {
            getTaskOrThrow(taskId);
            db.prepare("DELETE FROM history WHERE task_id = ?",).run(taskId);
            db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId);
            return { id: taskId, deleted: true, actor };
        });
    }

    function history(taskId) {
        return db.prepare("SELECT at, actor, action, detail FROM history WHERE task_id = ? ORDER BY id DESC").all(taskId)
            .map((row) => ({
                at: row.at,
                actor: row.actor,
                action: row.action,
                detail: JSON.parse(row.detail),
            }));
    }

    function attentionTasks() {
        return listTasks().filter((task) => task.attention);
    }

    return {
        createTask,
        createTasks,
        listTasks,
        getTask,
        updateTask,
        updateAcceptanceCriteria,
        evaluateCondition,
        evaluateCriterion,
        transition,
        recordChange,
        addBlocker,
        resolveBlocker,
        addInstruction,
        addSession,
        updateSessionStatus,
        markSessionActive,
        markSessionStopped,
        linkPr,
        linkIssue,
        addReviewFinding,
        resolveReviewFinding,
        addDecision,
        resolveDecision,
        syncIssueStatus,
        syncPrStatus,
        updateDefinitions,
        getDefinitions,
        listArchivedTasks,
        archiveTask,
        deleteTask,
        history,
        attentionTasks,
        close: () => db.close(),
    };
}
