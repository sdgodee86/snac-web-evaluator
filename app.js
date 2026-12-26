import { RATE, FRAME, bitrate } from "./constants.js";
import { drawWave, drawSpectrogram, spectrogram } from "./draw.js";
import { levelDb, codeStats } from "./metrics.js";
import { zip, wav } from "./zip.js";
import { phone } from "./phone.js";

const $ = (id) => document.getElementById(id);
const COLOURS = ["#4cc9f0", "#ffb347"];
const VIEW = 5, MAX_SECONDS = 30, HISTORY = 5 * RATE;
const HOWL_DB = -8, HOWL_SECONDS = 2.5;
const MODEL_CACHE = "snac-models-1";
// 名稱, 每塊大幀數, 後文大幀數
const PRESETS = [["低延遲", 3, 1], ["平衡", 4, 1], ["最準確（同整段處理）", 4, 2]];
const TILES = [
  ["rtf", "即時率 RTF", "編碼加解碼的運算時間 ÷ 音訊時間，愈小愈好。編碼端與解碼端同時運算，各自小於 1 就能即時。"],
  ["time", "編碼 / 解碼", "即時模式是每一塊的平均運算時間；錄音模式是整段的運算時間。"],
  ["latency", "總延遲", "從麥克風到喇叭的估計延遲，含等待、運算、緩衝，以及瀏覽器回報的音效卡延遲。藍牙裝置可能更長。"],
  ["algorithm", "演算法延遲", "SNAC 需要等待後面的聲音才能編碼與解碼，再快的裝置也省不掉。"],
  ["glitches", "斷音 / 丟棄", "播放時來不及供應聲音的次數，以及因為跟不上而丟棄音訊的次數。"],
  ["bitrate", "位元率", "標稱值：每個碼 12 bit。壓縮比是相對於 24 kHz 16-bit PCM。"],
  ["stoi", "STOI 清晰度", "0 到 1，愈高表示字愈容易聽懂。"],
  ["estoi", "ESTOI", "STOI 的加強版，鑑別力較好，愈高愈好。"],
  ["mel_db", "Mel 誤差", "接近聽覺的頻譜平均誤差，愈低愈好。"],
  ["lsd_db", "頻譜距離 LSD", "各頻率的對數頻譜距離，愈低愈好。"],
  ["si_sdr_db", "SI-SDR", "波形相似度。SNAC 會重新生成波形相位，數值偏低不代表難聽，只供參考。"],
  ["codebook", "碼本使用數", "三層碼本各用到幾個不同的碼（各 4096 個）。內容愈多樣，數字愈高。"],
];

class Client {
  constructor(url, onEvent) {
    this.worker = new Worker(url, { type: "module" });
    this.waiting = new Map();
    this.next = 0;
    this.worker.onmessage = ({ data }) => {
      if (data.type !== "reply") return onEvent?.(data);
      const { resolve, reject } = this.waiting.get(data.id);
      this.waiting.delete(data.id);
      data.error ? reject(new Error(data.error)) : resolve(data.result);
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || "背景程式無法啟動");
      for (const { reject } of this.waiting.values()) reject(error);
      this.waiting.clear();
    };
  }

  call(message, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = this.next++;
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id }, transfer);
    });
  }
}

const app = {
  mode: "record", ready: false, busy: true, result: null,
  session: null,        // 收音中的音訊圖 (錄音或即時)
  player: null, pictures: [null, null], shown: [new Float32Array(0), new Float32Array(0)], span: VIEW,
};
let encoder, decoder, scorer;

// ---- 顯示 ----
function say(text, tone = "") {
  $("status").textContent = text;
  $("status").className = tone;
}

function show(key, text, tone = "") {
  const tile = $("tile-" + key);
  tile.textContent = text;
  tile.className = tone;
}

function clearTiles() {
  for (const [key] of TILES) show(key, "–");
  showBitrate();
}

const layers = () => Number($("layers").value);

function showBitrate() {
  const rate = bitrate(layers());
  show("bitrate", `${rate.toFixed(0)} bps（${((RATE * 16) / rate).toFixed(0)}:1）`);
}

function showQuality(quality, codes) {
  const formats = { stoi: [3, ""], estoi: [3, ""], mel_db: [1, " dB"], lsd_db: [1, " dB"], si_sdr_db: [1, " dB"] };
  for (const [key, [digits, unit]] of Object.entries(formats)) {
    const value = quality?.[key];
    show(key, value == null ? "–" : value.toFixed(digits) + unit);
  }
  if (codes) show("codebook", codes.used.join(" / "));
}

function setPlots(original, decoded, span) {
  app.shown = [original, decoded];
  app.span = span ?? Math.max(VIEW, original.length / RATE);
  app.pictures = app.shown.map(spectrogram);
  paint();
}

function paint(cursor) {
  for (const i of [0, 1]) {
    drawWave($("wave-" + i), app.shown[i], app.span, COLOURS[i], cursor);
    drawSpectrogram($("spec-" + i), app.pictures[i], app.span, cursor);
  }
}

function hint() {
  if (app.mode === "record") say("按「開始錄音」說幾句話，停止後就能比較原音與 SNAC。");
  else say("建議戴耳機。用喇叭播放時，請保持「回音消除」開啟。");
}

function update() {
  const live = app.mode === "live", running = !!app.session, idle = app.ready && !app.busy;
  document.body.classList.toggle("live", live);
  $("mode-record").setAttribute("aria-pressed", !live);
  $("mode-live").setAttribute("aria-pressed", live);
  for (const id of ["mode-record", "mode-live", "input", "output", "preset", "echo"]) $(id).disabled = running || app.busy;
  $("layers").disabled = app.busy || running;
  $("main").disabled = !idle;
  if (app.ready) {
    $("main").textContent = live ? (running ? "停止" : "開始即時通話") : running ? "停止錄音" : "開始錄音";
  }
  $("listen-label").textContent = live ? "喇叭播放（兩者延遲相同）" : "播放 / 停止";
  const listen = live || (!!app.result && !running && idle);
  for (const which of ["original", "decoded"]) {
    const button = $("hear-" + which);
    button.disabled = !listen;
    button.setAttribute("aria-pressed", live ? app.liveChoice === which : app.player?.which === which);
  }
  $("save").disabled = !listen;
}
app.liveChoice = "decoded";

// ---- 載入 ----
async function fetchModel(name, onBytes) {
  const url = new URL(`models/${name}.onnx`, import.meta.url).href;
  let cache = null;
  try { cache = await caches.open(MODEL_CACHE); } catch { /* 私密瀏覽可能不允許快取 */ }
  const saved = await cache?.match(url);
  if (saved) {
    const buffer = await saved.arrayBuffer();
    onBytes(buffer.byteLength);
    return new Uint8Array(buffer);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`模型下載失敗（${response.status}）`);
  const chunks = [];
  let size = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    onBytes(value.length);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  try { await cache?.put(url, new Response(bytes)); } catch { /* 空間不足時略過快取 */ }
  return bytes;
}

/** GitHub Pages 需要靠 Service Worker 補標頭，才能多執行緒；第一次載入會重新整理一次。 */
async function isolate() {
  if (crossOriginIsolated || !("serviceWorker" in navigator)) return false;
  try {
    await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    if (sessionStorage.getItem("isolated")) return false;     // 已試過仍不行：改用單執行緒
    sessionStorage.setItem("isolated", "1");
    location.reload();
    return true;
  } catch {
    return false;
  }
}

async function load() {
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorklet) {
    throw new Error("這個瀏覽器不支援麥克風收音，請改用新版 Chrome、Edge 或 Safari，並以 https 開啟");
  }
  const names = ["front", "back", "decoder"], total = 43.7e6;
  let received = 0;
  $("progress").hidden = false;
  const [front, back, decoderModel] = await Promise.all(names.map((name) => fetchModel(name, (n) => {
    received += n;
    $("progress").value = received / total;
    say(`載入模型 ${(received / 1e6).toFixed(0)} / 44 MB（只有第一次需要下載）`);
  })));
  say("正在啟動模型…");
  $("progress").removeAttribute("value");
  // 編碼與解碼同時跑，各分一半核心；太多執行緒反而變慢
  const cores = navigator.hardwareConcurrency || 2;
  const threads = crossOriginIsolated ? Math.max(1, Math.min(4, Math.floor(cores / 3))) : 1;
  encoder = new Client("codec-worker.js", onLiveEvent);
  decoder = new Client("codec-worker.js", onLiveEvent);
  scorer = new Client("metrics-worker.js");
  await Promise.all([
    encoder.call({ type: "init", role: "encoder", models: { front, back }, threads }),
    decoder.call({ type: "init", role: "decoder", models: { decoder: decoderModel }, threads }),
  ]);
  $("progress").hidden = true;
  app.ready = true;
  app.busy = false;
  hint();
}

// ---- 音訊裝置 ----
async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  for (const [id, kind] of [["input", "audioinput"], ["output", "audiooutput"]]) {
    const box = $(id), chosen = box.value;
    const found = devices.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default" && d.label);
    box.replaceChildren(new Option("系統預設", ""), ...found.map((d) => new Option(d.label, d.deviceId)));
    box.value = found.some((d) => d.deviceId === chosen) ? chosen : "";
  }
  $("output-row").hidden = !("setSinkId" in AudioContext.prototype);
}

async function makeContext() {
  const context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" });
  if (context.setSinkId && $("output").value) await context.setSinkId($("output").value);
  const gain = context.createGain();
  gain.gain.value = $("volume").value / 100;
  gain.connect(context.destination);
  return { context, gain };
}

/** 開啟麥克風與音訊執行緒；失敗時會把已開啟的裝置關掉。 */
async function openSession(live) {
  const processing = live && $("echo").checked;
  const id = $("input").value;
  const media = await navigator.mediaDevices.getUserMedia({
    audio: { ...(id && { deviceId: { exact: id } }), channelCount: 1, echoCancellation: processing,
      noiseSuppression: false, autoGainControl: false },
  });
  let context, gain;
  try {
    ({ context, gain } = await makeContext());
    await context.audioWorklet.addModule("audio-worklet.js");
    const node = new AudioWorkletNode(context, "duplex", { channelCount: 1, channelCountMode: "explicit", outputChannelCount: [1] });
    context.createMediaStreamSource(media).connect(node);
    node.connect(gain);
    await context.resume();
    const track = media.getAudioTracks()[0];
    const session = { live, media, context, gain, node, blocks: [], length: 0, loud: 0 };
    track.onended = () => app.session === session && toggle().then(() => say("麥克風已中斷。", "bad"));
    node.port.onmessage = ({ data }) => onAudio(session, data);
    listDevices().catch(() => {});
    return session;
  } catch (error) {
    media.getTracks().forEach((t) => t.stop());
    context?.close();
    throw error;
  }
}

function closeSession(session) {
  session.media.getTracks().forEach((t) => t.stop());
  session.node.port.onmessage = null;
  session.context.close();
}

function explain(error) {
  const names = {
    NotAllowedError: "沒有麥克風權限。請在瀏覽器網址列旁允許使用麥克風，再試一次。",
    NotFoundError: "找不到麥克風。", NotReadableError: "麥克風被其他程式占用。",
    NotSupportedError: "這個瀏覽器不支援 24 kHz 收音，請改用 Chrome、Edge 或 Safari。",
  };
  return names[error.name] ?? `發生錯誤：${error.message ?? error}`;
}

function onAudio(session, data) {
  if (data.type === "input") {
    session.inputDb = levelDb(data.audio);
    if (!session.live) {
      session.blocks.push(data.audio);
      session.length += data.audio.length;
      if (session.length >= MAX_SECONDS * RATE && app.session === session && !app.busy) toggle();
      return;
    }
    session.loud = session.inputDb > HOWL_DB ? session.loud + data.audio.length / RATE : 0;
    if (session.loud > HOWL_SECONDS) {
      session.howling = true;
      session.gain.gain.value = 0;
    }
  } else if (data.type === "pair") {
    session.original = append(session.original, data.original);
    session.decoded = append(session.decoded, data.decoded);
    session.delay = data.delay;
    session.underruns = data.underruns;
    session.fresh = true;
  }
}

function append(old = new Float32Array(0), add) {
  const keep = old.subarray(Math.max(0, old.length + add.length - HISTORY));
  const out = new Float32Array(keep.length + add.length);
  out.set(keep);
  out.set(add, keep.length);
  return out;
}

function join(blocks) {
  const out = new Float32Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const block of blocks) { out.set(block, at); at += block.length; }
  return out;
}

// ---- 錄音比較 ----
async function finishRecording(session) {
  closeSession(session);
  const audio = join(session.blocks).slice(0, MAX_SECONDS * RATE);
  if (audio.length < RATE) return say("錄音太短，請至少錄 1 秒。", "bad");
  say("編碼中…");
  const { codes, ms } = await encoder.call({ type: "encode", audio });
  const versions = {};
  for (const n of [3, 2, 1]) {
    say(`解碼與評分中：${bitrate(n).toFixed(0)} bps…`);
    const decoded = await decoder.call({ type: "decode", codes, layers: n, length: audio.length });
    const score = await scorer.call({ original: audio, decoded: decoded.audio, codes, layers: n });
    versions[n] = { audio: decoded.audio, ms: decoded.ms, ...score };
  }
  app.result = { original: audio, encodeMs: ms, versions, time: new Date() };
}

function showResult() {
  const { original, encodeMs, versions } = app.result, version = versions[layers()];
  const seconds = original.length / RATE;
  setPlots(original, version.audio);
  showBitrate();
  showRtf((encodeMs + version.ms) / 1000 / seconds);
  show("time", `${(encodeMs / 1000).toFixed(2)} / ${(version.ms / 1000).toFixed(2)} s`);
  showQuality(version.quality, version.codes);
  if (!version.quality) say("錄到的聲音太小或太短，無法評分。請靠近麥克風再錄一次。", "bad");
  else if (original.some((v) => Math.abs(v) > 0.99)) say("原音已經爆音，分數會不準。請降低麥克風音量再錄一次。", "bad");
  else say(`完成：${seconds.toFixed(1)} 秒。換位元率可以直接比較，不必重錄。`, "good");
}

function showRtf(rtf, slowest = rtf) {
  show("rtf", rtf.toFixed(2), slowest < 0.9 ? "good" : "bad");
}

function stopPlayer() {
  const player = app.player;
  app.player = null;
  if (!player) return;
  player.source.onended = null;
  player.context.close();
  paint();
}

async function play(which) {
  const again = app.player?.which === which;
  stopPlayer();
  if (again) return update();
  const audio = which === "original" ? app.result.original : app.result.versions[layers()].audio;
  const { context, gain } = await makeContext();
  if (app.player || app.session) return void context.close();
  const buffer = context.createBuffer(1, audio.length, RATE), source = context.createBufferSource();
  buffer.copyToChannel(audio, 0);
  source.buffer = buffer;
  source.connect(gain);
  source.onended = () => { stopPlayer(); update(); };
  await context.resume();
  app.player = { which, context, gain, source, begin: context.currentTime };
  source.start();
  update();
}

function save() {
  const { original, encodeMs, versions, time } = app.result, seconds = original.length / RATE;
  const report = { seconds, encode_ms: encodeMs, browser: navigator.userAgent, versions: [] };
  const files = [["original.wav", wav(original)]];
  for (const n of [3, 2, 1]) {
    const { audio, ms, quality, codes } = versions[n], name = `snac_${bitrate(n).toFixed(0)}bps.wav`;
    files.push([name, wav(audio)]);
    report.versions.push({ file: name, layers: n, bitrate_bps: bitrate(n), decode_ms: ms,
      rtf: (encodeMs + ms) / 1000 / seconds, quality, codes });
  }
  files.push(["report.json", new TextEncoder().encode(JSON.stringify(report, null, 2))]);
  const stamp = new Date(time - time.getTimezoneOffset() * 6e4).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(zip(files)), download: `snac_${stamp}.zip` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// ---- 即時通話 ----
async function startLive(session) {
  const [, chunk, look] = PRESETS[$("preset").value];
  Object.assign(session, { chunk, look, layers: layers(), encodeMs: [], decodeMs: [], codes: [], dropped: 0, scoredAt: performance.now() });
  const capture = new MessageChannel(), codes = new MessageChannel(), playback = new MessageChannel();
  app.session = session;
  await decoder.call({ type: "start", look, layers: session.layers, input: codes.port2, output: playback.port1 }, [codes.port2, playback.port1]);
  await encoder.call({ type: "start", chunk, look, input: capture.port2, output: codes.port1 }, [capture.port2, codes.port1]);
  session.node.port.postMessage({ type: "listen", original: app.liveChoice === "original" });
  session.node.port.postMessage({ type: "ports", capture: capture.port1, playback: playback.port2 }, [capture.port1, playback.port2]);
  show("algorithm", `${(((chunk + 2 * look) * FRAME) / RATE * 1000).toFixed(0)} ms`);
  say("準備中，請稍候一兩秒…");
}

function onLiveEvent(data) {
  const session = app.session;
  if (!session?.live) return;
  const push = (list, value, size) => { list.push(value); if (list.length > size) list.shift(); };
  if (data.type === "encoded") {
    push(session.encodeMs, data.ms, 40);
    push(session.codes, data.codes, Math.ceil(240 / session.chunk));
  } else if (data.type === "decoded") push(session.decodeMs, data.ms, 40);
  else if (data.type === "dropped") session.dropped++;
  else if (data.type === "error") toggle().then(() => say(`處理時發生錯誤：${data.message}`, "bad"));
}

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

function refreshLive(session) {
  if (!session.fresh) return;
  session.fresh = false;
  if (!phone.open) setPlots(session.original, session.decoded, VIEW);     // 看不到圖的時候不畫，把運算留給編解碼
  const budget = (session.chunk * FRAME) / RATE * 1000;
  const enc = mean(session.encodeMs), dec = mean(session.decodeMs);
  showRtf((enc + dec) / budget, Math.max(enc, dec) / budget);
  show("time", `${enc.toFixed(0)} / ${dec.toFixed(0)} ms`);
  show("glitches", `${session.underruns} / ${session.dropped}`, session.underruns + session.dropped ? "bad" : "good");
  if (session.delay) {
    const track = session.media.getAudioTracks()[0].getSettings().latency ?? 0;
    const card = session.context.outputLatency || session.context.baseLatency || 0;
    show("latency", `${((session.delay / RATE + track + card) * 1000).toFixed(0)} ms`);
  }
  if (session.howling) say("偵測到持續的巨大聲音，可能是嘯叫，已自動靜音。請戴耳機，再調整音量恢復。", "bad");
  else if (Math.max(enc, dec) > budget * 0.95) say("這台裝置跟不上即時處理，會斷音。請關閉其他程式，或改用錄音比較。", "bad");
  else say(`即時處理中，麥克風音量 ${session.inputDb.toFixed(0)} dBFS`);
  const now = performance.now();
  if (now - session.scoredAt > 2000 && session.original.length >= 3 * RATE && !session.scoring) {
    session.scoredAt = now;
    session.scoring = true;
    scorer.call({ original: session.original, decoded: session.decoded }).then(({ quality }) => {
      if (app.session !== session) return;
      const merged = [0, 1, 2].map((i) => session.codes.flatMap((c) => Array.from(c[i])));
      showQuality(quality, codeStats(merged, session.layers));
    }).catch(() => {}).finally(() => { session.scoring = false; });
  }
}

// ---- 操作 ----
let toggling = false;
async function toggle() {
  if (toggling) return;             // 避免連按造成重複開關
  toggling = true;
  try {
    stopPlayer();
    const session = app.session;
    if (session) {
      app.session = null;
      if (session.live) {
        closeSession(session);
        await Promise.all([encoder.call({ type: "stop" }), decoder.call({ type: "stop" })]);
        say("已停止。數值是停止前的結果。");
      } else {
        app.busy = true;
        update();
        await finishRecording(session);
        app.busy = false;
        if (app.result) showResult();
      }
    } else {
      app.busy = true;
      update();
      say("正在開啟麥克風…");
      const opened = await openSession(app.mode === "live");
      clearTiles();
      setPlots(new Float32Array(0), new Float32Array(0));
      if (opened.live) await startLive(opened);
      else {
        app.result = null;
        app.session = opened;
      }
    }
  } catch (error) {
    if (app.session) closeSession(app.session);
    app.session = null;
    say(explain(error), "bad");
  } finally {
    toggling = false;
    app.busy = false;
    update();
  }
}

function setMode(mode) {
  stopPlayer();
  app.mode = mode;
  clearTiles();
  if (mode === "record" && app.result) showResult();
  else {
    setPlots(new Float32Array(0), new Float32Array(0));
    if (app.ready) hint();
  }
  update();
}

function listen(which) {
  if (app.mode === "live") {
    app.liveChoice = which;
    app.session?.node.port.postMessage({ type: "listen", original: which === "original" });
    update();
  } else {
    play(which).catch((error) => say(`無法播放：${error.message}`, "bad"));
  }
}

let lastRefresh = 0;
function tick(now) {
  requestAnimationFrame(tick);
  const { session, player } = app;
  if (player) paint(Math.min(app.span, player.context.currentTime - player.begin));
  if (!session || now - lastRefresh < 200) return;
  lastRefresh = now;
  if (session.live) refreshLive(session);
  else if (session.blocks.length) {
    app.shown = [join(session.blocks.slice(-Math.floor((VIEW * RATE) / session.blocks[0].length))), new Float32Array(0)];
    app.span = VIEW;
    paint();
    say(`錄音中 ${(session.length / RATE).toFixed(1)} / ${MAX_SECONDS} 秒，音量 ${session.inputDb.toFixed(0)} dBFS`);
  }
}

// ---- 通話介面 ----
const browserDevices = {
  poll() {
    const found = [...$("output").options].slice(1).map(({ value, text }) =>
      ({ id: value, name: text, about: "播放裝置", headset: /耳機|head|ear|buds|airpods/i.test(text) }));
    return { list: [{ id: "", name: "系統預設", about: "跟著系統的設定" }, ...found], auto: $("output").value, text: "建議戴耳機，聲音才不會繞回麥克風" };
  },
  async move(session, id) {
    $("output").value = id;
    await session.context.setSinkId?.(id);
  },
};

const host = {
  app, listen,
  devices: window.SnacDevices ?? browserDevices,             // Android 版由 native.js 提供
  status: () => ({ text: $("status").textContent, bad: $("status").className === "bad" }),
  async start() {
    if (app.mode !== "live") setMode("live");
    if (!app.session) await toggle();
    return app.session;
  },
  async stop() { if (app.session) await toggle(); },
  mute: (session, on) => session.node.port.postMessage({ type: "mute", on }),
  quality(count) {
    $("layers").value = count;
    showBitrate();
    if (!app.session) return;
    app.session.layers = count;
    decoder.call({ type: "layers", layers: count });
  },
  plots(session) { if (app.mode === "live" && session.original) setPlots(session.original, session.decoded, VIEW); },
  /** 離開評估頁時，停掉正在進行的收音或播放。 */
  stopTools() {
    stopPlayer();
    if (app.session && !app.busy) toggle();
    update();
  },
};

function build() {
  for (const [key, name, tip] of TILES) {
    const tile = Object.assign(document.createElement("div"), { className: "tile", title: tip });
    const label = Object.assign(document.createElement("span"), { className: "caption", textContent: name });
    tile.append(label, Object.assign(document.createElement("b"), { id: "tile-" + key, textContent: "–" }));
    $("tiles").append(tile);
    $("help").append(Object.assign(document.createElement("dt"), { textContent: name }),
      Object.assign(document.createElement("dd"), { textContent: tip }));
  }
  PRESETS.forEach(([name, chunk, look], i) => {
    const delay = (((chunk + 2 * look) * FRAME) / RATE) * 1000;
    $("preset").add(new Option(`${name}，${delay.toFixed(0)} ms`, i));
  });
  $("preset").value = "1";
  $("layers").value = "3";
  $("mode-record").onclick = () => setMode("record");
  $("mode-live").onclick = () => setMode("live");
  $("main").onclick = toggle;
  $("hear-original").onclick = () => listen("original");
  $("hear-decoded").onclick = () => listen("decoded");
  $("save").onclick = save;
  $("layers").onchange = () => {
    showBitrate();
    if (app.mode === "record" && app.result) { stopPlayer(); showResult(); update(); }
  };
  $("volume").oninput = () => {
    for (const target of [app.session, app.player]) if (target) target.gain.gain.value = $("volume").value / 100;
    if (app.session) app.session.howling = false;
  };
  new ResizeObserver(() => paint()).observe(document.querySelector(".plots"));
  navigator.mediaDevices?.addEventListener?.("devicechange", () => listDevices().catch(() => {}));
  setMode("record");
  requestAnimationFrame(tick);
  phone.attach(host);
}

build();
try {
  if (!(await isolate())) {
    await listDevices().catch(() => {});
    await load();
  }
} catch (error) {
  $("progress").hidden = true;
  $("main").textContent = "無法啟動";
  say(error.message, "bad");
}
app.busy = !app.ready;
update();
