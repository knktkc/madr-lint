---
"madr-lint": patch
---

`madr-lint init` no longer ends with a stack trace and exit code 1 when the ADR directory contains a subdirectory it cannot read (#233). It writes the config, skips the initial lint with a one-line note, and exits 0.
