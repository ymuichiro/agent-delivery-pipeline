---
name: agent-task-board-reviewing
description: Review the complete change and distinguish blocking findings from optional suggestions.
---

# Review Gate

Follow `agent-task-board-intake` if the task for this merge has not been identified. Use `agent_task_board_manage` to read that task before work. Keep its ID across stages and sessions.

Required conditions: R-01, R-02, R-03, R-04, R-05, R-06, R-07, R-08.

Review the complete change against the original user request and agreed changes. Check that every requirement is covered and each change serves the agreed scope. Identify unnecessary complexity and review conventions, security, maintainability, and reliability. Keep optional improvements separate from completion requirements. Use `add_review_finding` to record blocking findings with an appropriate return stage and rerun necessary verification after resolving them. Request transition to Approval when all applicable conditions pass.
