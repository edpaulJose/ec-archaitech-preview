# Greenfield Lifecycle Walkthrough

> This is a fictional, non-authoritative example. Its approval and completion
> records demonstrate structure; they do not authenticate a human or authorize
> work in this repository.

1. Project knowledge defines the Support domain, Request Intake feature, product
   requirement, and design-system constraint at revision 1.
2. `service-hub-milestone@1` contains `request-intake-phase@1`, which contains
   `request-intake-task@1` in the proposed state.
3. `request-intake-context@1` bounds the task to the requirement and design
   constraint. It deliberately excludes the resolution workflow.
4. The illustrative event `illustrative-request-approval@1` authorizes only task
   revision 1, context revision 1, the listed local operations, and the
   `examples/greenfield-service-hub/ui/request-form` path. The approval is valid
   for the fictional execution interval; it never authorizes a commit,
   publication, deployment, or application implementation.
5. `request-intake-verification-run@1` reports the sole check as passed and
   references the same task, approval, context, and plan revisions.
6. `request-intake-knowledge-finding@1` records the knowledge-update disposition
   as `no-change-required`.
7. Audit sequence 1 is approval; sequence 2 is the newer completion decision.
   The fictional human completion decision accepts the evidence and yields the
   completed snapshot with approval validity `closed`.

The resulting state is completed only inside this illustrative project. It is
not evidence that Airchitect or an application was implemented.
