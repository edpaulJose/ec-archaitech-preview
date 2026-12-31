# Repository Path Conventions

Paths stored in AIDF configuration are normalized and relative to the managed
repository root:

- Use `/` as the separator on every platform.
- Do not use absolute POSIX paths, Windows drive paths, or backslashes.
- Do not use empty, `.` or `..` path segments.
- Do not end paths with `/`.
- Use `.` only where a schema explicitly allows the repository root itself.

JSON Schema validation rejects lexical traversal but cannot determine what a
symlink resolves to or whether the current process may access a path. Runtime
code must resolve the real path, confirm repository containment, and apply
filesystem authorization before reading or writing.
