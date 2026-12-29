import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { decisionCommand, decisionNoticeFor, latestRequest, saveDecision } from "./board-client.mjs";
import { renderBoardHtml } from "./board-server.mjs";

test("the board embeds the fixed stylesheet exactly and uses its controls", () => {
    const css = readFileSync(new URL("./vendor/notelligent-ui/notelligent-ui.css", import.meta.url), "utf8");
    const hash = createHash("sha256").update(css).digest("hex");
    assert.equal(hash, "c4197f10cbeb86f046c68131ef87647bf970c6a9c76f03e6689e68a3a0336d4a");
    const html = renderBoardHtml("synthetic-token");
    assert.ok(html.includes(css));
    assert.ok(html.includes("nui-button nui-button--primary"));
    assert.ok(html.includes('class="nui-input"'));
    assert.ok(html.includes('const token = "synthetic-token"'));
    assert.ok(!html.includes("__BOARD_CLIENT__"));
});

test("an old detail or poll result cannot supersede a later selection or close", () => {
    const requests = latestRequest();
    const first = requests.next(), second = requests.next();
    assert.equal(requests.isCurrent(first), false);
    assert.equal(requests.isCurrent(second), true);
    requests.cancel();
    assert.equal(requests.isCurrent(second), false);
});

test("only the explicit decision outcome and nonblank response may be submitted", () => {
    assert.throws(() => decisionCommand("task", "decision", "  ", "approve"), /Enter a response/);
    assert.throws(() => decisionCommand("task", "decision", "sample", "unknown"), /Select a decision outcome/);
    assert.deepEqual(decisionCommand("task", "decision", "sample ", "reject"), {
        operation: "resolve_decision", taskId: "task", decisionId: "decision", response: "sample", approved: false,
    });
});

const command = decisionCommand("task", "decision", "sample", "approve");
const decision = { id: "decision", status: "RESOLVED", response: "sample", approved: true };

test("a lost response after save is recovered by read without another write", async () => {
    const calls = [];
    const result = await saveDecision(async (path, body) => {
        calls.push([path, body]);
        if (body) throw new Error("response lost");
        return { id: "task", decisions: [decision] };
    }, command);
    assert.equal(result.outcome, "recorded");
    assert.deepEqual(calls, [["/api/command", command], ["/api/task?id=task", undefined]]);
});

test("an independently resolved decision is not reported as this user's response", async () => {
    const result = await saveDecision(async (path, body) => {
        if (body) throw new Error("already resolved");
        return { decisions: [{ ...decision, response: "different response" }] };
    }, command);
    assert.equal(result.outcome, "resolved-elsewhere");
});

test("a failed write with a pending decision retains the original failure for a manual retry", async () => {
    const failure = new Error("write unavailable");
    await assert.rejects(saveDecision(async (path, body) => {
        if (body) throw failure;
        return { decisions: [{ ...decision, status: "PENDING" }] };
    }, command), error => error === failure);
    await assert.rejects(saveDecision(async () => { throw failure; }, command), error => error === failure);
});


test("separately resolved decision notices stay scoped to the original decision and task", () => {
    const notice = { taskId: "task", decisionId: "decision", message: "Saved elsewhere" };
    assert.equal(decisionNoticeFor(notice, "task", "decision"), "Saved elsewhere");
    assert.equal(decisionNoticeFor(notice, "task", "another-decision"), "");
    assert.equal(decisionNoticeFor(notice, "other-task", "decision"), "");
    assert.equal(decisionNoticeFor(null, "task", "decision"), "");
});
