// The producer's downloads: every row as its own file in a ZIP, and the vocals mixed into one file.
{
const LOUDEST = .999;

// little-endian fields given as [size in bytes, value]
const fields = (...list) => new Uint8Array(list.flatMap(([size, value]) => Array.from({ length: size }, (_, i) => value >>> 8 * i & 255)));

// Collects files into a ZIP, one at a time. They are compressed, so the silence in front of a row takes no room
function zipper(now = new Date()) {
  const parts = [], index = [];
  let offset = 0;
  const date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate();
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1;
  return {
    async add(name, data) {
      // a gzip stream holds what a ZIP needs: after 10 bytes the compressed data, then its checksum and a length
      const gzip = await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const body = gzip.slice(10, -8), crc = new DataView(await gzip.slice(-8).arrayBuffer()).getUint32(0, true);
      const label = new TextEncoder().encode(name);
      // version 20, names in UTF-8, compressed with deflate
      const shared = [[2, 20], [2, 0x800], [2, 8], [2, time], [2, date], [4, crc], [4, body.size], [4, data.byteLength], [2, label.length], [2, 0]];
      const header = fields([4, 0x04034b50], ...shared);
      index.push(fields([4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), label);
      parts.push(header, label, body);
      offset += header.length + label.length + body.size;
      if (offset > 4e9) throw Error('A ZIP-fájl nagyobb lenne 4 GB-nál');
    },
    finish() {
      const size = index.reduce((sum, p) => sum + p.length, 0), count = index.length / 2;
      const end = fields([4, 0x06054b50], [2, 0], [2, 0], [2, count], [2, count], [4, size], [4, offset], [2, 0]);
      return new Blob([...parts, ...index, end], { type: 'application/zip' });
    },
  };
}

// Adds mono rows into one track that starts where the song starts. frames: the length of the song
function mixer(frames, rate) {
  let out = new Float32Array(frames);
  const top = () => { let peak = 0; for (const x of out) if (Math.abs(x) > peak) peak = Math.abs(x); return peak; };
  return {
    // at: the song position where the samples begin, in seconds
    add(samples, at, gain = 1) {
      const start = Math.round(at * rate), end = start + samples.length;
      if (end > out.length) { const longer = new Float32Array(end); longer.set(out); out = longer; }
      for (let i = 0; i < samples.length; i++) out[start + i] += samples[i] * gain;
    },
    peak: top,
    // the whole mix is turned down if its loudest point would clip
    finish(peak = top()) {
      if (peak > LOUDEST) for (let i = 0; i < out.length; i++) out[i] *= LOUDEST / peak;
      return out;
    },
  };
}

// app: { rows, rec, name() of the song, beats() [{name,data}] the beats to go with the rows, download(name,data,type), toast }
function downloads(app) {
  let working = false;
  async function run(job) {
    if (working) return app.toast('Még készül az előző letöltés');
    working = true;
    try { await job(); }
    catch (e) { app.toast(e.message); }
    working = false;
  }
  const naming = (i, tracks) => app.toast(`Sáv előkészítése: ${i + 1} / ${tracks.length}…`);
  return {
    // every recorded row, muted or not, each starting where the song starts
    allRows: () => run(async () => {
      const tracks = app.rows.tracks();
      if (!tracks.length) throw Error('Még nincs felvétel');
      const zip = zipper();
      // the beat or beats go in first, as they were uploaded
      for (const beat of await app.beats()) {
        try { await zip.add(beat.name, beat.data); }
        catch (e) { throw Error(`„${beat.name}” nem került be: ${e.message}`); }
      }
      for (const [i, track] of tracks.entries()) {
        naming(i, tracks);
        try { await zip.add(track.file, await app.rec.rowData(track)); }
        catch (e) { throw Error(`„${track.file}” nem került be: ${e.message}`); }
      }
      app.download(`${app.name() || 'dal'} sávok.zip`, zip.finish(), 'application/zip');
    }),
    // the rows that are heard, together in one file without the beat
    vocals: () => run(async () => {
      const tracks = app.rows.tracks().filter(t => t.audible);
      if (!tracks.length) throw Error('Minden felvett sáv némítva van');
      app.toast('Ének keverése…');
      const data = await app.rec.vocalsData(tracks, i => naming(i, tracks));
      app.download(`${app.name() || 'dal'} ének.wav`, data, 'audio/wav');
    }),
  };
}

if (typeof module !== 'undefined') module.exports = { zipper, mixer };
else Object.assign(window, { downloads, mixer });
}
