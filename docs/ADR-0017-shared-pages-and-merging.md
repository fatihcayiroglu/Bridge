# ADR-0017: Shared pages and tasks, and what happens when two people write at once

- **Status:** accepted for the first step (roadmap C7 and C9); merging while typing stays open
- **Date:** 2026-12-27

## Context

A channel gets pages (notes, a wiki) and tasks. The roadmap asks for a decision on merging edits before that is built.
Nothing somebody wrote may be lost unseen, also not on a train without a connection, and the server decides about every
read and every change.

## Decision

1. **A version on every page and task.** A change names the version it was made from. The server takes it inside a
   transaction with the row locked, or answers `409 CHANGED` with what is there now. The person sees both texts and decides.
   No client merges by itself.
2. **Earlier versions** of a page are kept (the newest 50) and come back as a new version, never by rewriting history.
3. **What is being written stays on the device**, encrypted with the key of the account (`page-draft` in the local-first
   store, the same record in the browser and on the desktop). A save without a connection waits and goes when it is back,
   with the version it was made from. A first save whose answer was lost is recognised by the server.
4. **Only where messages are readable by the server.** In an end-to-end encrypted channel nothing readable is written: such a
   channel has no pages.
5. The words are rendered as text nodes with the formatting of messages, never as HTML.

## Not decided here

- **CRDT**: typing in the same paragraph at the same moment. The version check is a sound base for it, but it needs a
  log of operations, its compaction and its deletion with an account. Until then two people take turns, and are told so.
- Pages in encrypted channels, personal spaces, tags, backlinks, a graph, boards, and pages in the search.

## Consequences

- Two people who often write in the same page see the question of point 1 often. That is preferred to words that vanish.
- Tasks are not queued without a connection: the change is refused visibly and can be made again.
