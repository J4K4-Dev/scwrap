---
"@scwrap/instance": patch
---

MCP `get_run` now includes up to ten failed or slow sandbox steps when trace metadata is available. Existing Runs without step timings remain readable.
