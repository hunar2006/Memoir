# Performance benchmark

Date: 2026-12-07T07:55:47.558Z
Machine: win32 x64, v24.18.0

Method: seeded 10,000 active notes directly as files, committed that seed, rebuilt the index, started three MCP server processes at the same time, then saved concurrently (20 saves per process). Cold start is spawn to the first successful search answer, including MCP initialization. After the concurrent run, one writer was killed while it held the write lock, the store was reindexed, and every acknowledged save id was checked in the rebuilt index.

| Measurement | Result |
|---|---:|
| Seed write time | 2141 ms |
| Seed git commit time | 38792.6 ms |
| Initial index build | 23459.5 ms |
| Cold start, bench-1 | 20518.3 ms |
| Cold start, bench-2 | 5816 ms |
| Cold start, bench-3 | 5807.6 ms |
| Save p50 | 1078.5 ms (60 attempted) |
| Save p95 | 10028.2 ms |
| Lock timeouts | 10 |
| Acknowledged saves | 48 |
| Cross-process findability | 96/96 reader pairs |
| Writer killed while lock held | yes |
| Stale-lock recovery wait | 31014.1 ms |
| Rebuild after kill | 26517.8 ms |
| Acknowledged ids present after rebuild | 48/48 |

Save errors: {"LOCK_TIMEOUT":10,"REQUEST":2}.

