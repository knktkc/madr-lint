---
"madr-lint": patch
---

A directory named like a config file that madr-lint looks for (such as `madr-lint.config.ts` or `.madrlintrc.json`) now fails with one line, `Failed to load config "madr-lint.config.ts": Config path is a directory, not a file: <path>`, giving the same reason as `--config` on that path, instead of a multi-line `Cannot find module … Require stack:` message or a raw `EISDIR` error (#237). The exit code stays 2.
