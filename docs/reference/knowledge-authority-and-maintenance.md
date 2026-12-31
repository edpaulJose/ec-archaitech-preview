# Knowledge Authority and Maintenance

Implementation evidence and business authority are separate:

| Knowledge | Origin | Authority implication |
| --- | --- | --- |
| Observed implementation | `source-inspection` | Proves behavior only at the cited revision |
| Existing documentation claim | `imported-documentation` | Remains an unverified claim |
| AI-inferred intent | `generated-inference` | Must remain unverified |
| Confirmed requirement | `human-input` | Requires a separately authenticated confirmation reference |

Schema validation can require a confirmation reference but cannot authenticate
it. Source inspection alone never authorizes an inferred business rule.

Maintenance modes are independent metadata:

- `human-maintained`: agents may propose changes only.
- `agent-maintained`: agents may update unverified generated material under the
  declared policy.
- `shared-maintenance`: agent updates require human review.

Human-confirmed, approved, and disputed knowledge cannot declare unrestricted
agent updates. Future synchronization must create a proposed new revision,
preserve the prior revision, disclose affected records, and obtain the required
review. M01-003 does not perform synchronization.
