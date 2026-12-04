# EgriKaraoke: build plan

Goal: a producer and a singer join one online session, rehearse with karaoke lyrics on the beat, talk to each other, and record the vocal.

## Status (2026-12-03)

| Phase | State |
|---|---|
| 1. Karaoke view | Built and on `main`. Not yet tried with a real song |
| 2. Recording | Built and on `main`. Tested with a fake microphone only; timing on real hardware is unverified |
| 3. Shared session | Built, tested locally in two browser tabs with a fake microphone, and deployed. See "Continue here" |
| 4. Live talk | Built into the app, not yet tried between two computers |

## Continue here

`cloudflare-phase3` was merged into `main` on 2026-12-03 before it had been run; work continues on `main`. The Vercel files are gone, so the Cloudflare version is the only complete one.

**Decided:** host on Cloudflare (Worker + Durable Objects + R2), in the **EgriProd Cloudflare account** (ID starts `e5d566ad`), not the `gmail` account (ID starts `074bfd6f`). Run `wrangler whoami` before creating or deploying anything. The free R2 allowance is shared with the EgriProd review portal's `egriprod-review` bucket; this app gets its own bucket, `egrikaraoke`.

**Built:**
- `worker/index.js`: producer password sign-in, singer invite link (`/join?s=ID&k=KEY`), one Durable Object per session, files in R2, WebSocket relay with ping for a shared clock.
- `public/session.js`: Session menu, Join button, shared play/pause/seek on the server clock, remote recording, take upload with retry, shared takes (play for both, download, delete), session deletion.

**Tested locally on 2026-12-03** (`wrangler dev`, two tabs, generated beat, fake microphone): sign-in and invite link, the whole API, play within about 20 ms between tabs, seek, remote record start and stop, upload and retry after failures, playing and deleting a shared take, resending lyrics, deleting the session.

**Not tested:** a real microphone and headphones, two computers on different networks.

**Left to do:**
- Deployed on 2026-12-03 to https://egrikaraoke.egrikaraoke.workers.dev. Still to do: a full rehearsal on two computers.
- The producer's dashboard (`public/dashboard.js`, shown at `/` after sign-in) lists all sessions to reopen, rename or delete, and makes a new one from the lyrics and the sound. `/?studio` is the studio without a session. The list is the id prefixes in the R2 bucket; each card is filled from that session's summary. Older sessions take their dates from their files and get the song length once reopened. Not built: downloading vocals from a card. Server logic checked with stand-in storage in Node and the layout with sample data; not tried in the live app before deploying.

**Removed on 2026-12-03:** "Fit with AI" (lyrics arrive already timed), background image/video upload, TSX video code preview and its comments panel.

**Changed on 2026-12-03:** karaoke is now the only view, with a clickable, zoomable waveform under it. The word-timing editor, its preview and the untimed document imports are gone: lyrics must arrive timed, as SRT or JSON. "Create session" stays disabled until lyrics and audio are loaded. The phase 1 notes below describe the earlier two-view design.

**Recording view (2026-12-03):** the waveform is hidden from the singer. The producer sees the beat with a voice row under it, drawn live while the singer records.

**One vocal (2026-12-03):** there is no Stop button, only Record and Pause. Each song in a session has one vocal file, and every recording writes into it from wherever the song is, starting at once, with no count-in. Only the newly sung stretch is replaced: jumping ahead leaves silence in between, and going back overwrites that part. Each pause saves and uploads the whole file again. The producer deletes it to start over. The delay correction applies to the whole vocal. A singer who joins is moved to the producer's place in the song. Not tested before deploying.

**Singer and producer controls (2026-12-03):** the singer has no Record or Pause for recordings; only the producer starts and pauses them, and a recording is saved if the producer leaves. Delay correction and "Measure delay" are on the producer's screen and act on the singer's computer: the measurement plays there after a 5 s countdown, with one headphone held against the singer's microphone. Working alone (no session), all controls stay on one screen. Not tested before deploying.

**New design (2026-12-03):** dark studio screen after a reference the user liked. Top bar: song name, Setup · Record · Export, session status. Karaoke over artwork drawn in `public/art.js`, with a side rail and the cards Selected row, Recording and Lyrics. Under it: Video · Split · Editor, the row and status, a position bar and the transport; "Beat / + Vocals" replaced "With vocals". Dragging the bar above the editor shrinks the artwork until only a slim lyric line is left. The singer gets the artwork, lyrics, the row and microphone cards and the transport. Sign-in and Join screens match. Later the same day: a calmer dark artwork, larger centered lyrics, and no Selected row card for the singer, whose microphone controls form one low strip. Not tried in a browser before deploying.

**Vocals for both (2026-12-03):** "+ Vocals" plays on both computers in a session. Each downloads and mixes the rows itself; the producer's computer sends `mixload`, the singer's answers `mixready` once loaded, and `mixgo` sets the shared start time. Pause on either side sends `mixstop`. If the singer is busy or does not answer within 60 s, only the producer hears it. Checked with two stand-in pages in Node, not in a browser before deploying.

**Hungarian (2026-12-03):** everything on screen and the server messages are in Hungarian only (informal address; row = sáv, beat = alap). UI labels quoted elsewhere in this plan are the earlier English ones. Rows already stored keep their names. Not tried in a browser before deploying.

## Multiple vocal rows (agreed 2026-12-03; all four steps built, not yet tested, also not with 150+ rows)

A row is a separate vocal track with its own audio. Producers may need 150 or more.

**Behavior:**
- Add a row ("+ Row", below the selected one). The producer has to name it; an empty name is not accepted.
- Switch by clicking or with the up and down keys, rename by double-clicking, search by name (Enter selects the first match, Esc clears), delete after a confirmation.
- Record writes into the selected row only, as the single vocal works now. No switching while recording.
- Only the producer manages rows. The singer keeps the karaoke view and sees which row they are recording into.
- While recording, the singer hears only the beat.
- The producer plays the song with every row that is not muted; in a session the singer hears it too. Each row has mute and solo, plus "Mute all". New rows start unmuted.
- The existing vocal of a session becomes "Row 1".

**Producer's screen:** the beat is pinned on top of a scrollable list of rows. The whole waveform panel is resized by dragging a simple handle on its top edge.

**Needed for 150+ rows:**
- Store and upload each row trimmed to its own audio with its start time, not padded from 0:00.
- Keep small waveform previews for all rows; load audio only for rows being recorded or played.

**Downloads (the producer uses FL Studio):**
- All rows: a ZIP with one WAV per row, named after the row with its number in front.
- Vocals in one: one WAV with all rows that are heard, without the beat, starting at 0:00 and as long as the song, turned down if it would clip.
- Alignment in FL Studio: no documentation found that FL Studio places a WAV by its Broadcast WAV timestamp. Proposed instead (to be confirmed): every row file starts at 0:00 of the song and ends where the row ends, so dropping them at the start lines them up. The ZIP compresses the silence; unpacked, 150 rows of a 4-minute song can take a few GB.

**Build order:**
1. Rows (add with a name, select, rename, delete, record into the selected one), trimmed storage, resizable panel.
2. Scrollable list and search, tried with 150+ rows.
3. Playing the song with the vocals, mute and solo.
4. Downloads: all rows, and the vocals in one.

**Not yet:** folding groups (verse, chorus, harmonies).

**Editing rows (built, not yet tested):** Split cuts the clip under the playhead; Delete left and Delete right remove everything on that side of the playhead. They act on every selected row (Ctrl/⌘ or Shift + click, or Select all, which follows the search). Clicking a piece of a row selects it (Delete key or "Delete piece" removes it); dragging moves it to any time, also onto other pieces, where both are heard. A moved piece is stored as `[from,to,moved]`. Before recording into a row with moved pieces, its audio is rewritten with them in place (on the producer's computer, then uploaded with `x-clips`), after which earlier edits of that row can't be undone. Edits never cut audio: each row keeps a list of `clips` (kept stretches), applied to drawing, playback and downloads, so Undo works. Recording over a deleted stretch brings it back. Undo history lasts until the page is reloaded. Later (2026-12-03, the producer's wishes): a taller time bar is the only place that moves the playhead, and the wheel over it zooms along the song; Ctrl/⌘ + wheel changes the rows' height. A click selects a piece and dragging a piece moves it (with the rest of the selection, if it is part of one); a rectangle dragged from empty space, in a row or below them, selects whole every piece it touches; Alt + drag copies (within the same rows). After a split the pieces right of the cut are selected. While a row is recorded into, what was deleted from it stays hidden.

**API in the worker:** `GET`/`POST /api/sessions`; `GET .../summary`; `PUT .../name` (`{name}`) and `.../duration` (`{duration}`); `GET /logout`; `GET`/`DELETE /api/sessions/:id`; `PUT .../lyrics` (`{name,data}`); `GET`/`PUT .../beat` (header `x-name`); `PUT`/`DELETE .../rows/:rowId` (`{name,after}`); `PUT .../selected` (`{row}`); `PUT .../mix` (`{rows:[{id,mute,solo}]}`); `PUT .../clips` (`{rows:[{id,clips}]}`); `GET`/`PUT .../takes/:rowId` (headers `x-from`, `x-length`, `x-sung`, `x-clips`) and `.../takes/:rowId/peaks`; `GET .../ws`.

**Run locally:** copy `.dev.vars.example` to `.dev.vars`, fill it in, then:

```bash
npx wrangler dev
```

**Deploy:**

```bash
npx wrangler r2 bucket create egrikaraoke
```

```bash
npx wrangler secret put APP_PASSWORD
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
| Word-level timing editor | Sessions: everything lived in one browser (`localStorage`) |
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

**Access:** the password opens everything. The singer's link opens only their own session.

**Done when:** two computers on different networks can run a full rehearsal and recording.

**Quicker starts, shortcuts, markers, colours (2026-12-04):** whoever presses play starts after 80 ms (at once when alone) and a computer the message reaches later skips ahead to stay in step; recording no longer asks the server for the session first; the beat, the rows and the selected row's recording are read in advance. R records or pauses, Shift + B returns to 0:00, Pieces can be dragged (Alt: copied) to other rows, and below the last one to a new row: their audio is appended to that row's recording, so its own audio and Undo are kept. Enter adds a row, Backspace with no piece selected deletes the selected rows. Sliders above the row list set the volume (0–200%) and pan of the selected rows, for playback on both computers and for the mixed vocals file (stereo if anything is panned); single row files stay as recorded. The beat has its own M (for playback on both computers; recording keeps the beat). M and S can be dragged over several rows, and a drag up from below the list selects rows. In a call both microphones are on from the start; only the producer switches them (their own and the singer's), under the shortcuts icon. Y asks for a name and puts a marker at the playhead (double click renames it, right click deletes it). Selected rows can be given one of ten colours.

## Phase 4: Live talk

- **Built (2026-12-03):** voice only, directly between the two browsers (WebRTC, `public/call.js`); the session's WebSocket carries the offer, answer and candidates. Each side has its own microphone button (off at first) and one to silence the other. While the singer records or measures the delay, the producer is not heard on the singer's computer. The producer can hear a take live, slightly behind the beat. The vocal is still recorded locally.
- The singer talks into the recording microphone, unprocessed; the producer's has echo cancellation. Both should wear headphones.
- **Networks:** Cloudflare's free STUN server. For networks that block direct connections, create a TURN key in the EgriProd account and set the secrets `TURN_KEY_ID` and `TURN_API_TOKEN` (`wrangler secret put`); the worker then hands out day-long credentials at `/api/sessions/<id>/ice`. 1,000 GB a month is free.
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

The app is in `public/`: `index.html` (page, lyric import, waveform), `art.js`, `karaoke.js`, `record.js`, `rows.js` (vocal rows), `dashboard.js`, `download.js` (ZIP and vocals in one) and `session.js`. The server is `worker/index.js`.

## Assumptions to confirm

1. The singer controls playback only; recording is the producer's.
2. Singers don't join from a phone.
3. Lyric timing is fixed outside the app; the producer can resend corrected lyrics to the session.
