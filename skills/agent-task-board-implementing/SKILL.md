---
name: agent-task-board-implementing
description: Implement only the agreed scope and record changes for a linked task.
---

# Implementation Gate

Follow `agent-task-board-intake` if the task for this merge has not been identified. Use `agent_task_board_manage` to read that task before work. Keep its ID across stages and sessions.

Required conditions: I-01, I-02, I-03, I-04, I-05, I-06, I-07.

Implement only the agreed scope. Use `record_change` for completed changes and `add_blocker` when work cannot continue. Update the branch and link the PR as soon as known. Evaluate the implementation conditions and request transition to Verifying when they pass. Return to Planning for agreed scope changes. Return to Implementing for implementation defects.
