# Native client: before and after the redesign (2026-12-24)

What this shows: the cost of the new interface against the old one, on one machine, drawn by the processor.
What it does not show: a graphics card, a high refresh rate on a real screen, Windows, macOS, a machine with
4 GB of memory, or any other product.

- **Before:** a release build of `e26e961b` (the last commit before the new shell). **After:** `e0211229` and one more
  form put in order.
- **Machine:** WSL2, 16 threads, 11 GB. Xvfb at 1300×820, Mesa `llvmpipe` (software Vulkan), release builds, the same
  server, account and messages. Three rounds, before and after in turn. Middle and 95th percentile of the frames
  that changed something (`GPUI_FRAME_STATS`).

| | Before | After |
|---|---|---|
| First frame after start, nobody touching it | none within 5 s (three of three) | 204–218 ms |
| Frames in 6 s of rest | 0 | 0 |
| Processor in 6 s of rest | 0.03 s (0.5 % of one core) | 0.02–0.03 s |
| Memory, resident | 172–173 MB | 178 MB |
| Memory of its own (`RssAnon`) | 42 MB | 42 MB |
| Typing: building a frame | 5.1–5.6 ms, p95 5.4–5.9 | 4.4–4.5 ms, p95 5.0–5.7 |
| Typing: drawing it in software | 9.1–10.1 ms, p95 18.8–22.6 | 11.4–11.9 ms, p95 25.8–26.9 |
| Scrolling: building | 4.9–5.2 ms, p95 5.3–6.1 | 4.3–4.5 ms, p95 5.0–5.2 |
| Scrolling: drawing | 8.5–8.7 ms, p95 10.0–11.7 | 11.4–11.7 ms, p95 16.3–19.7 |
| Command palette: building / drawing | does not exist | 5.2–5.3 ms / 18.3–18.6 ms, p95 25.6–34.3 |
| Program file | 61.3 MB | 67.2 MB |

Read plainly:

- Building a frame became about 14 % cheaper. Drawing it in software became 20–35 % dearer: rounded corners,
  borders and shadows cost the processor. A graphics card was not measured.
- The missing first frame was a defect of the vendored GPUI on X11, in both versions, and is fixed
  (`prototypes/gpui-spikes/vendor/PATCHES.md`). A window manager usually sends an event that hid it.
- The targets "under 100 MB" and "under 16 ms" are **not** shown. Resident memory is above 100 MB here; most of it is
  shared or file-backed, and how much of that belongs to the software renderer was not separated.
- Several screens with different refresh rates were not tried: the virtual X server has one.
