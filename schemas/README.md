# AIDF Foundation Schemas

These schemas use JSON Schema Draft 2020-12 and canonical identifiers beneath
`urn:ec:aidf:schema:*`. All references resolve to bundled schemas; validation
must not retrieve remote schemas.

Schema version `1` is immutable after approval. A breaking change requires a
new schema version and explicit migration guidance. Additive changes must not
silently change the meaning of an already approved artifact.

The common schemas define reusable structure. Knowledge, context, onboarding,
and execution schemas live under their named directories. Application-owned
execution instances belong under `.aidf/execution`. Execution references
common, context, and knowledge artifacts in one direction; context and
knowledge schemas do not reference execution schemas.

Canonical reusable-skill schemas live under `skill/`. Skill manifests consume
context, execution, approval, permission, and verification contracts but cannot
grant authority. Provider-specific representations are derived artifacts and
are not part of the M01 registry.

Canonical prompt schemas live under `prompt/`. Prompt assets reference exact
skill revisions and existing context/execution contracts. They describe safe
composition and substitution but do not render prompts, invoke models, or
create execution authorization.

## Metadata dimensions

- `lifecycleStatus` describes record state: draft, active, superseded, archived.
- `provenance.origin` describes how knowledge was obtained.
- `authorityStatus` describes confirmation: unverified, human-confirmed,
  approved, disputed.

These dimensions are independent. Schema validation can require a confirmation
reference, but cannot establish that a human really performed or authorized an
action. Runtime authorization and audit enforcement are deferred.

## Paths

Repository paths are normalized, forward-slash-separated, and relative to the
repository root. Absolute paths, backslashes, empty segments, `.` segments, and
lexical `..` traversal are invalid. Schema validation is lexical only: symlink
containment and filesystem authorization must be enforced at runtime.

## Security

Tracked configuration stores credential references, never secret values.
Structural validation rejects raw secret fields in credential-reference
objects, but it is not comprehensive secret scanning. Secret detection,
loading, resolution, and redaction are deferred runtime responsibilities.

## Knowledge revisions

Knowledge keeps a stable artifact ID across immutable revisions. Revision two
and later identify their predecessor with `revisionLink`. Indexes enumerate
addressable revision paths and designate the current revision. An older record
is not edited merely to point at its successor.
