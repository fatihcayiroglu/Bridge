# ADR-0020: Pages typed together

Status: accepted, 2026-12-28. Directives D10-11-11 (CRDT synchronization), D10-12-11 (CRDT collaboration) and
D10-11-01 (collaborative documents). Builds on ADR-0017, which left typing at the same moment open.

## Context

ADR-0017 made a page safe to change by many in turn: every save names the version it was made from, and a save made
from an older one is shown beside what is there now instead of replacing it. Two people who type in the same page at
the same moment see that question again and again. What is wanted is that both type, both see the other's words come
in, and nothing is lost or written over, while the rules of the channel still hold for every word.

## Decision

1. **A sequence CRDT for the text, with the server as the one who orders.** `server/lib/pageCrdt.ts` keeps the text as
   runs of characters, each character named by the session that typed it and a counter (an RGA). An insertion names the
   character it goes after; a deletion names the characters it removes, which stay as marks until they are cleared out.
   Changes agree whatever order they are taken in. The web keeps a copy of the same code
   (`client/js/core/workspace/page-crdt.ts`), and `client/tests/page-crdt-mirror.test.ts` fails when the two differ.
2. **One change at a time for a page, under the page's lock.** `POST /channels/:cid/pages/:id/changes` takes the
   changes a device made from the text as of a number (`since`), applies them to the shared text, runs the rules of the
   channel on the title and the text that come out, and only then writes the page, a row in the log
   (`channel_page_ops`) and the shared text (`channel_page_live`). Its answer carries the changes the device missed
   meanwhile. The room of the channel hears only that the page changed and its new number, never the words: whoever
   hears it asks with their own rights (`GET …/changes?since=N`).
3. **Sessions, not people.** A change names a random name of one editing session, never a user. A device can send
   insertions only in the name of its own session, and never in the server's. The log keeps no user ids; who changed
   the page last is the page's own `updatedBy`, as before.
4. **The log is short.** Past 400 changes the oldest are deleted and the deleted characters are cleared out of the
   shared text. A device that still needed them is told to load the text again (`409 RESYNC`); it puts back on top of
   the new text what its person typed and the server did not have yet, next to the nearest letter that is still there.
5. **A page saved whole is followed.** A whole-page save (`PUT`, an older client, the desktop prototype, a
   device that was offline with a draft) still needs its version; when it goes through, the server turns the change of
   the text into a change of its own, so that nobody typing loses it or writes over it.
6. **History every few minutes.** Typed together, a page keeps an earlier version at most every ten minutes, not at
   every key, within the same number of versions kept as before.
7. **Limits.** A page keeps its length limit; a change has at most 200 operations and an insertion at most 20,000
   characters; the shared text at most 200,000 characters with its marks; 240 batches a minute per person. A refused
   batch keeps nothing, and the device goes back to what the server has and tells its person why.

## Not decided here

- Typing together on the desktop. It saves whole, and the server follows (point 5). The phones type together since
  2027-01-01: `rust/bridge-net/src/page_crdt.rs` is the same CRDT in Rust (counting UTF-16 units as JavaScript does,
  checked step by step against the web's code by `rust/bridge-net/tests/page_crdt.rs`), `live_page.rs` the same
  exchange as `live-page.ts`, and `rust/bridge-mobile/src/page_edit.rs` what Android and iOS write with.
- Showing where the others' carets are, and who is typing.
- Pages in end-to-end encrypted channels: there the server cannot read the text, so it cannot run the rules or order
  the changes the same way. Such a channel still has no pages.

## Consequences

- Two people typing at once both keep their words; the question of ADR-0017 is left for whole-page saves that come from
  an older version and cannot be followed, which is now rare.
- The rules of the channel run on every batch, which costs a check per batch rather than per save.
- Rolling migration 119 back drops the two tables of migration 140 first, since they refer to the pages.
