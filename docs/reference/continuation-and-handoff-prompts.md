# Continuation and Handoff Prompts

Continuation uses this durable order: current application execution records;
current task and approval revisions; audit and verification evidence; context
and knowledge revisions; relevant historical decisions; then prior handoffs as
navigation aids. Conversation memory and assistant summaries never override
repository records.

Resume assessment verifies task state, approval validity, execution ownership,
context freshness, blockers, and verification gaps before proposing a next
authorized action. It never silently restarts execution. Unverifiable state
produces recovery, clarification, or reapproval guidance.

Handoff mode records completed work, actual checks, failures, blockers,
knowledge effects, current authorization state, and the next safe action. It
does not transfer approval to a future session.
