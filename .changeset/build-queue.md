---
"@scwrap/instance": patch
---

Parallel builds queue instead of failing. Every build used to typecheck in one shared build Container, where ten at once ran out of memory and a timed-out check destroyed the Container with every other build in it; builds now spread over four Containers that each run one build at a time. A build the service cannot finish answers `unavailable` with its real reason, such as the Container's crash, in place of `Expected never`, and says it is the build service's failure and to submit the same files again.
