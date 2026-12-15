---
name: agent-task-board-approval
description: Handle completion approval and PR merge status without AI self-approval.
---

# Completion Gate

Follow `agent-task-board-intake` if the task for this merge has not been identified. Use `agent_task_board_manage` to read that task before work. Keep its ID across stages and sessions.

Required conditions: C-01, C-02, C-03, C-04, C-05, C-06.

For a linked PR, verify the change summary and verification results in the PR before passing C-04. Only publish updates when authorized. If a planned PR is missing, record the blocker and keep the task open. The human provides explicit final approval (C-05). The system evaluates C-01, C-02, C-03 and C-06, including the PR merge status, and handles PR conditions for tasks without a PR. The task completes when all applicable conditions pass and human approval is recorded.
