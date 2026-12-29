import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const htmlTemplate = readFileSync(new URL("./board.html", import.meta.url), "utf8");
const boardClient = readFileSync(new URL("./board-client.mjs", import.meta.url), "utf8");
const vendor = new URL("./vendor/notelligent-ui/", import.meta.url);
const sourceNames = ["notelligent-ui.css", "notelligent-ui.mjs", "notelligent-ui.d.mts"];
const sources = sourceNames.map(name => readFileSync(new URL(name, vendor)));
const expected = readFileSync(new URL("SHA256SUMS", vendor), "utf8").trim();
const checksums = sourceNames.map((name, index) => `${createHash("sha256").update(sources[index]).digest("hex")}  ${name}`);
if (expected !== checksums.join("\n")) {
    throw new Error("Notelligent UI checksum mismatch");
}
const [stylesheet, uiModule] = sources.map(source => source.toString("utf8"));
if (/<\/script/i.test(uiModule) || /<\/style/i.test(stylesheet)) {
    throw new Error("Notelligent UI source cannot be embedded in the board");
}

export function renderBoardHtml(token) {
    return htmlTemplate.replace("__NOTELLIGENT_UI__", () => stylesheet)
        .replace("__NOTELLIGENT_MODULE__", () => uiModule)
        .replace("__BOARD_CLIENT__", () => boardClient)
        .replace("__TOKEN__", () => token);
}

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

function executeCommand(store, command) {
    if (!command || typeof command !== "object" || Array.isArray(command)) throw new Error("Invalid board command");
    if (command.operation !== "resolve_decision") throw new Error("Unsupported board operation");
    if (typeof command.approved !== "boolean") throw new Error("Decision outcome required");
    if (typeof command.taskId !== "string" || typeof command.decisionId !== "string" || typeof command.response !== "string") throw new Error("Invalid decision fields");
    return store.resolveDecision(command.taskId, command.decisionId, command.response, command.approved, "human");
}

export async function startBoardServer(store) {
    const token = randomBytes(32).toString("base64url");
    let origin = "";
    const server = createServer(async (req, res) => {
        const host = req.headers.host;
        if (!origin || host !== origin.slice("http://".length)) {
            jsonResponse(res, 403, { error: "Invalid host" });
            return;
        }
        let url;
        try { url = new URL(req.url ?? "/", origin); }
        catch { jsonResponse(res, 400, { error: "Invalid request URL" }); return; }
        if (url.pathname === "/" && req.method === "GET") {
            res.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
                "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; object-src 'none'",
            });
            res.end(renderBoardHtml(token));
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
                jsonResponse(res, 200, executeCommand(store, command));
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
    return { server, origin };
}
