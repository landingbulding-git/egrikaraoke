# EgriKaraoke: build plan

Goal: a producer and a singer join one online session, rehearse with karaoke lyrics on the beat, talk to each other, and record the vocal.

## What we start with

| Already works (`index.html`) | Missing |
|---|---|
| Lyric import (SRT, JSON, documents) | Karaoke display |
| MP3 loading, waveform, playback, speed | Microphone recording |
| Word-level timing editor and "Fit with AI" (`api/align.mjs`) | Sessions: everything lives in one browser (`localStorage`) |
| Password gate (`middleware.js`), hosting setup for Vercel | File storage, live sync, singer invites |

## Phase 1: Karaoke view

- Add a **Karaoke** mode next to the current editor. The editor stays as the producer's preparation tool.
- Show the current line and the next one. Each line appears a few seconds early in a dim color.
- Each word fills left to right between its start and end time.
- Show a countdown before the singer comes in after an intro or a long gap.

**Gap to fix:** karaoke needs lines, but SRT and plain-text imports currently produce none (`fromSrt` returns no scenes, `txtWords` drops line breaks). Keep the SRT cues and the text line breaks as lines. JSON files already keep them.

**Done when:** you load a beat and lyrics, press play, and can sing along comfortably.

## Phase 2: Recording

- The singer picks a microphone, sees a level meter and presses record.
- Turn off the browser's echo cancellation, noise suppression and auto gain, which damage singing.
- Play the beat and capture the mic on the same audio clock. Save the vocal as its own WAV file, separate from the beat.
- Latency: the recording arrives slightly late by an amount that differs per computer. Add a short calibration step and a manual offset slider.
- Keep a list of takes: play back with the beat, delete, download.
- Require wired headphones. Speakers leak the beat into the mic, and Bluetooth adds large delay.

**Done when:** a downloaded vocal, dropped into the studio's software at the start of the beat, is in time.

## Phase 3: Shared session

- The producer creates a session, uploads the beat and timed lyrics, and sends the singer a link.
- Both screens share: play, pause, seek, selected line, record, stop, and the list of takes.
- Both play the beat from their own computer. Only the commands travel over the network.
- Recording always happens on the singer's computer. The producer's record button starts it remotely, after the singer has allowed the microphone.
- Finished takes upload automatically so the producer can hear them. The singer's copy is kept until the upload succeeds.

**Access:** today one password opens everything, including the paid "Fit with AI". The singer's link should open only their own session.

**Done when:** two computers on different networks can run a full rehearsal and recording.

## Phase 4: Live talk

- **First:** a field in the session for a Google Meet link, opened in another tab. Almost no work.
- Meet's audio is separate from the app, so mute it (or keep headphone volume low) while recording.
- **Later, if that feels clunky:** voice built into the app with a service such as LiveKit or Daily.
- Singing together live over the internet will not stay in time. The producer coaches between takes.

## Technical choices (proposed)

| Need | Proposal | Why |
|---|---|---|
| Hosting | Stay on Vercel | Already set up |
| Live sync, sessions, file storage | Supabase | One service covers all three |
| Alternative for files | Cloudflare R2 | Worth it if the studio prefers to keep audio there |
| Recording | Web Audio with an AudioWorklet | Gives raw audio and precise timing |
| Browsers | Desktop Chrome first | One target to get recording right |

Files should upload straight from the browser to storage, because Vercel rejects requests over 4.5 MB. Check the storage plan's file size and space limits before Phase 3: a few minutes of WAV is tens of megabytes.

## Code structure

`index.html` is about 575 lines of dense code. Put the new parts in separate files (`karaoke.js`, `record.js`, `session.js`) and don't rewrite the editor.

## Decisions to make

1. Supabase, or something else?
2. May the singer control everything, or only playback and recording?
3. Should singers also be able to join from a phone? (This plan assumes no.)
4. Does the producer need to edit lyric timing during a live session?
