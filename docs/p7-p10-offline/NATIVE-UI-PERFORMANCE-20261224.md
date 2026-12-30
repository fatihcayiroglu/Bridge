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

## How fast the window is drawn: the setting

Same machine and same script (rest, typing, scrolling, opening the command palette). `7f15f717`, two rounds each;
the last row three rounds. Processor time is that of the whole client over the busy part, on all threads, with the
picture drawn in software. **With a graphics card the differences will be other ones; none was measured.**

| Setting | Processor time | Frames drawn for the palette |
|---|---|---|
| Performance (full speed for a second after input) | 104.8–104.9 s | 56–57 |
| Automatic, before it knew about missing graphics cards | 104.6–107.1 s | 50–53 |
| Balanced (only what changed) | 29.3–29.8 s | 41 |
| Battery saver (30 a second at most, no movement) | 20.6–21.2 s | 11 |
| **Automatic now, without a graphics card** | **28.6–30.0 s** | 39–46 |

At rest no setting draws anything. No setting caps the rate unless it is asked to: a rate of one's own goes from 30
to 480. That a screen above 60 Hz is really served at its rate was not tried on such a screen.

## A channel full of photos

Twenty PNG files of 4000 × 3000 (3 MB each) in one channel of a real server; the window is opened at 1300 × 820, then
the channel is scrolled up and down twice. Drawn in software, where a texture is ordinary memory, so with a graphics
card part of the older numbers would be video memory. One round each.

| Client | Resident, opened | Resident, scrolled | Private (anonymous) | Highest resident |
|---|---|---|---|---|
| `7f15f717`: each picture kept as file, copy, full-size pixels and texture | 1846 MB | 2453 MB | 1082 MB | 2453 MB |
| Shown size only, all decoded at the same time | 271 MB | 316 MB | 141 MB | 722 MB |
| **Shown size only, two decoded at a time** | **294 MB** | **317 MB** | **143 MB** | **363 MB** |

The busy part of the usual script takes as long as before (29.5–29.8 s of processor time) and a resting window still
draws nothing; it takes 3–4 ticks of 10 ms in six seconds, with the load read every ten seconds.

## A busy computer

Sixteen endless loops on sixteen threads: the Appearance page said that the processor is busy and movement was off;
after the loops ended both went back by themselves. Short memory was only tried with made-up readings in tests, not on
a computer that was short of it.

## The first run on a real computer (Windows, 2026-12-24)

Everything above was drawn in software under Linux. This was measured on a laptop: Windows 11, Ryzen with
its own AMD graphics (the program chose that one), 1920 × 1080 at 144 Hz, 125 % scaling, mains power, release build, window of
1294 × 838, signed in to a server on the same computer, one text channel open.

**Until this day the program could not start on Windows at all.** It compiled there and its tests passed in CI, but
the window was made visible before the accessibility adapter was attached, and the adapter ends the program
then. It is fixed, and CI now starts the program on Windows and macOS and counts the pictures it draws.

| | before | now |
|---|---|---|
| Starts | no | yes, with code 0 when it leaves |
| Window there (first run, later runs) | – | 1.1 s, 0.5 s |
| Memory shown by the task manager's sources: working set / private / committed | 85–103 / 35–47 / 96–108 MB | 78 / 30 / 90 MB |
| Graphics memory: dedicated / shared | 11 / 28 MB | 11 / 28 MB |
| Processor time in 10 s of doing nothing | 250 ms | 31–62 ms |
| Processor time of the first look at the load, 10 s after the start | 830 ms | 31 ms |
| One picture while turning the wheel: made / handed over, middle | 4.2 / 0.4 ms | 4.0 / 0.4 ms |
| The same, the slowest 5 % | 4.9 / 1.0 ms | 5.4 / 0.6 ms |
| Between two pictures, middle / slowest 5 % | – | 7.0 / 8.8 ms (the screen shows one every 6.9 ms) |

"Before" is the same day's build with only the start repaired. What changed:

- The thread that follows the screen woke the program 144 times a second for as long as it was open. It now rests when
  nothing moves (`vendor/gpui/src/awake.rs`).
- The load of the computer was read through Windows' performance counters, whose first use loads every counter library there is.
  It is asked directly now (`rust/win-cred-local/src/usage.rs`).

What this does not say: nothing about channels full of pictures, a call, a long session, a computer with 4 GB, the NVIDIA
card, Linux or macOS on a real card, or how it feels to a person: the wheel was turned by messages to the window, and "between
two pictures" is when the program handed them over, not when the glass lit up.

## The first run on a Mac (2026-12-25)

Apple M2, 8 GB, macOS (Darwin 27.2), screen of 2560 × 1664, on battery, release build with shaders compiled at the start
(`gpui/runtime_shaders`: the Metal compiler is not installed), signed in to a server on the same computer, an almost empty server.
`scripts/measure-macos.mjs`; the server came from `devserver/up-macos.sh`.

| | First start after the build, computer busy | Next two, computer busy | Four more, computer quiet |
|---|---|---|---|
| First picture handed over, after the start of the process | 1936 ms | 621, 190 ms | 208–235 ms |
| Memory that belongs to it (`footprint`, graphics included) | 92 MB | 45 MB | 45–47 MB |
| Resident memory | 59 MB | 97–107 MB | 94–97 MB |
| Processor in 30 s of rest, of one core | 0.73 % | 0.13 % | 0.13 % |
| Pictures drawn in 30 s of rest | 1 | 0 | 0 |

Program file: 45.6 MB. Read plainly: at rest, memory and processor are within the targets. A start under one second is shown for
starts after the first; **a cold start is not measured** (that needs a restart of the computer), and the one start near to it took 1.9 s
while the computer was busy. Not measured on macOS: the wheel and typing, the rate of pictures on the screen, channels full of
pictures, calls, games, a long session in use, temperature and battery. Nobody has looked at the window or tried VoiceOver yet.
