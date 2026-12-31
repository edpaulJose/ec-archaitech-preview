# Incremental Existing-Application Onboarding

> This walkthrough is fictional and non-authoritative. It represents contract
> usage only; no repository was scanned and no real human was authenticated.

The approved inspection scope is the Stock Adjustment feature under
`src/inventory` at fictional repository revision `f1c710a`. Reporting is
explicitly excluded, suppliers remain unexplored, and coverage is `partial`.
The corpus therefore never claims full understanding of the repository.

The records keep epistemic states separate:

- `observed-stock-adjustment@1` is verified only against the cited source and
  establishes implementation behavior, not business authority.
- `imported-adjustment-audit-claim@1` is an unverified legacy-document claim.
- `inferred-negative-adjustment-rule@1` is generated inference with a human
  confirmation question; it remains unverified.
- `adjustment-role-gap@1` preserves the unanswered role question.
- `adjustment-audit-contradiction@1` stays disputed and unresolved.
- `stock-adjustment-requirement@1` is separately marked human-confirmed through
  a fictional confirmation reference. Structural validity does not authenticate
  that confirmation or make it operative outside this example.

The Project → Domain → Feature → Task knowledge chain is
`inventory-project@1` → `inventory-domain@1` →
`stock-adjustment-feature@1` → `inventory-onboarding-task-context@1`.
Future work must request human review for the remaining gap and contradiction;
it must not promote the inference or silently expand the inspected scope.
