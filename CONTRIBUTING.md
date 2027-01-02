# Contributing

This preview accepts pull requests from repository collaborators only. There are no additional maintainers. Please use issues for reproducible, non-sensitive feedback where enabled. For security concerns follow [SECURITY.md](SECURITY.md). You may fork and adapt the project under the [MIT License](LICENSE). The pull request policy applies to this repository only.

Maintainers should follow [AGENTS.md](AGENTS.md), work on a branch, and use a pull request to main. Include the change, test results and limitations. Keep local settings, evidence and generated outputs out of Git.

After the [source build](README.md#running-ec-archaitech-locally), run the following with the same output variable and disposable test data:

```sh
pnpm --filter @ec/aidf-core run test
pnpm --filter @ec/aidf-config run test
node --test --test-concurrency=1 apps/local-workspace/test/*.test.mjs
node --test --test-concurrency=1 apps/local-workspace/test/authorization/*.test.mjs
EC_DISTRIBUTION_ARTIFACT="$output/ec-archaitech-local-0.1.1-preview.2.tgz" pnpm run test:distribution
git diff --check
```

Leave supervised and infrastructure-dependent checks opt-in. Record any skipped checks.
