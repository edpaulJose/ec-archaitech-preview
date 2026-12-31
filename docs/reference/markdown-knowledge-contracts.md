# Markdown Knowledge Contracts

Human-oriented knowledge begins with YAML frontmatter delimited by `---`.
Frontmatter contains the schema ID/version, stable identity, revision,
lifecycle, authority, provenance, owner, maintenance policy, freshness, and
record-specific fields.

Schemas declare required human-readable ATX headings through the
`x-aidf-required-sections` annotation. Validation checks heading presence only;
it does not parse Markdown structure, interpret prose, rewrite content, or
claim that the prose is correct.

Deterministic diagnostics cover:

- `MARKDOWN_FRONTMATTER_MISSING`
- `MARKDOWN_FRONTMATTER_UNTERMINATED`
- `MARKDOWN_FRONTMATTER_PARSE_ERROR`
- `MARKDOWN_SECTION_MISSING`

No general Markdown parser is used. Secret values remain prohibited in both
frontmatter and prose; schema validation is not comprehensive secret scanning.
