// Talking: the producer's and the singer's computers are joined directly (WebRTC), voice only. The session's WebSocket
// carries what they need to find each other. Recording is separate: the vocal never takes this path.
{
const RETRY = 8000;    // between the singer's requests for a connection
const PATIENCE = 12000; // how long one may take to come up, or to come back, before a new one is asked for

// app: { rec, toast(msg), send(message), producer(), other() is the other one in the session,
//        singerRecording() as seen by the producer, ice() the servers that help the two computers find each other }
function voiceCall(app) {
  const $ = id => document.getElementById(id);
  const box = $('call'), talkButton = $('talk'), hearButton = $('hearOther'), note = $('callNote');
  const sound = new Audio();
  sound.autoplay = true;
  let pc = null, n = 0, sender = null, early = [], since = 0, asked = 0, timer = 0;
  let talking = false, opening = false, hearing = true, theirs = false;
  let own = null; // the producer's microphone. The singer talks into the one that records
  let working = Promise.resolve(); // messages are handled one at a time, in the order they came

  const track = () => (!talking ? null : app.producer() ? own?.getAudioTracks()[0] : app.rec.micTrack()) || null;
  // the singer may change microphones at any time
  const follow = () => { const next = track(); if (sender && sender.track !== next) sender.replaceTrack(next).catch(() => {}); };
  const play = () => { if (sound.srcObject) sound.play()?.catch(() => {}); };

  function close() {
    pc?.close();
    pc = sender = null; sound.srcObject = null; theirs = false;
  }
  async function open(number) {
    const iceServers = await app.ice();
    close();
    n = number; since = Date.now();
    const c = pc = new RTCPeerConnection({ iceServers });
    c.onicecandidate = e => { if (c === pc && e.candidate) app.send({ type: 'callice', n: number, c: e.candidate.toJSON() }); };
    c.ontrack = e => { if (c === pc) { sound.srcObject = new MediaStream([e.track]); play(); } };
    c.onconnectionstatechange = () => {
      if (c !== pc) return;
      since = Date.now();
      if (c.connectionState === 'connected') app.send({ type: 'calltalk', on: talking });
      update();
    };
    return c;
  }
  // candidates that arrived before the description they belong to
  async function described(c, description) {
    await c.setRemoteDescription(description);
    for (const m of early.filter(m => m.n === n)) await c.addIceCandidate(m.c).catch(() => {});
    early = [];
  }

  // The singer asks, the producer offers, the singer answers
  async function handle(m) {
    if (m.type === 'callask' && app.producer()) {
      const number = Date.now(), c = await open(number);
      sender = c.addTransceiver('audio', { direction: 'sendrecv' }).sender;
      follow();
      await c.setLocalDescription();
      app.send({ type: 'calloffer', n: number, sdp: c.localDescription.sdp });
    } else if (m.type === 'calloffer' && !app.producer()) {
      const c = await open(m.n);
      await described(c, { type: 'offer', sdp: m.sdp });
      const line = c.getTransceivers()[0];
      line.direction = 'sendrecv';
      sender = line.sender;
      follow();
      await c.setLocalDescription();
      app.send({ type: 'callanswer', n: m.n, sdp: c.localDescription.sdp });
    } else if (m.type === 'callanswer' && app.producer()) {
      if (pc && m.n === n) await described(pc, { type: 'answer', sdp: m.sdp });
    } else if (m.type === 'callice') {
      if (pc?.remoteDescription && m.n === n) await pc.addIceCandidate(m.c).catch(() => {});
      else early = [...early.slice(-50), m];
    } else if (m.type === 'calltalk') theirs = !!m.on;
    update();
  }

  // the singer's computer keeps the connection up
  function watch() {
    if (app.producer() || !app.other()) return;
    const state = pc?.connectionState, now = Date.now();
    const dead = !pc || state === 'failed' || state === 'closed' || (state !== 'connected' && now - since > PATIENCE);
    if (dead && now - asked > RETRY) { asked = now; app.send({ type: 'callask' }); }
  }

  const write = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  function update() {
    if (box.hidden) return;
    const producer = app.producer(), who = producer ? 'Énekes' : 'Producer';
    // while the singer records, or measures the delay, the producer is not to be heard
    const quiet = !producer && app.rec.quiet();
    sound.muted = !hearing || quiet;
    follow();
    write(talkButton, talking ? 'Mikrofonom: be' : 'Mikrofonom: ki');
    talkButton.setAttribute('aria-pressed', talking);
    write(hearButton, `${who} hangja: ${quiet ? 'felvétel alatt ki' : hearing ? 'be' : 'ki'}`);
    hearButton.setAttribute('aria-pressed', !sound.muted);
    hearButton.disabled = quiet;
    write(note, !app.other() ? '' : pc?.connectionState !== 'connected' ? 'Hívás kapcsolása…'
      : producer && app.singerRecording() ? 'Felvétel: az énekes most nem hall' : theirs ? '' : `${who} mikrofonja ki`);
  }

  async function talk() {
    if (opening) return;
    opening = true;
    try {
      if (talking) { talking = false; own?.getTracks().forEach(t => t.stop()); own = null; }
      else {
        // the producer's voice is cleaned up as for any call. The singer's microphone stays as it records
        if (app.producer()) own = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        else await app.rec.openMic();
        talking = true;
      }
    } catch (e) { app.toast(app.rec.explain(e)); }
    opening = false;
    follow(); app.send({ type: 'calltalk', on: talking }); play(); update();
  }
  talkButton.addEventListener('click', talk);
  hearButton.addEventListener('click', () => { hearing = !hearing; play(); update(); });

  return {
    start() { box.hidden = false; clearInterval(timer); timer = setInterval(() => { watch(); update(); }, 200); update(); },
    stop() { clearInterval(timer); close(); talking = false; own?.getTracks().forEach(t => t.stop()); own = null; box.hidden = true; },
    // someone came or went
    peers() { if (!app.other()) { close(); asked = 0; } else watch(); update(); },
    receive(m) { working = working.then(() => handle(m)).catch(e => console.warn('call:', e)); return working; },
    update,
  };
}

window.voiceCall = voiceCall;
}
