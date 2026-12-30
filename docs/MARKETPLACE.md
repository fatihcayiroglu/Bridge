# Marketplace

Themes, plugins, games and templates of communities are **packages**: files that their publisher signs. Bots are programs that run
somewhere else; there is nothing to sign, and they stay in their own catalogue (`/api/bots/marketplace`). Nothing here costs money,
and no package comes with Bridge.

## From the publisher to the person

1. **Key.** `node scripts/marketplace/package.mjs keygen my.key`. The private key never leaves your computer.
2. **Publisher.** `GET /api/marketplace/publisher` tells your `userId`; `package.mjs proof my.key USER_ID HANDLE` makes the proof;
   `PUT /api/marketplace/publisher` with `handle`, `name`, `publicKey`, `proof`, after a fresh confirmation of who you are. The handle stays;
   the key can be changed the same way. A changed key loses its verification, and whoever has a package has to accept the new key.
3. **Verified** is who puts `{"keys": ["<publicKey>"]}` at `https://DOMAIN/.well-known/bridge-publisher.json` and calls `POST …/publisher/verify`.
   It says that the key belongs to the domain, not that the package is good.
4. **Package.** `package.mjs pack manifest.json out.bridge [module.wasm]`, `package.mjs sign my.key out.bridge`, and the answer to `POST /api/marketplace/packages`.
5. **Review.** Every version waits until somebody with `marketplace.moderate` has looked at it; never the publisher themself. The reviewer names the digest
   of what they looked at.
6. **Installing.** The server says which permissions the package wants; the person sends exactly these back. An update that wants more
   asks again.

## The file

UTF-8 JSON up to 1.6 MB. Fields that are not known are refused.

| Field | |
|---|---|
| `format`, `formatVersion` | `"bridge-package"`, `1` |
| `id` | `handle.name`; belongs to the publisher with this handle |
| `kind` | `theme`, `plugin`, `game`, `template`; cannot change later |
| `version` | `1.2.3` or `1.2.3-beta.1`; every new one has to be higher |
| `name`, `summary`, `license` | needed; 60, 200 and 64 characters |
| `description`, `changelog`, `homepage`, `source`, `tags` | optional; links with https only, 10 tags |
| `category` | see `GET /api/marketplace/categories` |
| `requires` | `bridge` (from this version), `before` (below this one), `clients` (`web`, `native`; none means both) |
| `permissions` | what the package wants; a theme or template cannot want anything |
| `content` | by kind, below |

- **theme:** `{ "look": … }`, an exported appearance without picture. Data only: colours, sizes, names of fonts.
- **plugin:** `{ "bridgeApi": 1, "hooks": ["message:created"], "wasm": "<base64>" }`, up to 1 MiB; the interface is in
  `p7-p10-offline/WASM-PLUGINS.md`. Runs only with `BRIDGE_WASM_PLUGINS=true`, which is off unless whoever operates the server sets it.
- **game:** `{ "gameId": "<the id of the package>" }`, a game that uses the game interface (`BRIDGE_GAME_SDK=true`). Bridge does not
  download or start programs; the package is the record and its permissions.
- **template:** `{ "icon": "🎲", "categories": [{ "name": …, "channels": [{ "name": …, "type": …, "topic": … }] }] }`.

## What is signed

Ed25519 (RFC 8032) over `bridge-package/v1`, a line feed, and the bytes of the file; the proof of a publisher over
`bridge-publisher/v1`, user id, handle and public key, one on each line. Keys and signatures are base64url without padding.
The server keeps these bytes and gives them out unchanged with signature and key, so a client checks for itself. It checks
again before it runs a plugin or uses a template: a package that was changed in the database does not run.

## A plugin in a community

It is installed by somebody who may manage the community, hears only what happens there and can act only there, with the permissions
that were agreed to. Each installation has its own failures and its own switch-off. All plugins together run in at most four threads
at a time. What is installed or removed is in the log of the community.

## In the browser and in the desktop client

Both open a package the same way. The file is fetched and its signature is checked on the device **before** anybody is asked to agree, and
four things are said apart, because a good answer to one says nothing about the others: who the publisher is, whether the file is whole, whether it
runs here, and what it asks for. Nothing can be installed while the check goes on, when it failed, when the file could not be had, when the package does not fit, or when it was
stopped.

- **Preview.** Of a theme its own colours, of a template its symbol and channels, out of the signed file. A plugin and a game have none, and none is made up. The
  list in the browser gets it from the server (`preview`, `lib/marketplace/preview.ts`).
- **Theme.** It is worn beside what the person had. Taking it off, or a revocation, brings back what was chosen before.
- **Update.** What it asks for beyond what was agreed to is marked (browser) and has to be agreed to again (both).
- **Only in the browser:** publishing, and reviewing.
- Words written by a publisher are shown as they are, in the language they were written in.

## Stopping

| Who | What | Effect |
|---|---|---|
| Publisher | withdraws a package | nobody new gets it; whoever has it keeps it |
| Staff | revokes a version or a package, suspends a publisher, always with a reason | no more downloads and installations; plugins stop on this node at once and on others within 15 s; a revoked game loses what it was allowed; clients see `blocked` with the reason |

Anybody can report a package. Reports, reviews and all that staff does are in the sealed administration log.

## What this does not do

- A review is made by a person and can miss something. The sandbox and the permissions are what holds, not the review.
- A plugin with `messages:read` reads the messages of its community, except those that are end-to-end encrypted.
- Whoever has both the database and a publisher's private key can publish as that publisher.
- A client that is not connected hears of a revocation when it asks next.
