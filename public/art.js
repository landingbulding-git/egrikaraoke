// The artwork behind the lyrics, drawn here so it needs no image file: a copper microphone dissolving into sound waves.
// Drawn once at a fixed size; the page crops it to fit.
{
function draw(cv) {
  const W = cv.width = 1600, H = cv.height = 1000;
  const src = document.createElement('canvas');
  src.width = W; src.height = H;
  const c = src.getContext('2d'), cx = W / 2, top = 70;
  const metal = (x0, x1) => {
    const g = c.createLinearGradient(x0, 0, x1, 0);
    ['#3b150b', '#8f3d1d', '#f2a86b', '#ffe3bd', '#b85a2c', '#5a2312', '#d8854b', '#2a0f08'].forEach((k, i, a) => g.addColorStop(i / (a.length - 1), k));
    return g;
  };
  const box = (x, y, w, h, r, fill) => { c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = fill; c.fill(); };
  const w = 300, h = 470;
  box(cx - w / 2, top, w, h, w / 2, metal(cx - w / 2, cx + w / 2));
  // the grille
  c.save(); c.beginPath(); c.roundRect(cx - w / 2, top, w, h, w / 2); c.clip();
  c.strokeStyle = '#2b0f0766'; c.lineWidth = 2;
  for (let i = -30; i < 40; i++) {
    for (const side of [-1, 1]) {
      c.beginPath(); c.moveTo(cx + side * w + i * 18, top); c.lineTo(cx + side * w + i * 18 - side * h * .7, top + h); c.stroke();
    }
  }
  c.restore();
  box(cx - w * .56, top + h * .55, w * 1.12, 45, 8, metal(cx + w * .6, cx - w * .6));
  c.lineWidth = 22; c.strokeStyle = metal(cx - w * .8, cx + w * .8);
  c.beginPath(); c.arc(cx, top + h * .62, w * .68, .12, Math.PI - .12); c.stroke();
  box(cx - 35, top + h * .62 + w * .66, 70, H, 8, metal(cx - 35, cx + 35));

  const o = cv.getContext('2d');
  const sky = o.createLinearGradient(0, 0, W * .3, H);
  sky.addColorStop(0, '#6b929a'); sky.addColorStop(.55, '#44707a'); sky.addColorStop(1, '#243f47');
  o.fillStyle = sky; o.fillRect(0, 0, W, H);
  const glow = o.createRadialGradient(cx, H * .3, 0, cx, H * .3, H * .75);
  glow.addColorStop(0, '#ffcf9a40'); glow.addColorStop(1, '#ffcf9a00');
  o.fillStyle = glow; o.fillRect(0, 0, W, H);
  // the upper part is pulled sideways line by line, like a waveform
  for (let y = 0; y < H; y++) {
    const u = y / H, band = Math.exp(-(((u - .27) / .17) ** 2));
    const shift = (Math.sin(u * 118) * .7 + Math.sin(u * 47 + 1.3) * .45) * band * 130;
    const wide = W * (1 + band * (.35 + .45 * Math.max(0, Math.sin(u * 118 + 1.4))));
    o.drawImage(src, 0, y, W, 1, (W - wide) / 2 + shift, y, wide, 1);
  }
  const image = o.getImageData(0, 0, W, H), p = image.data;
  for (let i = 0; i < p.length; i += 4) {
    const grain = (Math.random() - .5) * 14;
    p[i] += grain; p[i + 1] += grain; p[i + 2] += grain;
  }
  o.putImageData(image, 0, 0);
}
window.artwork = draw;
}
