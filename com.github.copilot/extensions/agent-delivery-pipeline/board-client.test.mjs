import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { controlAttributes, decisionCommand, decisionNoticeFor, latestRequest, saveDecision } from "./board-client.mjs";
import { renderBoardHtml } from "./board-server.mjs";
import { buttonProps, fieldProps, filterButtonProps, statusProps } from "./vendor/notelligent-ui/notelligent-ui.mjs";

test("the board embeds the fixed stylesheet and module exactly without loading external script", () => {
    const vendor = new URL("./vendor/notelligent-ui/", import.meta.url);
    const expected = {
        "notelligent-ui.css": "dd13c4405c16759e841fbad1cf3a59777637712078229dabd25ec8e42a42e3e7",
        "notelligent-ui.mjs": "5acdcc067f99fa20cf9074db3fc34b554fedfa8dbda3a09c23a2f6b8eaeb4b08",
        "notelligent-ui.d.mts": "7ffa18a9d859dcc4c4494ac883d575c6792a795f69cc2623ea2dcf313f47c1f5",
    };
    const html = renderBoardHtml("synthetic-token");
    for (const [name, hash] of Object.entries(expected)) {
        const source = readFileSync(new URL(name, vendor), "utf8");
        assert.equal(createHash("sha256").update(source).digest("hex"), hash);
        if (!name.endsWith(".d.mts")) assert.ok(html.includes(source));
    }
    assert.ok(html.includes('const token = "synthetic-token"'));
    assert.ok(!html.includes("__BOARD_CLIENT__"));
    assert.ok(!html.includes("__NOTELLIGENT_MODULE__"));
    assert.doesNotMatch(html, /<script[^>]*\bsrc=/);
    const module = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
    const parsed = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: module, encoding: "utf8" });
    assert.equal(parsed.status, 0, parsed.stderr);
});

test("shared attributes are serialized safely, with native type and label relationships", () => {
    const button = controlAttributes(buttonProps({ variant: "primary", type: "submit", disabled: false, className: 'primary" onclick="bad' }));
    assert.match(button, /type="submit"/);
    assert.match(button, /nui-button--primary/);
    assert.doesNotMatch(button, /disabled|onclick="bad/);
    assert.match(button, /&quot;/);
    const filter = (pressed) => controlAttributes(filterButtonProps({ pressed, size: "compact", className: 'tab" onclick="bad' }));
    assert.match(filter(true), /nui-filter-button/);
    assert.match(filter(true), /type="button"/);
    assert.match(filter(true), /aria-pressed="true"/);
    assert.match(filter(false), /aria-pressed="false"/);
    assert.match(filter(false), /&quot;/);
    assert.doesNotMatch(filter(false), /onclick="bad/);
    const field = fieldProps({ id: "answer-sample", required: true, error: true });
    assert.match(controlAttributes(field.label), /for="answer-sample"/);
    assert.match(controlAttributes(field.control), /aria-describedby="answer-sample-error"/);
    assert.match(controlAttributes(field.control), /aria-invalid="true"/);
    assert.match(controlAttributes(field.control), /\brequired\b/);
    assert.match(controlAttributes(statusProps({ tone: "error", urgency: "assertive" })), /role="alert"/);
    assert.throws(() => controlAttributes({ onclick: "bad" }), /Unknown board control attribute/);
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
