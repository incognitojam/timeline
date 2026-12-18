---
name: review-branch
description: Run this repository's independent review of the current branch or a specified diff target, using the reviewer subagent and one complete pass from the other model family. Use for the review a pull request needs before it merges, when the user invokes $review-branch, or when they ask for a full code review using the repository review checks.
---

# Review Branch

Start two reviews with fresh context, in one message so they run concurrently. Give each only:

- the current worktree path;
- the requested diff target, defaulting to `origin/main...HEAD`;
- acceptance criteria and scope notes stated by the user.

1. **Reviewer subagent.** Spawn the project `reviewer` subagent of your own provider. Tell it to review the code, apply the repository review guidance and checks, return findings only, and make no edits.
2. **Cross-model pass.** With `delegate_task`, start one child on the other model family (Codex from a Claude session, Claude from a Codex session) at high reasoning effort. Take the model from `orchestrator_capabilities`, never a lightweight one. Tell it to:
   - read the whole diff and the enclosing functions itself, without subagents;
   - apply the Code Review Checklist in `AGENTS.md` and every check in `.agents/checks/*.md`;
   - check each finding against the code before reporting it;
   - report as "Reporting" in `.agents/reviewer-guidance.md` describes, and make no edits.

   Without `delegate_task`, run only the reviewer subagent and report that the cross-model pass did not run.

Wait for both, then relay the two packets without performing another review. If a packet says a phase did not run, or the cross-model pass did not run, lead with that: the review is incomplete until it is rerun or the user accepts the gap.
