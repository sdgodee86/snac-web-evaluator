export const RATE = 24000;
export const FRAME = 2048;                  // 一個「大幀」的取樣點數 (85.3 ms)
export const CODES_PER_FRAME = [1, 2, 4];   // 三層碼本每大幀的碼數
export const BITS_PER_CODE = 12;            // 每層 4096 個碼字

export const LAYERS = 3;                             // 三層碼本全用；少了任何一層，SNAC 都還原不出聽得懂的聲音

export function bitrate(layers) {
  const codes = CODES_PER_FRAME.slice(0, layers).reduce((a, b) => a + b);
  return (codes * BITS_PER_CODE * RATE) / FRAME;
}
