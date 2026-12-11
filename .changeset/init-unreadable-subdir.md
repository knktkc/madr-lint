---
"madr-lint": patch
---

`madr-lint init` no longer ends with a stack trace and exit code 1 when the ADR directory contains a subdirectory it cannot read (#233). It writes the config, skips the initial lint with a one-line note, and exits 0. When the initial lint is skipped, for this reason or because `docs/adr` is a symbolic link out of the working directory, the summary no longer says that no existing ADRs were found; it says the lint was skipped.
