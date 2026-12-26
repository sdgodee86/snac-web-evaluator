// 編碼端與解碼端各用一個 Worker 執行這個檔案，同時運算。
import { createSession, Encoder, StreamEncoder, Decoder, StreamDecoder } from "./codec.js";
import { FRAME, RATE } from "./constants.js";

let role, encoder, decoder;
let live = null;

async function init({ models, threads }) {
  if (role === "encoder") {
    encoder = new Encoder(await createSession(models.front, threads), await createSession(models.back, threads));
    await encoder.encodeLong(new Float32Array(4 * FRAME));        // 暖機
  } else {
    decoder = new Decoder(await createSession(models.decoder, threads));
    await decoder.decodeLong([4, 8, 16].map((n) => new BigInt64Array(n)), 3, FRAME);
  }
}

// ---- 即時：編碼端 ----
function startEncoder({ chunk, look, input, output }) {
  const session = { chunk, look, input, output, pending: [], base: 0, taken: 0, epoch: 0, busy: false };
  session.stream = new StreamEncoder(encoder, chunk, look);
  live = session;
  input.onmessage = ({ data }) => {
    session.pending.push(data);
    if (!session.busy) pumpEncoder(session);
  };
}

async function pumpEncoder(session) {
  session.busy = true;
  try {
    while (live === session && (session.pending.length || session.stream.ready)) {
      let waiting = 0;
      for (const block of session.pending) waiting += block.length;
      if (waiting > session.chunk * FRAME + 1.5 * RATE) {
        // 裝置跟不上即時：丟掉積壓，否則延遲會無限增加
        session.taken += waiting;
        session.pending = [];
        session.base = session.taken;
        session.epoch++;
        session.stream = new StreamEncoder(encoder, session.chunk, session.look);
        postMessage({ type: "dropped" });
        continue;
      }
      for (const block of session.pending) {
        session.stream.push(block);
        session.taken += block.length;
      }
      session.pending = [];
      if (!session.stream.ready) break;
      const begin = performance.now();
      const { codes } = await session.stream.step();
      const ms = performance.now() - begin;
      if (live !== session) break;
      session.output.postMessage({ codes, base: session.base, epoch: session.epoch });
      postMessage({ type: "encoded", codes, ms });
    }
  } catch (error) {
    postMessage({ type: "error", message: String(error?.message ?? error) });
  }
  session.busy = false;
}

// ---- 即時：解碼端 ----
function startDecoder({ look, layers, input, output }) {
  const session = { input, output, layers };
  let stream = null, epoch = -1, chain = Promise.resolve();
  live = session;
  input.onmessage = ({ data }) => {
    chain = chain.then(async () => {
      if (live !== session) return;
      if (data.epoch !== epoch) {
        epoch = data.epoch;
        stream = new StreamDecoder(decoder, look, layers);
      }
      stream.layers = session.layers;
      const begin = performance.now();
      const result = await stream.push(data.codes);
      if (!result || live !== session) return;
      postMessage({ type: "decoded", ms: performance.now() - begin });
      output.postMessage({ start: data.base + result.start, audio: result.audio, epoch });
    }).catch((error) => postMessage({ type: "error", message: String(error?.message ?? error) }));
  };
}

function stop() {
  live?.input.close();
  live?.output.close();
  live = null;
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    let result;
    if (type === "init") {
      role = data.role;
      await init(data);
    } else if (type === "encode") {
      const begin = performance.now();
      const codes = await encoder.encodeLong(data.audio);
      result = { codes, ms: performance.now() - begin };
    } else if (type === "decode") {
      const begin = performance.now();
      const audio = await decoder.decodeLong(data.codes, data.layers, data.length);
      result = { audio, ms: performance.now() - begin };
    } else if (type === "start") {
      (role === "encoder" ? startEncoder : startDecoder)(data);
    } else if (type === "layers") {           // 通話中換位元率
      if (live) live.layers = data.layers;
    } else if (type === "stop") {
      stop();
    }
    postMessage({ type: "reply", id, result });
  } catch (error) {
    postMessage({ type: "reply", id, error: String(error?.message ?? error) });
  }
};
