# Resource budgets for active media workloads (D13-11-28)

What a call may take, kept apart from what Bridge may take at rest (D13-11-29): "under 100 MB and 0.5 % of a core"
holds for a resting window (D13-11-24, D13-11-25), never for a call. Each budget below is either **measured** (a run
in the media lab or on a computer showed it, and the budget is set above what was seen) or a **ceiling** (the code
sends no more, whatever happens). The machine-readable copy is `media-budgets.json`; the test
`server/tests/media-budgets-contract.test.ts` fails when a ceiling here and the code differ, when a measured budget
is below what its source shows, or when a source named here is gone.

| Workload | Resource | Budget | Kind | Evidence |
|---|---|---|---|---|
| Audio, sent by one person | bandwidth | 64 kbit/s | ceiling (`OPUS_MAX_KBPS`) | MEDIA_RELIABILITY.md, two-way media: 64 kbit/s each way |
| Audio, received from each other person | bandwidth | 72 kbit/s each (Opus at 64 and its packet headers) | measured | MEDIA_RELIABILITY.md, multi-user: 129 kbit/s for 2 streams, 260 for 5 |
| Audio call, server media worker | CPU | 1 % of one core per person | measured | multi-user: 3.1 % for 6 people |
| Audio call of 6, server process | RAM | 200 MB | measured | multi-user: about 160 MB |
| 20-minute call with churn, server | RAM drift | 1 MB | measured | soak: 16 kB in the node, none in the worker |
| 20-minute call with churn, web client | JS heap | 16 MB | measured | soak: 9 to 11 MB |
| Camera, top layer | bandwidth | 3,000 kbit/s | ceiling (`VIDEO_MAX_KBPS`) | mediasoup config |
| Camera, lower layers | bandwidth | 200 and 500 kbit/s | ceiling (`SIMULCAST_ENCODINGS`) | mediasoup config |
| Screen share | bandwidth | 2,500 kbit/s | ceiling (`SCREEN_MAX_KBPS`) | mediasoup config |
| Desktop with a channel of large photos | RAM | 400 MB resident | measured | NATIVE-UI-PERFORMANCE: 363 MB at the highest |
| Desktop decoded pictures | RAM | 48 to 192 MB by memory, 16 MB when short | ceiling (`pictures::budget`) | pictures.rs and its tests |

An operator who raises a ceiling (`MEDIASOUP_VIDEO_MAX_BITRATE`, `MEDIASOUP_SCREEN_BITRATE`, `MEDIASOUP_OPUS_BITRATE`)
raises the budget with it: the budgets are those of the defaults.

## Not measured, and so without a budget yet

- What a client's processor, graphics card, video memory, frame times and battery take for 1, 2, 4, 8 and 16 video
  streams. The lab sends synthetic pictures that do not compress like a camera's; real cameras and machines are needed
  (D13-11-02 to D13-11-16, D13-11-21, D13-11-22).
- Video latency from camera to screen (D13-11-19, D17-09-08).
- Encoding by the graphics chip against the processor under the same conditions (D13-11-23). The desktop lets a person
  choose (D15-05-10); the measurement is owed.

A budget for these would be a guess. They stay open in the register until a run on real devices gives numbers.
