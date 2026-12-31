# Schema Conventions

AIDF foundation schemas use JSON Schema Draft 2020-12. Canonical identifiers
use `urn:ec:aidf:schema:<area>:<artifact>:<version>`, and artifact documents
repeat the canonical identifier in `schemaId` with an integer `schemaVersion`.

Approved schema versions are immutable. Breaking changes create a new version;
records retain the version against which they were authored. All `$ref` values
must resolve from the local schema registry. Validators must not fetch schemas.

## Common metadata

Artifact schemas compose the common envelope, which keeps three independent
dimensions:

- Lifecycle: draft, active, superseded, archived.
- Origin: human input, imported documentation, source inspection, generated
  inference.
- Authority: unverified, human-confirmed, approved, disputed.

Human-confirmed and approved records require a structural confirmation
reference. Validation only proves that the reference is shaped correctly; it
does not authenticate the actor or approval. Runtime workflow and audit rules
must enforce authenticity later.

Provenance records identify source references and may include source revisions,
digests, and observation dates. Superseded records retain the prior artifact
reference and a rationale.

## Artifact catalog

| Contract | Owner |
| --- | --- |
| Common metadata, project config, security references | M01-002 |
| Business rules, requirements, features, architecture, data models, context manifests | M01-003 |
| Milestones, tasks, approvals, transitions, verification | M01-004 |
| Skills | M01-005 |
| Prompts | M01-006 |
| Templates and full documentation examples | M01-007 |

M01-002 deliberately does not define the detailed knowledge or execution
records owned by later approved tasks.
