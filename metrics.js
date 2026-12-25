// 音質與碼流指標。STOI / ESTOI 依照 pystoi (MIT, Manuel Pariente) 的做法移植。
import { RATE, FRAME, CODES_PER_FRAME, BITS_PER_CODE } from "./constants.js";

export const N_FFT = 1024, HOP = 256;
const N_MELS = 80, FLOOR = 1e-9, EPS = 2 ** -52;

class FFT {
  constructor(size) {
    this.size = size;
    this.re = new Float64Array(size);
    this.im = new Float64Array(size);
    this.cos = Float64Array.from({ length: size / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / size));
    this.sin = Float64Array.from({ length: size / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / size));
    const bits = Math.log2(size);
    this.reverse = Uint32Array.from({ length: size }, (_, i) => {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      return r;
    });
  }

  /** x 從 at 開始乘上 window，不足補零；回傳功率譜 (size/2+1)。 */
  power(x, at, window, out) {
    const { size, re, im, cos, sin, reverse } = this;
    for (let i = 0; i < size; i++) {
      const j = reverse[i];
      re[i] = j < window.length ? (x[at + j] ?? 0) * window[j] : 0;
      im[i] = 0;
    }
    for (let half = 1; half < size; half *= 2) {
      const stride = size / (2 * half);
      for (let k = 0; k < half; k++) {
        const wr = cos[k * stride], wi = sin[k * stride];
        for (let a = k; a < size; a += 2 * half) {
          const b = a + half, tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    for (let i = 0; i <= size / 2; i++) out[i] = re[i] * re[i] + im[i] * im[i];
    return out;
  }
}

const hann = (n, period) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + (period === n ? 0 : 1))) / period));

const mainFFT = new FFT(N_FFT), mainWindow = hann(N_FFT, N_FFT);
const BINS = N_FFT / 2 + 1;
const windowScale = (2 / mainWindow.reduce((a, b) => a + b)) ** 2;

/** 各幀功率譜接成一維陣列；滿刻度正弦約為 0 dB。 */
export function powerSpectrum(x) {
  const frames = Math.max(1, Math.floor((x.length - N_FFT) / HOP) + 1);
  const data = new Float32Array(frames * BINS), row = new Float64Array(BINS);
  for (let f = 0; f < frames; f++) {
    mainFFT.power(x, f * HOP, mainWindow, row);
    for (let i = 0; i < BINS; i++) data[f * BINS + i] = row[i] * windowScale;
  }
  return { data, frames, bins: BINS };
}

const melFilters = (() => {
  const toHz = (m) => 700 * (10 ** (m / 2595) - 1);
  const top = 2595 * Math.log10(1 + RATE / 2 / 700);
  const edge = (i) => toHz((top * i) / (N_MELS + 1));
  return Array.from({ length: N_MELS }, (_, m) => {
    const [a, b, c] = [edge(m), edge(m + 1), edge(m + 2)], weights = [];
    for (let i = 0; i < BINS; i++) {
      const f = (i * RATE) / N_FFT, w = Math.min((f - a) / (b - a), (c - f) / (c - b));
      if (w > 0) weights.push([i, w]);
    }
    return weights;
  });
})();

export function levelDb(x) {
  let sum = 0;
  for (const v of x) sum += v * v;
  return x.length ? 10 * Math.log10(sum / x.length + 1e-12) : -120;
}

// ---- STOI ----
const S_FRAME = 256, S_HOP = 128, S_FFT = 512, S_RATE = 10000, S_BANDS = 15, S_SEGMENT = 30;
const stoiFFT = new FFT(S_FFT), stoiWindow = hann(S_FRAME, S_FRAME + 1);

const bands = Array.from({ length: S_BANDS }, (_, k) => {
  const nearest = (f) => {
    let best = 0;
    for (let i = 1; i <= S_FFT / 2; i++) {
      if (Math.abs((i * S_RATE) / S_FFT - f) < Math.abs((best * S_RATE) / S_FFT - f)) best = i;
    }
    return best;
  };
  return [nearest(150 * 2 ** ((2 * k - 1) / 6)), nearest(150 * 2 ** ((2 * k + 1) / 6))];
});

const UP = 5, DOWN = 12;            // 24 kHz → 10 kHz
const resampler = (() => {
  const i0 = (x) => {
    let sum = 1, term = 1;
    for (let k = 1; term > sum * 1e-17; k++) sum += term *= (x / (2 * k)) ** 2;
    return sum;
  };
  const cutoff = 1 / (2 * DOWN), length = Math.ceil((60 - 8) / (28.714 * (cutoff / 10)));
  const beta = 0.1102 * (60 - 8.7), taps = new Float64Array(2 * length + 1);
  for (let t = -length; t <= length; t++) {
    const a = 2 * cutoff * t * Math.PI;
    taps[t + length] = (a ? Math.sin(a) / a : 1) * i0(beta * Math.sqrt(1 - (t / length) ** 2));
  }
  const sum = taps.reduce((a, b) => a + b);
  return { length, taps: taps.map((v) => (v * UP) / sum) };
})();

function resample(x) {
  const { length, taps } = resampler, out = new Float64Array(Math.ceil((x.length * UP) / DOWN));
  for (let m = 0; m < out.length; m++) {
    const t = m * DOWN;
    const first = Math.max(0, Math.ceil((t - length) / UP)), last = Math.min(x.length - 1, Math.floor((t + length) / UP));
    let sum = 0;
    for (let n = first; n <= last; n++) sum += x[n] * taps[t - UP * n + length];
    out[m] = sum;
  }
  return out;
}

/** 只依原音判斷並移除無聲的幀，兩段同步處理。 */
function removeSilence(x, y) {
  const energies = [];
  for (let at = 0; at < x.length - S_FRAME; at += S_HOP) {
    let sum = 0;
    for (let i = 0; i < S_FRAME; i++) sum += (stoiWindow[i] * x[at + i]) ** 2;
    energies.push(20 * Math.log10(Math.sqrt(sum) + EPS));
  }
  const limit = energies.reduce((a, b) => Math.max(a, b), -Infinity) - 40;
  const kept = energies.flatMap((e, f) => (e > limit ? [f * S_HOP] : []));
  return [x, y].map((signal) => {
    const out = new Float64Array(kept.length ? (kept.length - 1) * S_HOP + S_FRAME : 0);
    kept.forEach((at, f) => {
      for (let i = 0; i < S_FRAME; i++) out[f * S_HOP + i] += stoiWindow[i] * signal[at + i];
    });
    return out;
  });
}

function bandEnergies(x) {
  const rows = bands.map(() => []), power = new Float64Array(S_FFT / 2 + 1);
  for (let at = 0; at < x.length - S_FRAME; at += S_HOP) {
    stoiFFT.power(x, at, stoiWindow, power);
    bands.forEach(([low, high], b) => {
      let sum = 0;
      for (let i = low; i < high; i++) sum += power[i];
      rows[b].push(Math.sqrt(sum));
    });
  }
  return rows;
}

const norm = (v) => Math.sqrt(v.reduce((s, a) => s + a * a, 0));

function centre(v) {
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const out = v.map((a) => a - mean), size = norm(out) + EPS;
  return out.map((a) => a / size);
}

function rowColumn(segment) {
  const rows = segment.map(centre);
  const columns = rows[0].map((_, n) => centre(rows.map((row) => row[n])));
  return columns;
}

const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

function stoiScores(x, y) {
  const [xs, ys] = removeSilence(resample(x), resample(y));
  const X = bandEnergies(xs), Y = bandEnergies(ys), frames = X[0].length;
  if (frames < S_SEGMENT) return { stoi: null, estoi: null };
  const clip = 1 + 10 ** (15 / 20);
  let stoi = 0, estoi = 0, count = 0;
  for (let m = 0; m + S_SEGMENT <= frames; m++, count++) {
    const xSeg = X.map((row) => row.slice(m, m + S_SEGMENT)), ySeg = Y.map((row) => row.slice(m, m + S_SEGMENT));
    xSeg.forEach((row, b) => {
      const gain = norm(row) / (norm(ySeg[b]) + EPS);
      stoi += dot(centre(row), centre(ySeg[b].map((v, i) => Math.min(v * gain, row[i] * clip))));
    });
    const xn = rowColumn(xSeg), yn = rowColumn(ySeg);
    xn.forEach((column, n) => { estoi += dot(column, yn[n]); });
  }
  return { stoi: stoi / (count * S_BANDS), estoi: estoi / (count * S_SEGMENT) };
}

/** 兩段音訊必須已對齊；聲音太少時回傳 null。 */
export function quality(reference, decoded) {
  const n = Math.min(reference.length, decoded.length);
  const x = reference.subarray(0, n), y = decoded.subarray(0, n);
  const px = powerSpectrum(x), py = powerSpectrum(y);
  const energy = Array.from({ length: px.frames }, (_, f) => {
    let sum = 0;
    for (let i = 0; i < BINS; i++) sum += px.data[f * BINS + i];
    return 10 * Math.log10(sum + 1e-12);
  });
  const limit = Math.max(energy.reduce((a, b) => Math.max(a, b), -Infinity) - 40, -75);
  const active = energy.flatMap((e, f) => (e > limit ? [f] : []));
  if (active.length * HOP < 0.5 * RATE) return null;
  let lsd = 0, mel = 0;
  for (const f of active) {
    const at = f * BINS;
    let sum = 0;
    for (let i = 0; i < BINS; i++) {
      sum += (10 * Math.log10((px.data[at + i] + FLOOR) / (py.data[at + i] + FLOOR))) ** 2;
    }
    lsd += Math.sqrt(sum / BINS);
    for (const filter of melFilters) {
      let a = FLOOR, b = FLOOR;
      for (const [i, w] of filter) { a += px.data[at + i] * w; b += py.data[at + i] * w; }
      mel += Math.abs(10 * Math.log10(a / b)) / N_MELS;
    }
  }
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += x[i] / n; my += y[i] / n; }
  let xx = 0, xy = 0, yy = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] - mx, b = y[i] - my;
    xx += a * a; xy += a * b; yy += b * b;
  }
  const target = (xy * xy) / (xx + 1e-12);
  return {
    mel_db: mel / active.length, lsd_db: lsd / active.length,
    si_sdr_db: 10 * Math.log10((target + 1e-12) / (Math.max(0, yy - target) + 1e-12)),
    level_diff_db: levelDb(y) - levelDb(x), ...stoiScores(x, y),
  };
}

/** 各層碼本用到幾種碼，以及依出現頻率估計的位元率 (樣本少時會低估)。 */
export function codeStats(codes, layers) {
  const used = [];
  let entropyBps = 0;
  codes.forEach((layer, index) => {
    const counts = new Map();
    for (const code of layer) counts.set(code, (counts.get(code) ?? 0) + 1);
    used.push(counts.size);
    if (index >= layers) return;
    let entropy = 0;
    for (const c of counts.values()) entropy -= (c / layer.length) * Math.log2(c / layer.length);
    entropyBps += (Math.min(entropy, BITS_PER_CODE) * CODES_PER_FRAME[index] * RATE) / FRAME;
  });
  return { used, entropy_bps: entropyBps };
}
