# Video latency in the lab: from drawn to shown

D17-09-08, D19-08-05, part of D16-09-08. Measured 2026-12-31 with
`prototypes/gpui-client/bridge-voice/examples/voice_codecs.rs` against a Bridge server and its mediasoup SFU on the same
computer (Linux, x86-64, 4 cores, no GPU), with the community of `prototypes/gpui-client/scripts/look-fixture.mjs`.

## What is measured

One client shows a drawn picture as a screen (`PatternSource`), and every picture carries its number in its top row.
The sender notes when each number was drawn; a second client watches through the server, and for every picture it
decodes reads the number back (`read_marker`) and notes how long ago that picture was drawn. Both clocks are the same
clock, because both clients run in one process. So the time covers encoding (VP8 in software), the way through the SFU,
the jitter buffer and decoding.

It does not cover a camera's own delay before a picture is handed over, a display's delay before it is seen, or a real
network: those need real devices and a person or a light sensor, which a lab cannot give. It is not "glass to glass".

## Result

    node scripts/look-fixture.mjs http://127.0.0.1:3000 /tmp/lab.json
    voice_codecs http://127.0.0.1:3000 /tmp/lab.json 1280 720 30 2500

    1280x720 Some(Vp8): 30.2 pictures a second, drawn to shown 15 ms in the middle, 62 ms at worst of 99 in 100, longest without one 82 ms, 2.63 Mbit/s
    the room can show ["video/VP8"]
    the change was 60 ms without a picture
    1280x720 Some(Vp8): 30.0 pictures a second, drawn to shown 17 ms in the middle, 38 ms at worst of 99 in 100, longest without one 56 ms, 2.55 Mbit/s

The first line is the first six seconds of the share, the last the six seconds after a third person who can show only
VP8 came in (the room stayed on VP8, so the change cost 60 ms without a picture).
