// The artwork behind the lyrics, drawn here so it needs no image file: dark, with copper and teal sound waves
// running along the top and bottom and the middle left calm for the words. Drawn once; the page crops it to fit.
{
function draw(cv) {
  const W = cv.width = 1600, H = cv.height = 1000, c = cv.getContext('2d');
  const base = c.createLinearGradient(0, 0, 0, H);
  base.addColorStop(0, '#12272d'); base.addColorStop(.5, '#0a1316'); base.addColorStop(1, '#150e0b');
  c.fillStyle = base; c.fillRect(0, 0, W, H);
  const glow = (x, y, r, colour) => {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, colour); g.addColorStop(1, colour.slice(0, 7) + '00');
    c.fillStyle = g; c.fillRect(0, 0, W, H);
  };
  glow(W * .1, H * .06, W * .5, '#3f7c8466');
  glow(W * .9, H * .96, W * .5, '#b4602f59');
  glow(W * .96, H * .1, W * .28, '#d8854b26');
  // a ribbon of fine lines, swelling in the middle of its run
  const ribbon = (y, height, turns, shift, colour) => {
    c.strokeStyle = colour;
    for (let line = 0; line < 26; line++) {
      const k = line / 25;
      c.globalAlpha = .07 + .3 * Math.sin(k * Math.PI);
      c.lineWidth = 1.4;
      c.beginPath();
      for (let x = 0; x <= W; x += 8) {
        const u = x / W, swell = .25 + .75 * Math.sin(u * Math.PI) ** 2;
        const wave = Math.sin(u * turns + shift + k * 2.1) + .45 * Math.sin(u * turns * 2.3 - shift + k * 3.4);
        c[x ? 'lineTo' : 'moveTo'](x, y + wave * height * swell + (k - .5) * height * .9);
      }
      c.stroke();
    }
    c.globalAlpha = 1;
  };
  ribbon(H * .82, 78, 9, .6, '#f0a066');
  ribbon(H * .9, 52, 13, 2.9, '#b85a2c');
  ribbon(H * .16, 56, 8, 4.2, '#6fb4b4');
  const image = c.getImageData(0, 0, W, H), p = image.data;
  for (let i = 0; i < p.length; i += 4) {
    const grain = (Math.random() - .5) * 8;
    p[i] += grain; p[i + 1] += grain; p[i + 2] += grain;
  }
  c.putImageData(image, 0, 0);
}
window.artwork = draw;
}
