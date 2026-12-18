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
2. **Cross-model pass.** With `delegate_task` (load it and `orchestrator_capabilities` first if your harness defers tools), start one child with `role: "review"` on the other model family: Codex from a Claude session, Claude from a Codex session. In `target`, name that provider, its most capable model from `orchestrator_capabilities`, and high for its effort option. Tell it to:
   - read the whole diff and the enclosing functions itself, without subagents and without this skill;
   - apply the Code Review Checklist in `AGENTS.md` and every check in `.agents/checks/*.md`;
   - check each finding against the code before reporting it;
   - list findings as "Reporting" in `.agents/reviewer-guidance.md` does, without the angle, then confirm in one line that it read the whole diff and checked each finding;
   - make no edits.

Wait for both, then relay the two packets, marking findings both raised, without performing another review. The review is complete when:

- the reviewer's packet states that every finder angle and verification ran as subagents;
- the cross-model packet confirms it read the whole diff and checked each finding.

A packet that leaves this out counts the same as one that reports a gap, and so does a cross-model pass that could not start because `delegate_task` is unavailable. Lead with what is missing, then rerun only that review or wait for the user to accept the gap.
