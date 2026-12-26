// 通話介面。疊在原本的評估頁上，實際的收音、編解碼與播放都由 app.js 的即時模式負責 (由 attach 接上)。
// Android 版也用這個檔案；裝置的差異由 page.devices 提供：
//   poll()       { list: [{ id, name, about, headset }], auto, text }：可選的裝置、沒有指定時用哪一個、首頁的說明
//   measured(id) 實際量過的收音加播放延遲 (ms)，沒有就是 undefined
//   move(session, id)  不中斷地換裝置；沒有這個函式就重新開啟收音
const $ = (id) => document.getElementById("ph-" + id);
const RATE = 24000, SETTLE = 20000;                  // 接通最多等 20 秒
const QUALITIES = [["清晰", "984 bps", "最接近原本的聲音", 3], ["標準", "422 bps", "聽得清楚，資料量不到一半", 2],
  ["極省", "141 bps", "資料量最小，聲音會明顯變樣", 1]];
const HEADSET_ICON = "M4 14v-2a8 8 0 0 1 16 0v2M4 14h3v6H5.5A1.5 1.5 0 0 1 4 18.5zM20 14h-3v6h1.5a1.5 1.5 0 0 0 1.5-1.5z";
const SPEAKER_ICON = "M4 9.5v5h3.5L12 19V5L7.5 9.5zM15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let page = null, screen = "home", tool = false, call = null, sheet = "", last = null;
let devices = { list: [], auto: "", text: "" }, checked = 0, changes = 0, ready = false;
let work = Promise.resolve();                        // 開關收音一次只做一件

// ---- 裝置 ----
/** 使用者選的裝置還在就用它，否則用預設的。 */
const output = () => (call && devices.list.some((d) => d.id === call.chosen) ? call.chosen : devices.auto);
const current = () => devices.list.find((d) => d.id === output()) ?? { name: "系統預設" };

/** 裝置清單有時會短暫跳動，連續兩次相同才算改變。 */
function checkDevices(now) {
  if (now - checked < 1000) return;
  checked = now;
  const found = page.devices.poll();
  if (JSON.stringify(found) === JSON.stringify(devices)) { changes = 0; return; }
  if (ready && ++changes < 2) return;
  ready = true;
  changes = 0;
  devices = found;
  if (call && !call.over) { route(); draw(); }
}

/** 目前的裝置和該用的不同就換過去。 */
function route() {
  if (call.connecting || call.route === output()) return;
  if (!page.devices.move) return reconnect();
  const mine = call, id = output();
  mine.route = id;
  page.devices.move(mine.session, id).catch((error) => end(mine, `無法切換裝置：${error.message}`));
}

// ---- 延遲 ----

/** 系統回報的音效延遲偏低。量過這條路徑就用實測值，否則只能說「以上」。 */
function delayText() {
  if (!call.delay) return "";
  const measured = page.devices.measured?.(call.route);
  const total = (call.delay / RATE + (measured ? measured / 1000 : call.card)).toFixed(1);
  return measured ? `約 ${total} 秒` : `${total} 秒以上`;
}

// ---- 通話 ----
function dial() {
  if (!page.app.ready || call && !call.over) return;
  call = { chosen: null, muted: false, original: false, began: 0, seconds: 0, glitches: 0, before: 0, stutter: 0, over: false, reason: "" };
  page.listen("decoded");
  screen = "call";
  connect(call);
}

function connect(mine) {
  mine.connecting = true;
  mine.session = null;
  draw();
  work = work.then(async () => {
    while (page.app.busy) await sleep(50);
    if (mine.over) return;
    mine.route = output();
    const session = await page.start();
    if (mine.over) return page.stop();
    if (!session) return end(mine, page.status().text);
    mine.session = last = session;
    page.mute(session, mine.muted);
    const limit = performance.now() + SETTLE;
    while (!session.delay && !mine.over && page.app.session === session && performance.now() < limit) await sleep(50);
    if (mine.over) return;
    if (page.app.session !== session) return end(mine, page.status().bad ? page.status().text : "");
    if (!session.delay) return end(mine, "接不通，聲音沒有送出來。");
    mine.connecting = false;
    if (!mine.began) mine.began = performance.now();
    route();                                         // 接通途中可能又換了裝置
    draw();
  }).catch((error) => end(mine, `發生錯誤：${error.message}`));
}

/** 換裝置要重新開啟收音與播放，通話時間照算。 */
function reconnect() {
  if (!call || call.over || call.connecting) return;
  call.before += call.glitches;
  call.glitches = 0;
  const mine = call;
  mine.connecting = true;
  work = work.then(() => page.stop());
  connect(mine);
}

function end(mine, reason = "") {
  if (!mine || mine.over) return;
  mine.over = true;
  mine.reason = reason;
  if (mine.began) mine.seconds = (performance.now() - mine.began) / 1000;
  sheet = "";
  screen = mine.began || reason ? "ended" : "home";
  if (mine.session) page.mute(mine.session, false);
  page.listen("decoded");
  work = work.then(() => page.stop()).catch(() => {});
  draw();
}

// ---- 顯示 ----
const clock = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
const quality = () => QUALITIES.findIndex((q) => q[3] === Number(document.getElementById("layers").value));

function choice(name, about, on, pick) {
  const button = Object.assign(document.createElement("button"), { className: "ph-pick", onclick: pick });
  button.setAttribute("aria-pressed", on);
  button.append(Object.assign(document.createElement("b"), { textContent: name }), Object.assign(document.createElement("span"), { textContent: about }));
  return button;
}

function setQuality(count) {
  page.quality(count);
  sheet = "";
  draw();
}

function drawSheet() {
  $("sheet").hidden = !sheet;
  if (!sheet) return;
  text("sheet-title", sheet === "sound" ? "通話音質" : "聲音從哪裡出來");
  if (sheet === "sound") {
    $("choices").replaceChildren(...QUALITIES.map(([name, rate, about, count], i) =>
      choice(`${name}，${rate}`, about, i === quality(), () => setQuality(count))));
    return;
  }
  $("choices").replaceChildren(...devices.list.map(({ id, name, about }) => choice(name, about, id === output(), () => {
    sheet = "";
    call.chosen = id;
    route();
    draw();
  })));
}

/** 畫面有變動時重畫；每 0.1 秒的更新在 tick。 */
function draw() {
  document.body.classList.toggle("phone", !tool);
  for (const name of ["home", "call", "ended"]) $(name).hidden = name !== screen;
  $("qualities").replaceChildren(...QUALITIES.map(([name, rate, , count], i) => choice(name, rate, i === quality(), () => setQuality(count))));
  if (call) {
    document.getElementById("phone").style.setProperty("--voice", call.original && !call.over ? "#4cc9f0" : "#ffb347");
    $("mute").setAttribute("aria-pressed", call.muted);
    $("original").setAttribute("aria-pressed", call.original);
    for (const id of ["mute", "original", "output", "sound"]) $(id).disabled = !!call.connecting;
    text("output-name", current().name);
    $("output-icon").setAttribute("d", current().headset ? HEADSET_ICON : SPEAKER_ICON);
    text("hearing", call.connecting ? "" : call.muted ? "麥克風已關閉" : call.original ? "現在聽到的是原音" : "現在聽到的是 SNAC 傳回的聲音");
  }
  if (screen === "ended") {
    text("result", call.began ? "通話結束" : "沒有接通");
    text("total", call.began ? clock(call.seconds) : "");
    text("reason", call.reason);
    const [name, rate] = QUALITIES[quality()];
    const facts = [["說話到聽到", delayText() || "–"], ["通話音質", `${name}，${rate}`], ["聲音中斷", `${call.before + call.glitches} 次`]];
    $("facts").replaceChildren(...facts.map(([title, value]) => {
      const row = document.createElement("div");
      row.append(Object.assign(document.createElement("dt"), { textContent: title }), Object.assign(document.createElement("dd"), { textContent: value }));
      return row;
    }));
    $("facts").hidden = !call.began;
    $("details").hidden = !call.began;
  }
  drawSheet();
  tick();
}

function note(value, bad = false) {
  text("note", value);
  $("note").className = bad ? "bad" : "";
}

function tick() {
  const now = performance.now(), { app } = page;
  checkDevices(now);
  if (tool) return;
  if (screen === "home") {
    const { text: status, bad } = page.status(), waiting = !app.ready;
    $("dial").disabled = waiting || app.busy;
    text("dial-label", waiting ? (bad ? "無法啟動" : "準備中…") : "開始通話");
    text("device", waiting ? status : devices.text);
    $("device").className = waiting && bad ? "bad" : "";
  }
  if (screen !== "call" || !call || call.over) return;
  text("time", call.began ? clock((now - call.began) / 1000) : "撥號中…");
  let level = 0;
  if (call.connecting) note(call.began ? "正在切換聲音裝置…" : current().connecting ?? "正在接通");
  else {
    const session = call.session;
    if (app.session !== session) return end(call, page.status().bad ? page.status().text : "");
    const glitches = (session.underruns || 0) + session.dropped;
    if (glitches > call.glitches) call.stutter = now;
    call.glitches = glitches;
    if (session.delay) call.delay = session.delay;       // 剛丟棄積壓時會暫時沒有數值
    call.card = session.context.outputLatency || 0;
    if (session.howling) note("聲音太大，已暫停播放。請戴上耳機再重撥。", true);
    else if (call.muted) note("已靜音", true);
    else if (page.status().text.startsWith("這台裝置跟不上")) note("裝置忙不過來，聲音會斷續", true);
    else if (now - call.stutter < 4000 && call.stutter) note("聲音有點斷續", true);
    else note(`順暢，延遲${delayText()}`);
    if (!call.muted) level = Math.min(1, Math.max(0, ((session.inputDb ?? -60) + 55) / 40));
  }
  const rings = document.querySelectorAll(".ph-ring");
  rings[0].style.transform = `scale(${0.5 + level * 0.5})`;
  rings[1].style.transform = `scale(${0.6 + level * 0.4})`;
}

// ---- 設定與評估工具 ----
function openTool() {
  tool = true;
  draw();
  if (screen === "ended" && last) page.plots(last);
  window.scrollTo(0, 0);
}

function closeTool() {
  page.stopTools();
  tool = false;
  draw();
}

export const phone = {
  get open() { return !tool; },
  /** 這通電話用的裝置；null 表示不是通話介面開的。 */
  get route() { return call && !call.over ? call.route : null; },
  /** 離開畫面時掛斷 (Android)。 */
  pause() {
    if (!call || call.over) return false;
    end(call);
    return true;
  },
  /** 返回鍵 (Android)；回傳 false 表示離開 APP。通話中要按掛斷才會結束。 */
  back() {
    if (tool) closeTool();
    else if (sheet) { sheet = ""; draw(); }
    else if (screen === "ended") { screen = "home"; draw(); }
    else return screen === "call";
    return true;
  },
  attach(host) {
    page = host;
    const toggle = (key, act) => () => { call[key] = !call[key]; act(call[key]); draw(); };
    const show = (name) => () => { sheet = name; draw(); };
    $("dial").onclick = $("again").onclick = dial;
    $("hang").onclick = () => end(call);
    $("done").onclick = () => { screen = "home"; draw(); };
    $("mute").onclick = toggle("muted", (on) => page.mute(call.session, on));
    $("original").onclick = toggle("original", (on) => page.listen(on ? "original" : "decoded"));
    $("output").onclick = show("output");
    $("sound").onclick = show("sound");
    $("shade").onclick = show("");
    addEventListener("keydown", (event) => { if (event.key === "Escape" && sheet) show("")(); });
    $("settings").onclick = $("details").onclick = openTool;
    document.getElementById("tool-back").onclick = closeTool;
    setTimeout(() => { draw(); setInterval(tick, 100); });
  },
};
