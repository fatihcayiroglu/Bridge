# Public status page and incidents

Bridge says how it is doing in three places (D10-39-01, -06 … -09):

1. **`GET /api/status`** on every installation, for anybody, no account. One of `operational`, `degraded`,
   `outage` or `maintenance` for each part of the service (messaging, voice and video, files and media, signing in),
   the worst of them as `status`, and the incidents of the last 30 days. A part's state comes from the node's own
   checks (database, storage, media workers; asked at most every 15 s) and from open incidents. No figure, host,
   address or error text is in it. `GET /api/status/incidents.atom` gives the incidents as an Atom feed, so anybody
   can follow them without giving an address.
2. **Incidents** are written by staff with the capability `incidents.manage` (in the built-in `infrastructure`
   role) in Admin › Incidents: a title, a severity (minor, major, critical), the parts it touches, whether it is planned
   maintenance, and updates through the stages investigating, identified, monitoring and resolved. A resolved incident
   takes no more updates; its postmortem is written then. Everything there is public. Each change is in the sealed
   admin log (`incident_open`, `incident_update`, `incident_resolve`, `incident_postmortem`).
3. **People who ask** (Settings › Notifications › *Tell me about incidents*) get a notice at the top of the app when an
   incident opens or changes. Staff announcements (Admin › Broadcast, now with the type info, warning or maintenance)
   show there for everybody connected.

## The page that runs apart from the service

`scripts/status-page/build.mjs` makes a static page from outside. Run it somewhere that is **not** the Bridge
server, so that the page still says something when the server says nothing:

```bash
node scripts/status-page/build.mjs --target "Bridge=https://bridge.example" --out ./site
# several --target are allowed; --history <file> (default <out>/history.json); --days 90
```

Each run asks every installation for `/api/status` (10 s at most), adds what it saw to a daily record (the share of
runs in which each part worked, the last 90 days), and writes `index.html` (no script, nothing loaded from elsewhere,
every word from a server escaped) and `status.json`. An installation that does not answer shows as *Not answering*.
Run it every few minutes from a scheduler (cron, a scheduled job of another CI) and serve the folder from any static
host. Keep `history.json` between runs.

Where it runs and under which address is the operator's choice: Bridge does not publish it anywhere by itself. For
the project's own installation this needs a host of its own (an external dependency, not code).
