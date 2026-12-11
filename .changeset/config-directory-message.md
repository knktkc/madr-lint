---
"madr-lint": patch
---

A directory named like a config file that madr-lint looks for (such as `madr-lint.config.ts` or `.madrlintrc.json`) now fails with the one-line reason `Config path is a directory, not a file: <path>`, as `--config` on that path already did, instead of a multi-line `Cannot find module … Require stack:` message or a raw `EISDIR` error (#237). The exit code stays 2.
