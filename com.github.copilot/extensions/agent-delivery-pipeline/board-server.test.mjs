import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startBoardServer } from "./board-server.mjs";
import { createTaskStore } from "./state.mjs";

test("the loopback decision route rejects malformed commands and keeps the human decision pending", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "adp-board-route-"));
    const store = createTaskStore(join(directory, "fixture.sqlite"));
    const task = store.createTask({ title: "Synthetic task", purpose: "Test decision route", repository: "example/fixture",
        issueUrl: "https://github.com/example/fixture/issues/1", acceptanceCriteria: [] }, "agent:test", "session:test");
    const pending = store.addDecision(task.id, "Choose a response", "agent:test");
    const decisionId = pending.decisions[0].id;
    const { server, origin } = await startBoardServer(store);
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    const htmlResponse = await fetch(`${origin}/`);
    assert.equal(htmlResponse.status, 200);
    assert.equal(htmlResponse.headers.get("content-security-policy"), "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; object-src 'none'");
    const token = (await htmlResponse.text()).match(/const token = "([^"]+)"/)[1];
    const headers = { "x-board-token": token, "content-type": "application/json", origin };
    assert.equal((await fetch(`${origin}/vendor/notelligent-ui/notelligent-ui.mjs`, { headers })).status, 404);
    const command = { operation: "resolve_decision", taskId: task.id, decisionId, response: "Sample answer", approved: true };
    const send = (body, override = {}) => fetch(`${origin}/api/command`, { method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body) });
    for (const invalid of [null, { ...command, response: {} }, { ...command, response: "  " }, { ...command, approved: "true" }, { ...command, operation: "transition" }]) {
        assert.equal((await send(invalid)).status, 400);
        assert.equal(store.getTask(task.id).decisions[0].status, "PENDING");
    }
    assert.equal((await send(command, { origin: "http://example.invalid" })).status, 403);
    assert.equal((await send(command, { "x-board-token": "incorrect" })).status, 403);
    assert.equal((await send(command)).status, 200);
    assert.equal((await send(command)).status, 400);
    const result = await fetch(`${origin}/api/task?id=${encodeURIComponent(task.id)}`, { headers: { "x-board-token": token } });
    assert.equal((await result.json()).decisions[0].response, "Sample answer");
    const history = store.history(task.id);
    assert.equal(history.filter(row => row.action === "decision_resolved").length, 1, JSON.stringify(history));
});
