// Vocal rows: the list beside the waveform, the card of the selected row, and a small preview of every row.
// Where rows are kept depends on the "store": this browser, or the shared session (see session.js).
{
const ROW_HEIGHT = 38;
const MAXBINS = 200000;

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
    const i = clips.findIndex(([a, b]) => at > a + EDGE && at < b - EDGE);
    if (i < 0) return null;
    const [a, b, ...moved] = clips[i];
    return [...clips.slice(0, i), [a, t, ...moved], [t, b, ...moved], ...clips.slice(i + 1)];
  }
  const left = kind === 'left';
  if (!clips.some(([a, b]) => left ? a < at - EDGE : b > at + EDGE)) return null;
  return clips.flatMap(([a, b, ...moved]) => left
    ? (b > at + EDGE ? [[Math.max(a, t), b, ...moved]] : [])
    : (a < at - EDGE ? [[a, Math.min(b, t), ...moved]] : []));
}
// piece i moved `by` seconds. It doesn't overlap the others: dropped on one, it goes to the nearest place with room
function shifted(clips, i, by) {
  const [a, b, moved = 0] = clips[i], length = b - a, others = clips.filter((_, n) => n !== i);
  let start = a, nearest = Infinity, free = 0;
  for (const [c, d] of [...others, [Infinity, Infinity]]) {
    if (c - free >= length - .001) {
      const place = Math.max(free, Math.min(a + by, c - length));
      if (Math.abs(place - a - by) < nearest) { nearest = Math.abs(place - a - by); start = place; }
    }
    free = d;
  }
  start = round(start);
  const total = round(moved + start - a);
  const clip = [start, round(b + start - a), ...(total ? [total] : [])];
  return { clip, clips: [...others, clip].sort((x, y) => x[0] - y[0]) };
}
// a stretch that has just been sung is kept, whatever was deleted there before
const withStretch = (clips, [from, to]) => clips
  .flatMap(([a, b, ...moved]) => b <= from || a >= to ? [[a, b, ...moved]] : [...(a < from ? [[a, from, ...moved]] : []), ...(b > to ? [[to, b, ...moved]] : [])])
  .concat([[from, to]]).sort((x, y) => x[0] - y[0]);
// the parts of the clips that have audio in a recording
const within = (clips, take) => clips
  .map(([a, b, ...moved]) => [Math.max(a, take.from + (moved[0] || 0)), Math.min(b, take.from + take.length + (moved[0] || 0)), ...moved])
  .filter(([a, b]) => b > a);

// app: { list, search (input), muteAll (button), selectAll (button), undo (button), remove (button, for a piece), card, rec, toast, download(name,data,type), locked(), session() the session id or null, redraw() }
function vocalRows(app) {
  const { list, search, muteAll, selectAll, undo: undoButton, remove: pieceButton, card, rec, toast } = app;
  let state = { rows: [], selected: null, takes: [] }, store = null, live = null;
  let shown = [], fetching = 0; // shown: the rows that match the search
  const marked = new Set(), history = []; // marked: rows selected besides the one that records. history: edits to undo
  const previews = new Map(); // row id -> { v: version drawn, data, loading }
  let piece = null, dragged = null; // the piece that was clicked { id, start }. A row's pieces while one is dragged

  const current = () => state.rows.find(r => r.id === state.selected);
  const entry = id => state.takes.find(t => t.id === id);
  const find = id => state.rows.find(r => r.id === id);
  const selection = () => new Set([...marked, ...(state.selected ? [state.selected] : [])]);
  // the kept stretches of a row, or null when it is whole
  const regions = id => {
    const clips = dragged?.id === id ? dragged.clips : find(id)?.clips, take = entry(id);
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
    pieceButton.disabled = !piece;
    search.placeholder = state.rows.length === 1 ? 'Keresés 1 sáv között' : `Keresés ${state.rows.length} sáv között`;
    const numbers = new Map(state.rows.map((r, i) => [r.id, i + 1]));
    list.replaceChildren(...shown.map(r => {
      const li = element('li', '', { id: r.id });
      li.classList.toggle('on', r.id === state.selected);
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
  function render() { renderList(); renderCard(); }
  function renderCard() {
    const row = current(), take = row && entry(row.id), kept = row && regions(row.id), empty = kept && !kept.length;
    const label = store?.label || 'Kijelölt sáv';
    if (!row) return card.replaceChildren(element('small', label), element('small', label === 'Felvétel ide' ? 'A producernek előbb hozzá kell adnia egy sávot.' : 'Még nincs sáv. Adj hozzá egyet a „+ Sáv” gombbal.'));
    const buttons = element('div');
    if (take && store && !empty) buttons.append(element('button', store.playText, { card: 'play' }), element('button', 'WAV letöltése', { card: 'wav' }));
    card.replaceChildren(element('small', label), element('b', row.name),
      element('small', !take ? 'Még nincs felvétel' : empty ? 'Minden törölve'
        : `${clock(kept ? kept[0][0] : take.from)} – ${clock(kept ? kept.at(-1)[1] : take.from + take.length)}`),
      ...(marked.size ? [element('small', `${selection().size} sáv kijelölve szerkesztésre`)] : []), buttons);
  }

  // keeps the selected row visible in a long list
  function reveal() {
    const li = list.querySelector('.on');
    if (!li) return;
    if (li.offsetTop < list.scrollTop) list.scrollTop = li.offsetTop;
    else if (li.offsetTop + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = li.offsetTop + ROW_HEIGHT - list.clientHeight;
  }

  // the selected row and the version of its recording
  const shownRecording = () => state.selected + ':' + entry(state.selected)?.v;
  function set(next) {
    const before = state.selected, recording = shownRecording();
    state = { rows: next.rows || [], selected: next.selected ?? null, takes: next.takes || [] };
    if (!current()) state.selected = state.rows[0]?.id ?? null;
    for (const id of previews.keys()) if (!state.rows.some(r => r.id === id)) previews.delete(id);
    for (const id of marked) if (id === state.selected || !find(id)) marked.delete(id);
    if (piece && !selection().has(piece.id)) piece = null;
    render();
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
  function remove(id) {
    if (!allowed()) return;
    const at = state.rows.findIndex(r => r.id === id);
    if (at < 0 || !confirm(`Törlöd a(z) „${state.rows[at].name}” sávot a felvételével együtt? Ez nem vonható vissza.`)) return;
    const rows = state.rows.filter(r => r.id !== id);
    const selected = state.selected === id ? rows[Math.min(at, rows.length - 1)]?.id : state.selected;
    set({ rows, selected, takes: state.takes.filter(t => t.id !== id) });
    run(() => store.remove(id));
  }
  function select(id) {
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
  const clearSelection = () => { if (marked.size || piece) { marked.clear(); piece = null; refresh(); } };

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
    for (const id of selection()) {
      const take = entry(id);
      if (!take) continue;
      const clips = edited(regions(id) || [[take.from, take.from + take.length]], kind, at);
      if (clips) changes.push({ id, before: find(id).clips || null, clips });
    }
    if (!changes.length) return toast(kind === 'split' ? 'A lejátszófej nincs felvételen a kijelölt sávokban' : `A kijelölt sávokban nincs mit törölni a lejátszófejtől ${kind === 'left' ? 'balra' : 'jobbra'}`);
    piece = null;
    remember(changes);
    const done = { split: 'Kettévágva', left: 'Törölve a lejátszófejtől balra', right: 'Törölve a lejátszófejtől jobbra' }[kind];
    toast(`${done}: ${changes.length} sáv`);
  }
  // changes: [{id,before,clips}], kept so that they can be undone
  function remember(changes) {
    history.push(changes);
    if (history.length > 100) history.shift();
    keepClips(changes.map(({ id, clips }) => ({ id, clips })));
  }
  function undo() {
    if (!history.length || !allowed()) return;
    // a row that has been recorded or edited elsewhere since is left as it is
    const changes = history.pop().filter(c => JSON.stringify(find(c.id)?.clips) === JSON.stringify(c.clips));
    if (!changes.length) { refresh(); return toast('Ezek a sávok azóta megváltoztak, nincs mit visszavonni'); }
    piece = null;
    keepClips(changes.map(c => ({ id: c.id, clips: c.before })));
  }

  /* ---------- pieces: click one to select it, drag it to retime it ---------- */
  const pieces = id => { const take = entry(id); return take && id !== live ? regions(id) || [[take.from, take.from + take.length]] : []; };
  const pieceAt = (id, at) => pieces(id).findIndex(([a, b]) => at >= a && at < b);
  const letGo = () => { if (piece) { piece = null; refresh(); } };
  // selects the piece of a row at song position `at`, and returns the handle to drag it by. null where there is none
  function grab(id, at) {
    const clips = pieces(id), i = pieceAt(id, at);
    if (i < 0) { letGo(); return null; }
    const first = clips[i][0], before = find(id).clips || null;
    piece = { id, start: first };
    refresh();
    return {
      // by: seconds from where the piece was taken hold of
      drag(by) {
        const next = shifted(clips, i, by);
        dragged = { id, clips: next.clips };
        piece = { id, start: next.clip[0] };
        app.redraw();
      },
      drop() {
        const next = dragged, by = piece ? piece.start - first : 0;
        dragged = null;
        if (!next || Math.abs(by) < .001 || !allowed()) { if (next) piece = { id, start: first }; return refresh(); }
        remember([{ id, before, clips: next.clips }]);
        toast(`Áthelyezve ${Math.abs(by).toFixed(2).replace('.', ',')} mp-cel ${by > 0 ? 'későbbre' : 'korábbra'}`);
      },
      cancel() { dragged = null; piece = { id, start: first }; refresh(); },
    };
  }
  function removePiece() {
    if (!piece) return toast('Előbb kattints egy darabra');
    if (!allowed()) return;
    const { id, start } = piece, clips = pieces(id), i = clips.findIndex(([a]) => Math.abs(a - start) < EDGE);
    piece = null;
    if (i < 0) return refresh();
    remember([{ id, before: find(id).clips || null, clips: clips.filter((_, n) => n !== i) }]);
    toast('Darab törölve');
  }
  const chosen = id => piece?.id === id ? pieces(id).find(([a]) => Math.abs(a - piece.start) < EDGE) : undefined;

  /* ---------- recording over moved pieces: the audio is first rewritten with them in place ---------- */
  const moved = id => !!find(id)?.clips?.some(c => c[2]);
  async function bake(id) {
    const take = entry(id), kept = moved(id) && regions(id);
    if (!take || !kept?.length) return;
    const drawn = await store.bake(take, kept, kept.map(([a, b]) => [a, b]));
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
    set({ ...state, rows: state.rows.map(r => by.has(r.id) ? { ...r, ...by.get(r.id) } : r) });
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
    return state.rows.map((r, i) => entry(r.id) && { ...track(r.id), file: rowFile(i + 1, r.name), audible: audible(r) })
      .filter(t => t && (!t.regions || t.regions.length));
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
    if (button) { button.blur(); return button.dataset.mix ? toggle(+li.dataset.id, button.dataset.mix) : remove(+li.dataset.id); }
    // the list is redrawn when the row changes, so the second click of a double-click lands on the selected row
    pick(+li.dataset.id, e);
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
  const persist = key => { try { localStorage.setItem(key, JSON.stringify({ rows: state.rows, selected: state.selected })); } catch (e) { toast('A böngésző nem tudta tárolni a sávokat'); } };
  const localStore = key => ({
    label: 'Kijelölt sáv', playText: 'Lejátszás',
    add: () => persist(key), rename: () => persist(key), select: () => persist(key), mix: () => persist(key), clips: () => persist(key),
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
  });
  async function openLocal() {
    const song = rec.song(), key = 'karaoke-rows:' + song;
    store = null; previews.clear(); marked.clear(); history.length = 0; piece = null; search.value = ''; set({});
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
    point, toggleSelectAll, clearSelection, edit, undo, pieces, pieceAt, grab, letGo, removePiece, chosen, moved, bake,
    isSelected: id => selection().has(id),
    audible: id => { const r = state.rows.find(x => x.id === id); return !!r && heard(state.rows)(r); },
    all: () => state.rows,
    // the rows in view order, narrowed by the search
    list: () => shown,
    selected: () => state.selected,
    use: next => { store = next; previews.clear(); marked.clear(); history.length = 0; piece = null; refresh(); },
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
    live: id => { live = id; },
    paint: (id, first, values) => {
      if (!state.rows.some(r => r.id === id)) return;
      write(preview(id), first, values);
      app.redraw();
    },
  };
}

if (typeof module !== 'undefined') module.exports = { rowFile, matching, heard, edited, shifted, withStretch, within };
else Object.assign(window, { vocalRows, ROW_HEIGHT });
}
