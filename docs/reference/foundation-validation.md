# Foundation Validation

M01 uses two separate release gates. Passing candidate validation does not
create or authenticate a Git release baseline.

## Gate A — Candidate worktree validation

After dependencies are installed, run:

```sh
pnpm run validate:foundation
```

The command performs strict TypeScript checks, the complete Node test suite,
schema and expected-invalid fixture checks, cross-layer reference checks,
catalog and template checks, documentation-link inspection, governance-ledger
checks, dependency and security-boundary inspection, and repository hygiene
checks. The repository audit inspects both tracked and relevant untracked
candidate files.

The command does not install packages, access the network, stage files, commit,
or push. Candidate validation failures produce deterministic diagnostic codes
and a nonzero exit code. Approved untracked candidate files are reported but do
not alone fail Gate A.

The dependency bootstrap and reproducibility checks are separate:

```sh
pnpm install --frozen-lockfile
pnpm install --offline --frozen-lockfile
pnpm run validate:foundation
```

The offline install requires the approved dependency artifacts to be available
in the local pnpm store.

## Gate B — Release-baseline readiness

Gate B requires all of the following:

1. Human review of the complete candidate inventory.
2. Separate explicit authorization for a Git baseline commit.
3. A clean checkout or `git archive` of that committed baseline.
4. Frozen-lockfile installation in the clean copy.
5. Successful `pnpm run validate:foundation` in the clean copy.
6. Human acceptance of the resulting evidence.

The foundation command reports baseline status but never stages or commits.
When candidate files remain untracked or modified, Gate A may pass while Gate B
remains blocked.

## Security boundary

The repository audit detects prohibited secret-bearing filenames, private-key
markers, unsafe environment-example values, unexpected dependencies, generated
candidate files, and provider-specific dependency names. This is bounded policy
validation, not comprehensive secret scanning.

Schemas, prompts, digests, identity references, audit sequences, and Git
history do not authenticate actors or enforce runtime authorization. Runtime
identity, filesystem containment, secret handling, transactional audit writes,
and workflow enforcement remain later-milestone responsibilities.
