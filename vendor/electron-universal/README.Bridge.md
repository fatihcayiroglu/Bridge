Upstream: @electron/universal 3.0.6
License: MIT
Original package integrity: sha512-MonS1kfkZdSEkLZI0pdR/TCx8ecxwRSFm7sORfwIkDI9UaIbHnk4Mgeqq+Ob9qDQRV8LZ9+hHCmimpA9BRcNxw==

Bridge changes (every other file byte-identical to the published tarball):
- dist/index.js line 7: `import plist from 'plist';` -> `import * as plist from 'plist';`
- package.json: the `scripts` block is removed. Those are upstream repository tasks
  (`prepare: husky`, `prepack: npm run build` from TypeScript sources the tarball does
  not ship) and npm would run `prepare` when installing this `file:` dependency.

Why: plist < 5.0.1 has GHSA-rwwr-mcmf-whxp (high). Every patched plist release
(5.0.1 through 6.0.0) is ESM with named exports only (`parse`, `build`, ...) and
no default export, so the upstream default import fails to link. The module only
calls `plist.parse` and `plist.build`, which the namespace import provides
unchanged. electron/package.json overrides plist to 5.2.2.

Remove this copy when an upstream @electron/universal release no longer
default-imports plist.
