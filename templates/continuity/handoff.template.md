# Session Handoff

This is derived navigation, not execution state or authorization.

- Milestone: `{{ template.milestone-id }}@1`
- Phase: `{{ template.phase-id }}@1`
- Task: `{{ template.task-id }}@1`
- Current task state: `{{ template.task-state }}`
- Approval reference and validity: `{{ template.approval-id }}@1` / `{{ template.approval-validity }}`
- Context manifest: `{{ template.context-id }}@1`
- Completed work: {{ template.completed-work }}
- Executed checks: {{ template.executed-checks }}
- Failures, skips, and blockers: {{ template.blockers }}
- Verification gaps: {{ template.verification-gaps }}
- Relevant decisions: {{ template.relevant-decisions }}
- Next safe action: {{ template.next-safe-action }}

Current repository records override this summary.
