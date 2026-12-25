// SNAC 編碼端與解碼端。兩端只交換 codes，所以位元率與延遲都符合真實傳輸的情況。
import * as ort from "./vendor/ort.wasm.min.mjs";
import { FRAME, CODES_PER_FRAME } from "./constants.js";

const CONTEXT = 3;            // 前文大幀數，已涵蓋模型的感受野
const FADE = 240;             // 接縫交叉淡化 10 ms
const STEP = 8;               // 編碼器前段每格特徵的取樣點數
const CHANNELS = 192;         // 編碼器前段的特徵維度
const MARGIN = 256;           // 編碼器前段單側需要的取樣點數 (實際約 130)
const LONG_BLOCK = 12;        // 整段處理時每次的大幀數

ort.env.wasm.wasmPaths = new URL("./vendor/", import.meta.url).href;

const scalar = (value) => new ort.Tensor("int64", BigInt64Array.of(BigInt(value)), []);

export async function createSession(bytes, threads) {
  ort.env.wasm.numThreads = threads;
  return ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
}

function appendCodes(old, add, drop) {
  return add.map((layer, i) => {
    const kept = old ? old[i].subarray(drop * CODES_PER_FRAME[i]) : new BigInt64Array(0);
    const merged = new BigInt64Array(kept.length + layer.length);
    merged.set(kept);
    merged.set(layer, kept.length);
    return merged;
  });
}

export class Encoder {
  constructor(front, back) {
    this.front = front;
    this.back = back;
  }

  /** audio 的第一點對應 start (大幀)；回傳 [from, to) 大幀的特徵。 */
  async features(audio, start, from, to) {
    const begin = Math.max(0, (from - start) * FRAME - MARGIN);
    const end = Math.min(audio.length, (to - start) * FRAME + MARGIN);
    const part = audio.slice(begin, end);
    const offset = ((from - start) * FRAME - begin) / STEP;
    const out = await this.front.run({
      audio: new ort.Tensor("float32", part, [1, 1, part.length]),
      begin: scalar(offset), end: scalar(offset + ((to - from) * FRAME) / STEP),
    });
    return out.features.data;
  }

  /** 特徵 → 第 from 到 to 大幀 (相對位置) 的三層碼。 */
  async quantize(features, from, to) {
    const out = await this.back.run({
      features: new ort.Tensor("float32", features, [1, CHANNELS, features.length / CHANNELS]),
    });
    return [out.c0, out.c1, out.c2].map((t, i) =>
      t.data.slice(from * CODES_PER_FRAME[i], to * CODES_PER_FRAME[i]));
  }

  async encodeLong(audio, progress) {
    const frames = Math.ceil(audio.length / FRAME);
    const padded = new Float32Array(frames * FRAME);
    padded.set(audio);
    let codes = null;
    for (let start = 0; start < frames; start += LONG_BLOCK) {
      const first = Math.max(0, start - CONTEXT), stop = Math.min(frames, start + LONG_BLOCK);
      const last = Math.min(frames, stop + CONTEXT);
      const features = await this.features(padded, 0, first, last);
      codes = appendCodes(codes, await this.quantize(features, start - first, stop - first), 0);
      progress?.(stop / frames);
    }
    return codes;
  }
}

/** 串流編碼：每次處理 chunk 大幀，並等待 look 大幀的後文。前文特徵會快取，不重算。 */
export class StreamEncoder {
  constructor(encoder, chunk, look) {
    Object.assign(this, { encoder, chunk, look });
    this.audio = new Float32Array(0);
    this.audioStart = 0;            // 單位：大幀
    this.cache = [];                // 每個大幀一份特徵，已確定不會再變
    this.cacheStart = 0;
    this.encoded = 0;
  }

  push(block) {
    const merged = new Float32Array(this.audio.length + block.length);
    merged.set(this.audio);
    merged.set(block, this.audio.length);
    this.audio = merged;
  }

  get ready() {
    return this.audioStart * FRAME + this.audio.length >= (this.encoded + this.chunk + this.look) * FRAME;
  }

  async step() {
    const from = this.cacheStart + this.cache.length;
    const end = this.encoded + this.chunk, last = end + this.look;
    const audio = this.audio.subarray(0, (last - this.audioStart) * FRAME);
    const fresh = await this.encoder.features(audio, this.audioStart, from, last);
    const size = FRAME / STEP, count = last - from;
    for (let f = 0; f < count; f++) {
      const part = new Float32Array(CHANNELS * size);
      for (let c = 0; c < CHANNELS; c++) {
        const at = (c * count + f) * size;
        part.set(fresh.subarray(at, at + size), c * size);
      }
      this.cache.push(part);
    }
    const total = this.cache.length, joined = new Float32Array(CHANNELS * size * total);
    this.cache.forEach((part, f) => {
      for (let c = 0; c < CHANNELS; c++) {
        joined.set(part.subarray(c * size, (c + 1) * size), (c * total + f) * size);
      }
    });
    const start = this.encoded;
    const codes = await this.encoder.quantize(joined, start - this.cacheStart, end - this.cacheStart);
    this.encoded = end;
    this.cache.pop();               // 最後一格的右緣還缺後文，下次重算
    const drop = Math.max(0, end - CONTEXT - this.cacheStart);
    this.cache.splice(0, drop);
    this.cacheStart += drop;
    // 保留一個大幀，供下次前段計算的左側邊界使用
    const keepFrom = Math.max(0, this.cacheStart + this.cache.length - 1);
    this.audio = this.audio.slice((keepFrom - this.audioStart) * FRAME);
    this.audioStart = keepFrom;
    return { start, codes };
  }
}

export class Decoder {
  constructor(session) {
    this.session = session;
  }

  /** 解出 codes 中第 begin 到 end 個取樣點；startFrame 是第一幀的絕對位置。 */
  async decode(codes, layers, startFrame, begin, end) {
    const [c0, c1, c2] = codes.map((c) => new ort.Tensor("int64", c, [1, c.length]));
    const out = await this.session.run({
      c0, c1, c2,
      gains: new ort.Tensor("float32", Float32Array.of(1, +(layers > 1), +(layers > 2)), [3]),
      start_frame: scalar(startFrame), begin: scalar(begin), end: scalar(end),
    });
    return out.audio.data;
  }

  async decodeLong(codes, layers, length, progress) {
    const frames = codes[0].length, audio = new Float32Array(frames * FRAME);
    for (let start = 0; start < frames; start += LONG_BLOCK) {
      const first = Math.max(0, start - CONTEXT), stop = Math.min(frames, start + LONG_BLOCK);
      const window = codes.map((c, i) =>
        c.slice(first * CODES_PER_FRAME[i], (stop + CONTEXT) * CODES_PER_FRAME[i]));
      audio.set(await this.decode(window, layers, first, (start - first) * FRAME, (stop - first) * FRAME),
        start * FRAME);
      progress?.(stop / frames);
    }
    return audio.slice(0, length);
  }
}

export class StreamDecoder {
  constructor(decoder, look, layers) {
    Object.assign(this, { decoder, look, layers });
    this.codes = null;
    this.start = 0;                 // codes 的起點，單位：大幀
    this.decoded = 0;
    this.tail = null;
  }

  /** 收到新的 codes；回傳新解出的音訊，還在等後文時回傳 null。 */
  async push(codes) {
    this.codes = appendCodes(this.codes, codes, 0);
    const from = this.decoded, to = this.start + this.codes[0].length - this.look;
    if (to <= from) return null;
    const begin = (from - this.start) * FRAME, size = (to - from) * FRAME;
    const out = await this.decoder.decode(this.codes, this.layers, this.start, begin, begin + size + FADE);
    const audio = out.slice(0, size);
    if (this.tail) {
      for (let i = 0; i < FADE; i++) {
        const w = i / (FADE - 1);
        audio[i] = audio[i] * w + this.tail[i] * (1 - w);
      }
    }
    this.tail = out.slice(size);
    this.decoded = to;
    const drop = Math.max(0, to - CONTEXT - this.start);
    this.codes = this.codes.map((c, i) => c.slice(drop * CODES_PER_FRAME[i]));
    this.start += drop;
    return { start: from * FRAME, audio };
  }
}
