# QUIC against WebSocket: what it would change for Bridge (P8-01, D10-05-01)

Measured on 2026-12-31 with `rust/bridge-transport-eval` (`cargo test -p bridge-transport-eval -- --nocapture`).
Both sides run the real protocol stacks: WebSocket on TLS 1.3 (tokio-tungstenite, rustls), as Bridge's clients
connect today, and QUIC (quinn 0.11, rustls). They meet on loopback through links that add a set delay, and for
datagrams a set loss (`src/link.rs`). TCP's own handshake is charged as the round trip it costs.

Socket.IO's handshake and Bridge's sign-in come on top of every WebSocket connection and are **left out**, so every
WebSocket number below is a lower bound. On a real network change WebSocket also has to notice that its connection
is gone, which takes seconds to tens of seconds (pings, TCP timeouts); it is timed here from the moment the
connection is already gone.

## Results

| | round trip | WebSocket on TLS 1.3 | QUIC |
|---|---|---|---|
| First connection, to the first answer | 20 ms | 98–104 ms | 62–66 ms |
| | 100 ms | 419–421 ms (4.2 round trips) | 220–224 ms (2.2) |
| Change of network, to the first answer | 20 ms | 100–102 ms (connects again) | 25–50 ms (the connection moves) |
| | 100 ms | 416–425 ms (4.2) | 107–209 ms (1.1–2.1) |

600 messages, one every 2 ms, with 3% of the datagrams lost each way at a 40 ms round trip:

| | median | 95th | 99th | late (over 60 ms) |
|---|---|---|---|---|
| One ordered stream, as TCP carries a WebSocket | 57–64 ms | 101–169 ms | 112–251 ms | 277–320 of 600 |
| A stream for each message (QUIC) | 45–49 ms | 72–122 ms | 107–159 ms | 54–192 of 600 |

The ranges are of four to six runs on one machine; the QUIC numbers spread more when the tests run side by side.

## What it means

- **A first connection** takes two round trips with QUIC and at least four with WebSocket (TCP, TLS 1.3, the upgrade,
  then the message), before Socket.IO and the sign-in. On a phone at 100 ms that is 0.2 s against 0.4 s or more.
- **A change of network** is where QUIC differs most. The QUIC connection moves to the new address and carries on
  in one or two round trips, with no new handshake (the test checks that it is the same connection). WebSocket has to
  notice the loss first and then connect again from TCP up; the four round trips measured are the part after it
  noticed.
- **Under loss**, separate streams keep a lost packet from holding back the messages behind it: about half as many
  messages arrive late. This only helps if Bridge puts independent things on independent streams (a channel's
  messages, typing, presence, voice signalling); on one stream QUIC blocks the same way TCP does.

## What it would take, and what stays open

- **No HTTP/3 server in the stack.** Node has no stable QUIC or HTTP/3 server, so the server side is a new component.
  Since 2027-01-01 it is the Rust door of docs/WEBTRANSPORT.md (`rust/bridge-webtransport`, WebTransport on quinn),
  which carries Socket.IO's stream to the Node server over loopback; off unless the operator runs it.
- **UDP on the host.** QUIC needs UDP 443 open to the server, and some networks block it; WebSocket stays the
  default and the fallback either way. The transport choice that already exists in the client
  (`client/staging/bridge-core/transport/transport-negotiation.ts`: WebSocket always offered, another transport only
  with a flag, browser support and the server's offer, downgrade pins) is where QUIC would plug in.
- **Browsers:** WebTransport is in Chromium and Firefox; Safari's support has to be checked when it matters.
- **Not measured here:** real networks (cellular, Wi-Fi handover), the time to notice a lost connection, battery,
  server CPU per connection, and 0-RTT resumption (left off: it is open to replays, and Bridge's messages are not
  idempotent).
