# Changes to the vendored crates

`rust_socketio` is a copy of the crate of that name, 0.6.0 from crates.io (MIT; the newest one on 2026-12-27), without its
examples and development dependencies. Both workspaces that use `bridge-net` take it through `[patch.crates-io]`.

## Acknowledgements (2026-12-27)

`src/asynchronous/client/client.rs`:

- The numbers of questions were drawn from 0 to 998 and a question nobody answered was kept for as long as the client
  lived. When a later question drew the same number, its answer matched both, the first removal moved the second, and
  the task that reads the connection ended with a panic: nothing came in any more and nothing reconnected. Numbers are
  counted now, and those whose time is over are dropped with the next question.
- An answer is taken out of the list before it is handled, and the list is not locked while it is.

Regression test: `a_question_nobody_answered_does_not_end_the_connection` in `bridge-net/tests/realtime_hermetic.rs`.
When a newer version comes, see whether it has these before leaving the copy out.
