// Karaoke view: the line being sung (or coming up) and the one after it. Each word fills while it is sung.
{
const GAP = 3;       // a silence this long always starts a new line
const SOFT_GAP = 1.2; // the same for lyrics that carry no line breaks
const EARLY = 6;     // how long before its start a line appears after a long break
const COUNT = 3;     // countdown before an entry that follows a break at least this long

// words: [{text,s,e,br?}] sorted by time; sceneOf(word) gives its scene number or -1.
function karaokeLines(words, sceneOf) {
  const marked = words.some(w => w.br), max = marked ? 80 : 38, lines = [];
  let line = null, scene, chars = 0;
  words.forEach(w => {
    const sc = sceneOf(w), prev = line && line.words.at(-1);
    if (!prev || w.br || sc !== scene || w.s - prev.e > (marked ? GAP : SOFT_GAP) ||
        chars + w.text.length > max || (!marked && /[.!?…]$/.test(prev.text))) {
      lines.push(line = { words: [] });
      chars = 0;
    }
    line.words.push(w);
    scene = sc;
    chars += w.text.length + 1;
  });
  lines.forEach(l => { l.start = l.words[0].s; l.end = Math.max(...l.words.map(w => w.e)); });
  return lines;
}

// What to show at time t: the current line's index, whether it is on screen yet, and the countdown.
function karaokeState(lines, t) {
  const i = lines.findIndex((l, n) => t < (lines[n + 1] ? Math.min(l.end + .4, lines[n + 1].start) : l.end + 1.5));
  if (i < 0) return { i: -1, shown: false, wait: 0 };
  const l = lines[i], from = i ? lines[i - 1].end : 0, wait = l.start - t;
  return { i, shown: wait <= EARLY, wait: l.start - from >= COUNT && wait > 0 && wait <= COUNT ? wait : 0 };
}

function karaokeView(el) {
  el.innerHTML = '<div class="k-count" aria-hidden="true"></div><div class="k-line k-now"></div><div class="k-line k-next"></div>';
  const [count, now, next] = el.children;
  let lines = [], read = 0, key = '', spans = [];
  const span = w => { const s = document.createElement('span'); s.textContent = w.text; return s; };
  const put = (box, line) => {
    const s = line ? line.words.map(span) : [];
    box.replaceChildren(...s.flatMap(x => [x, ' ']));
    return s;
  };
  return (words, sceneOf, t) => {
    // lyrics only change on load or edit, so the lines are rebuilt a few times a second, not every frame
    if (performance.now() - read > 250) { read = performance.now(); lines = karaokeLines(words, sceneOf); }
    const st = karaokeState(lines, t), cur = lines[st.i], after = lines[st.i + 1];
    const visible = st.shown ? cur : null, upcoming = st.shown && after && after.start - cur.end <= EARLY ? after : null;
    const k = [visible, upcoming].map(l => l ? l.start + l.words.map(w => w.text).join(' ') : '').join('|') + (st.i < 0);
    if (k !== key) {
      key = k;
      spans = put(now, visible);
      put(next, upcoming);
      if (!visible && st.i >= 0) now.textContent = '♪';
    }
    spans.forEach((s, n) => {
      const w = visible.words[n], p = Math.min(1, Math.max(0, (t - w.s) / Math.max(.01, w.e - w.s)));
      s.style.setProperty('--p', (p * 100).toFixed(1) + '%');
    });
    count.textContent = st.wait ? '● '.repeat(Math.ceil(st.wait)).trim() : '';
  };
}

if (typeof module !== 'undefined') module.exports = { karaokeLines, karaokeState };
else window.karaokeView = karaokeView;
}
