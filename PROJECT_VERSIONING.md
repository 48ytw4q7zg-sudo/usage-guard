# Project versioning

The package version follows `<upstream-major>.<upstream-minor>.<project-main-submission-count>`.

- The upstream compatibility line for this repository is `0.2`.
- The existing `v0.2.0` release and its single baseline `main` commit (`8dcf76a9e01b06ef47f4e538b4c5b55551d05771`) are the baseline, counted as submission 0 for this policy.
- This update is the first post-baseline `main` submission, so the project version is `0.2.1`.
- For every subsequent submission to `main`, increase the final numeric field by exactly one: `0.2.2`, `0.2.3`, and so on. Do not use CI run numbers or release upload counts.
- If the upstream major/minor compatibility line changes, update the first two fields and continue the same project submission counter.
- `package.json` is the single source of truth for the plugin version.
- Every `main` submission must update this file, `package.json`, `CHANGELOG.md`, both READMEs where relevant, and regression tests.
- The historical `v0.2.0` tag and release asset remain immutable; this `0.2.1` main update does not rewrite them.
