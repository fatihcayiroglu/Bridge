# Load: one node and two (2026-12-24)

What this shows: where the server's answers become too slow on **one computer** that also ran PostgreSQL, Redis, the
storage stand-in and all the clients. What it does not show: separate machines, a real network, hours of load, or what
a production server carries.

- **Code:** server of `c4aeb62e`. **Machine:** AMD Ryzen 7 7735HS, 16 threads, 11 GB, WSL2.
- **Tool:** `scripts/multinode/load-ceilings.mjs`. A step passes with p95 within the objective and at most 1 % errors.
  The ceiling is the last step that passed, so the truth lies between it and the next one.

| | One node | Two nodes | Objective |
|---|---|---|---|
| Connections held open | 800 pass, p95 232 ms (not pushed further) | 800 pass, p95 204 ms (not pushed further) | p95 2 s |
| People each sending one message a second in one channel | **40**, p95 252 ms; 80 fails with 563 ms | **80**, p95 354–373 ms; 120 fails with 597 ms | p95 500 ms |
| Readers of the message history at once | **80**, p95 291 ms; 160 fails with 612 ms | **160**, p95 467 ms; 240 fails with 660 ms | p95 500 ms |

- No message was lost and no request failed in any step counted here.
- In the first run with two nodes the step of 160 readers had 66 % refusals. That was the laboratory's own limit of
  20,000 requests for one address: exactly 20,000 had been answered. The step was run again with a fresh count.
- All senders of a step send in the same moment, once a second. Spread out, the same number would wait less.

## Where the time goes

A processor profile of one node (sampled during the steps of 40 senders and 80 readers) has no single hot spot. A
quarter of the busy time is the system call that writes, mostly to PostgreSQL; sending queries is 25 % altogether,
handing a message to everyone in the channel 12 %, checking the access token 8 % of a history read. The lever that is
left is fewer questions to the database for each message, not a faster function. Nothing was changed for it.
