# WebTransport for Bridge (D10-05-02, P8-01)

Bridge's real-time connection is Socket.IO. Browsers reach it over WebSocket, and since 2027-01-01 they can also
reach it over WebTransport, which runs on QUIC (HTTP/3). QUIC-EVALUATION.md measured what that changes: a first
connection in two round trips instead of four, and a connection that survives a change of network instead of being
made again. WebTransport is **off** unless the operator turns it on, and WebSocket stays the default and the fallback.

## How it works

Node has no HTTP/3 server, so a small Rust program runs beside it:

```
browser ──QUIC/HTTP/3 (UDP 443)──▶ bridge-webtransport ──loopback TCP──▶ Node: webTransportRelay ──▶ Socket.IO
```

- **The door** (`rust/bridge-webtransport`) takes WebTransport sessions with the site's own certificate. It takes only
  Socket.IO's path, only from the operator's pages (exact origins, no wildcard), at most 10,000 sessions and 20 from
  one address (both settable), and closes a session whose browser opens no stream within 10 seconds. It carries the
  first stream of each session to the relay, opened by one line: the shared secret, the address the QUIC handshake
  proved, the origin, the path and the browser's name.
- **The relay** (`server/lib/webTransportRelay.ts`) listens on a loopback port. It refuses a line with the wrong
  secret, an origin the server does not already allow for WebSocket, or a path that is not Socket.IO's. It asks the
  same `allowRequest` as every handshake (a draining node refuses), takes only a new session (a session id in the
  first packet would move someone's session onto this stream, so it is refused), and gives the stream to Engine.IO's
  own WebTransport transport with a request that names the proved address. From there Socket.IO's sign-in, the limits
  per address and every handler treat the session as they treat a WebSocket one.
- **The browser** (`client/js/core/webtransport-choice.ts`) asks `GET /api/transport` what the server offers and reads
  it through `transport-negotiation.ts`, whose downgrade pin refuses a server that later offers an older protocol.
  A network that blocks UDP would hold a connection until QUIC gives up, so WebTransport is never tried blind: the
  first connection goes over WebSocket, and beside it a three-second probe asks whether the door answers this
  browser. Only after it answered is the next connection opened over WebTransport, with WebSocket and polling behind
  it. A connection that falls back, or a probe that fails, keeps WebTransport off until the door answers again, and
  the door is asked at most once a day after a failure.

## Turning it on

1. Build the door: `cargo build --release -p bridge-webtransport` (in `rust/`).
2. Give the Node server a loopback port and a secret of 32 printable characters or more:

   ```
   BRIDGE_WEBTRANSPORT_RELAY_PORT=3101
   BRIDGE_WEBTRANSPORT_RELAY_SECRET=<32+ printable characters>
   ```

3. Run the door beside it, on the same UDP port the site uses for HTTPS (a browser opens WebTransport on the page's
   own host and port):

   ```
   BRIDGE_WEBTRANSPORT_LISTEN=[::]:443
   BRIDGE_WEBTRANSPORT_CERT=/etc/bridge/fullchain.pem
   BRIDGE_WEBTRANSPORT_KEY=/etc/bridge/privkey.pem
   BRIDGE_WEBTRANSPORT_RELAY=127.0.0.1:3101
   BRIDGE_WEBTRANSPORT_RELAY_SECRET=<the same secret>
   BRIDGE_WEBTRANSPORT_ORIGINS=https://bridge.example
   # optional: BRIDGE_WEBTRANSPORT_MAX_SESSIONS=10000  BRIDGE_WEBTRANSPORT_MAX_PER_ADDRESS=20
   ```

4. Open UDP 443 to the host. The door refuses to start with a relay address that is not loopback, a short secret,
   a wildcard or a path in an origin.

With several nodes, each node runs its own door in front of its own relay. A session lands on whichever node the
UDP packets reach; a client that asks for a particular node (`bridgeNode`) is refused by any other, as on WebSocket,
and falls back.

## What is tested, and what is not

- `cargo test -p bridge-webtransport`: the settings, the checks, and the door over real QUIC on loopback with a
  WebTransport client: the relay gets the proved address and the bytes both ways; another page or path never reaches
  it; the limit per address holds and gives places back; a silent session is closed.
- `server/tests/webtransport-relay.test.ts`: a real Socket.IO server behind the relay, spoken to in Engine.IO's own
  WebTransport framing: sessions reach Socket.IO with the proved address, page and query and carry events and
  acknowledgements both ways; the wrong secret, a page not allowed, a session id in the first packet, a draining node
  and bytes that are not a handshake are refused.
- `client/tests/webtransport-choice.test.ts`: when a browser tries WebTransport and when it stays on WebSocket.
- `cargo test -p bridge-webtransport --test live_relay` (by hand, beside a server with the relay on): a WebTransport
  client signs in to a real Bridge server through the door and the relay, and Socket.IO answers
  `userAuthenticated` for its account. Run on 2027-01-01 against the e2e server: passed.
- **Not yet run in a browser.** Chromium and Firefox have WebTransport; a browser test needs the door built and started
  in the browser jobs of CI, which is a change to the CI workflow and waits for the owner's approval. Safari's support
  is not checked.
- Not measured: real networks (cellular, Wi-Fi handover) and the server's CPU per QUIC connection. 0-RTT stays off:
  it is open to replays, and Bridge's messages are not idempotent.
