Upstream: temp 0.9.4
License: MIT
Original package integrity: sha512-yYrrsWnrXMcdsnu/7YMYAofM1ktpL5By7vZhf15CrXijWWrEYZks5AXBudalfSWJLlnen/QUJUB5aoB0kqZUGA==

Bridge changes:
- Replace rimraf with literal-path Node.js fs.rm/fs.rmSync.
- Replace mkdirp with Node.js recursive mkdir.
- Preserve the public temporary-file API.
