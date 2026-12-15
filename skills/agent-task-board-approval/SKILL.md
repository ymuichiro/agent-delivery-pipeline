---
name: agent-task-board-approval
description: Check evidence and wait for GitHub to confirm delivery.
---

# Completion Gate

Follow `agent-task-board-intake` if the task for this Issue has not been identified. Use `agent_task_board_manage` to read that task before work. Keep its ID across stages and sessions.

Required conditions: C-01, C-02, C-03, C-04, C-06.

For PR work, verify the change summary and verification results in the linked PR before passing C-04. Keep the task open if the PR is missing. For work explicitly created with requiresPr false, no PR is needed. Record unresolved questions with `add_decision` and ask the user to answer in the Canvas.

The extension checks GitHub for a merged PR or, only for no-PR tasks, an Issue closed as completed. Once all applicable checks pass, completion is automatic. Never claim a merge, resolve a decision on the user's behalf, merge a PR or close an Issue just to finish a task.
