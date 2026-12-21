# Working in this repository

- A change that needs anything at upgrade time (a version, a migration, a
  setup script, a manual step, something to check) adds its own notes file,
  `releases/next/<topic>.md`, copied from `releases/TEMPLATE.md`, in the same
  pull request.
- Merging a change doesn't release it. Releases are cut with
  `scripts/cut-release.sh` and tagged only when asked to release, as
  `docs/UPDATES.md` ("Weekly release") says. Don't write `releases/r*.md` or
  push a release tag for a single change.
