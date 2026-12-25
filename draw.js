import { RATE } from "./constants.js";
import { powerSpectrum, HOP, N_FFT } from "./metrics.js";

const LEFT = 34, BOTTOM = 18, AXIS = "#444", LABEL = "#9a9a9a";
const STOPS = [[0, 0, 4], [87, 16, 110], [188, 55, 84], [249, 142, 9], [252, 255, 164]];
const COLOURS = Uint32Array.from({ length: 256 }, (_, i) => {
  const at = (i / 255) * (STOPS.length - 1), k = Math.min(STOPS.length - 2, Math.floor(at));
  const [r, g, b] = STOPS[k].map((v, c) => Math.round(v + (STOPS[k + 1][c] - v) * (at - k)));
  return (255 << 24) | (b << 16) | (g << 8) | r;
});

function prepare(canvas) {
  const ratio = Math.min(2, devicePixelRatio || 1);
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
  const g = canvas.getContext("2d");
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.fillStyle = "#000";
  g.fillRect(0, 0, width, height);
  g.font = "11px system-ui, sans-serif";
  return { g, x: LEFT, y: 6, w: Math.max(1, width - LEFT - 4), h: Math.max(1, height - BOTTOM - 6) };
}

function axes({ g, x, y, w, h }, seconds, labels) {
  g.strokeStyle = AXIS;
  g.strokeRect(x - 0.5, y - 0.5, w + 1, h + 1);
  g.fillStyle = LABEL;
  g.textAlign = "right";
  g.textBaseline = "middle";
  for (const [text, at] of labels) g.fillText(text, x - 5, y + h * at);
  g.textAlign = "center";
  g.textBaseline = "top";
  const step = [1, 2, 5, 10].find((s) => (w * s) / seconds > 34) ?? 10;
  for (let t = 0; t <= seconds; t += step) g.fillText(t ? String(t) : "0 秒", x + (w * t) / seconds + (t ? 0 : 8), y + h + 4);
}

function cursorLine({ g, x, y, w, h }, seconds, cursor) {
  if (cursor == null) return;
  g.fillStyle = "#fff";
  g.fillRect(x + (w * cursor) / seconds, y, 1, h);
}

export function drawWave(canvas, audio, seconds, colour, cursor) {
  const box = prepare(canvas), { g, x, y, w, h } = box;
  axes(box, seconds, [["1", 0.03], ["0", 0.5], ["-1", 0.97]]);
  g.fillStyle = colour;
  const perPixel = (seconds * RATE) / w;
  for (let px = 0; px < w; px++) {
    const from = Math.floor(px * perPixel), to = Math.min(audio.length, Math.floor((px + 1) * perPixel) + 1);
    if (from >= audio.length) break;
    let low = 1, high = -1;                 // 取最小與最大值，才不會漏掉尖峰
    for (let i = from; i < to; i++) {
      if (audio[i] < low) low = audio[i];
      if (audio[i] > high) high = audio[i];
    }
    const top = y + (h * (1 - Math.min(1, high))) / 2, bottom = y + (h * (1 - Math.max(-1, low))) / 2;
    g.fillRect(x + px, top, 1, Math.max(1, bottom - top));
  }
  cursorLine(box, seconds, cursor);
}

/** 先轉成影像；播放游標移動時不必重算頻譜。 */
export function spectrogram(audio) {
  if (audio.length < N_FFT) return null;
  const { data, frames, bins } = powerSpectrum(audio);
  const canvas = new OffscreenCanvas(frames, bins), g = canvas.getContext("2d");
  const image = g.createImageData(frames, bins), pixels = new Uint32Array(image.data.buffer);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < bins; i++) {
      const db = 10 * Math.log10(data[f * bins + i] + 1e-12);
      pixels[(bins - 1 - i) * frames + f] = COLOURS[Math.max(0, Math.min(255, Math.round(((db + 90) / 70) * 255)))];
    }
  }
  g.putImageData(image, 0, 0);
  return { canvas, seconds: (frames * HOP) / RATE };
}

export function drawSpectrogram(canvas, picture, seconds, cursor) {
  const box = prepare(canvas), { g, x, y, w, h } = box;
  if (picture) g.drawImage(picture.canvas, x, y, Math.min(w, (w * picture.seconds) / seconds), h);
  axes(box, seconds, [["12k", 0.03], ["8k", 1 / 3], ["4k", 2 / 3], ["0", 0.97]]);
  cursorLine(box, seconds, cursor);
}
