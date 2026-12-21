// Records the singer over the beat. Beat and microphone share one AudioContext clock,
// so a take lines up with the beat once the computer's own audio delay is taken off.
{
const TAIL = .6, MAXDELAY = 600;
const START = .1; // seconds from pressing record to the beat
const CLICKS = 6, EVERY = .7, QUIET = .3; // delay measurement
const BINS = 50; // points per second in the drawn voice waveform
const KEEP_SENT = 864e5; // a recording that has been uploaded stays in this browser for a day, as a copy
const RATE = 48000; // fixed: some computers run at 192 kHz, which makes the vocal too big to upload

// chunks: [{frame,data}] as captured. Returns the audio from startFrame on; dropped blocks stay silent.
function assemble(chunks, startFrame) {
  const end = chunks.reduce((m, c) => Math.max(m, c.frame + c.data.length), startFrame);
  const out = new Float32Array(end - startFrame);
  chunks.forEach(c => {
    const at = c.frame - startFrame;
    if (at + c.data.length > 0) out.set(at < 0 ? c.data.subarray(-at) : c.data, Math.max(0, at));
  });
  return out;
}

// Writes one recorded stretch into the take: `length` samples that belong `offset` samples into it. Like all captured
// audio it arrives `late` samples behind. Only that stretch is replaced, so other lines already sung are kept.
function splice(take, next, offset, late, length) {
  if (!take) return next.slice(0, late + length);
  const at = offset + late, out = new Float32Array(Math.max(take.length, at + length));
  out.set(take);
  out.fill(0, at, at + length);
  out.set(next.subarray(Math.min(late, next.length), late + length), at);
  return out;
}

// Moves a take `shift` samples later, for when singing resumes before the point where it began.
function pushBack(take, shift, late) {
  const out = new Float32Array(shift + take.length);
  out.set(take.subarray(Math.min(late, take.length)), shift + late);
  return out;
}

// the loudest value (0-99) in each bin, for samples that begin `start` seconds into the song
function envelope(samples, rate, start) {
  const first = Math.floor(start * BINS), per = rate / BINS, v = [];
  for (let at = 0; at < samples.length; at += per) {
    let m = 0;
    for (let i = Math.floor(at); i < Math.min(samples.length, at + per); i++) m = Math.max(m, Math.abs(samples[i]));
    v.push(Math.round(Math.min(1, m) * 99));
  }
  return { first, v };
}

// A vocal file that starts where the beat starts: silence up to `from` seconds, then the take without the delay.
function alignTake(raw, rate, from, delayMs) {
  const voice = raw.subarray(Math.min(raw.length, Math.round(delayMs / 1000 * rate)));
  const lead = Math.round(from * rate), out = new Float32Array(lead + voice.length);
  out.set(voice, lead);
  return out;
}

// how much of a row goes left and right. vol: percent, 100 as recorded. pan: -100 (left) to 100 (right); turning it to
// one side only takes away from the other, so a row in the middle sounds as it always has
function sides({ vol = 100, pan = 0 } = {}) {
  const v = vol / 100;
  return [v * Math.min(1, 1 - pan / 100), v * Math.min(1, 1 + pan / 100)];
}

// 24-bit WAV, mono, or stereo when there is a right channel too
function encodeWav(samples, rate, right) {
  const channels = right ? [samples, right] : [samples], frame = channels.length * 3, size = samples.length * frame;
  const buf = new ArrayBuffer(44 + size), v = new DataView(buf);
  const str = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + size, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels.length, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * frame, true); v.setUint16(32, frame, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, size, true);
  for (let i = 0, at = 44; i < samples.length; i++) for (const channel of channels) {
    const x = Math.round(Math.max(-1, Math.min(1, channel[i] || 0)) * 8388607);
    v.setUint8(at, x & 255); v.setUint8(at + 1, x >> 8 & 255); v.setUint8(at + 2, x >> 16 & 255);
    at += 3;
  }
  return buf;
}

// puts `from` seconds of silence in front of a file made by encodeWav, so that it starts where the beat starts
function padWav(buffer, from) {
  const rate = new DataView(buffer).getUint32(24, true), lead = Math.round(from * rate) * 3;
  const data = new Uint8Array(buffer, 44), out = new Uint8Array(44 + lead + data.length);
  out.set(new Uint8Array(buffer, 0, 44)); out.set(data, 44 + lead);
  const v = new DataView(out.buffer);
  v.setUint32(4, 36 + lead + data.length, true); v.setUint32(40, lead + data.length, true);
  return out.buffer;
}

// A row's audio with its pieces where they belong, mixed where they overlap, and nothing else, each faded in and out over 5 ms so cuts don't click.
// at: the song position of the first sample. regions: [[from,to,moved]], where `moved` takes the audio from that much
// earlier. No regions: the audio as it is. Returns the samples and where they begin
function arranged(samples, rate, at, regions) {
  if (!regions) return { samples, at };
  const joined = [], latest = new Map();
  // pieces of the same audio that touch, as after a split, play on without a fade. Where they cover each other it is
  // heard once
  for (const [a, b, moved = 0] of regions) {
    const key = Math.round(moved * 1000), last = latest.get(key);
    if (last && a - last[1] < .001) { last[1] = Math.max(last[1], b); continue; }
    const next = [a, b, moved];
    joined.push(next); latest.set(key, next);
  }
  const origin = Math.min(at, ...joined.map(r => r[0]));
  const end = Math.max(at + samples.length / rate, ...joined.map(r => r[1]));
  const out = new Float32Array(Math.max(1, Math.round((end - origin) * rate)));
  for (const [a, b, moved] of joined) {
    let source = Math.round((a - moved - at) * rate), start = Math.round((a - origin) * rate), n = Math.round((b - a) * rate);
    if (source < 0) { n += source; start -= source; source = 0; }
    n = Math.min(n, samples.length - source, out.length - start);
    if (n <= 0) continue;
    const fade = Math.min(Math.round(.005 * rate), n >> 1);
    // added, so that pieces lying on each other are all heard
    for (let i = 0; i < n; i++) out[start + i] += samples[source + i] * (i < fade ? i / fade : n - 1 - i < fade ? (n - 1 - i) / fade : 1);
  }
  return { samples: out, at: origin };
}

// the arranged audio cut to run from the first piece to the last, to be stored as the row's recording
function flattened(samples, rate, at, regions) {
  const all = arranged(samples, rate, at, regions), from = regions[0][0], to = Math.max(...regions.map(r => r[1]));
  return { from, samples: all.samples.slice(Math.round((from - all.at) * rate), Math.round((to - all.at) * rate)) };
}

// Pieces of other recordings written into a row's. What the row has stays where it is, so nothing of it is lost: the new audio
// goes after it, and the new clips say how far from there they are heard. In a row without a recording the pieces go where
// they are heard, unless they would lie on each other. own: {samples, at} or null. parts: [{samples, at, clip: the piece
// in its own recording, dest: the song position it is to be heard from}]. Returns the samples, where they begin, and the clips
function transplanted(own, parts, rate) {
  const ms = t => Math.round(t * 1000) / 1000;
  const cut = parts.map(({ samples, at, clip: [a, b, moved = 0], dest }) => {
    const start = Math.max(0, Math.round((a - moved - at) * rate));
    return { dest, length: b - a, audio: samples.subarray(start, start + Math.round((b - a) * rate)) };
  }).sort((x, y) => x.dest - y.dest);
  const from = own ? own.at : Math.floor(cut[0].dest * 1000) / 1000;
  let end = own ? own.samples.length : 0;
  const placed = [], clips = [];
  for (const { dest, length, audio } of cut) {
    let index = Math.round((dest - from) * rate), moved = 0;
    if (own || index < end) {
      moved = Math.floor((dest - from - end / rate) * 1000) / 1000;
      index = Math.max(end, Math.round((dest - moved - from) * rate));
    }
    placed.push([index, audio]);
    end = index + audio.length;
    clips.push([dest, ms(dest + length), ...(moved ? [moved] : [])]);
  }
  const samples = new Float32Array(end + Math.round(rate / 1000)); // a little spare, so rounding never shortens a piece
  if (own) samples.set(own.samples);
  for (const [index, audio] of placed) samples.set(audio, index);
  return { samples, from, clips };
}

// the stored recordings of sessions that are on the server and have not changed for a day. They are only a copy then:
// the session's file is fetched again when the row is needed. Recordings not uploaded yet are never listed
const stale = (infos, now) => infos.filter(i => i.session && i.sent && now - i.v > KEEP_SENT);

// the loudest value in about every 5 ms of a track, 0-1 against its loudest, for drawing it
function waveOf(data, rate) {
  const per = Math.max(1, Math.floor(rate / 200)), n = Math.floor(data.length / per), v = new Float32Array(n);
  let top = 0;
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = i * per; j < (i + 1) * per; j += 3) { const x = Math.abs(data[j]); if (x > m) m = x; }
    v[i] = m;
    if (m > top) top = m;
  }
  for (let i = 0; i < n; i++) v[i] /= top || 1;
  return v;
}

// how to start a row's audio so it is heard at song position `from` when the beat starts at `t0`: the clock time to start it and
// how far into it. null when the row has ended by then. at: the song position where the audio begins
function startAt(from, t0, at, length) {
  const offset = from - at;
  if (offset >= length) return null;
  return offset < 0 ? { when: t0 - offset, offset: 0 } : { when: t0, offset };
}

// samples start QUIET seconds before the first click. Returns the delay in ms, or null if the clicks weren't heard reliably.
function measureDelay(samples, rate) {
  const found = [], lead = Math.round(QUIET * rate);
  // a click only counts if it is clearly louder than the room before the first one
  const floor = samples.subarray(0, lead).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  for (let k = 0; k < CLICKS; k++) {
    const part = samples.subarray(lead + Math.round(k * EVERY * rate), lead + Math.round((k * EVERY + MAXDELAY / 1000) * rate));
    let peak = 0;
    for (const x of part) peak = Math.max(peak, Math.abs(x));
    if (peak > Math.max(.02, floor * 4)) found.push(part.findIndex(x => Math.abs(x) > peak / 2) / rate * 1000);
  }
  const mid = [...found].sort((a, b) => a - b)[found.length >> 1];
  const close = found.filter(d => Math.abs(d - mid) < 10);
  return close.length >= CLICKS - 2 ? Math.round(mid) : null;
}

// Recordings are kept in this browser, one for each row, so a reload doesn't lose them. 'info' holds the small part:
// where a recording is in the song and its preview
const db = () => new Promise((ok, no) => {
  const r = indexedDB.open('egrikaraoke', 2);
  r.onupgradeneeded = () => ['takes', 'info'].forEach(n => { if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, { keyPath: 'id' }); });
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const tx = async (name, mode, run) => {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction(name, mode), r = run(t.objectStore(name));
    t.oncomplete = () => { d.close(); ok(r.result); }; t.onerror = t.onabort = () => { d.close(); no(t.error); };
  });
};

const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process([input]) { if (input[0]) this.port.postMessage({ frame: currentFrame, data: input[0].slice() }); return true; }
});`;

// app: { file(), position(), pause(), seek(t), toast(msg), row() the selected row's id }
// the delay in a session is the singer's, set by the producer: elsewhere() true on the producer's computer,
// remoteDelay(ms), remoteCalibrate(), measured(text) on the singer's
// the voice waveform: vocal(row,firstBin,values), saved(row,sung) with the [from,to] just recorded
// and for shared sessions: remoteRecord(), recState(phase,position,secondsUntilStart), changed(), session(), take(take),
// shared() the session's rows and recordings or null, fetchShared(row)
// bake(row) rewrites a row whose pieces were moved, before it is recorded into
// and for playing the vocals: tracks() every recording [{id,v,from,trimmed,regions,audible,vol,pan}], regions(row) what is kept,
// levels(row) its {vol,pan}
// el: where the recording controls are: [data-a=mic|rec|cal], .r-mic, .r-meter, .r-phones, .r-delay and .r-status
function recorder(el, app) {
  const q = s => el.querySelector(s);
  const micSel = q('.r-mic'), meter = q('.r-meter i'), phones = q('.r-phones'), recBtn = q('.r-rec'),
    status = q('.r-status'), delayIn = q('.r-delay');
  let ctx, stream, src, tap, capture = null, beat = null, song = '';
  let heard = null; // the limiter of the rows played along with a recording
  let state = 'idle', t0 = 0, from = 0, nodes = [], timer = 0, peak = 0, clipped = false;
  // Every row has one recording, and recording writes into it. tk: the recording being written into.
  // until: where recording was paused. stopped: the song position after that
  let tk = null, until = Infinity, stopped = 0, live = null;
  // the song playing with the vocals: { out, rows: row id -> its volume }. clips: the audio of rows already read
  let mix = null, backing = null; // backing: the beat's volume while it plays along with rows
  const clips = new Map();
  const stored = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  delayIn.value = stored('karaoke-delay') ?? 0;
  const delay = v => Math.min(MAXDELAY, Math.max(0, Math.round(+v || 0)));
  const session = () => app.session?.() || undefined;
  const held = new Map(); // recordings the browser refused to store
  let recent = null; // the recording last read or stored, so that recording into it again needn't wait for the browser
  const get = async id => held.get(id) || (recent?.id === id ? recent : tx('takes', 'readonly', s => s.get(id)).then(t => { if (t) recent = t; return t; }));
  const mine = async id => {
    const t = id && await get(id);
    return t && t.song === song && t.session === session() && t.rate === RATE ? t : undefined;
  };
  // what is heard in a recording: the samples without the computer's delay
  const voiced = t => t.raw.subarray(Math.min(t.raw.length, Math.round(t.delay / 1000 * t.rate)));
  async function keep(t) {
    try {
      await tx('takes', 'readwrite', s => s.put(t));
      const samples = voiced(t), { first, v } = envelope(samples, t.rate, t.from);
      await tx('info', 'readwrite', s => s.put({ id: t.id, song: t.song, session: t.session, sent: t.sent, from: t.from, length: samples.length / t.rate, v: t.v, first, peaks: v }));
      held.delete(t.id);
      recent = t;
    } catch (e) {
      held.set(t.id, t);
      app.toast('A böngésző nem tudta tárolni a felvételt. Töltsd le, mielőtt bezárod az oldalt.');
    }
  }
  // a recording changed on this computer: store it, show it, and send it to the session
  async function changedHere(t) {
    t.sent = false;
    if (!t.session) t.v = Date.now(); // in a session the server numbers the versions
    await keep(t);
  }
  const announce = (t, sung) => { app.saved?.(t.id, sung); app.take?.(t); };
  // the delay correction applies to the selected row and to rows recorded from now on. One change at a time
  let delaying = Promise.resolve();
  function setDelay(v) {
    const done = delaying.then(() => correct(v));
    delaying = done.catch(() => {});
    return done;
  }
  async function correct(v) {
    const ms = delay(v), id = app.row?.();
    let t;
    // in a session the row may only be on the server. It is read before the setting changes
    if (id && session()) { await audio(); t = await current(id); }
    else if (id) t = await mine(id);
    delayIn.value = ms; store('karaoke-delay', ms);
    if (t && t.delay !== ms) {
      t.delay = ms;
      await changedHere(t);
      announce(t);
    }
    app.changed?.();
  }
  // called when another row is selected: show its delay correction
  async function rowChanged() {
    if (state !== 'idle' || app.elsewhere?.()) return;
    const id = app.row?.(), t = await mine(id).catch(() => undefined);
    if (state !== 'idle' || app.elsewhere?.() || id !== app.row?.()) return;
    delayIn.value = t ? t.delay : delay(stored('karaoke-delay') ?? delayIn.value);
    app.changed?.();
  }

  const phaseOf = s => s === 'rec' ? 'rec' : 'off';
  const buttons = phase => {
    const on = phase === 'rec';
    recBtn.classList.toggle('on', on);
    recBtn.title = on ? 'Felvétel szüneteltetése (R)' : 'Felvétel (R)';
    recBtn.setAttribute('aria-label', recBtn.title);
  };
  function set(s, msg = '') {
    const was = phaseOf(state), now = phaseOf(s);
    state = s; status.textContent = msg;
    if (was !== now) app.recState?.(now, now === 'rec' ? from : stopped, now === 'rec' ? t0 - ctx.currentTime : 0);
    buttons(now);
    recBtn.disabled = s === 'pausing';
    el.querySelectorAll('[data-a=mic],[data-a=cal],.r-mic,.r-delay').forEach(n => n.disabled = s !== 'idle');
  }

  // while recording, the voice is drawn a few times a second, shifted back by the computer's delay
  function sketch({ frame, data }) {
    const pos = frame / ctx.sampleRate - t0 + from - tk.delay / 1000;
    if (pos < from || pos > until) return;
    const bin = Math.floor(pos * BINS);
    live ||= { first: bin, v: [] };
    let m = 0;
    for (const x of data) m = Math.max(m, Math.abs(x));
    const i = Math.max(0, bin - live.first);
    live.v[i] = Math.max(live.v[i] || 0, Math.round(Math.min(1, m) * 99));
    if (live.v.length >= 10) flush();
  }
  function flush() {
    if (live) app.vocal?.(tk.id, live.first, Array.from(live.v, x => x || 0));
    live = null;
  }

  async function audio() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: RATE });
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      try { await ctx.audioWorklet.addModule(url); } catch (e) { ctx.close(); ctx = null; throw e; }
    }
    await ctx.resume();
    return ctx;
  }

  async function micOn(id = stored('karaoke-mic')) {
    await audio();
    // the browser's voice processing is made for calls and damages singing
    const want = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
    let next;
    try { next = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...want, deviceId: { exact: id } } : want }); }
    catch (e) { if (!id || e.name === 'NotAllowedError') throw e; next = await navigator.mediaDevices.getUserMedia({ audio: want }); }
    micOff();
    stream = next;
    const track = stream.getAudioTracks()[0];
    track.onended = () => { app.toast('A mikrofon lecsatlakozott'); pause(); micOff(); };
    src = ctx.createMediaStreamSource(stream);
    tap = new AudioWorkletNode(ctx, 'tap', { channelCount: 1, channelCountMode: 'explicit' });
    tap.port.onmessage = ({ data }) => {
      for (const x of data.data) peak = Math.max(peak, Math.abs(x));
      if (capture) { capture.push(data); if (state === 'rec' && peak > .99) clipped = true; if (tk) sketch(data); }
    };
    src.connect(tap); tap.connect(ctx.destination); // the tap outputs silence; connecting it keeps it running
    const now = track.getSettings();
    if (stored('karaoke-delay') === null) delayIn.value = delay(((ctx.outputLatency || ctx.baseLatency || 0) + (now.latency || 0)) * 1000);
    const mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    micSel.replaceChildren(...mics.map((d, i) => new Option(d.label || (i + 1) + '. mikrofon', d.deviceId, false, d.deviceId === now.deviceId)));
    micSel.hidden = false; q('[data-a=mic]').hidden = true;
    if (now.deviceId) store('karaoke-mic', now.deviceId);
    warm();
    fetchAhead(app.row?.());
    app.changed?.();
  }
  function micOff() {
    if (!stream) return;
    stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    src.disconnect(); tap.port.onmessage = null; tap.disconnect(); stream = null;
    micSel.hidden = true; q('[data-a=mic]').hidden = false;
    app.changed?.();
  }

  const songKey = f => f ? f.name + ':' + f.size : '';
  async function loadBeat() {
    const f = app.file();
    if (!f) throw Error('Előbb töltsd be az alapot');
    await audio();
    if (beat?.file !== f) {
      const ready = f.arrayBuffer().then(data => ctx.decodeAudioData(data));
      beat = { file: f, ready };
      ready.catch(() => { if (beat?.ready === ready) beat = null; });
    }
    return beat.ready;
  }
  // decoding takes a moment, so it is done before record is pressed
  const warm = () => { if (app.file()) loadBeat().catch(() => {}); };
  function play(buffer, when, offset, to = ctx.destination) {
    const n = ctx.createBufferSource(); n.buffer = buffer; n.connect(to); n.start(when, offset); nodes.push(n);
    return n;
  }
  function click(when, level = .5) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 1500; g.gain.setValueAtTime(level, when); g.gain.exponentialRampToValueAtTime(.001, when + .06);
    o.connect(g); g.connect(ctx.destination); o.start(when); o.stop(when + .07); nodes.push(o);
  }
  const silence = () => { single = null; nodes.forEach(n => { n.onended = null; try { n.stop(); } catch (e) {} n.disconnect(); }); nodes = []; clearTimeout(timer); const ended = mix; heard?.disconnect(); heard = null; mix?.out?.disconnect(); mix = null; ended?.link?.ended(); const other = tied; tied = null; other?.ended(); };
  // the beat's way to the speakers: volume, and pan that keeps its stereo. set() follows changes while it plays
  function beatStrip(to) {
    const input = ctx.createGain(), side = ctx.createStereoPanner();
    input.connect(side); side.connect(to);
    return { input, set({ vol = 100, pan = 0 } = {}, audible = true) { input.gain.value = audible ? vol / 100 : 0; side.pan.value = pan / 100; } };
  }
  // the beat along with rows, silent while the producer has it muted. A recording always has it
  function playBeat(buffer, when, offset, to = ctx.destination) {
    backing = beatStrip(to);
    backing.set(app.beatLevels?.(), !app.beatMuted?.());
    return play(buffer, when, offset, backing.input);
  }
  // backing tracks: more files played with the beat. Each is read once, and read again when it is replaced
  const layers = new Map(); // id -> { v, ready: the audio, wave: for drawing it }
  function layerOf(x) {
    let c = layers.get(x.id);
    if (!c || c.v !== x.v) {
      c = { v: x.v, ready: audio().then(() => app.fetchLayer(x.id)).then(data => ctx.decodeAudioData(data)) };
      layers.set(x.id, c);
      const mine = c;
      c.ready.then(b => { mine.wave = { v: waveOf(b.getChannelData(0), b.sampleRate), duration: b.duration }; app.layersChanged?.(); },
        () => { if (layers.get(x.id) === mine) layers.delete(x.id); });
    }
    return c.ready;
  }
  const layerWave = x => { const c = layers.get(x.id); if (!c || c.v !== x.v) { layerOf(x).catch(() => {}); return null; } return c.wave || null; };
  // the beat's <audio> element played through the audio context, which gives it the volume and pan. Only done once they are
  // first changed. false while the context is not running yet: it is tried again
  let linked = null;
  async function beatOutput(el, level) {
    await audio();
    if (ctx.state !== 'running') return false;
    if (!linked) { linked = beatStrip(ctx.destination); ctx.createMediaElementSource(el).connect(linked.input); }
    linked.set(level, true);
    return true;
  }
  // a row's way to the speakers, with its volume and pan. set() follows changes while it plays
  function strip(to) {
    const input = ctx.createGain(), left = ctx.createGain(), right = ctx.createGain(), join = ctx.createChannelMerger(2);
    input.connect(left); input.connect(right);
    left.connect(join, 0, 0); right.connect(join, 0, 1); join.connect(to);
    return { input, set(level, audible = true) { const [l, r] = sides(level); left.gain.value = audible ? l : 0; right.gain.value = audible ? r : 0; } };
  }
  // everything of the rows goes through a limiter, so many rows together don't distort
  function limiter() {
    const out = ctx.createDynamicsCompressor();
    Object.entries({ threshold: -2, knee: 0, ratio: 20, attack: .003, release: .1 }).forEach(([k, v]) => { out[k].value = v; });
    out.connect(ctx.destination);
    return out;
  }
  let single = null; // the row played on its own: { id, strip }
  function playRow(id, buffer, when, offset) {
    single = { id, strip: strip(ctx.destination) };
    single.strip.set(app.levels?.(id));
    return play(buffer, when, offset, single.strip.input);
  }
  const frameAfter = s => Math.ceil((ctx.currentTime + s) * ctx.sampleRate) / ctx.sampleRate;

  // reads the rows that are heard now, for the singer to hear while recording. The row recorded into is left out
  async function accompaniment(except) {
    const wanted = app.tracks().filter(t => t.audible && t.id !== except), loaded = [], layered = [];
    let next = 0, done = 0;
    await Promise.all([1, 2, 3, 4].map(async () => {
      while (next < wanted.length && state === 'busy') {
        const t = wanted[next++];
        try { loaded.push([t.id, kept(await clipFor(t), t.regions)]); } catch (e) {}
        status.textContent = `Ének betöltése: ${++done} / ${wanted.length}…`;
      }
    }));
    const extras = (app.extras?.() || []).filter(x => !x.mute);
    for (const x of extras) { try { layered.push([x, await layerOf(x)]); } catch (e) {} }
    const lost = wanted.length - loaded.length + extras.length - layered.length;
    if (lost && state === 'busy') app.toast(`${lost} sáv nem töltődött be, nélkülük megy a felvétel`);
    return { rows: loaded, layers: layered };
  }
  // plays the beat from `position` and captures from there, with the rows to be heard along with it
  function roll(buffer, position, along = { rows: [], layers: [] }) {
    from = position; until = Infinity; live = null;
    t0 = frameAfter(START); // in a session the producer's computer catches up with it
    capture = [];
    const beatOut = beatStrip(ctx.destination);
    beatOut.set(app.beatLevels?.(), true); // muting the beat does not apply to a recording
    play(buffer, t0, from, beatOut.input).onended = () => pause();
    if (along.rows.length || along.layers.length) {
      heard = limiter();
      for (const [x, audio] of along.layers) {
        const side = beatStrip(heard), go = startAt(from, t0, 0, audio.duration);
        side.set(x, true);
        if (go) play(audio, go.when, go.offset, side.input);
      }
      for (const [id, clip] of along.rows) {
        const row = strip(heard), go = startAt(from, t0, clip.at, clip.buffer.duration);
        row.set(app.levels?.(id), true);
        if (go) play(clip.buffer, go.when, go.offset, row.input);
      }
    }
    set('rec', '● Felvétel');
  }
  // the song position coming out of the headphones now
  const hearing = () => Math.max(from, from + ctx.currentTime - (ctx.outputLatency || 0) - t0);

  // the row's recording to carry on with. In a session the shared file counts: it may have been recorded elsewhere
  const arriving = new Map(); // downloads on their way, so that one is not fetched twice
  const upToDate = (local, entry) => local && (!local.sent || local.v >= entry.v);
  async function current(id) {
    const local = await mine(id);
    const shared = await app.shared?.().catch(() => null);
    if (!shared) return local;
    if (!shared.rows.some(r => r.id === id)) throw Error('Ezt a sávot törölték');
    const entry = shared.takes.find(t => t.id === id);
    if (!entry || upToDate(local, entry)) return local;
    const key = id + ':' + entry.v;
    if (!arriving.has(key)) arriving.set(key, download(id, entry).finally(() => arriving.delete(key)));
    return arriving.get(key);
  }
  async function download(id, entry) {
    const file = await (await audio()).decodeAudioData(await app.fetchShared(id));
    // the shared file has no delay in it. Older ones start where the beat starts
    const ms = delay(delayIn.value), late = Math.round(ms / 1000 * RATE);
    const part = file.getChannelData(0).subarray(entry.trimmed ? 0 : Math.round(entry.from * RATE));
    const raw = new Float32Array(late + part.length);
    raw.set(part, late);
    const found = { id, song, from: entry.from, rate: RATE, delay: ms, clipped: false, raw, session: session(), sent: true, v: entry.v };
    // sung into meanwhile: that is the newer one
    const now = await mine(id);
    if (upToDate(now, entry)) return now;
    await keep(found);
    return found;
  }

  // only once the page may use audio, and not while something else is going on
  const fetchAhead = id => { if (id && ctx?.state === 'running' && state === 'idle' && session()) current(id).catch(() => {}); };

  // records into a row from wherever the song is
  async function record(at, row) {
    if (!phones.checked) { app.needSetup?.(); throw Error('Előbb vedd fel a vezetékes fejhallgatót, és pipáld ki a négyzetet'); }
    const id = row ?? app.row?.();
    if (!id) throw Error(session() ? 'A producernek előbb hozzá kell adnia egy sávot' : 'Előbb adj hozzá egy sávot');
    app.pause();
    const start = Math.max(0, at ?? app.position());
    app.seek(start); // the lyrics show that place while getting ready
    set('busy', 'Előkészítés…');
    await delaying;
    if (!session()) await app.bake?.(id); // in a session the producer's computer has done it
    if (!stream) await micOn();
    const buffer = await loadBeat();
    const found = await current(id);
    const along = await accompaniment(id);
    if (state !== 'busy') return; // cancelled while getting ready
    if (start >= buffer.duration - 1) throw Error('Lépj vissza a dal végéről, aztán indítsd a felvételt');
    tk = found || { id, song, from: start, rate: RATE, delay: delay(stored('karaoke-delay') ?? delayIn.value), clipped: false, raw: null, session: session() };
    delayIn.value = tk.delay;
    clipped = false;
    roll(buffer, start, along);
  }

  // writes what was just captured into the recording. false if the microphone delivered nothing
  function commit() {
    flush();
    const late = Math.round(tk.delay / 1000 * RATE);
    const heard = assemble(capture, Math.round(t0 * RATE));
    capture = null;
    if (heard.length < RATE / 4) return false;
    if (tk.raw && from < tk.from) tk.raw = pushBack(tk.raw, Math.round((tk.from - from) * RATE), late);
    if (!tk.raw || from < tk.from) tk.from = from;
    tk.raw = splice(tk.raw, heard, Math.round((from - tk.from) * RATE), late, Math.round((until - from) * RATE));
    return true;
  }

  function pause() {
    if (state !== 'rec') return;
    silence();
    if (ctx.currentTime <= t0) { capture = null; tk = null; stopped = from; app.seek(from); return set('idle', 'Megszakítva'); }
    until = from + ctx.currentTime - t0;
    stopped = hearing(); // the playhead stays where it was
    app.seek(stopped);
    set('pausing', 'Mentés…');
    // the last words are still on their way in, because of the delay
    timer = setTimeout(() => {
      if (commit()) return save();
      tk = null; set('idle', 'Nem került semmi a felvételre. Ellenőrizd a mikrofont.');
    }, TAIL * 1000);
  }

  // pauses recording, or ends playback or a measurement
  function stop() {
    if (state === 'rec') return pause();
    if (state === 'busy') { silence(); return set('idle'); }
    if (state === 'play') { const at = hearing(); app.seek(at); silence(); set('idle'); return rowChanged(); }
    if (state === 'cal') { silence(); capture = null; set('idle', 'A mérés megszakítva'); return app.measured?.('A mérés megszakítva'); }
  }

  async function save() {
    const take = tk;
    take.clipped = clipped || take.clipped;
    // what has been sung and not yet sent: it stays audible even where something had been deleted
    const sung = [from, until];
    take.fresh = [...(take.fresh || []), sung];
    await changedHere(take);
    tk = null;
    set('idle', clipped ? 'Elmentve, de túl hangos volt a bemenet. Vedd lejjebb a mikrofont.' : session() ? 'Elmentve.' : 'Elmentve. A felvétel onnan folytatódik, ahol a dal tart.');
    announce(take, sung);
  }

  // plays a row recorded on this computer, with the beat
  async function listen(id) {
    set('busy', 'Betöltés…');
    const take = await mine(id);
    if (!take) throw Error('Ezen a sávon még nincs felvétel');
    const buffer = await loadBeat();
    if (state !== 'busy') return;
    app.pause();
    const row = arranged(voiced(take), take.rate, take.from, app.regions?.(id));
    from = row.at; t0 = frameAfter(.15);
    const n = playRow(id, bufferOf(row.samples, take.rate), t0, 0);
    playBeat(buffer, t0, from);
    n.onended = () => stop();
    set('play', 'A sáv lejátszása');
  }

  // a row from the shared session. link: ties it to the other computer's playback, as with the vocals
  let asked = 0, tied = null;
  async function listenShared(entry, link) {
    if (state === 'play' || state === 'busy') stop();
    if (state !== 'idle') return app.toast('Előbb állítsd meg');
    const mineNow = ++asked, dropped = () => state !== 'busy' || mineNow !== asked;
    set('busy', 'Betöltés…');
    tied = link;
    const buffer = await loadBeat();
    const row = kept(await clipFor(entry), entry.regions), voice = row.buffer;
    if (dropped()) return;
    app.pause();
    const wait = link ? await link.start() : START;
    if (dropped()) return;
    from = (entry.regions?.[0]?.[0] ?? entry.from) + Math.max(0, .1 - wait); t0 = frameAfter(Math.max(.1, wait));
    const inFile = from - row.at;
    if (inFile >= voice.duration) return stop();
    playRow(entry.id, voice, t0, inFile).onended = () => stop();
    playBeat(buffer, t0, from);
    set('play', 'A sáv lejátszása');
  }

  /* ---------- the song with the vocals ---------- */
  const bufferOf = (samples, rate) => {
    const buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples, 0);
    return buffer;
  };
  // a row's audio with its pieces in place. Remembered until the pieces change
  const placed = new WeakMap();
  const kept = (clip, regions) => {
    if (!regions) return clip;
    const key = JSON.stringify(regions);
    let found = placed.get(clip);
    if (found?.key !== key) {
      const row = arranged(clip.buffer.getChannelData(0), clip.buffer.sampleRate, clip.at, regions);
      placed.set(clip, found = { key, buffer: bufferOf(row.samples, clip.buffer.sampleRate), at: row.at });
    }
    return found;
  };

  /* ---------- ready in advance, so that pressing play needn't wait ---------- */
  let ahead = false, due = 0, reading = false;
  function preload() { ahead = true; clearTimeout(due); due = setTimeout(readAhead, 300); }
  async function readAhead() {
    if (reading) return preload();
    reading = true;
    try {
      await loadBeat();
      // one at a time, and not while anything else is going on
      for (const t of app.tracks()) if (t.audible && state === 'idle') kept(await clipFor(t), t.regions);
    } catch (e) {} // whatever is missing is read when it is played
    reading = false;
  }
  // a row's audio, and the song position where it begins
  async function readClip(track) {
    if (session()) {
      const buffer = await ctx.decodeAudioData(await app.fetchShared(track.id));
      return { buffer, at: track.trimmed ? track.from : 0 };
    }
    const t = await mine(track.id), samples = t && voiced(t);
    if (!samples?.length) throw Error('Ezt a sávot nem sikerült beolvasni');
    return { buffer: bufferOf(samples, t.rate), at: t.from };
  }
  // kept until the row is recorded again, so playing a second time starts at once
  function clipFor(track) {
    let c = clips.get(track.id);
    if (!c || c.v !== track.v) {
      c = { v: track.v, ready: readClip(track) };
      clips.set(track.id, c);
      c.ready.catch(() => { if (clips.get(track.id) === c) clips.delete(track.id); });
    }
    return c.ready;
  }
  // starts a row's audio in step with the song, even when the song is already running
  function join(id, whole, audible) {
    const clip = kept(whole, app.tracks().find(t => t.id === id)?.regions);
    const row = strip(mix.out);
    row.set(app.levels?.(id), audible);
    const when = Math.max(t0, ctx.currentTime + .05), offset = from + when - t0 - clip.at;
    if (offset < clip.buffer.duration) play(clip.buffer, offset < 0 ? when - offset : when, Math.max(0, offset), row.input);
    mix.rows.set(id, row);
  }

  // link: ties this playback to the other computer's. start() gives the seconds until both begin, ended() stops the other
  // opts.rows: false plays the beat and its backing tracks without the rows
  async function playMix(link, { rows = true } = {}) {
    set('busy', 'Betöltés…');
    const m = mix = { out: null, rows: new Map(), rowsOn: rows, layers: new Map(), link: link || app.together?.({ rows }) };
    const buffer = await loadBeat();
    const tracks = app.tracks(), wanted = rows ? tracks.filter(t => t.audible) : [], loaded = new Map(), heardLayers = new Map();
    for (const id of clips.keys()) if (!tracks.some(t => t.id === id)) clips.delete(id);
    let next = 0, done = 0;
    // a few at a time
    await Promise.all([1, 2, 3, 4].map(async () => {
      while (next < wanted.length && mix === m) {
        const t = wanted[next++];
        try { const clip = await clipFor(t); kept(clip, t.regions); loaded.set(t.id, clip); } catch (e) {}
        if (mix === m) status.textContent = `Ének betöltése: ${++done} / ${wanted.length}…`;
      }
    }));
    for (const x of (app.extras?.() || []).filter(x => !x.mute)) { try { heardLayers.set(x.id, await layerOf(x)); } catch (e) {} }
    if (mix !== m) return; // cancelled while loading
    app.pause();
    const position = app.position();
    const begin = position < buffer.duration - .1 ? position : 0;
    let wait = .15;
    if (m.link) {
      status.textContent = 'Várakozás a másik számítógépre…';
      wait = await m.link.start();
      if (mix !== m) return;
    }
    // a start that has already passed is caught up with
    from = begin + Math.max(0, .1 - wait);
    t0 = frameAfter(Math.max(.1, wait));
    m.out = limiter();
    playBeat(buffer, t0, from, m.out).onended = () => stop();
    for (const [id, clip] of loaded) join(id, clip, true);
    for (const [id, audio] of heardLayers) joinLayer(id, audio);
    const missing = wanted.length - loaded.size;
    set('play', missing ? `Lejátszás. ${wanted.length} sávból ${missing} nem töltődött be.` : rows ? 'Lejátszás énekkel' : 'Lejátszás');
    mixChanged(); // something may have been muted while it was loading
  }

  // starts a backing track in step with the song, even when it is already running
  function joinLayer(id, audio) {
    const x = app.extras?.().find(e => e.id === id), strip = beatStrip(mix.out);
    strip.set(x, !x?.mute);
    const when = Math.max(t0, ctx.currentTime + .05), offset = from + when - t0;
    if (offset < audio.duration) play(audio, when, offset, strip.input);
    mix.layers.set(id, strip);
  }

  // follows mute, solo, volume, pan and new recordings while the song plays
  function mixChanged() {
    if (single) single.strip.set(app.levels?.(single.id));
    if (backing) backing.set(app.beatLevels?.(), !app.beatMuted?.());
    const m = mix;
    if (!m && ahead) preload();
    if (!m?.out) return;
    const tracks = app.tracks();
    for (const [id, row] of m.rows) if (row) row.set(app.levels?.(id), tracks.some(t => t.id === id && t.audible));
    const extras = app.extras?.() || [];
    for (const [id, strip] of m.layers) { const x = extras.find(e => e.id === id); if (strip) strip.set(x, !!x && !x.mute); }
    for (const x of extras) {
      if (x.mute || m.layers.has(x.id)) continue;
      m.layers.set(x.id, null); // on its way
      layerOf(x).then(audio => { if (mix === m) { joinLayer(x.id, audio); mixChanged(); } }).catch(() => { if (mix === m) m.layers.delete(x.id); });
    }
    for (const t of tracks) {
      if (!m.rowsOn || !t.audible || m.rows.has(t.id)) continue;
      m.rows.set(t.id, null); // on its way
      clipFor(t).then(clip => { if (mix === m) { join(t.id, clip, true); mixChanged(); } }).catch(() => { if (mix === m) app.toast('Egy sávot nem sikerült betölteni'); });
    }
  }

  // count: seconds to get the headphone to the microphone, when the producer asked for the measurement
  let measurement = 0;
  async function calibrate(count = 0) {
    const run = ++measurement, cancelled = () => state !== 'cal' || run !== measurement;
    set('cal', 'Előkészítés…');
    if (!stream) await micOn();
    for (let s = count; s > 0 && !cancelled(); s--) {
      status.textContent = `Késleltetés mérése: tartsd az egyik fülhallgatót a mikrofonhoz… ${s}`;
      await new Promise(ok => setTimeout(ok, 1000));
    }
    if (cancelled()) return;
    app.pause();
    t0 = frameAfter(.5); capture = [];
    for (let k = 0; k < CLICKS; k++) click(t0 + k * EVERY, 1);
    status.textContent = 'Mérés folyik, maradj csendben…';
    const finish = msg => { set('idle', msg); app.measured?.(msg); };
    timer = setTimeout(() => {
      const ms = measureDelay(assemble(capture, Math.round((t0 - QUIET) * ctx.sampleRate)), ctx.sampleRate);
      capture = null; silence();
      if (ms === null) return finish('A kattanások nem hallatszottak tisztán. Tartsd közelebb a fülhallgatót a mikrofonhoz, és próbáld újra.');
      setDelay(ms).then(() => finish(`Mért érték: ${ms} ms. Az ének már ezzel szól.`), e => finish(e.message));
    }, (.5 + CLICKS * EVERY + .5) * 1000);
  }

  // called by the app when another beat is loaded
  function open() {
    stop();
    song = songKey(app.file());
    if (stream) warm();
    rowChanged();
  }

  const keys = () => tx('takes', 'readonly', s => s.getAllKeys());
  // changes fields of a stored record in one step
  const mark = (name, id, fields) => tx(name, 'readwrite', s => { const r = s.get(id); r.onsuccess = () => { if (r.result) s.put({ ...r.result, ...fields }); }; return r; });
  // the rows recorded in this browser outside a session. older: recordings made before there were rows have no preview yet
  async function infos(older) {
    if (older) {
      for (const id of await keys()) {
        const t = await mine(id);
        if (t && !t.session && !(await tx('info', 'readonly', s => s.get(id)))) await keep(t);
      }
    }
    return (await tx('info', 'readonly', s => s.getAll())).filter(i => i.song === song && !i.session);
  }
  async function forget(id) {
    held.delete(id);
    if (recent?.id === id) recent = null;
    await tx('takes', 'readwrite', s => s.delete(id));
    await tx('info', 'readwrite', s => s.delete(id));
  }
  // a row as a file that starts where the beat starts
  async function rowData(track) {
    if (session()) {
      const data = await app.fetchShared(track.id), at = track.trimmed ? track.from : 0;
      if (!track.regions) return track.trimmed ? padWav(data, at) : data;
      const file = await (await audio()).decodeAudioData(data);
      const row = arranged(file.getChannelData(0), file.sampleRate, at, track.regions);
      return padWav(encodeWav(row.samples, file.sampleRate), row.at);
    }
    const t = await mine(track.id);
    if (!t) throw Error('Ezt a sávot nem sikerült beolvasni');
    return encodeWav(arranged(alignTake(t.raw, t.rate, t.from, t.delay), t.rate, 0, track.regions).samples, t.rate);
  }
  // before recording over moved pieces, a row's audio is rewritten with them in place
  async function rearrange(data, take, regions) {
    const file = await (await audio()).decodeAudioData(data), rate = file.sampleRate;
    const row = flattened(file.getChannelData(0), rate, take.trimmed ? take.from : 0, regions);
    return { data: encodeWav(row.samples, rate), from: row.from, length: row.samples.length / rate, peaks: envelope(row.samples, rate, row.from) };
  }
  async function rearrangeLocal(id, regions) {
    const t = await mine(id);
    if (!t) throw Error('Ezt a sávot nem sikerült beolvasni');
    const row = flattened(voiced(t), t.rate, t.from, regions), late = Math.round(t.delay / 1000 * t.rate);
    t.raw = new Float32Array(late + row.samples.length);
    t.raw.set(row.samples, late);
    t.from = row.from;
    await changedHere(t);
    return envelope(row.samples, t.rate, row.from);
  }
  // the same for rows of a session. own: {data, take} or null. parts: [{data, take, clip, dest}]
  async function transplant(own, parts) {
    await audio();
    const read = new Map();
    const open = async ({ data, take }) => {
      if (!read.has(take.id)) read.set(take.id, ctx.decodeAudioData(data));
      return { samples: (await read.get(take.id)).getChannelData(0), at: take.trimmed ? take.from : 0 };
    };
    const base = own && await open(own), cut = [];
    for (const part of parts) cut.push({ ...await open(part), clip: part.clip, dest: part.dest });
    const row = transplanted(base, cut, ctx.sampleRate);
    return { data: encodeWav(row.samples, ctx.sampleRate), from: row.from, length: row.samples.length / ctx.sampleRate, clips: row.clips, peaks: envelope(row.samples, ctx.sampleRate, row.from) };
  }
  // and for rows kept in this browser. has: the row already has a recording. parts: [{source, clip, dest}]
  async function transplantLocal(id, has, parts) {
    const read = async row => {
      const t = await mine(row);
      if (!t) throw Error('Ezt a sávot nem sikerült beolvasni');
      return t;
    };
    const t = has ? await read(id) : { id, song, from: 0, rate: RATE, delay: 0, clipped: false, raw: null, session: undefined };
    const cut = [];
    for (const part of parts) {
      const source = await read(part.source);
      cut.push({ samples: voiced(source), at: source.from, clip: part.clip, dest: part.dest });
    }
    const row = transplanted(has ? { samples: voiced(t), at: t.from } : null, cut, t.rate), late = Math.round(t.delay / 1000 * t.rate);
    const raw = new Float32Array(late + row.samples.length);
    raw.set(row.samples, late);
    await changedHere({ ...t, raw, from: row.from });
    return { clips: row.clips, peaks: envelope(row.samples, t.rate, row.from) };
  }
  // these rows as one file, as long as the song. Only one row's audio is held at a time
  async function vocalsData(tracks, progress) {
    const song = await loadBeat(); // for the length only: the beat is not part of the file
    // with every row in the middle the file is mono
    const wide = tracks.some(t => t.pan);
    const left = mixer(song.length, song.sampleRate), right = wide ? mixer(song.length, song.sampleRate) : null;
    for (const [i, track] of tracks.entries()) {
      progress(i);
      const clip = await readClip(track);
      const row = arranged(clip.buffer.getChannelData(0), clip.buffer.sampleRate, clip.at, track.regions);
      const [l, r] = sides(track);
      left.add(row.samples, row.at, l);
      right?.add(row.samples, row.at, r);
    }
    if (!right) return encodeWav(left.finish(), song.sampleRate);
    const loudest = Math.max(left.peak(), right.peak()); // both turned down alike, so the balance stays
    return encodeWav(left.finish(loudest), song.sampleRate, right.finish(loudest));
  }
  // frees the room taken by copies that are only copies
  async function tidy() {
    for (const i of stale(await tx('info', 'readonly', s => s.getAll()), Date.now())) await forget(i.id);
  }
  // the preview of a file that came without one
  async function peaksOf(data) {
    const file = await (await audio()).decodeAudioData(data);
    return envelope(file.getChannelData(0), file.sampleRate, 0);
  }

  const explain = e => e.name === 'NotAllowedError' ? 'A mikrofon-hozzáférés le van tiltva. Engedélyezd a címsorban, és próbáld újra.'
    : e.name === 'NotFoundError' ? 'Nem található mikrofon. Csatlakoztass egyet, és próbáld újra.' : e.message;
  const fail = e => { silence(); capture = null; tk = null; set('idle', explain(e)); };
  const run = f => Promise.resolve().then(f).catch(fail);

  el.addEventListener('click', e => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    if (e.detail) b.blur(); // so Space keeps controlling the song
    const a = b.dataset.a;
    if (a === 'rec') {
      if (app.remoteRecord?.()) return;
      if (mix) stop(); // recording starts from where the vocals had got to
      return state === 'idle' ? run(() => record()) : stop();
    }
    if (state !== 'idle') return app.toast('Előbb állítsd meg');
    if (a === 'mic') run(async () => { await micOn(); set('idle', 'A mikrofon be van kapcsolva'); });
    else if (a === 'cal' && !app.remoteCalibrate?.()) run(() => calibrate());
  });
  el.addEventListener('change', e => {
    if (![micSel, delayIn, phones].includes(e.target)) return;
    if (e.target === micSel) run(async () => { await micOn(micSel.value); set('idle'); });
    else if (e.target === delayIn) {
      delayIn.value = delay(delayIn.value);
      delayIn.blur(); // so that it can be put back if the singer can't be reached
      if (!app.remoteDelay?.(+delayIn.value)) setDelay(delayIn.value).catch(err => app.toast(err.message));
    }
    else if (e.target === phones) app.changed?.();
    e.target.blur();
  });
  addEventListener('beforeunload', e => { if (state === 'rec' || state === 'pausing') e.preventDefault(); });

  (function level() {
    meter.style.width = Math.min(100, Math.sqrt(peak) * 100) + '%';
    meter.classList.toggle('hot', peak > .99);
    peak *= .85;
    requestAnimationFrame(level);
  })();

  return {
    open, stop, rowChanged, mixChanged, infos, forget, tidy, rearrange, rearrangeLocal, transplant, transplantLocal, rowData, vocalsData, peaksOf, load: get,
    // plays the song with the vocals, or pauses it
    mix: (link, opts) => { if (mix) return stop(); if (state === 'play') stop(); if (state !== 'idle') return app.toast('Előbb állítsd meg'); run(() => playMix(link, opts)); },
    mixing: () => !!mix,
    listen: id => { if (state === 'play') stop(); if (state !== 'idle') return app.toast('Előbb állítsd meg'); run(() => listen(id)); },
    listenShared: (...a) => listenShared(...a).catch(fail),
    preload, warm, beatOutput, layerWave,
    // the singer's computer fetches the selected row's recording before it is asked to record into it
    prepare: id => fetchAhead(id),
    song: () => song,
    // the row being recorded into
    row: () => tk?.id,
    busy: () => state !== 'idle',
    pause,
    phase: () => phaseOf(state),
    recording: () => state === 'rec' || state === 'pausing',
    ready: () => !!stream && phones.checked,
    // for talking in a session: the microphone that records, and when nothing should sound in the singer's headphones
    openMic: async () => { if (!stream) await micOn(); },
    micTrack: () => stream?.getAudioTracks()[0],
    quiet: () => state === 'rec' || state === 'pausing' || state === 'cal',
    explain: e => explain(e),
    unlock: () => { audio().catch(() => {}); },
    // returns the reason when recording couldn't start
    record: async (at, row) => {
      if (state === 'play') stop();
      if (state !== 'idle') return 'Még dolgozik, próbáld újra egy pillanat múlva';
      try { await record(at, row); return null; } catch (e) { fail(e); return status.textContent; }
    },
    // busy with something other than playing: recording, getting ready for it, or measuring
    holding: () => state !== 'idle' && state !== 'play',
    delay: () => delay(delayIn.value),
    // on the producer's computer: the singer's delay, '' while unknown, and what the singer's computer reports
    showDelay: ms => { if (document.activeElement !== delayIn) delayIn.value = ms; },
    say: text => { if (state === 'idle') status.textContent = text; },
    // asked for by the producer. Both return the reason when it couldn't be done
    applyDelay: async ms => {
      if (state === 'play') stop();
      if (state !== 'idle') return 'Még dolgozik, próbáld újra egy pillanat múlva';
      try { await setDelay(ms); return null; } catch (e) { return explain(e); }
    },
    measure: async () => {
      if (state === 'play') stop();
      if (state !== 'idle') return 'Még dolgozik, próbáld újra egy pillanat múlva';
      try { await calibrate(5); return null; } catch (e) { fail(e); return status.textContent; }
    },
    // the singer is recording, as seen from the producer's computer
    remote: phase => { if (state === 'idle') buttons(phase); },
    // the file to upload: the audio from where it starts in the song, and its preview
    wav: t => {
      const samples = voiced(t);
      return { data: encodeWav(samples, t.rate), from: t.from, length: samples.length / t.rate, peaks: envelope(samples, t.rate, t.from), sung: t.fresh || [] };
    },
    // rows whose upload didn't get through. The small records rule out most without reading any audio
    pending: async id => {
      const small = new Map((await tx('info', 'readonly', s => s.getAll())).map(i => [i.id, i]));
      const found = [];
      for (const k of await keys()) {
        const i = small.get(k);
        if (i && (i.session !== id || i.sent)) continue;
        const t = await get(k);
        if (t && t.session === id && !t.sent) found.push(k);
        else if (t && i) await mark('info', k, { sent: true });
      }
      return found;
    },
    // marks the stored copy without bringing back one that was deleted meanwhile
    sent: (id, v) => {
      const t = held.get(id);
      if (t) Object.assign(t, { sent: true, v, fresh: [] });
      if (recent?.id === id) Object.assign(recent, { sent: true, v, fresh: [] });
      return Promise.all([mark('takes', id, { sent: true, v, fresh: [] }), mark('info', id, { sent: true, v })]).catch(() => {});
    },
    // the song position the singer is hearing while recording or playing a take, otherwise null
    time: () => state === 'rec' || state === 'play' ? hearing() : null,
  };
}

if (typeof module !== 'undefined') module.exports = { sides, assemble, splice, pushBack, padWav, arranged, flattened, transplanted, envelope, alignTake, encodeWav, measureDelay, stale, startAt, waveOf };
else window.recorder = recorder;
}
