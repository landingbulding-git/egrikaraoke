// Records the singer over the beat. Beat, count-in and microphone share one AudioContext clock,
// so a take lines up with the beat once the computer's own audio delay is taken off.
{
const COUNTIN = 3, TAIL = .6, MAXDELAY = 600;
const CLICKS = 6, EVERY = .7, QUIET = .3; // delay measurement
const BINS = 50; // points per second in the drawn voice waveform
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

// 24-bit mono WAV
function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 3), v = new DataView(buf);
  const str = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 3, true); str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 3, true); v.setUint16(32, 3, true); v.setUint16(34, 24, true);
  str(36, 'data'); v.setUint32(40, samples.length * 3, true);
  for (let i = 0, at = 44; i < samples.length; i++, at += 3) {
    const x = Math.round(Math.max(-1, Math.min(1, samples[i])) * 8388607);
    v.setUint8(at, x & 255); v.setUint8(at + 1, x >> 8 & 255); v.setUint8(at + 2, x >> 16 & 255);
  }
  return buf;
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

// Takes are kept in this browser, so a reload doesn't lose a recording.
const db = () => new Promise((ok, no) => {
  const r = indexedDB.open('egrikaraoke', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('takes', { keyPath: 'id' });
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const tx = async (mode, run) => {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction('takes', mode), r = run(t.objectStore('takes'));
    t.oncomplete = () => { d.close(); ok(r.result); }; t.onerror = t.onabort = () => { d.close(); no(t.error); };
  });
};

const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
  process([input]) { if (input[0]) this.port.postMessage({ frame: currentFrame, data: input[0].slice() }); return true; }
});`;

// app: { file(), position(), pause(), seek(t), toast(msg), download(name,data,type), clock(t) }
// the voice waveform: vocal(firstBin,values,live), vocalClear(live)
// and for shared sessions: remoteRecord(), recState(phase,position,secondsUntilStart), changed(), session(), take(take), dropped(id),
// shared() the session's vocal files or null, fetchShared(id)
function recorder(el, app) {
  el.innerHTML = `<div class="n-head">Recording</div><div class="r-body">
    <button data-a="mic">Turn on microphone</button>
    <select class="r-mic" aria-label="Microphone" hidden></select>
    <div class="r-meter" aria-hidden="true"><i></i></div>
    <label class="r-check"><input type="checkbox" class="r-phones"> I'm wearing wired headphones</label>
    <button data-a="rec" class="r-rec">● Record</button>
    <p class="r-status" role="status"></p>
    <label>Delay correction <span><input type="number" class="r-delay" min="0" max="${MAXDELAY}" step="1"> ms</span></label>
    <button data-a="cal">Measure delay</button>
    <small>To measure: hold one headphone against the microphone, then press the button.</small>
  </div><ul class="r-takes"></ul>`;
  const q = s => el.querySelector(s);
  const micSel = q('.r-mic'), meter = q('.r-meter i'), phones = q('.r-phones'), recBtn = q('.r-rec'),
    status = q('.r-status'), delayIn = q('.r-delay'), list = q('.r-takes');
  let ctx, stream, src, tap, capture = null, beat = null, takes = [], song = '';
  let state = 'idle', t0 = 0, from = 0, nodes = [], timer = 0, peak = 0, clipped = false;
  // There is one vocal per song, and every recording writes into it. tk: the vocal being recorded into.
  // lead: beat heard before recording starts. until: where recording was paused. stopped: the song position after that
  let tk = null, lead = 0, until = Infinity, stopped = 0, live = null;
  const stored = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const store = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
  delayIn.value = stored('karaoke-delay') ?? 0;
  const delay = v => Math.min(MAXDELAY, Math.max(0, Math.round(+v || 0)));
  const session = () => app.session?.() || undefined;
  const vocal = () => takes.filter(t => t.session === session() && t.rate === RATE).at(-1);
  // the correction belongs to the whole vocal, so changing it moves what is already recorded too
  function setDelay(v) {
    delayIn.value = delay(v); store('karaoke-delay', delayIn.value);
    const t = vocal();
    if (!t || t.delay === +delayIn.value) return;
    t.delay = +delayIn.value; t.sent = false;
    keep(t).then(() => app.take?.(t));
  }
  const keep = t => tx('readwrite', s => s.put(t)).catch(() => app.toast('The browser could not store the vocal. Download it before closing the page.'));

  const phaseOf = s => s === 'rec' ? 'rec' : 'off';
  const buttons = phase => { recBtn.textContent = phase === 'rec' ? '❚❚ Pause' : '● Record'; };
  function set(s, msg = '') {
    const was = phaseOf(state), now = phaseOf(s);
    state = s; status.textContent = msg;
    if (was !== now) app.recState?.(now, now === 'rec' ? from - lead : stopped, now === 'rec' ? t0 - lead - ctx.currentTime : 0);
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
    if (live) app.vocal?.(live.first, Array.from(live.v, x => x || 0), true);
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
    track.onended = () => { app.toast('The microphone was disconnected'); pause(); micOff(); };
    src = ctx.createMediaStreamSource(stream);
    tap = new AudioWorkletNode(ctx, 'tap', { channelCount: 1, channelCountMode: 'explicit' });
    tap.port.onmessage = ({ data }) => {
      for (const x of data.data) peak = Math.max(peak, Math.abs(x));
      if (capture) { capture.push(data); if (state === 'rec' && peak > .99) clipped = true; if (tk) sketch(data); }
    };
    src.connect(tap); tap.connect(ctx.destination); // the tap outputs silence; connecting it keeps it running
    const now = track.getSettings();
    if (stored('karaoke-delay') === null && !vocal()) delayIn.value = delay(((ctx.outputLatency || ctx.baseLatency || 0) + (now.latency || 0)) * 1000);
    const mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    micSel.replaceChildren(...mics.map((d, i) => new Option(d.label || 'Microphone ' + (i + 1), d.deviceId, false, d.deviceId === now.deviceId)));
    micSel.hidden = false; q('[data-a=mic]').hidden = true;
    if (now.deviceId) store('karaoke-mic', now.deviceId);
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
    if (!f) throw Error('Load the beat first');
    await audio();
    if (!beat || beat.file !== f) beat = { file: f, buffer: await ctx.decodeAudioData(await f.arrayBuffer()) };
    return beat.buffer;
  }
  function play(buffer, when, offset) {
    const n = ctx.createBufferSource(); n.buffer = buffer; n.connect(ctx.destination); n.start(when, offset); nodes.push(n);
    return n;
  }
  function click(when, level = .5) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 1500; g.gain.setValueAtTime(level, when); g.gain.exponentialRampToValueAtTime(.001, when + .06);
    o.connect(g); g.connect(ctx.destination); o.start(when); o.stop(when + .07); nodes.push(o);
  }
  const silence = () => { nodes.forEach(n => { n.onended = null; try { n.stop(); } catch (e) {} n.disconnect(); }); nodes = []; clearTimeout(timer); };
  const frameAfter = s => Math.ceil((ctx.currentTime + s) * ctx.sampleRate) / ctx.sampleRate;

  // count in, then play the beat and capture. lead: seconds of beat heard before the capture position
  function roll(buffer, position, before) {
    from = position; lead = before; until = Infinity; live = null;
    t0 = frameAfter(COUNTIN + .1);
    capture = [];
    for (let i = COUNTIN; i > 0; i--) click(t0 - i, .25);
    play(buffer, t0 - lead, from - lead).onended = () => pause();
    set('rec');
  }

  // the vocal to carry on with. In a session the shared file counts: it may have been deleted, or recorded elsewhere
  async function current() {
    let mine = vocal();
    const shared = await app.shared?.().catch(() => null);
    if (!shared) return mine;
    if (mine?.sent && !shared.some(t => t.id === mine.id)) { await forget(mine); mine = undefined; }
    if (mine || !shared.length) return mine;
    const entry = shared.at(-1), file = await ctx.decodeAudioData(await app.fetchShared(entry.id));
    // the shared file starts where the beat starts and has no delay in it
    const ms = delay(delayIn.value), late = Math.round(ms / 1000 * RATE);
    const part = file.getChannelData(0).subarray(Math.round(entry.from * RATE));
    const raw = new Float32Array(late + part.length);
    raw.set(part, late);
    mine = { id: entry.id, song, from: entry.from, rate: RATE, delay: ms, clipped: false, raw, session: session(), sent: true };
    takes.push(mine); draw();
    await keep(mine);
    return mine;
  }

  // records into the vocal from wherever the song is
  async function record(at) {
    if (!phones.checked) throw Error('Put on wired headphones and tick the box first');
    set('busy', 'Getting ready…');
    if (!stream) await micOn();
    const buffer = await loadBeat();
    const found = await current();
    if (state !== 'busy') return; // cancelled while getting ready
    const wanted = Math.max(0, at ?? app.position()), end = buffer.duration - 1;
    if (found && wanted >= end) throw Error('Move back from the end of the song, then record');
    const start = wanted < end ? wanted : 0;
    tk = found || { id: Date.now(), song, from: start, rate: RATE, delay: delay(delayIn.value), clipped: false, raw: null, session: session() };
    clipped = false;
    app.pause();
    // the beat starts during the count-in, so the singer comes in with it
    roll(buffer, start, Math.min(COUNTIN, start));
  }

  // writes what was just captured into the vocal. false if the microphone delivered nothing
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
    if (ctx.currentTime <= t0) { capture = null; tk = null; stopped = from; app.seek(from); return set('idle', 'Cancelled'); }
    until = stopped = from + ctx.currentTime - t0;
    app.seek(stopped);
    set('pausing', 'Saving…');
    // the last words are still on their way in, because of the delay
    timer = setTimeout(() => {
      if (commit()) return save();
      tk = null; set('idle', 'Nothing was recorded. Check the microphone.');
    }, TAIL * 1000);
  }

  // pauses recording, or ends playback or a measurement
  function stop() {
    if (state === 'rec') return pause();
    if (state === 'busy') { silence(); return set('idle'); }
    if (state === 'play') { silence(); app.seek(from + Math.max(0, ctx.currentTime - t0)); return set('idle'); }
    if (state === 'cal') { silence(); capture = null; return set('idle', 'Measurement cancelled'); }
  }

  async function save() {
    const take = tk;
    tk = null;
    take.clipped ||= clipped;
    take.sent = false;
    // another beat may have been loaded while the tail was coming in
    if (take.song === song) { if (!takes.includes(take)) takes.push(take); draw(); }
    set('idle', clipped ? 'Saved, but the input was too loud. Turn the microphone down.' : 'Saved. Record carries on from where the song is.');
    await keep(take);
    app.take?.(take);
  }

  async function forget(take) {
    takes = takes.filter(t => t !== take); draw();
    app.dropped?.(take.id);
    await tx('readwrite', s => s.delete(take.id)).catch(() => app.toast('Could not delete the stored copy'));
  }

  // draws a finished take while it is played back
  function reveal(samples, rate, start) {
    const { first, v } = envelope(samples, rate, start);
    app.vocalClear?.(false);
    app.vocal?.(first, v, false);
  }

  const revealTake = t => reveal(t.raw.subarray(Math.round(t.delay / 1000 * t.rate)), t.rate, t.from);

  // draws a shared vocal file, which starts where the beat starts. wanted(): whether it is still worth drawing
  async function sketchShared(fetchData, wanted) {
    const a = await audio();
    const file = await a.decodeAudioData(await fetchData());
    if (state === 'idle' && wanted()) reveal(file.getChannelData(0), file.sampleRate, 0);
  }

  async function listen(take) {
    set('busy', 'Loading…');
    const buffer = await loadBeat();
    if (state !== 'busy') return;
    app.pause();
    revealTake(take);
    const voice = ctx.createBuffer(1, take.raw.length, take.rate);
    voice.copyToChannel(take.raw, 0);
    from = take.from; t0 = frameAfter(.15);
    const n = play(voice, t0, take.delay / 1000);
    play(buffer, t0, from);
    n.onended = () => stop();
    set('play', 'Playing the vocal');
  }

  // a take from the shared session: its file starts where the beat starts. due(): seconds until both computers begin
  let asked = 0;
  async function listenShared(fetchData, start, due) {
    if (state === 'play' || state === 'busy') stop();
    if (state !== 'idle') return app.toast('Pause first');
    const mine = ++asked;
    set('busy', 'Loading…');
    const buffer = await loadBeat();
    const voice = await ctx.decodeAudioData(await fetchData());
    if (state !== 'busy' || mine !== asked) return;
    app.pause();
    reveal(voice.getChannelData(0).subarray(Math.round(start * voice.sampleRate)), voice.sampleRate, start);
    const wait = due();
    from = start + Math.max(0, .1 - wait); t0 = frameAfter(Math.max(.1, wait));
    if (from >= voice.duration) return set('idle');
    play(voice, t0, from).onended = () => stop();
    play(buffer, t0, from);
    set('play', 'Playing the shared vocal');
  }

  async function calibrate() {
    set('busy', 'Getting ready…');
    if (!stream) await micOn();
    if (state !== 'busy') return;
    app.pause();
    t0 = frameAfter(.5); capture = [];
    for (let k = 0; k < CLICKS; k++) click(t0 + k * EVERY, 1);
    set('cal', 'Measuring, stay quiet…');
    timer = setTimeout(() => {
      const ms = measureDelay(assemble(capture, Math.round((t0 - QUIET) * ctx.sampleRate)), ctx.sampleRate);
      capture = null; silence();
      if (ms === null) return set('idle', "Couldn't hear the clicks clearly. Hold the headphone closer to the microphone and try again.");
      setDelay(ms); set('idle', `Measured ${ms} ms. The vocal uses it.`);
    }, (.5 + CLICKS * EVERY + .5) * 1000);
  }

  function draw() {
    const main = vocal();
    list.replaceChildren(...[...takes].reverse().map(t => {
      const li = document.createElement('li');
      li.dataset.id = t.id;
      // in a session only the producer deletes
      li.innerHTML = `<b>${t === main ? 'Vocal' : 'Other recording'}</b><small>from ${app.clock(t.from)} to ${app.clock(t.from + t.raw.length / t.rate - t.delay / 1000)}${t.clipped ? ' · too loud' : ''}</small>
        <div><button data-a="play">Play</button><button data-a="wav">Download WAV</button>${session() ? '' : '<button data-a="del">Delete</button>'}</div>`;
      return li;
    }));
  }

  // called by the app when another beat is loaded
  async function open() {
    stop();
    const key = songKey(app.file());
    if (key !== song) {
      song = key; takes = []; draw();
      try {
        const all = await tx('readonly', s => s.getAll());
        if (song !== key) return;
        takes = all.filter(t => t.song === key); draw();
      } catch (e) { return app.toast('The saved vocal could not be read'); }
    }
    const t = vocal();
    if (t) { delayIn.value = t.delay; revealTake(t); }
  }

  const explain = e => e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in the address bar and try again.'
    : e.name === 'NotFoundError' ? 'No microphone found. Connect one and try again.' : e.message;
  const fail = e => { silence(); capture = null; set('idle', explain(e)); tk = null; };
  const run = f => Promise.resolve().then(f).catch(fail);

  el.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (e.detail) b.blur(); // so Space keeps controlling the song
    const a = b.dataset.a, li = b.closest('li'), take = li && takes.find(t => t.id === +li.dataset.id);
    if (a === 'rec') {
      if (app.remoteRecord?.()) return;
      return state === 'idle' ? run(() => record()) : stop();
    }
    if (a === 'play' && state === 'play') return stop();
    if (state !== 'idle') return app.toast('Pause first');
    if (a === 'mic') run(async () => { await micOn(); set('idle', 'Microphone is on'); });
    else if (a === 'cal') run(calibrate);
    else if (a === 'play') run(() => listen(take));
    else if (a === 'wav') app.download(`${take.song.replace(/\.[^.:]*:\d+$|:\d+$/, '')}.vocal.wav`,
      encodeWav(alignTake(take.raw, take.rate, take.from, take.delay), take.rate), 'audio/wav');
    else if (a === 'del' && confirm("Delete this recording? This can't be undone.")) { app.vocalClear?.(true); forget(take); }
  });
  el.addEventListener('change', e => {
    if (e.target === micSel) run(async () => { await micOn(micSel.value); set('idle'); });
    else if (e.target === delayIn) setDelay(delayIn.value);
    else if (e.target === phones) app.changed?.();
    e.target.blur();
  });
  addEventListener('beforeunload', e => { if (state === 'rec' || state === 'pausing') e.preventDefault(); });

  (function level() {
    meter.style.width = Math.min(100, Math.sqrt(peak) * 100) + '%';
    meter.classList.toggle('hot', peak > .99);
    peak *= .85;
    if (state === 'rec') {
      const left = t0 - ctx.currentTime;
      const msg = left > 0 ? `Starting in ${Math.ceil(left)}…` : '● Recording';
      if (status.textContent !== msg) status.textContent = msg;
    }
    requestAnimationFrame(level);
  })();

  return {
    open, stop, listenShared: (...a) => listenShared(...a).catch(fail),
    sketchShared: (...a) => sketchShared(...a).catch(e => app.toast(e.message)),
    busy: () => state !== 'idle',
    pause,
    phase: () => phaseOf(state),
    recording: () => state === 'rec' || state === 'pausing',
    ready: () => !!stream && phones.checked,
    unlock: () => { audio().catch(() => {}); },
    // returns the reason when recording couldn't start
    record: async at => {
      if (state === 'play') stop();
      if (state !== 'idle') return 'Still busy, try again in a moment';
      try { await record(at); return null; } catch (e) { fail(e); return status.textContent; }
    },
    // the singer is recording, as seen from the producer's computer
    remote: phase => { if (state === 'idle') buttons(phase); },
    // the file to upload or download: it starts where the beat starts
    wav: t => { const samples = alignTake(t.raw, t.rate, t.from, t.delay); return { data: encodeWav(samples, t.rate), from: t.from, length: Math.max(0, samples.length / t.rate - t.from) }; },
    pending: async id => (await tx('readonly', s => s.getAll())).filter(t => t.session === id && !t.sent),
    // marks the stored copy without bringing back one that was deleted meanwhile
    sent: id => {
      const mine = takes.find(t => t.id === id);
      if (mine) mine.sent = true;
      return tx('readwrite', s => { const r = s.get(id); r.onsuccess = () => { if (r.result) s.put({ ...r.result, sent: true }); }; return r; }).catch(() => {});
    },
    // the song position the singer is hearing while recording or playing a take, otherwise null
    time: () => state === 'rec' || state === 'play' ? from + ctx.currentTime - (ctx.outputLatency || 0) - t0 : null,
  };
}

if (typeof module !== 'undefined') module.exports = { assemble, splice, pushBack, envelope, alignTake, encodeWav, measureDelay };
else window.recorder = recorder;
}
