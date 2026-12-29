# Project versioning

The package version follows `<upstream-major>.<upstream-minor>.<project-main-submission-count>`.

- The upstream compatibility line for this repository is `0.2`.
- The existing `v0.2.0` release and its single baseline `main` commit (`8dcf76a9e01b06ef47f4e538b4c5b55551d05771`) are the baseline, counted as submission 0 for this policy.
- The first post-baseline `main` submission was `0.2.1` (submission 1).
- The second post-baseline `main` submission was `0.2.2` (submission 2).
- This was the third post-baseline `main` submission, so the project version was `0.2.3` (submission 3).
- This was the fourth post-baseline `main` submission, so the project version was `0.2.4` (submission 4).
- The fifth post-baseline `main` submission was `0.2.5` (submission 5; governance baseline).
- The sixth post-baseline `main` submission was `0.2.6` (submission 6; CI hygiene scan).
- The seventh post-baseline `main` submission was `0.2.7` (submission 7; deterministic test cleanup and serialized Node test execution).
- The eighth post-baseline `main` submission was `0.2.8` (submission 8; fsync-backed atomic JSON snapshots and temp-file cleanup).
- The ninth post-baseline `main` submission is `0.2.9` (submission 9; version-derived bootstrap checks and bilingual market-install version metadata).
- For every subsequent submission to `main`, increase the final numeric field by exactly one: `0.2.8`, `0.2.9`, and so on. Do not use CI run numbers or release upload counts.
- If the upstream major/minor compatibility line changes, update the first two fields and continue the same project submission counter.
- `package.json` is the single source of truth for the plugin version.
- Every `main` submission must update this file, `package.json`, `CHANGELOG.md`, both READMEs where relevant, and regression tests.
- The historical `v0.2.0` tag and release asset remain immutable; subsequent `main` updates do not rewrite them.
