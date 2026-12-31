# Immutable Knowledge Revisions

A knowledge artifact keeps one stable `id`. Each immutable revision has an
increasing `revision` and its own addressable file:

```text
rules/<record-id>/
├── index.yaml
└── revisions/
    ├── 0001.md
    └── 0002.md
```

Revision two and later use `revisionLink.previous` and `changeSummary`. The
previous record is not edited. A knowledge index lists every retained revision
with its repository-relative path and digest, and `currentRevision` selects the
revision used by default.

Replacing one artifact with another uses an explicit `supersedes` relationship.
Historical IDs and revisions remain referenceable. Archival changes discovery
status, not retrievability. Git may add audit evidence, but the contract does
not depend on a Git-history or storage abstraction.

Fixture validation checks that the designated current revision exists and that
listed paths are present. Production index maintenance and storage enforcement
are deferred.
