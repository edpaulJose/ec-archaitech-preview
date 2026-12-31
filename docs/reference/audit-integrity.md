# Audit Integrity Boundaries

Audit events have stable IDs, a stream ID, positive sequence, timestamp, actor,
type, and provenance. Sequence establishes declared ordering; timestamps are
evidence and not the sole ordering mechanism. Corrections append a record that
references the earlier event and rationale. They never edit the original.

Schema validity does not prove authenticity. Sequence values do not provide
tamper resistance, and identity references do not authenticate actors. JSON
Schema cannot guarantee append-only storage, digest correctness, unique
concurrent sequences, authorization, or effective secret redaction.

Trusted storage, transactional append behavior, concurrency control, actor
authentication, authorization, integrity verification, and redaction belong to
M03. M01-004 adds no signing, database, distributed lock, or event store.
