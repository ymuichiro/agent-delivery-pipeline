---
name: agent-task-board-verifying
description: Run task-specific verification and evaluate Acceptance Criteria with evidence.
---

# Verification Gate

Follow `agent-task-board-intake` if the task for this merge has not been identified. Use `agent_task_board_manage` to read that task before work. Keep its ID across stages and sessions.

Required conditions: V-01, V-02, V-03, V-04, V-05, V-06, V-07.

Use `evaluate_criterion` to evaluate each Acceptance Criterion with evidence or a reasoned NOT_APPLICABLE result. Run verification proportional to task risk. Record unresolved failures as blockers instead of marking verification passed. Save verificationSummary with `update_task` and request transition to Reviewing when all applicable checks pass.
