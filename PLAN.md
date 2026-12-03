# EgriKaraoke: build plan

Goal: a producer and a singer join one online session, rehearse with karaoke lyrics on the beat, talk to each other, and record the vocal.

## Status (2026-12-03)

| Phase | State |
|---|---|
| 1. Karaoke view | Built and on `main`. Not yet tried with a real song |
| 2. Recording | Built and on `main`. Tested with a fake microphone only; timing on real hardware is unverified |
| 3. Shared session | **In progress** on `main`. See "Continue here" |
| 4. Live talk | Not started |

## Continue here

`cloudflare-phase3` was merged into `main` on 2026-12-03 before it had been run; work continues on `main`. The Vercel files are gone, so the Cloudflare version is the only complete one.

**Decided:** host on Cloudflare (Worker + Durable Objects + R2), in the **EgriProd Cloudflare account** (ID starts `e5d566ad`), not the `gmail` account (ID starts `074bfd6f`). Run `wrangler whoami` before creating or deploying anything. The free R2 allowance is shared with the EgriProd review portal's `egriprod-review` bucket; this app gets its own bucket, `egrikaraoke`.

**Written, only syntax-checked (never run):**
- App files moved to `public/`.
- `worker/index.js`: producer password sign-in, singer invite link (`/join?s=ID&k=KEY`), one Durable Object per session, beat/lyrics/takes stored in R2, WebSocket relay with ping for a shared clock, "Fit with AI" ported to `/api/align`.
- `wrangler.jsonc`, `.dev.vars.example`. `middleware.js`, `api/align.mjs` and `.env.example` removed.

**Left to build:**
- `public/session.js` (and load it from `index.html`):
  - Producer creates a session, uploads the beat and lyrics, copies the invite link. Reopening `/?s=ID` loads the session.
  - Singer sees karaoke mode only (no editing, no file loading, speed fixed at 1x) and presses a "Join" button first, so the browser allows audio.
  - Clock sync from `ping`/`pong`; play, pause and seek are scheduled at a shared time on both computers.
  - Messages the worker relays: `play`, `pause`, `seek`, `record`, `stop`, `rec`, `listen`, `note`, `hello`. It sends `peers`, `takes`, `reload`.
- `public/record.js` changes: record from a given position, report recording start and stop, let the producer's button record on the singer's computer (only once the singer's mic is on and the headphones box is ticked), upload each take as an aligned WAV, retry until it succeeds, and list and play shared takes.
- Producer can delete a session or shared take to free space.
- Test locally, then deploy.

**API in the worker:** `POST /api/sessions`; `GET`/`DELETE /api/sessions/:id`; `PUT .../lyrics` (`{name,data}`); `GET`/`PUT .../beat` (header `x-name`); `GET`/`PUT`/`DELETE .../takes/:takeId` (headers `x-from`, `x-length`); `GET .../ws`.

**Run locally:** copy `.dev.vars.example` to `.dev.vars`, fill it in, then:

```bash
npx wrangler dev
```

**Deploy (after testing):**

```bash
npx wrangler r2 bucket create egrikaraoke
```

```bash
npx wrangler secret put APP_PASSWORD
```

```bash
npx wrangler secret put ELEVENLABS_API_KEY
```

```bash
npx wrangler deploy
```

**Note:** `.claude/autopush.sh` commits all changes on the current branch and pushes `main`. It did not run during the 2026-12-03 work; check it before relying on either behavior.

## What we started with

| Already worked (`index.html`) | Was missing |
|---|---|
| Lyric import (SRT, JSON, documents) | Karaoke display |
| MP3 loading, waveform, playback, speed | Microphone recording |
| Word-level timing editor and "Fit with AI" | Sessions: everything lived in one browser (`localStorage`) |
| Password gate | File storage, live sync, singer invites |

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

## Technical choices

| Need | Choice | Why |
|---|---|---|
| Hosting | Cloudflare Worker with static assets | Free, and Vercel's free plan is meant for non-commercial use |
| Sessions and live sync | Durable Objects (SQLite) | Available on the free plan, with daily limits |
| File storage | R2 | 10 GB free, no download fees |
| Recording | Web Audio with an AudioWorklet | Gives raw audio and precise timing |
| Browsers | Desktop Chrome first | One target to get recording right |

A 4-minute take is about 35 MB. Uploads go through the worker, which caps files at 95 MB. Check current free limits in the Cloudflare dashboard.

## Code structure

The app is in `public/`: `index.html` (editor), `karaoke.js`, `record.js`, and next `session.js`. The server is `worker/index.js`. Don't rewrite the editor.

## Assumptions to confirm

1. The singer controls playback and recording only.
2. Singers don't join from a phone.
3. The producer doesn't edit lyric timing live; they can resend the lyrics to the session.
