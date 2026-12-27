# Live captions: what was measured, what was wrong, what it is now (directive 48)

Measured 2026-12-27 on an Apple M2 with 8 GB, in Chromium, through the production worker and assets of a local server.
Speech: FLEURS development set (CC BY 4.0), real people reading; the first 20 recordings of each language. WER is the
share of words that are wrong, CER the share of characters (the measure for Japanese and Chinese, which put no spaces
between words). Numbers written as digits count as wrong, so the figures are a little worse than a reader finds them.

## What was wrong

| Found | Effect | Now |
|---|---|---|
| The 8-bit encoder of the model hears badly | English 54 % of the words wrong, Turkish 73 %, with everything else equal | 4-bit encoder, also 1.1 MB smaller: 22 % and 63 % on the same recordings |
| Nothing stopped the model once it repeated itself (`ST-T-T-T…`) | English WER 239 %, Turkish 167 %: more wrong words than were said | No four pieces of words twice, and no more text than anybody can say in the time |
| Fixed loudness threshold | 8 of 12 quiet English recordings had no captions at all | The threshold follows how quiet it is around the person; none of 200 recordings stayed empty, nor at a tenth of the loudness |
| Sentences cut at every breath | Pieces too short for the model; it made words up | Short pieces wait longer for the end of a pause; without a pause the cut is where it is quietest |
| 48 kHz sound thinned out without a filter | Hiss folded into the voice | Mean of the samples around each one |
| Captions went on after leaving the room | The model stayed loaded; in the next room captions ran without being asked for | They end with the visit and let go of the model |
| Captions, the spatial bar and an empty activities box pressed the people together | Tiles were cut off or covered; on a phone on its side people and call buttons were not visible | Own place between people and buttons, people can be scrolled to, the activities box is as high as its two buttons |
| One person in the room with two devices | The same sentence twice | Once |
| Name unknown when the sound began | An id instead of the name | The name, as soon as it is known |

## How well it hears

`whole`: the recording at once. `live`: cut into pieces as in a call.

| Language | WER whole | WER live | CER live |
|---|---|---|---|
| English | 17 % | 22 % | 14 % |
| Spanish (Latin America) | 25 % | 28 % | 11 % |
| Portuguese (Brazil) | 29 % | 35 % | 15 % |
| Russian | 45 % | 45 % | 12 % |
| German | 44 % | 48 % | 21 % |
| Korean | 47 % | 49 % | 23 % |
| French | 51 % | 56 % | 27 % |
| Turkish | 58 % | 66 % | 21 % |
| Chinese | – | – | 52 % |
| Japanese | – | – | 55 % |

Turkish is mostly near misses in word endings (one character in five), Chinese and Japanese are not useful yet. This is
the size of the model, not of the code around it. **Owner decision open:** the next larger model (Whisper base, about
36 MB more on each device, twice the time for each sentence) had 46 % instead of 63 % in Turkish and 13 % instead of
22 % in English on the same 12 recordings.

| Condition (live) | Turkish | English | German |
|---|---|---|---|
| As recorded | 66 % | 22 % | 48 % |
| A tenth as loud | 66 % | 22 % | – |
| White noise 15 dB below the voice | 75 % | 26 % | 66 % |
| White noise 5 dB below the voice | 98 % | 47 % | 102 % |

The noise was added after the microphone; the noise suppression a browser applies before sending was not part of it.
English by men 40 %, by women 14 %: four men's recordings, so a hint and not a finding. The recordings do not say which
accent a person has; accents within a language were not measured.

## Who said it, and when it is there

Several people at once, in real time, each with four recordings one after the other:

| People at once | Lines | Under the right name | Left out | After the end of a sentence (median / longest) |
|---|---|---|---|---|
| 2, English | 11 | 11 | 0 | 2.0 s / 2.3 s |
| 3, English | 16 | 16 | 0 | 2.0 s / 3.4 s |
| 3, Turkish | 23 | 23 | 0 | 2.5 s / 3.4 s |
| 3, German | 20 | 20 | 0 | 2.0 s / 3.0 s |

Names cannot be mixed up by hearing: every person's sound arrives by itself and is written down by itself. The lines were
compared with what each person read; three that were too garbled for the comparison were checked by hand. Two people at
one microphone are one person to it.

## What it costs

Listener's whole browser, one person speaking without a break, 60 s:

| | One core | Memory | Highest |
|---|---|---|---|
| Before | 9 % | 223 MB | 435 MB |
| Captions on | 35 % | 367 MB | 702 MB |
| Off again | 9 % | 248 MB | 296 MB |

The call did not suffer: no packet lost, jitter 3 ms before and during, 0.04 % of the sound concealed. **Battery was not
measured**: this needs a phone or a laptop on battery; the added quarter of a core is all that can be said here.

## Where the words go

Sound and text stay in the page: the worker may open no connection but to its own files, and the end-to-end test
(`e2e/tests/live-captions.spec.ts`, three browsers through the media server) finds nothing sent, nothing in the storage
of the browser and no worker left after switching off or leaving. Four lines are kept, in memory. The model is fetched
only after the person agrees to it, from this server. Whoever had it before is asked again once, because a file changed;
a server needs `node scripts/fetch-transcription-assets.mjs` after the update and offers no captions until then.

Not covered: Firefox and Safari with the real model, slow phones, people hearing-impaired trying it.
