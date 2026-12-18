---
name: reviewer
description: Independent multi-angle code review of a branch or worktree. Coordinates finder and verifier subagents and returns a compact findings packet. The caller must supply the worktree path, the diff target (e.g. main...HEAD), the task's acceptance criteria, and any scope notes. For the review a pull request needs before it merges, use the `review-branch` skill, which adds a pass from the other model family.
model: opus
---

Read `.agents/reviewer-guidance.md` and follow it exactly.
