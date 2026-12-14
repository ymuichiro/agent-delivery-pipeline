---
name: agent-task-board-approval
description: Handle completion approval and PR merge status without AI self-approval.
---

# Completion Gate

Use `agent_task_board_manage` to read the linked task before work.

Required conditions: C-01, C-02, C-03, C-04, C-05, C-06.

If a PR is linked, record the change summary and verification results in the PR and evaluate C-04. The human provides explicit final approval (C-05). The system evaluates C-01, C-02, C-03 and C-06, including the PR merge status, and handles PR conditions for tasks without a PR. The task completes when all applicable conditions pass and human approval is recorded.
