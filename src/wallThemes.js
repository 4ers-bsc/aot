// Weathered concrete prison-yard walls for THE GULAG arena.
// drawFace() paints a 256×128 inner-wall canvas (tiled along each run).
// Hex ints tint the shared rampart materials in game.js.

function hash2(x, y) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

export const WALL_THEME = {
  id: "prison-concrete", name: "Prison Concrete",
  stone: 0x3a3d42, stoneEmissive: 0x0a0b0d, stone2: 0x2a2d32,
  trim: 0xc9a227, trimEmissive: 0x5a3d08,
  glow: 0xffc14a, glowEmissive: 0xff9a18,
  crystal: 0xff4a3a, crystalEmissive: 0xaa1208,
  drawFace(g, W, H) {
    const img = g.createImageData(W, H);
    const d = img.data;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const n = hash2(x * 0.17, y * 0.21);
        const n2 = hash2(x * 0.71 + 9, y * 0.63);
        const streak = hash2(Math.floor(x / 7), y * 0.04);
        let v = 78 + n * 28 + n2 * 14 - streak * 10;
        // Horizontal formwork seams.
        if (y % 32 < 2) v -= 18;
        // Vertical pour joints.
        if (x % 64 < 2) v -= 14;
        // Weather stains dripping down.
        if (hash2(Math.floor(x / 5), 3) > 0.72) v -= (y / H) * 16;
        const i = (y * W + x) * 4;
        d[i] = v + 4;
        d[i + 1] = v + 2;
        d[i + 2] = v;
        d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);

    // Hairline cracks.
    g.strokeStyle = "rgba(18,18,20,0.45)";
    g.lineWidth = 1;
    for (let k = 0; k < 9; k++) {
      let px = hash2(k, 1) * W, py = hash2(k, 2) * H;
      g.beginPath();
      g.moveTo(px, py);
      for (let s = 0; s < 5; s++) {
        px += (hash2(k, s + 3) - 0.5) * 36;
        py += hash2(k, s + 8) * 18;
        g.lineTo(px, py);
      }
      g.stroke();
    }

    // Inner bevel / coping highlight along the top edge.
    const top = g.createLinearGradient(0, 0, 0, 18);
    top.addColorStop(0, "rgba(210,214,220,0.28)");
    top.addColorStop(1, "rgba(210,214,220,0)");
    g.fillStyle = top;
    g.fillRect(0, 0, W, 18);

    // Dark recess along the base where snow meets concrete.
    const bot = g.createLinearGradient(0, H - 22, 0, H);
    bot.addColorStop(0, "rgba(0,0,0,0)");
    bot.addColorStop(1, "rgba(0,0,0,0.38)");
    g.fillStyle = bot;
    g.fillRect(0, H - 22, W, 22);
  },
};
