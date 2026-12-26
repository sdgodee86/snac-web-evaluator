// 音訊執行緒：收音、播放、延遲控制。收音與播放共用同一個時脈，所以延遲固定、不會漂移。
const SIZE = 1 << 18;               // 環形緩衝，約 10.9 秒
const BLOCK = 1024;
const SETTLE = 4;                   // 先觀察幾塊的到達時間，再決定播放延遲

class Duplex extends AudioWorkletProcessor {
  constructor() {
    super();
    this.original = new Float32Array(SIZE);
    this.decoded = new Float32Array(SIZE);
    this.now = 0;                   // 已收音的取樣點數
    this.end = 0;                   // 已解碼到的絕對位置
    this.epoch = -1;
    this.block = new Float32Array(BLOCK);
    this.fill = 0;
    this.delay = 0;                 // 播放延遲 (取樣點)，0 表示還沒開始播放
    this.worst = 0;
    this.arrivals = 0;
    this.underruns = 0;
    this.starving = false;
    this.playOriginal = false;
    this.muted = false;
    this.capture = null;
    this.margin = Math.round(0.15 * sampleRate);
    this.port.onmessage = ({ data }) => {
      if (data.type === "ports") {
        this.capture = data.capture;
        data.playback.onmessage = (event) => this.receive(event.data);
      } else if (data.type === "listen") {
        this.playOriginal = data.original;
      } else if (data.type === "mute") {
        this.muted = data.on;
      }
    };
  }

  receive({ start, audio, epoch }) {
    if (epoch !== this.epoch) {     // 新的開始，或丟棄積壓之後重新開始
      this.epoch = epoch;
      this.arrivals = this.worst = this.delay = 0;
      this.end = start;
    }
    for (let i = 0; i < audio.length; i++) this.decoded[(start + i) % SIZE] = audio[i];
    this.end = start + audio.length;
    this.arrivals++;
    this.worst = Math.max(this.worst, this.now - start);
    if (!this.delay && this.arrivals >= SETTLE) {
      this.delay = Math.min(this.worst + this.margin, SIZE / 2);
    }
    const original = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) original[i] = this.original[(start + i) % SIZE];
    this.port.postMessage({ type: "pair", original, decoded: audio, delay: this.delay, underruns: this.underruns },
      [original.buffer, audio.buffer]);
  }

  process(inputs, outputs) {
    const output = outputs[0], count = output[0].length;
    const input = inputs[0]?.[0];
    for (let i = 0; i < count; i++) {
      const value = input && !this.muted ? input[i] : 0;
      this.original[(this.now + i) % SIZE] = value;
      this.block[this.fill++] = value;
      if (this.fill === BLOCK) {
        this.capture?.postMessage(this.block.slice());
        this.port.postMessage({ type: "input", audio: this.block.slice() });
        this.fill = 0;
      }
    }
    if (this.delay) {
      const start = this.now - this.delay;
      if (start + count > this.end) {
        if (!this.starving) {       // 斷音：只計一次，並把延遲拉長到足夠為止
          this.starving = true;
          this.underruns++;
        }
        this.delay = Math.min(this.delay + count, SIZE / 2);
      } else {
        this.starving = false;
        const source = this.playOriginal ? this.original : this.decoded;
        for (let i = 0; i < count; i++) output[0][i] = source[(start + i + SIZE) % SIZE];
      }
      for (let c = 1; c < output.length; c++) output[c].set(output[0]);
    }
    this.now += count;
    return true;
  }
}

registerProcessor("duplex", Duplex);
