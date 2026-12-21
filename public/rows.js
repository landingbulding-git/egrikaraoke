// Vocal rows: the list beside the waveform, the card of the selected row, and a small preview of every row.
// Where rows are kept depends on the "store": this browser, or the shared session (see session.js).
{
const ROW_HEIGHT = 38, LOWEST = 28, HIGHEST = 160; // a row's height, which Ctrl + wheel changes
const MAXBINS = 200000;

// what a row can be coloured; a row's "color" is its place in this list, counted from 1
const COLORS = ['#ff6b6b', '#ff9f43', '#ffd93d', '#a3d65c', '#4cd4a0', '#45c8dc', '#5c9dff', '#8f7cff', '#d672e8', '#ff7eb0'];

// the name of a row's downloaded file, with its number in front so files keep the order of the list
const rowFile = (number, name) => String(number).padStart(3, '0') + ' ' + (name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || 'sáv') + '.wav';

// ignores case and accents, so "ref" finds "Refrén"
const plain = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const matching = (rows, query) => { const wanted = plain(query.trim()); return wanted ? rows.filter(r => plain(r.name).includes(wanted)) : rows; };

// with any row soloed only the soloed ones are heard, otherwise all that aren't muted
const heard = rows => { const solo = rows.some(r => r.solo); return r => !!(solo ? r.solo : !r.mute); };

/* ---------- editing. A row's "clips" are its pieces, as [from,to] song seconds. A third number says how far a piece has
   been moved: it plays what was recorded that much earlier. The audio itself is not cut or moved, so everything can be
   undone. No clips means the whole recording, in one piece. ---------- */
const EDGE = .01; // closer to an edge than this counts as on it
const round = t => Math.round(t * 1000) / 1000;
// split cuts the clip under the playhead in two. left and right delete everything on that side of the playhead.
// Returns the new list, or null if there is nothing to change
function edited(clips, kind, at) {
  const t = round(at);
  if (kind === 'split') {
    const under = ([a, b]) => at > a + EDGE && at < b - EDGE;
    if (!clips.some(under)) return null;
    // pieces lying on each other are all cut
    return clips.flatMap(c => under(c) ? [[c[0], t, ...c.slice(2)], [t, ...c.slice(1)]] : [[...c]]).sort((x, y) => x[0] - y[0]);
  }
  const left = kind === 'left';
  if (!clips.some(([a, b]) => left ? a < at - EDGE : b > at + EDGE)) return null;
  return clips.flatMap(([a, b, ...moved]) => left
    ? (b > at + EDGE ? [[Math.max(a, t), b, ...moved]] : [])
    : (a < at - EDGE ? [[a, Math.min(b, t), ...moved]] : []));
}
// the stretches covered by clips that may lie on each other, for audio that has been mixed into place
const united = clips => clips.map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0]).reduce((out, [a, b]) => {
  const last = out.at(-1);
  if (last && a < last[1] - .001) last[1] = Math.max(last[1], b); else out.push([a, b]);
  return out;
}, []);
// a clip `by` seconds later, still playing the same audio
function later([a, b, moved = 0], by) {
  const total = round(moved + by);
  return [round(a + by), round(b + by), ...(total ? [total] : [])];
}
const ordered = clips => [...clips].sort((x, y) => x[0] - y[0]);
// a stretch that has just been sung is kept, whatever was deleted there before
const withStretch = (clips, [from, to]) => clips
  .flatMap(([a, b, ...moved]) => b <= from || a >= to ? [[a, b, ...moved]] : [...(a < from ? [[a, from, ...moved]] : []), ...(b > to ? [[to, b, ...moved]] : [])])
  .concat([[from, to]]).sort((x, y) => x[0] - y[0]);
// the parts of the clips that have audio in a recording
const within = (clips, take) => clips
  .map(([a, b, ...moved]) => [Math.max(a, take.from + (moved[0] || 0)), Math.min(b, take.from + take.length + (moved[0] || 0)), ...moved])
  .filter(([a, b]) => b > a);

// app: { list, search (input), muteAll (button), selectAll (button), undo (button), remove (button, for a piece), card,
// vol, pan (sliders) and volText, panText beside them, if there are any, rec, toast, download(name,data,type), locked(), session() the session id or null, redraw() }
function vocalRows(app) {
  const { list, search, muteAll, selectAll, undo: undoButton, remove: pieceButton, card, rec, toast } = app;
  let state = { rows: [], selected: null, takes: [], markers: [], beatMute: false, beatVol: 100, beatPan: 0, extras: [] }, store = null, live = null;
  let beatPicked = false, extraPicked = null; // the sliders are for the beat, or for a backing track, not for the selected rows
  let shown = [], fetching = 0; // shown: the rows that match the search
  const marked = new Set(), history = []; // marked: rows selected besides the one that records. history: edits to undo
  const previews = new Map(); // row id -> { v: version drawn, data, loading }
  // sel: what is selected on the waveforms, { pieces: [{id,clip}] }, or while a rectangle is dragged { range: {from,to,ids} }
  // dragged: row id -> its clips while they are being dragged
  let sel = null, dragged = null;
  // ghost: pieces being dragged to other rows, [{index in the shown rows, source row id, clip}]. placing: their audio is being written there
  let ghost = null, placing = false;
  let sung = null; // the stretch being recorded, or just recorded and not yet stored: { id, span, v }
  let height = ROW_HEIGHT;
  try { height = Math.min(HIGHEST, Math.max(LOWEST, +localStorage.getItem('karaoke-row-height') || ROW_HEIGHT)); } catch (e) {}
  list.style.setProperty('--row', height + 'px');
  app.extraList?.style.setProperty('--row', height + 'px');

  const current = () => state.rows.find(r => r.id === state.selected);
  const entry = id => state.takes.find(t => t.id === id);
  const find = id => state.rows.find(r => r.id === id);
  const selection = () => new Set([...marked, ...(state.selected ? [state.selected] : [])]);
  // the kept stretches of a row, or null when it is whole
  const regions = id => {
    const clips = dragged?.get(id) ?? find(id)?.clips, take = entry(id);
    return clips && take && id !== live ? within(clips, take) : null;
  };
  // a row's recording together with what is kept of it
  const track = id => entry(id) && { ...entry(id), regions: regions(id) };
  const clock = t => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
  const run = f => Promise.resolve().then(f).catch(e => toast(e.message));

  const element = (tag, text, data) => {
    const n = document.createElement(tag);
    if (text) n.textContent = text;
    Object.assign(n.dataset, data);
    return n;
  };

  function renderList() {
    shown = matching(state.rows, search.value);
    const audible = heard(state.rows);
    muteAll.textContent = allMuted() ? 'Némítás ki' : 'Mind némítása';
    muteAll.disabled = !state.rows.length;
    selectAll.textContent = allSelected() ? 'Csak egy' : 'Mind kijelölése';
    selectAll.disabled = shown.length < 2;
    undoButton.disabled = !history.length;
    pieceButton.disabled = !sel;
    search.placeholder = state.rows.length === 1 ? 'Keresés 1 sáv között' : `Keresés ${state.rows.length} sáv között`;
    const numbers = new Map(state.rows.map((r, i) => [r.id, i + 1]));
    list.replaceChildren(...shown.map(r => {
      const li = element('li', '', { id: r.id });
      li.classList.toggle('on', r.id === state.selected);
      if (COLORS[r.color - 1]) { li.classList.add('tinted'); li.style.setProperty('--tint', COLORS[r.color - 1]); }
      li.classList.toggle('marked', marked.has(r.id));
      li.title = r.name + ' (dupla kattintás: átnevezés)';
      const mute = element('button', 'M', { mix: 'mute' }), solo = element('button', 'S', { mix: 'solo' });
      const remove = element('button', '×', { remove: '' });
      mute.title = 'Némítás'; solo.title = 'Szóló'; remove.title = 'Sáv törlése';
      mute.setAttribute('aria-pressed', !!r.mute); solo.setAttribute('aria-pressed', !!r.solo);
      li.classList.toggle('quiet', !audible(r));
      li.append(element('small', String(numbers.get(r.id))), element('span', r.name), mute, solo, remove);
      return li;
    }));
    if (state.rows.length && !shown.length) { const none = element('li', 'Nincs ilyen sáv'); none.className = 'none'; list.append(none); }
  }
  const allSelected = () => { const ids = selection(); return shown.length > 1 && shown.every(r => ids.has(r.id)); };
  const allMuted = () => state.rows.length > 0 && state.rows.every(r => r.mute && !r.solo);
  function render() { renderList(); renderCard(); renderLevels(); }
  function renderCard() {
    const row = current(), take = row && entry(row.id), kept = row && regions(row.id), empty = kept && !kept.length;
    const label = store?.label || 'Kijelölt sáv';
    if (!row) return card.replaceChildren(element('small', label), element('small', label === 'Felvétel ide' ? 'A producernek előbb hozzá kell adnia egy sávot.' : 'Még nincs sáv. Adj hozzá egyet a „+ Sáv” gombbal.'));
    const buttons = element('div');
    if (take && store && !empty) buttons.append(element('button', store.playText, { card: 'play' }), element('button', 'WAV letöltése', { card: 'wav' }));
    card.replaceChildren(element('small', label), element('b', row.name),
      element('small', !take ? 'Még nincs felvétel' : empty ? 'Minden törölve'
        : `${clock(kept ? kept[0][0] : take.from)} – ${clock(kept ? Math.max(...kept.map(c => c[1])) : take.from + take.length)}`),
      ...(marked.size ? [element('small', `${selection().size} sáv kijelölve szerkesztésre`)] : []), buttons);
  }

  // keeps the selected row visible in a long list
  function reveal() {
    const li = list.querySelector('.on');
    if (!li) return;
    if (li.offsetTop < list.scrollTop) list.scrollTop = li.offsetTop;
    else if (li.offsetTop + height > list.scrollTop + list.clientHeight) list.scrollTop = li.offsetTop + height - list.clientHeight;
  }

  // the selected row and the version of its recording
  const shownRecording = () => state.selected + ':' + entry(state.selected)?.v;
  function set(next) {
    const before = state.selected, recording = shownRecording();
    state = { rows: next.rows || [], selected: next.selected ?? null, takes: next.takes || [], markers: next.markers || [], beatMute: !!next.beatMute, beatVol: next.beatVol ?? 100, beatPan: next.beatPan ?? 0, extras: next.extras || [] };
    if (extraPicked !== null && !state.extras.some(x => x.id === extraPicked)) extraPicked = null;
    if (!current()) state.selected = state.rows[0]?.id ?? null;
    for (const id of previews.keys()) if (!state.rows.some(r => r.id === id)) previews.delete(id);
    for (const id of marked) if (id === state.selected || !find(id)) marked.delete(id);
    if (sel && !(sel.range ? sel.range.ids : sel.pieces.map(p => p.id)).some(find)) sel = null;
    render();
    renderExtras();
    if (state.selected !== before) reveal();
    // reads the recording, so only when there is something new to show
    if (shownRecording() !== recording) rec.rowChanged();
    rec.mixChanged();
    app.redraw();
  }

  /* ---------- previews: 50 values a second, counted from the start of the song ---------- */
  const preview = id => {
    if (!previews.has(id)) previews.set(id, { v: null, data: new Uint8Array(0), loading: false });
    return previews.get(id);
  };
  function write(p, first, values) {
    const end = Math.min(MAXBINS, first + values.length);
    if (end > p.data.length) { const more = new Uint8Array(end + 500); more.set(p.data); p.data = more; }
    values.forEach((x, i) => { if (first + i >= 0 && first + i < end) p.data[first + i] = +x || 0; });
  }
  // what to draw for a row. Fetches it first if the row has been recorded again since
  function peaks(id) {
    const p = preview(id), take = entry(id), from = store;
    // a few at a time: scrolling a long list asks for many at once, and each finished one asks for the next
    if (take && from && p.v !== take.v && !p.loading && id !== live && fetching < 4) {
      p.loading = true; fetching++;
      const version = take.v;
      from.peaks(take)
        .then(found => { if (id !== live) { p.data = new Uint8Array(0); write(p, found.first, found.v); } })
        .catch(() => {}) // not tried again until the row changes
        .finally(() => { p.v = version; p.loading = false; fetching--; app.redraw(); });
    }
    return p.data;
  }

  /* ---------- changing rows ---------- */
  function allowed() {
    if (!store) toast('Előbb töltsd be a dalszöveget és a zenét');
    else if (placing) toast('Még tart az áthelyezés');
    else if (app.locked()) toast('Előbb szüneteltesd a felvételt');
    else return true;
    return false;
  }
  function askName(question, old = '') {
    const given = prompt(question, old);
    if (given === null) return null;
    if (!given.trim()) { toast('A sávnak nevet kell adni'); return null; }
    return given.trim().slice(0, 100);
  }
  // changes show at once; the store keeps them
  function add() {
    if (!allowed()) return;
    const name = askName('Az új sáv neve');
    if (!name) return;
    search.value = ''; // the new row has to be in view
    marked.clear();
    const id = Date.now(), after = state.selected, rows = [...state.rows];
    const at = rows.findIndex(r => r.id === after);
    rows.splice(at < 0 ? rows.length : at + 1, 0, { id, name });
    set({ ...state, rows, selected: id });
    run(() => store.add(id, name, after));
  }
  function rename(id) {
    if (!store) return;
    const row = state.rows.find(r => r.id === id), name = row && askName('Sáv átnevezése', row.name);
    if (!name || name === row.name) return;
    set({ ...state, rows: state.rows.map(r => r.id === id ? { ...r, name } : r) });
    run(() => store.rename(id, name));
  }
  // rows go with their recordings, after one question for all of them
  function removeRows(ids) {
    if (!allowed()) return;
    const gone = state.rows.filter(r => ids.has(r.id));
    if (!gone.length) return;
    const what = gone.length > 1 ? `${gone.length} kijelölt sávot a felvételeikkel` : `„${gone[0].name}” sávot a felvételével`;
    if (!confirm(`Törlöd a(z) ${what} együtt? Ez nem vonható vissza.`)) return;
    const at = state.rows.indexOf(gone[0]), rows = state.rows.filter(r => !ids.has(r.id));
    const selected = ids.has(state.selected) ? rows[Math.min(at, rows.length - 1)]?.id : state.selected;
    marked.clear(); sel = null;
    set({ ...state, rows, selected, takes: state.takes.filter(t => !ids.has(t.id)) });
    run(async () => { for (const r of gone) await store.remove(r.id); });
  }
  const remove = id => removeRows(new Set([id]));
  const removeSelected = () => removeRows(selection());
  function select(id) {
    unpickBeat();
    if (id === state.selected || !allowed()) return;
    set({ ...state, selected: id });
    run(() => store.select(id));
  }
  const refresh = () => { render(); app.redraw(); };
  const only = id => { if (marked.size) { marked.clear(); refresh(); } select(id); };
  // up and down move through the rows that are shown
  function step(by) {
    const at = shown.findIndex(r => r.id === state.selected);
    const next = shown[at < 0 ? 0 : at + by];
    if (next) only(next.id);
  }
  // a click on a row: with Ctrl or ⌘ it joins or leaves the selection, with Shift everything up to it joins
  function pick(id, e) {
    unpickBeat();
    if (sel) { sel = null; refresh(); }
    if (e.shiftKey) {
      const a = shown.findIndex(r => r.id === state.selected), b = shown.findIndex(r => r.id === id);
      marked.clear();
      for (const r of shown.slice(Math.min(a < 0 ? b : a, b), Math.max(a, b) + 1)) if (r.id !== state.selected) marked.add(r.id);
    } else if (e.ctrlKey || e.metaKey) {
      if (id !== state.selected) marked.has(id) ? marked.delete(id) : marked.add(id);
      // taking the recording row out hands recording to another selected row
      else if (marked.size && allowed()) { const next = marked.values().next().value; marked.delete(next); select(next); marked.delete(id); }
    } else return only(id);
    refresh();
  }
  // a click on a row's waveform moves the playhead, so it leaves a selection it belongs to alone
  const point = (id, e) => { if (e.shiftKey || e.ctrlKey || e.metaKey || !selection().has(id)) pick(id, e); };
  // all the rows that are shown, so a search narrows it. Again to go back to one
  function toggleSelectAll() {
    const all = !allSelected();
    marked.clear();
    if (all) for (const r of shown) if (r.id !== state.selected) marked.add(r.id);
    refresh();
  }
  const clearSelection = () => { if (marked.size || sel) { marked.clear(); sel = null; refresh(); } };

  /* ---------- editing the selected rows ---------- */
  function keepClips(changes) {
    const by = new Map(changes.map(c => [c.id, c.clips]));
    set({ ...state, rows: state.rows.map(r => by.has(r.id) ? { ...r, clips: by.get(r.id) } : r) });
    run(() => store.clips(changes));
  }
  // kind: split, left or right. at: the playhead
  function edit(kind, at) {
    if (!allowed()) return;
    const changes = [];
    // the rows selected in the list, and those with pieces selected on the waveforms
    for (const id of new Set([...selection(), ...chosenRows().map(g => g.id)])) {
      const take = entry(id);
      if (!take) continue;
      const clips = edited(regions(id) || [[take.from, take.from + take.length]], kind, at);
      if (clips) changes.push({ id, before: find(id).clips || null, clips });
    }
    if (!changes.length) return toast(kind === 'split' ? 'A lejátszófej nincs felvételen a kijelölt sávokban' : `A kijelölt sávokban nincs mit törölni a lejátszófejtől ${kind === 'left' ? 'balra' : 'jobbra'}`);
    // after a split the pieces to the right of the cut are the selected ones
    sel = kind === 'split' ? { pieces: changes.flatMap(c => c.clips.filter(k => Math.abs(k[0] - round(at)) < EDGE).map(clip => ({ id: c.id, clip }))) } : null;
    remember(changes);
    const done = { split: 'Kettévágva', left: 'Törölve a lejátszófejtől balra', right: 'Törölve a lejátszófejtől jobbra' }[kind];
    toast(`${done}: ${changes.length} sáv`);
  }
  // changes: [{id,before,clips}], kept so that they can be undone
  function remember(changes) {
    sung = null;
    history.push(changes);
    if (history.length > 100) history.shift();
    keepClips(changes.map(({ id, clips }) => ({ id, clips })));
  }
  function undo() {
    if (!history.length || !allowed()) return;
    // a row that has been recorded or edited elsewhere since is left as it is
    const changes = history.pop().filter(c => JSON.stringify(find(c.id)?.clips) === JSON.stringify(c.clips));
    if (!changes.length) { refresh(); return toast('Ezek a sávok azóta megváltoztak, nincs mit visszavonni'); }
    sel = null;
    sung = null;
    keepClips(changes.map(c => ({ id: c.id, clips: c.before })));
  }

  /* ---------- selecting on the waveforms: a piece with a click, every piece a dragged rectangle touches, on one row
     or several. What is selected can be deleted, dragged to any time, even onto other pieces, or copied there ---------- */
  const pieces = id => { const take = entry(id); return take && id !== live ? regions(id) || [[take.from, take.from + take.length]] : []; };
  // the piece on top at a song position: of those lying on each other, the one that starts last is drawn over the rest
  const pieceAt = (id, at) => pieces(id).findLastIndex(([a, b]) => at >= a && at < b);
  const same = (c, d) => [0, 1, 2].every(i => Math.abs((c[i] || 0) - (d[i] || 0)) < EDGE);
  // a row's clips divided into the selected ones and the rest
  function taken(id) {
    const r = sel?.range;
    const picked = c => r ? r.ids.includes(id) && Math.min(c[1], r.to) - Math.max(c[0], r.from) > EDGE
      : !!sel?.pieces.some(p => p.id === id && same(c, p.clip));
    const clips = pieces(id);
    return { inside: clips.filter(picked), outside: clips.filter(c => !picked(c)) };
  }
  const chosenRows = () => sel ? state.rows.map(r => ({ id: r.id, ...taken(r.id) })).filter(r => r.inside.length) : [];
  // is there selected audio at this place?
  const holds = (id, at) => !!sel && taken(id).inside.some(([a, b]) => at >= a && at < b);
  const letGo = () => { if (sel) { sel = null; refresh(); } };
  function selectPiece(id, at) {
    const i = pieceAt(id, at);
    sel = i < 0 ? null : { pieces: [{ id, clip: pieces(id)[i] }] };
    refresh();
  }
  // first, last: places in the list of shown rows, which may lie below the last row. a, b: song positions, in either order
  function selectRange(first, last, a, b) {
    const low = Math.max(0, Math.min(first, last)), high = Math.max(first, last);
    sel = { range: { from: Math.min(a, b), to: Math.max(a, b), ids: shown.slice(low, high + 1).map(r => r.id) } };
    app.redraw();
  }
  // the rectangle is let go: the pieces it touched stay selected, whole
  function done() {
    const found = chosenRows().flatMap(g => g.inside.map(clip => ({ id: g.id, clip })));
    sel = found.length ? { pieces: found } : null;
    refresh();
  }
  // the handle to drag the selection by, or to drag a copy of it. null when no audio is selected
  function grab(copy) {
    if (placing) return null;
    const groups = chosenRows().map(g => ({ id: g.id, before: find(g.id).clips || null, whole: pieces(g.id), parts: g.inside, others: copy ? pieces(g.id) : g.outside }));
    if (!groups.length) return null;
    const held = sel, earliest = Math.min(...groups.flatMap(g => g.parts.map(c => c[0])));
    let by = 0, down = 0;
    const back = () => { dragged = ghost = null; sel = held; refresh(); };
    return {
      // wanted: seconds from where the selection was taken hold of. Nothing goes before the start of the song.
      // rows: how many rows lower, or higher if negative. One place below the last row is a new row
      drag(wanted, rows = 0) {
        by = Math.max(wanted, -earliest);
        const at = groups.map(g => shown.findIndex(r => r.id === g.id)), top = Math.min(...at);
        down = top < 0 ? 0 : Math.max(-top, Math.min(shown.length - top, rows));
        const next = groups.map(g => ({ ...g, placed: g.parts.map(c => later(c, by)) }));
        if (down) {
          dragged = new Map(next.map(g => [g.id, g.others]));
          ghost = next.flatMap((g, i) => g.placed.map((clip, n) => ({ index: at[i] + down, source: g.id, part: g.parts[n], clip })));
          sel = null;
        } else {
          ghost = null;
          dragged = new Map(next.map(g => [g.id, ordered([...g.others, ...g.placed])]));
          sel = { pieces: next.flatMap(g => g.placed.map(clip => ({ id: g.id, clip }))) };
        }
        app.redraw();
      },
      drop() {
        if (down) return allowed() ? transfer(groups, ghost, copy, back) : back();
        const next = dragged;
        // a copy left exactly where it was taken from would not be seen
        if (!next || Math.abs(by) < .001 || !allowed()) return back();
        dragged = null;
        remember(groups.map(g => ({ id: g.id, before: g.before, clips: next.get(g.id) })));
        const far = Math.abs(by).toFixed(2).replace('.', ',') + ' mp-cel ' + (by > 0 ? 'későbbre' : 'korábbra');
        toast((copy ? 'Lemásolva ' : 'Áthelyezve ') + far);
      },
      cancel: back,
    };
  }
  // pieces dropped on other rows: their audio is written into those rows' recordings, making the rows that are missing.
  // The rows they came from only lose them once they have arrived
  async function transfer(groups, moving, copy, back) {
    const wait = store.busy?.();
    if (wait) { toast(wait); return back(); }
    const to = store, count = state.rows.length;
    const targets = [...new Set(moving.map(g => g.index))].sort((a, b) => a - b)
      .map((index, n) => ({ index, id: shown[index]?.id ?? Date.now() + n, fresh: !shown[index] }));
    placing = true;
    rec.say?.(copy ? 'Másolás a másik sávra…' : 'Áthelyezés a másik sávra…');
    const changes = [], arrived = [];
    try {
      for (const t of targets.filter(t => t.fresh)) {
        const after = state.rows.at(-1)?.id, name = (state.rows.length + 1) + '. sáv';
        search.value = ''; // the new row has to be in view
        set({ ...state, rows: [...state.rows, { id: t.id, name }] });
        await to.add(t.id, name, after);
      }
      for (const t of targets) {
        const own = groups.find(g => g.id === t.id), whole = own ? own.whole : pieces(t.id), kept = own ? own.others : whole;
        const parts = moving.filter(g => g.index === t.index).map(g => ({ source: g.source, take: entry(g.source), clip: g.part, dest: g.clip[0] }));
        const next = await to.place(t.id, entry(t.id), kept, parts);
        if (store !== to) return;
        const p = preview(t.id);
        p.data = new Uint8Array(0);
        write(p, next.peaks.first, next.peaks.v);
        p.v = entry(t.id)?.v;
        changes.push({ id: t.id, before: whole, clips: ordered([...kept, ...next.clips]) });
        arrived.push(...next.clips.map(clip => ({ id: t.id, clip })));
      }
      if (!copy) for (const g of groups) if (!targets.some(t => t.id === g.id)) changes.push({ id: g.id, before: g.before, clips: g.others });
      placing = false; dragged = ghost = null;
      marked.clear();
      const first = targets[0].id;
      if (state.selected !== first) { set({ ...state, selected: first }); run(() => to.select(first)); }
      for (const t of targets.slice(1)) marked.add(t.id);
      sel = { pieces: arrived };
      remember(changes);
      const made = state.rows.length - count;
      rec.say?.('');
      toast((copy ? 'Lemásolva' : 'Áthelyezve') + (made ? `, ${made} új sáv` : ' a másik sávra'));
    } catch (e) {
      placing = false;
      rec.say?.('');
      back();
      alert(`A ${copy ? 'másolás' : 'áthelyezés'} nem sikerült: ${e.message}`);
    }
  }
  function removePiece() {
    if (!sel) return toast('Előbb kattints egy darabra, vagy jelölj ki egy részt húzással');
    if (!allowed()) return;
    const changes = chosenRows().map(g => ({ id: g.id, before: find(g.id).clips || null, clips: g.outside }));
    sel = null;
    if (!changes.length) { refresh(); return toast('A kijelölésben nincs felvétel'); }
    remember(changes);
    toast('Kijelölés törölve');
  }
  // what to draw of a row: its pieces, or null for everything in its preview
  function view(id) {
    const take = entry(id), clips = find(id)?.clips;
    const adding = sung?.id === id && (id === live || sung.v === take?.v);
    // while a row is recorded into, what was deleted from it stays away
    if (id === live) return clips ? (adding ? withStretch : c => c)(take ? within(clips, take) : [], sung?.span) : null;
    if (!take) return null;
    return adding && clips ? withStretch(pieces(id), sung.span) : pieces(id);
  }
  // row height, within limits
  function zoomRows(factor) {
    height = Math.min(HIGHEST, Math.max(LOWEST, Math.round(height * factor)));
    list.style.setProperty('--row', height + 'px');
    app.extraList?.style.setProperty('--row', height + 'px');
    try { localStorage.setItem('karaoke-row-height', height); } catch (e) {}
    app.redraw();
  }

  /* ---------- colours, for the selected rows and those with selected pieces ---------- */
  function color(n) {
    if (!store) return toast('Előbb töltsd be a dalszöveget és a zenét');
    const ids = new Set([...selection(), ...chosenRows().map(g => g.id)]);
    if (!ids.size) return toast('Előbb adj hozzá egy sávot');
    set({ ...state, rows: state.rows.map(r => ids.has(r.id) ? { ...r, color: n || undefined } : r) });
    saving('A színt', () => store.colors([...ids].map(id => ({ id, color: n }))));
  }
  const colorOf = id => COLORS[find(id)?.color - 1];
  // a change that disappears again needs saying why, and for longer than a passing message
  const saving = (what, f) => Promise.resolve().then(f).catch(e => alert(`${what} nem sikerült menteni: ${e.message}${e.status ? ` (${e.status})` : ''}`));

  /* ---------- markers: named places in the song, shown under the time bar ---------- */
  const MARKS = 200;
  function keepMarkers(markers) {
    set({ ...state, markers: markers.sort((a, b) => a.t - b.t) });
    saving('A jelölőt', () => store.markers(state.markers));
  }
  // a new marker at a song position, named as it is placed; the name may be left empty. On an existing one: renamed
  function mark(at) {
    if (!store) return toast('Előbb töltsd be a dalszöveget és a zenét');
    const there = state.markers.find(m => Math.abs(m.t - at) < .05);
    if (there) return renameMarker(there.id);
    if (state.markers.length >= MARKS) return toast('Túl sok a jelölő');
    const given = prompt('A jelölő neve', '');
    if (given === null) return;
    keepMarkers([...state.markers, { id: Math.max(Date.now(), ...state.markers.map(m => m.id + 1)), t: round(Math.max(0, at)), name: given.trim().slice(0, 60) }]);
  }
  function renameMarker(id) {
    const found = state.markers.find(m => m.id === id);
    const given = found && prompt('A jelölő neve', found.name);
    if (given === null || given === undefined) return;
    keepMarkers(state.markers.map(m => m.id === id ? { ...m, name: given.trim().slice(0, 60) } : m));
  }
  function removeMarker(id) {
    const found = state.markers.find(m => m.id === id);
    if (found && confirm(found.name ? `Törlöd a(z) „${found.name}” jelölőt?` : 'Törlöd a jelölőt?')) keepMarkers(state.markers.filter(m => m.id !== id));
  }

  /* ---------- recording over moved pieces: the audio is first rewritten with them in place ---------- */
  const moved = id => !!find(id)?.clips?.some(c => c[2]);
  async function bake(id) {
    if (placing) throw Error('Még tart az áthelyezés');
    const take = entry(id), kept = moved(id) && regions(id);
    if (!take || !kept?.length) return;
    const drawn = await store.bake(take, kept, united(kept));
    const p = preview(id);
    p.data = new Uint8Array(0);
    write(p, drawn.first, drawn.v);
    p.v = entry(id)?.v;
    app.redraw();
  }

  /* ---------- mute and solo ---------- */
  function mix(changes) {
    if (!store) return toast('Előbb töltsd be a dalszöveget és a zenét');
    const by = new Map(changes.map(c => [c.id, c]));
    set({ ...state, rows: state.rows.map(r => by.has(r.id) ? { ...r, ...by.get(r.id) } : r), extras: state.extras.map(x => by.has(x.id) ? { ...x, mute: by.get(x.id).mute } : x) });
    run(() => store.mix(changes));
  }
  function toggle(id, field) {
    const r = state.rows.find(x => x.id === id);
    if (r) mix([{ id, mute: !!r.mute, solo: !!r.solo, [field]: !r[field] }]);
  }
  const toggleAll = () => { const mute = !allMuted(); mix(state.rows.map(r => ({ id: r.id, mute, solo: false }))); };
  // every recording something is kept of, with its file name and whether it is to be heard
  function tracks() {
    const audible = heard(state.rows);
    return state.rows.map((r, i) => entry(r.id) && { ...track(r.id), ...levels(r.id), file: rowFile(i + 1, r.name), audible: audible(r) })
      .filter(t => t && (!t.regions || t.regions.length));
  }

  /* ---------- backing tracks: more audio files heard with the beat, each with its own mute, volume and pan ---------- */
  function renderExtras() {
    if (!app.extraList) return;
    app.extraList.replaceChildren(...state.extras.map(x => {
      const li = element('li', '', { extra: x.id }), mute = element('button', 'M', { extraMute: '' }), remove = element('button', '×', { extraRemove: '' });
      li.classList.toggle('on', x.id === extraPicked);
      li.classList.toggle('quiet', !!x.mute);
      li.title = x.name;
      mute.title = 'Némítás'; remove.title = 'Kísérősáv törlése';
      mute.setAttribute('aria-pressed', !!x.mute);
      li.append(element('span', x.name), mute, remove);
      return li;
    }));
    app.redraw();
  }
  app.extraList?.addEventListener('click', e => {
    const li = e.target.closest('li[data-extra]');
    if (!li) return;
    const id = +li.dataset.extra, x = state.extras.find(v => v.id === id), button = e.target.closest('button');
    if (!x) return;
    if (button?.dataset.extraMute !== undefined) return mix([{ id, mute: !x.mute, solo: false }]);
    if (button?.dataset.extraRemove !== undefined) {
      if (!allowed() || !confirm(`Törlöd a(z) „${x.name}” kísérősávot? Ez nem vonható vissza.`)) return;
      return run(() => store.removeExtra(id));
    }
    pickExtra(id);
  });

  function toggleBeat() {
    if (!store) return toast('Előbb töltsd be a dalszöveget és a zenét');
    set({ ...state, beatMute: !state.beatMute });
    saving('Az alap némítását', () => store.beat(state.beatMute));
  }

  /* ---------- volume and pan, for the selected rows ---------- */
  const levels = id => { const r = find(id); return { vol: r?.vol ?? 100, pan: r?.pan ?? 0 }; };
  const beatLevels = () => ({ vol: state.beatVol, pan: state.beatPan });
  // a click on the beat makes the sliders its own, until a row is clicked again
  function pickBeat() { if (store && !beatPicked) { beatPicked = true; extraPicked = null; renderLevels(); renderExtras(); } }
  function pickExtra(id) { if (store && extraPicked !== id) { extraPicked = id; beatPicked = false; renderLevels(); renderExtras(); } }
  function unpickBeat() { if (beatPicked || extraPicked !== null) { beatPicked = false; extraPicked = null; renderLevels(); renderExtras(); } }
  const extraLevels = id => { const x = state.extras.find(e => e.id === id); return { vol: x?.vol ?? 100, pan: x?.pan ?? 0 }; };
  const extraName = () => state.extras.find(e => e.id === extraPicked)?.name || 'kísérősáv';
  app.beatBox?.addEventListener('click', e => { if (!e.target.closest('button,input,label')) pickBeat(); });
  const panName = pan => pan ? (pan < 0 ? 'B ' : 'J ') + Math.abs(pan) : 'Közép';
  function renderLevels() {
    if (!app.vol) return;
    const other = beatPicked || extraPicked !== null;
    const { vol, pan } = beatPicked ? beatLevels() : extraPicked !== null ? extraLevels(extraPicked) : levels(state.selected), many = other ? 1 : selection().size;
    app.vol.disabled = app.pan.disabled = other ? !store : !current();
    app.beatBox?.classList.toggle('picked', beatPicked);
    app.vol.value = vol; app.pan.value = pan;
    app.volText.textContent = vol + '%'; app.panText.textContent = panName(pan);
    app.vol.title = (beatPicked ? 'Az alap hangereje' : extraPicked !== null ? `„${extraName()}” hangereje` : many > 1 ? `${many} kijelölt sáv hangereje` : 'A kijelölt sáv hangereje') + ' (dupla kattintás: 100%)';
    app.pan.title = (beatPicked ? 'Az alap panorámája' : extraPicked !== null ? `„${extraName()}” panorámája` : many > 1 ? `${many} kijelölt sáv panorámája` : 'A kijelölt sáv panorámája') + ' (dupla kattintás: közép)';
  }
  // heard at once while a slider moves, and saved when it is let go
  let touched = new Set();
  function level(field, value, keep) {
    if (!store) return;
    if (beatPicked) {
      set({ ...state, [field === 'vol' ? 'beatVol' : 'beatPan']: value });
      if (keep) saving('A hangerőt', () => store.beatLevels(beatLevels()));
      return;
    }
    if (extraPicked !== null) {
      const id = extraPicked;
      set({ ...state, extras: state.extras.map(x => x.id === id ? { ...x, [field]: value } : x) });
      if (keep) saving('A hangerőt', () => store.levels([{ id, ...extraLevels(id) }]));
      return;
    }
    const ids = selection();
    if (!ids.size) return;
    ids.forEach(id => touched.add(id));
    set({ ...state, rows: state.rows.map(r => ids.has(r.id) ? { ...r, [field]: value } : r) });
    if (!keep) return;
    const changes = [...touched].filter(find).map(id => ({ id, ...levels(id) }));
    touched = new Set();
    saving('A hangerőt', () => store.levels(changes));
  }
  for (const [slider, field, rest] of [[app.vol, 'vol', 100], [app.pan, 'pan', 0]]) {
    if (!slider) continue;
    slider.addEventListener('input', () => level(field, +slider.value, false));
    slider.addEventListener('change', () => { level(field, +slider.value, true); slider.blur(); }); // so Space plays again
    slider.addEventListener('dblclick', () => { level(field, rest, true); slider.blur(); });
  }

  /* ---------- search ---------- */
  function filter() {
    renderList();
    list.scrollTop = 0;
    if (!search.value) reveal();
    app.redraw();
  }
  const clearSearch = () => { if (search.value) { search.value = ''; filter(); } };
  search.addEventListener('input', filter);
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); clearSearch(); search.blur(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (!shown.length) return toast('Nincs ilyen sáv');
      select(shown[0].id);
      search.blur(); // so Space and the arrows work again
    }
  });

  list.addEventListener('click', e => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const button = e.target.closest('button');
    if (button) {
      button.blur();
      if (!button.dataset.mix) return remove(+li.dataset.id);
      return e.detail ? undefined : toggle(+li.dataset.id, button.dataset.mix); // the mouse has done it already, see below
    }
    // the list is redrawn when the row changes, so the second click of a double-click lands on the selected row
    pick(+li.dataset.id, e);
  });
  /* ---------- holding the mouse on the list ---------- */
  // the place in the shown rows under the pointer, which may be below the last one
  const placeAt = y => Math.max(0, Math.floor((y - list.getBoundingClientRect().top + list.scrollTop) / height));
  function hold(move, end) {
    const moved = e => {
      // dragging past an edge scrolls on
      const r = list.getBoundingClientRect();
      if (e.clientY > r.bottom - 12) list.scrollTop += 10; else if (e.clientY < r.top + 12) list.scrollTop -= 10;
      move(placeAt(e.clientY));
    };
    const up = () => { removeEventListener('pointermove', moved); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); end(); };
    addEventListener('pointermove', moved); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  }
  // M or S held and dragged up or down: every row passed over is switched the way the first one was
  function paint(id, field) {
    if (!store) return toast('Előbb töltsd be a dalszöveget és a zenét');
    const seen = shown, start = seen.findIndex(r => r.id === id);
    if (start < 0) return;
    const value = !seen[start][field], before = new Map(state.rows.map(r => [r.id, !!r[field]]));
    let ids = new Set(), last = -1;
    const over = place => {
      const to = Math.min(place, seen.length - 1);
      if (to === last) return;
      last = to;
      ids = new Set(seen.slice(Math.min(start, to), Math.max(start, to) + 1).map(r => r.id));
      set({ ...state, rows: state.rows.map(r => ({ ...r, [field]: ids.has(r.id) ? value : before.get(r.id) })) });
    };
    over(start);
    hold(over, () => mix(state.rows.filter(r => ids.has(r.id)).map(r => ({ id: r.id, mute: !!r.mute, solo: !!r.solo, [field]: value }))));
  }
  // dragged upwards from the empty space below the last row: the rows reached are selected
  function sweep() {
    let ids = [];
    marked.clear(); sel = null; refresh();
    hold(place => {
      ids = shown.slice(place).map(r => r.id);
      marked.clear();
      for (const id of ids) if (id !== state.selected) marked.add(id);
      refresh();
    }, () => {
      if (!ids.length || ids.includes(state.selected)) return;
      // the row that records has to be one of them
      select(ids.at(-1));
      marked.clear();
      for (const id of ids) if (id !== state.selected) marked.add(id);
      refresh();
    });
  }
  list.addEventListener('pointerdown', e => {
    if (e.button) return;
    const button = e.target.closest('button[data-mix]');
    if (button) { e.preventDefault(); return paint(+button.closest('li').dataset.id, button.dataset.mix); }
    // not on a row, nor on the scrollbar
    if (e.target === list && e.clientX - list.getBoundingClientRect().left < list.clientWidth) { e.preventDefault(); sweep(); }
  });
  list.addEventListener('dblclick', e => {
    const li = e.target.closest('li[data-id]');
    if (li && !e.target.closest('button') && !e.shiftKey && !e.ctrlKey && !e.metaKey) rename(+li.dataset.id);
  });
  const download = row => run(async () => {
    if (!entry(row.id)) throw Error('Ezen a sávon még nincs felvétel');
    app.download(rowFile(state.rows.indexOf(row) + 1, row.name), await rec.rowData(track(row.id)), 'audio/wav');
  });
  const saveSelected = () => current() ? download(current()) : toast('Előbb adj hozzá egy sávot');
  card.addEventListener('click', e => {
    const b = e.target.closest('[data-card]'), row = current();
    if (!b || !row || !store) return;
    b.blur();
    if (b.dataset.card === 'play') run(() => store.play(row.id));
    else download(row);
  });

  /* ---------- rows kept in this browser, outside a session ---------- */
  const persist = key => { try { localStorage.setItem(key, JSON.stringify({ rows: state.rows, selected: state.selected, markers: state.markers, beatMute: state.beatMute, beatVol: state.beatVol, beatPan: state.beatPan })); } catch (e) { toast('A böngésző nem tudta tárolni a sávokat'); } };
  const localStore = key => ({
    label: 'Kijelölt sáv', playText: 'Lejátszás',
    add: () => persist(key), rename: () => persist(key), select: () => persist(key), mix: () => persist(key), clips: () => persist(key),
    colors: () => persist(key), markers: () => persist(key), beat: () => persist(key), levels: () => persist(key), beatLevels: () => persist(key),
    remove: id => { persist(key); return rec.forget(id); },
    async bake(take, kept, flat) {
      const drawn = await rec.rearrangeLocal(take.id, kept);
      const takes = await rec.infos();
      set({ ...state, takes, rows: state.rows.map(r => r.id === take.id ? { ...r, clips: flat } : r) });
      persist(key);
      return drawn;
    },
    peaks: async take => ({ first: take.first, v: take.peaks }),
    play: id => rec.listen(id),
    async place(id, take, kept, parts) {
      const next = await rec.transplantLocal(id, !!take, parts);
      const takes = await rec.infos();
      set({ ...state, takes, rows: state.rows.map(r => r.id === id ? { ...r, clips: ordered([...kept, ...next.clips]) } : r) });
      persist(key);
      return next;
    },
  });
  async function openLocal() {
    const song = rec.song(), key = 'karaoke-rows:' + song;
    store = null; previews.clear(); marked.clear(); history.length = 0; sel = sung = null; search.value = ''; set({});
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch (e) {}
    const takes = await rec.infos(!saved);
    if (song !== rec.song() || app.session()) return;
    // recordings made before there were rows get one each, the newest first
    saved ||= { rows: [...takes].sort((a, b) => b.id - a.id).map((t, i) => ({ id: t.id, name: (i + 1) + '. sáv' })) };
    store = localStore(key);
    set({ ...saved, takes });
    persist(key);
  }

  render();

  return {
    current, saveSelected, entry, track, regions, set, add, select, step, peaks, clearSearch, toggleAll, tracks,
    point, toggleSelectAll, clearSelection, edit, undo, pieceAt, view, taken, holds, selectPiece, selectRange, grab, letGo, removePiece, moved, bake,
    color, colorOf, mark, renameMarker, removeMarker, markers: () => state.markers, takes: () => state.takes,
    removeSelected, levels, level, beatLevels, pickBeat, pickExtra, extraPicked: () => extraPicked, extras: () => state.extras.map(x => ({ ...x, ...extraLevels(x.id) })), toggleBeat, beatMuted: () => state.beatMute, picked: () => !!sel, ghost: () => ghost || [], placing: () => placing, done, zoomRows, rowHeight: () => height,
    isSelected: id => selection().has(id),
    audible: id => { const r = state.rows.find(x => x.id === id); return !!r && heard(state.rows)(r); },
    all: () => state.rows,
    // the rows in view order, narrowed by the search
    list: () => shown,
    selected: () => state.selected,
    use: next => { store = next; beatPicked = false; extraPicked = null; previews.clear(); marked.clear(); history.length = 0; sel = sung = null; refresh(); },
    openLocal: () => run(openLocal),
    // a recording was saved on this computer. sung: the stretch just recorded, if it was recorded
    saved: (id, sung) => {
      if (app.session()) return;
      run(async () => {
        const takes = await rec.infos();
        set({ ...state, takes, rows: state.rows.map(r => r.id === id && sung && r.clips ? { ...r, clips: withStretch(r.clips, sung) } : r) });
        store?.clips();
      });
    },
    // the row being recorded, drawn as it is sung
    live: id => { if (id && id !== live) sung = null; live = id; },
    paint: (id, first, values) => {
      if (!state.rows.some(r => r.id === id)) return;
      write(preview(id), first, values);
      if (id === live) {
        const span = [first / 50, (first + values.length) / 50];
        sung = sung?.id === id ? { ...sung, span: [Math.min(sung.span[0], span[0]), Math.max(sung.span[1], span[1])] } : { id, span, v: entry(id)?.v };
      }
      app.redraw();
    },
  };
}

if (typeof module !== 'undefined') module.exports = { rowFile, matching, heard, edited, united, later, withStretch, within };
else Object.assign(window, { vocalRows, ROW_COLORS: COLORS });
}
