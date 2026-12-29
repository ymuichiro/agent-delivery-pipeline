// Each asynchronous view owns its latest request; a late result cannot select a task.
export function latestRequest() {
  let revision = 0;
  return { next: () => ++revision, isCurrent: (id) => id === revision, cancel: () => { revision++; } };
}

export function decisionCommand(taskId, decisionId, response, action) {
  if (typeof response !== "string" || !response.trim()) throw new Error("Enter a response.");
  if (action !== "approve" && action !== "reject") throw new Error("Select a decision outcome.");
  if (!taskId || !decisionId) throw new Error("Decision is no longer available.");
  return { operation: "resolve_decision", taskId, decisionId, response: response.trim(), approved: action === "approve" };
}

// A lost response after a committed write is ambiguous. Read the decision; never replay it automatically.
export async function saveDecision(api, command) {
  try {
    const task = await api("/api/command", command);
    return { task, outcome: "recorded" };
  } catch (failure) {
    try {
      const task = await api(`/api/task?id=${encodeURIComponent(command.taskId)}`);
      const decision = task?.decisions?.find(item => item.id === command.decisionId);
      if (decision?.status === "RESOLVED") {
        const outcome = decision.approved === command.approved && decision.response === command.response
          ? "recorded" : "resolved-elsewhere";
        return { task, outcome };
      }
    } catch { /* A failing read cannot prove whether the write succeeded. */ }
    throw failure;
  }
}

export function decisionNoticeFor(notice, taskId, decisionId) {
  return notice?.taskId === taskId && notice.decisionId === decisionId ? notice.message : "";
}

const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"
}[char]));

// Serialize only the HTML attributes provided by the shared native-control API.
const controlAttributeNames = Object.freeze({
  className: "class", htmlFor: "for", id: "id", type: "type", required: "required", disabled: "disabled",
  "aria-label": "aria-label", "aria-describedby": "aria-describedby", "aria-invalid": "aria-invalid",
  "aria-pressed": "aria-pressed",
  role: "role", "aria-atomic": "aria-atomic",
});
export function controlAttributes(props) {
  return Object.entries(props).flatMap(([key, value]) => {
    if (!Object.hasOwn(controlAttributeNames, key)) throw new Error("Unknown board control attribute");
    if (value === undefined) return [];
    const name = controlAttributeNames[key];
    if (name === "required" || name === "disabled") return value ? [name] : [];
    return [`${name}="${escapeHtml(value)}"`];
  }).join(" ");
}

/**
 * @param {string} token
 * @param {Pick<typeof import("./vendor/notelligent-ui/notelligent-ui.mjs"), "buttonProps" | "iconButtonProps" | "filterButtonProps" | "inputProps" | "fieldProps" | "statusProps" | "badgeProps" | "applyStatus">} ui
 */
export function startBoard(token, ui) {
  const { buttonProps, iconButtonProps, filterButtonProps, inputProps, fieldProps, badgeProps, statusProps, applyStatus } = ui;
  const button = (options) => controlAttributes(buttonProps(options));
  const iconButton = (className, label) => controlAttributes(iconButtonProps({ icon: "close", label, variant: "quiet", size: "compact", className }));
  const filterButton = (pressed) => controlAttributes(filterButtonProps({ pressed, size: "compact", className: "tab" }));
  const errorNotice = (urgency, className = "error", id) => controlAttributes({ ...statusProps({ tone: "error", urgency, className }), id });

  const icons = {
    close:'<path d="m6 6 12 12M18 6 6 18"/>',
    archive:'<path d="M4 7h16M5 7l1 13h12l1-13M3 4h18v3H3zM9 11h6"/>',
    chevron:'<path d="m9 18 6-6-6-6"/>',
    down:'<path d="m6 9 6 6 6-6"/>',
    back:'<path d="M19 12H5m7 7-7-7 7-7"/>',
    definitions:'<path d="m3 6 2 2 4-4M3 12l2 2 4-4M3 18l2 2 4-4M12 6h9m-9 6h9m-9 6h9"/>',
    repo:'<path d="M4 19V5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1 0-4h14M8 6h7"/>',
    chat:'<path d="M21 11a8 8 0 0 1-8 8H8l-5 3 1.5-5A8 8 0 0 1 3 11a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8Z"/>',
    pull:'<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10m12 0v-6a4 4 0 0 0-4-4h-2m0 0 3-3m-3 3 3 3"/>',
    gate:'<path d="m12 3 9 9-9 9-9-9z"/>',
    running:'<path d="m8 5 12 7-12 7z"/>',
    blocked:'<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 4h.01"/>',
    waiting:'<circle cx="12" cy="7" r="3"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
    idle:'<circle cx="12" cy="12" r="9"/><path d="M9 8v8m6-8v8"/>',
    done:'<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    pending:'<circle cx="12" cy="12" r="9"/>',
    failed:'<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
    link:'<path d="M14 4h6v6m0-6-9 9m7 0v6H5V6h6"/>'
  };
  const svg = (name, cls = "") => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || ""}</svg>`;
  const esc = escapeHtml;
  const stageOrder = [
    ["PLANNING", "Planning"],
    ["IMPLEMENTING", "Implementing"],
    ["VERIFYING", "Verifying"],
    ["REVIEWING", "Reviewing"],
    ["APPROVAL", "Completion"],
    ["DONE", "Done"],
  ];
  const app = document.querySelector(".app");
  const board = document.getElementById("board");
  const detail = document.getElementById("detail");
  let tasks = [];
  let definitions = null;
  let pollError = "";
  const pollRequests = latestRequest();
  const detailRequests = latestRequest();
  let detailLoading = false;
  const state = {
    repo: "all",
    filter: "all",
    expanded: new Set(stageOrder.slice(0, -1).map((entry) => entry[1])),
    selected: null,
    archived: false,
    decisionNotice: null,
  };

  async function api(path, body) {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "x-board-token": token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    const value = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(value?.error || `HTTP ${response.status}`);
    if (value === undefined) throw new Error("Invalid board response.");
    return value;
  }

  function stageTitle(stage) {
    return stageOrder.find((entry) => entry[0] === stage)?.[1] || stage;
  }

  function statusName(task) {
    const status = task.status;
    if (task.stage === "APPROVAL" && status === "WAITING_FOR_USER" && !task.decisions?.some(item => item.status === "PENDING")) return "Completion pending";
    if (status === "RUNNING") return "Running";
    if (status === "BLOCKED") return "Blocked";
    if (status === "WAITING_FOR_USER") return "Waiting for user";
    if (status === "UNKNOWN") return "Unknown";
    if (status === "IDLE") return "Idle";
    return status || "Unknown";
  }

  function statusIcon(status) {
    if (status === "RUNNING") return "running";
    if (status === "BLOCKED") return "blocked";
    if (status === "WAITING_FOR_USER") return "waiting";
    if (status === "DONE") return "done";
    if (status === "UNKNOWN") return "pending";
    return "idle";
  }

  function isAttention(task) {
    return task.attention === true ||
      task.status === "BLOCKED" ||
      task.status === "WAITING_FOR_USER" ||
      task.status === "UNKNOWN";
  }

  function gateCount(task) {
    const passed = task.gateSummary?.passed ?? 0;
    const total = task.gateSummary?.total ?? 0;
    return `${passed}/${total}`;
  }

  function prNumber(task) {
    if (!task.prUrl) return "";
    const match = task.prUrl.match(/\/pull\/(\d+)/);
    return match ? match[1] : "";
  }

  function prLink(task) {
    if (task.requiresPr === false) return "<span>No PR required</span>";
    if (!task.prUrl) return '<span>PR not created</span>';
    const number = prNumber(task);
    return `<a class="nui-focus ref-link" href="${esc(task.prUrl)}" target="_blank" rel="noreferrer" aria-label="Open pull request" title="Open pull request">${svg("pull")}${number ? `PR #${esc(number)}` : "Pull request"}</a>`;
  }

  function sessionLink(task) {
    const sessions = task.sessions?.length
      ? task.sessions
      : task.sessionId
        ? [{ id: task.sessionId, title: "Development session" }]
        : [];
    if (!sessions.length) return '<span class="session-link"></span>';
    const session = sessions[0];
    return `<a class="nui-focus ref-link session-link" href="ghapp://sessions/${esc(session.id)}" aria-label="Open linked session" title="Open linked session">${svg("chat")}${sessions.length > 1 ? ` <span class="count">${sessions.length}</span>` : ""}</a>`;
  }

  function statusMarkup(task) {
    const icon = task.stage === "DONE" ? "done" : statusIcon(task.status);
    const label = task.stage === "DONE" ? "Done" : statusName(task);
    const tone = icon === "blocked" ? "error" : icon === "waiting" ? "warning" : "neutral";
    return `<span ${controlAttributes(badgeProps({ tone, className: `status ${icon}` }))}>${svg(icon)}${esc(label)}</span>`;
  }

  const focusables = "button,select,summary,textarea,input,a[href]";
  function focusKey(element) {
    if (element.id) return `id:${element.id}`;
    for (const key of ["task", "filter", "action", "archivedTask"]) {
      if (element.dataset[key]) return `${key}:${element.dataset[key]}`;
    }
    if (element.matches("summary")) return `summary:${element.textContent.trim()}`;
    if (element.matches("a[href]")) return `href:${element.getAttribute("href")}`;
    return null;
  }
  function captureFocus(container) {
    const element = document.activeElement;
    if (!container.contains(element)) return null;
    const key = focusKey(element);
    if (!key) return null;
    const index = [...container.querySelectorAll(focusables)].filter(item => focusKey(item) === key).indexOf(element);
    return { key, index };
  }
  function restoreFocus(container, snapshot) {
    if (!snapshot) return;
    const item = [...container.querySelectorAll(focusables)].filter(element => focusKey(element) === snapshot.key)[snapshot.index];
    item?.focus({ preventScroll: true });
  }

  function captureDetailDraft() {
    const values = {};
    const openDetails = [];
    detail.querySelectorAll("details").forEach((element, index) => {
      openDetails[index] = element.open;
    });
    detail.querySelectorAll("input,textarea,select").forEach((element, index) => {
      const key = element.id || element.name || `${element.tagName.toLowerCase()}-${index}`;
      values[key] = element.type === "checkbox" || element.type === "radio"
        ? element.checked
        : element.value;
    });
    return { scrollTop: detail.scrollTop, values, openDetails, focus: captureFocus(detail) };
  }

  function restoreDetailDraft(snapshot) {
    if (!snapshot) return;
    detail.querySelectorAll("input,textarea,select").forEach((element, index) => {
      const key = element.id || element.name || `${element.tagName.toLowerCase()}-${index}`;
      if (!(key in snapshot.values)) return;
      if (element.type === "checkbox" || element.type === "radio") element.checked = snapshot.values[key];
      else element.value = snapshot.values[key];
    });
    detail.querySelectorAll("details").forEach((element, index) => {
      if (snapshot.openDetails && typeof snapshot.openDetails[index] === "boolean") {
        element.open = snapshot.openDetails[index];
      }
    });
    detail.scrollTop = snapshot.scrollTop;
    restoreFocus(detail, snapshot.focus);
  }

  async function refresh() {
    const request = pollRequests.next();
    try {
      const [nextTasks, nextDefinitions] = await Promise.all([
        api("/api/board"),
        api("/api/definitions"),
      ]);
      if (!pollRequests.isCurrent(request)) return;
      if (!Array.isArray(nextTasks) || !nextDefinitions || !Array.isArray(nextDefinitions.gates)) throw new Error("Invalid board response.");
      tasks = nextTasks;
      definitions = nextDefinitions;
      pollError = "";
      renderBoard(true);
      if (state.selected && !state.archived && !detailLoading) {
        const task = tasks.find((item) => item.id === state.selected);
        if (task) await renderDetail(task, true);
        else showBoard(false);
      }
    } catch (error) {
      if (!pollRequests.isCurrent(request)) return;
      pollError = error instanceof Error ? error.message : "Failed to refresh board.";
      const pollErrorElement = board.querySelector("#poll-error");
      if (pollErrorElement) pollErrorElement.textContent = pollError;
      else renderBoard();
    }
  }

  function card(task) {
    return `
      <div class="task-item">
        <button class="task nui-focus ${isAttention(task) ? "attention" : ""}" data-task="${esc(task.id)}" aria-controls="detail" aria-pressed="${task.id === state.selected}" aria-label="${esc(task.title)}, ${esc(statusName(task))}">
          <span class="task-head">
            <span class="task-name">${esc(task.title)}</span>
            <span class="task-ref" title="${esc(task.repository || "Repository not linked")}">${esc(task.repository || "Repository not linked")}</span>
          </span>
          <span class="task-meta">
            ${statusMarkup(task)}
            ${task.stage !== "DONE" ? `<span class="gate-count">${svg("gate")}Gate ${gateCount(task)}</span>` : ""}
            ${svg("chevron", "task-arrow")}
          </span>
          <span class="task-note" title="${esc(task.nextAction || task.currentWork || "")}">${esc(task.nextAction || task.currentWork || "")}</span>
        </button>
        <div class="task-links">${prLink(task)}${sessionLink(task)}</div>
      </div>
    `;
  }

  function renderBoard(preserveRepository = false) {
    const keepSelect = preserveRepository && document.activeElement?.id === "repo" && board.contains(document.activeElement);
    const scroll = board.scrollTop;
    const focused = captureFocus(board);
    const repos = [...new Set(tasks.map((task) => task.repository).filter(Boolean))].sort();
    if (!keepSelect && state.repo !== "all" && !repos.includes(state.repo)) state.repo = "all";
    const repoTasks = tasks.filter((task) => state.repo === "all" || task.repository === state.repo);
    const visible = repoTasks.filter((task) => state.filter === "all" || isAttention(task));
    const markup = `
      <header class="top">
        <div class="topline">
          <h1>Agent Delivery Pipeline</h1>
          <button ${button({ variant: "quiet", size: "compact", className: "nui-focus icon-button" })} data-action="definitions" aria-label="Gate definitions" title="Gate definitions">${svg("definitions")}</button>
        </div>
        <div ${errorNotice("polite", "error", "poll-error")}>${esc(pollError)}</div>
        <div class="controls">
          <label class="repo-wrap">${svg("repo")}<span class="sr-only">Repository</span>
            <select ${controlAttributes(inputProps({ id: "repo", className: "nui-focus" }))}>
              <option value="all">All repositories</option>
              ${repos.map((repo) => `<option value="${esc(repo)}">${esc(repo)}</option>`).join("")}
            </select>${svg("down", "down")}
          </label>
          <div class="tabs" role="group" aria-label="Task filter">
            <button ${filterButton(state.filter === "all")} data-filter="all">All <span class="count">${repoTasks.length}</span></button>
            <button ${filterButton(state.filter === "attention")} data-filter="attention">Needs Attention <span class="count">${repoTasks.filter(isAttention).length}</span></button>
          </div>
        </div>
      </header>
      <div class="groups">
        ${stageOrder.map(([stageId, stageName]) => {
          const group = visible.filter((task) => task.stage === stageId);
          if (state.filter === "attention" && group.length === 0) return "";
          return `
            <details class="stage nui-disclosure" data-stage="${stageName}" ${state.filter === "attention" || state.expanded.has(stageName) ? "open" : ""}>
              <summary class="nui-focus">${svg("chevron", "chevron")}<span class="stage-label">${stageName}</span><span class="count">${group.length}</span></summary>
              ${group.length ? `<div class="task-list">${group.map(card).join("")}</div>` : ""}
            </details>
          `;
        }).join("")}
      </div>
    `;
    if (keepSelect) {
      // Retain the native select and its potentially open menu while visible rows and counts advance.
      const next = document.createElement("template");
      next.innerHTML = markup;
      board.querySelector(".groups").replaceWith(next.content.querySelector(".groups"));
      board.querySelector(".tabs").replaceWith(next.content.querySelector(".tabs"));
      board.querySelector("#poll-error").textContent = pollError;
    } else {
      board.innerHTML = markup;
      board.querySelector("#repo").value = state.repo;
      restoreFocus(board, focused);
    }
    board.scrollTop = scroll;
    board.querySelectorAll(".stage").forEach((element) => {
      element.addEventListener("toggle", () => {
        if (state.filter === "attention") return;
        if (element.open) state.expanded.add(element.dataset.stage);
        else state.expanded.delete(element.dataset.stage);
      });
    });
    if (state.selected !== null && !state.archived && !board.querySelector(`[data-task="${state.selected}"]`)) showBoard(false);
  }

  function updateSelection() {
    board.querySelectorAll("[data-task]").forEach((element) => {
      element.setAttribute("aria-pressed", String(element.dataset.task === state.selected));
    });
  }

  function showBoard(restoreFocus = true) {
    const selected = state.selected;
    detailRequests.cancel();
    detailLoading = false;
    state.selected = null;
    state.archived = false;
    state.decisionNotice = null;
    detail.classList.add("hidden");
    app.classList.remove("has-detail");
    detail.innerHTML = "";
    updateSelection();
    if (restoreFocus) {
      const target = selected ? board.querySelector(`[data-task="${selected}"]`) : null;
      (target || board.querySelector('[data-action="definitions"]'))?.focus({ preventScroll: true });
    }
  }

  function showDetail(html, preserveScroll = false, snapshot = null) {
    app.classList.add("has-detail");
    detail.classList.remove("hidden");
    detail.innerHTML = html;
    if (preserveScroll && snapshot) restoreDetailDraft(snapshot);
    else detail.scrollTop = 0;
    updateSelection();
    if (!preserveScroll && window.matchMedia("(max-width:559px)").matches) {
      detail.querySelector(".detail-close")?.focus({ preventScroll: true });
    }
  }

  function criterion(id, title, evaluation, evidence, reason) {
    const result = evaluation === "PASSED" ? "passed" : evaluation === "FAILED" ? "failed" : "pending";
    const label = evaluation === "PASSED" ? "Passed" : evaluation === "FAILED" ? "Failed" : evaluation === "NOT_APPLICABLE" ? "Not applicable" : "Pending";
    return `
      <details class="criterion nui-disclosure ${result}">
        <summary class="nui-focus">${svg(result === "passed" ? "done" : result === "failed" ? "failed" : "pending", "criterion-icon")}<span class="criterion-text"><span class="criterion-id">${esc(id)}</span><span>${esc(title)}</span></span><span class="sr-only">${label}</span>${svg("chevron", "chevron")}</summary>
        <div class="criterion-body"><b>${label}</b>${evidence ? `<br>Evidence: ${esc(evidence)}` : ""}${reason ? `<br>Reason: ${esc(reason)}` : ""}</div>
      </details>
    `;
  }

  async function renderDetail(task, preserveScroll = false, archived = false) {
    if (preserveScroll && (state.selected !== task.id || state.archived)) return;
    if (preserveScroll && detail.querySelector("form:focus-within,form[aria-busy=true],form [role=alert]:not(:empty)")) return;
    const request = detailRequests.next();
    if (!preserveScroll) detailLoading = true;
    if (state.selected !== task.id) state.decisionNotice = null;
    state.selected = task.id;
    state.archived = archived;
    updateSelection();
    let historyRows = [], historyError = "";
    try {
      historyRows = await api(`/api/history?taskId=${encodeURIComponent(task.id)}`);
      if (!Array.isArray(historyRows)) throw new Error("Invalid history response.");
    } catch (error) {
      historyRows = [];
      historyError = error instanceof Error ? error.message : "Could not load history.";
    }
    if (!detailRequests.isCurrent(request) || state.selected !== task.id) return;
    detailLoading = false;
    if (preserveScroll && detail.querySelector("form:focus-within,form[aria-busy=true],form [role=alert]:not(:empty)")) return;
    const snapshot = preserveScroll ? captureDetailDraft() : null;
    const gate = (task.gates || []).find((item) => item.source === task.stage) || null;
    const attentionBlock = isAttention(task) ? `
      <div class="attention-block">
        <div class="attention-title">${svg(task.status === "BLOCKED" ? "blocked" : "waiting")}${task.status === "BLOCKED" ? "Blocked" : task.decisions?.some(item => item.status === "PENDING") ? "Human decision required" : "Checks pending"}</div>
        <p>${esc(task.attentionReason || task.nextAction || "Action required.")}</p>
        ${task.nextAction && task.nextAction !== task.attentionReason ? `<div class="next"><strong>Next action</strong>${esc(task.nextAction)}</div>` : ""}
      </div>
    ` : "";
    const gateConditions = gate ? gate.conditions.map((condition) => criterion(
      condition.id, condition.text,
      condition.evaluation,
      condition.evidence,
      condition.reason,
    )).join("") : '<div class="note">No gate is active for this stage.</div>';
    const acceptanceCriteria = (task.acceptanceCriteria || []).map((item) => criterion(
      item.id, item.description,
      item.evaluation,
      item.evidence,
      item.reason,
    )).join("") || '<div class="note">No Acceptance Criteria recorded.</div>';
    const blockers = (task.blockers || []).map((blocker) => `
      <div class="item-row">
        <div class="item-row-head"><b>${blocker.resolvedAt ? "Resolved" : "Unresolved"}</b></div>
        <div>${esc(blocker.description)}</div>
      </div>
    `).join("") || '<div class="note">No blockers</div>';
    const findings = (task.reviewFindings || []).map((finding) => `
      <div class="item-row">
        <div class="item-row-head"><b>${finding.blocking ? "Blocking" : "Optional"}</b>${finding.resolvedAt ? "<span>Resolved</span>" : ""}</div>
        <div>${esc(finding.description)}</div>
      </div>
    `).join("") || '<div class="note">No review findings</div>';
    const decisions = (task.decisions || []).map((decision) => {
      const field = decision.status === "PENDING" ? fieldProps({ id: `answer-${decision.id}`, required: true }) : null;
      const notice = decisionNoticeFor(state.decisionNotice, task.id, decision.id);
      return `
      <div class="item-row">
        <div class="item-row-head"><b>${esc(decision.status)}</b></div>
        <div>${esc(decision.question)}</div>
        ${field ? `
          <form data-decision="${esc(decision.id)}" data-task="${esc(task.id)}">
            <label ${controlAttributes({ ...field.label, className: `${field.label.className} form-label` })}>Your response</label>
            <textarea ${controlAttributes(field.control)}></textarea>
            <div class="button-row">
              <button ${button({ variant: "quiet", type: "submit", className: "quiet" })} value="reject">Request changes</button>
              <button ${button({ variant: "primary", type: "submit", className: "primary" })} value="approve">Approve</button>
            </div>
            <div ${errorNotice("assertive", "error", `${field.control.id}-error`)}></div>
          </form>` : `<div class="note">${decision.approved ? "Approved" : "Changes requested"} · ${esc(decision.response)}</div>`}
        ${notice ? `<div ${errorNotice("polite", "error decision-notice")}>${esc(notice)}</div>` : ""}
      </div>
    `;
    }).join("") || '<div class="note">No decisions</div>';
    const linkedSessions = task.sessions?.length
      ? task.sessions
      : task.sessionId
        ? [{ id: task.sessionId, title: "Development session" }]
        : [];
    const sessions = linkedSessions.map((session) => `
      <a class="session-row nui-focus" href="ghapp://sessions/${esc(session.id)}">
        ${svg("chat")}<span>${esc(session.title)}</span>${svg("link")}
      </a>
    `).join("") || '<div class="note">No linked sessions</div>';
    const history = historyError ? `<div ${errorNotice("polite")}>${esc(historyError)}</div>` : historyRows.map((row) => `
      <div class="history-row"><b>${esc(row.action)}</b><div class="history-meta">${esc(row.actor)} · ${esc(row.at)}</div></div>
    `).join("") || '<div class="note">No history</div>';
    const allGates = (task.gates || []).map((item) => `
      <details class="fold nui-disclosure">
        <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>${esc(item.name)}</h2><span class="small-count">${item.conditions.length} conditions</span></summary>
        <div class="gate-list">${item.conditions.map((condition) => criterion(
          condition.id, condition.text,
          condition.evaluation,
          condition.evidence,
          condition.reason,
        )).join("")}</div>
      </details>
    `).join("");
    showDetail(`
      <header class="detail-header">
        <button ${iconButton("nui-focus icon-button detail-close", "Close detail")} data-action="back" title="Close">${svg("close")}</button>
        <div class="detail-ref"><span class="detail-repo">${svg("repo")}<span>${esc(task.repository || "Repository not linked")}</span></span>${prLink(task)}</div>
        <h1>${esc(task.title)}</h1>
        <div class="detail-meta"><span class="stage-tag">${esc(stageTitle(task.stage))}</span><span class="separator">/</span>${statusMarkup(task)}</div>
      </header>
      <details class="fold nui-disclosure" open>
        <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>Task overview</h2></summary>
        <div class="gate-list">
          <div class="item-row"><b>Purpose</b><div class="note">${esc(task.purpose || "Not recorded")}</div></div>
          <div class="item-row"><b>Scope</b><div class="note">${esc(task.scope || "Not recorded")}</div></div>
          <div class="item-row"><b>Out of scope</b><div class="note">${esc(task.outOfScope || "Not recorded")}</div></div>
          <div class="item-row"><b>Implementation plan</b><div class="note">${esc(task.implementationPlan || "Not recorded")}</div></div>
          <div class="item-row"><b>Branch</b><div class="note">${esc(task.branch || "Not linked")}</div></div>
          <div class="item-row"><b>Issue</b><div class="note">${task.issueUrl ? `<a href="${esc(task.issueUrl)}" target="_blank" rel="noreferrer">${esc(task.issueUrl)}</a>` : "Not linked"}</div></div>
          <div class="item-row"><b>Completion</b><div class="note">${task.requiresPr === false ? "Issue closed as completed" : "Pull request merged"}</div></div>
          <div class="item-row"><b>PR summary</b><div class="note">${esc(task.prSummary || "Not recorded")}</div></div>
          <div class="item-row"><b>Verification summary</b><div class="note">${esc(task.verificationSummary || "Not recorded")}</div></div>
        </div>
      </details>
      ${attentionBlock}
      <section class="section">
        <div class="section-title"><h2>${esc(gate?.name || "Completion")}</h2><span class="gate-count">${gateCount(task)}</span></div>
        <div class="gate-list">${gateConditions}</div>
      </section>
      <details class="fold nui-disclosure">
        <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>Acceptance Criteria</h2><span class="gate-count">${task.acceptanceSummary?.passed ?? 0}/${task.acceptanceSummary?.total ?? 0}</span></summary>
        <div class="gate-list">${acceptanceCriteria}</div>
      </details>
      <details class="fold nui-disclosure">
        <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>All gates</h2></summary>
        <div class="gate-list">${allGates}</div>
      </details>
      <section class="section">
        <div class="section-title"><h2>Current work</h2></div>
        <p class="note">${esc(task.currentWork || "Not recorded")}</p>
        <div class="next"><strong>Next action</strong>${esc(task.nextAction || "Not recorded")}</div>
      </section>
      <section class="section">
        <div class="section-title"><h2>Linked sessions</h2><span class="count">${linkedSessions.length}</span></div>
        <div class="session-list">${sessions}</div>
      </section>
      <section class="section ${!(task.blockers || []).length ? "section-empty" : ""}">
        <div class="section-title"><h2>Blockers</h2></div>
        ${blockers}
      </section>
      <section class="section ${!(task.reviewFindings || []).length ? "section-empty" : ""}">
        <div class="section-title"><h2>Review findings</h2></div>
        ${findings}
      </section>
      <section class="section ${!(task.decisions || []).length ? "section-empty" : ""}">
        <div class="section-title"><h2>Human decisions</h2></div>
        ${decisions}
      </section>
      <details class="fold nui-disclosure">
        <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>History</h2></summary>
        ${history}
      </details>
    `, preserveScroll, snapshot);
  }

  function definitionView() {
    detailRequests.cancel();
    detailLoading = false;
    state.selected = null;
    state.archived = false;
    state.decisionNotice = null;
    showDetail(`
      <div class="definition">
        <header class="detail-header">
          <div style="position:absolute;right:0;top:18px;display:flex;gap:8px">
            <button ${button({ variant: "quiet", size: "compact", className: "nui-focus icon-button" })} data-action="archived-view" aria-label="Archived tasks" title="Archived tasks">${svg("archive")}</button>
            <button ${iconButton("nui-focus icon-button", "Close")} data-action="back" title="Close">${svg("close")}</button>
          </div>
          <h1>Gate definitions</h1>
          <p class="note">Stage-specific pass conditions.</p>
        </header>
        ${(definitions?.gates || []).map((gate, index) => `
          <details class="fold nui-disclosure" ${index === 0 ? "open" : ""}>
            <summary class="section-summary nui-focus">${svg("chevron", "chevron")}<h2>${esc(gate.name)}</h2><span class="small-count">${gate.conditions.length} conditions</span></summary>
            <ul class="definition-list">${gate.conditions.map((condition) => `<li>${esc(condition.id)} ${esc(condition.text)}</li>`).join("")}</ul>
          </details>
        `).join("")}
      </div>
    `);
  }

  async function archivedView() {
    const request = detailRequests.next();
    detailLoading = true;
    let archived = [];
    try {
      archived = await api("/api/archived");
    } catch (error) {
      if (detailRequests.isCurrent(request)) { detailLoading = false; showOperationError(error); }
      return;
    }
    if (!detailRequests.isCurrent(request)) return;
    detailLoading = false;
    state.selected = null;
    state.archived = false;
    state.decisionNotice = null;
    showDetail(`
      <div class="definition">
        <header class="detail-header">
          <button ${iconButton("nui-focus icon-button detail-close", "Close")} data-action="back" title="Close">${svg("close")}</button>
          <h1>Archived tasks</h1>
        </header>
        ${archived.length ? archived.map((task) => `
          <button class="item-row nui-focus" data-archived-task="${esc(task.id)}">
            <span class="item-row-head"><b>${esc(task.title)}</b></span>
            <span class="note">${esc(task.repository || "Repository not linked")} · ${esc(task.archivedAt || task.completedAt || "")}</span>
          </button>
        `).join("") : '<div class="note">No archived tasks</div>'}
      </div>
    `);
  }

  board.addEventListener("change", (event) => {
    if (event.target.id === "repo") {
      state.repo = event.target.value;
      renderBoard();
    }
  });

  board.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.filter) {
      state.filter = button.dataset.filter;
      renderBoard();
      board.querySelector(`[data-filter="${state.filter}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (button.dataset.task) {
      const task = tasks.find((item) => item.id === button.dataset.task);
      if (task) renderDetail(task);
      return;
    }
    if (button.dataset.action === "definitions") {
      definitionView();
    }
  });

  function showOperationError(error) {
    let element = detail.querySelector("#operation-error");
    if (!element) {
      element = document.createElement("div");
      element.id = "operation-error";
      applyStatus(element, { tone: "error", urgency: "assertive", className: "error" });
      detail.prepend(element);
    }
    element.textContent = error instanceof Error ? error.message : "Operation failed.";
  }

  detail.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.action === "back") {
      showBoard();
      return;
    }
    if (button.dataset.action === "archived-view") {
      await archivedView();
      return;
    }
    if (button.dataset.archivedTask) {
      const request = detailRequests.next();
      detailLoading = true;
      try {
        const task = await api(`/api/task?id=${encodeURIComponent(button.dataset.archivedTask)}`);
        if (detailRequests.isCurrent(request)) await renderDetail(task, false, true);
      } catch (error) {
        if (detailRequests.isCurrent(request)) { detailLoading = false; showOperationError(error); }
      }
      return;
    }
  });

  function showDecisionError(answer, error, message, invalid = false) {
    const props = inputProps({ invalid, describedBy: message ? error.id : undefined });
    answer.setAttribute("aria-invalid", String(props["aria-invalid"]));
    if (props["aria-describedby"]) answer.setAttribute("aria-describedby", props["aria-describedby"]);
    else answer.removeAttribute("aria-describedby");
    error.textContent = message;
  }

  detail.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    if (!form.dataset.decision || !event.submitter || form.hasAttribute("aria-busy")) return;
    const answer = form.querySelector("textarea");
    const error = form.querySelector("[role=alert]");
    let command;
    try {
      command = decisionCommand(form.dataset.task, form.dataset.decision, answer.value, event.submitter.value);
    } catch (failure) {
      showDecisionError(answer, error, failure.message, !answer.value.trim());
      answer.focus();
      return;
    }
    showDecisionError(answer, error, "");
    form.setAttribute("aria-busy", "true");
    answer.readOnly = true;
    const buttons = form.querySelectorAll("button");
    buttons.forEach(button => button.disabled = true);
    try {
      const result = await saveDecision(api, command);
      if (form.isConnected) {
        if (result.outcome === "resolved-elsewhere") {
          state.decisionNotice = { taskId: command.taskId, decisionId: command.decisionId,
            message: "This decision was resolved separately. The response shown above is the saved response." };
        }
        form.replaceWith(result.outcome === "recorded" ? "Response recorded" : "Decision resolved separately.");
      }
      await refresh();
    } catch (failure) {
      showDecisionError(answer, error, failure.message);
      form.removeAttribute("aria-busy");
      answer.readOnly = false;
      buttons.forEach(button => button.disabled = false);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !detail.classList.contains("hidden")) showBoard();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh().catch(() => {});
  });

  refresh().catch((error) => {
    board.innerHTML = `<div ${errorNotice("assertive")}>${esc(error.message)}</div>`;
  });
  setInterval(() => {
    if (!document.hidden) refresh().catch(() => {});
  }, 3000);
}
