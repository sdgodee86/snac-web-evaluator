# SNAC 24 kHz 語音編解碼評估（網頁版）

用自己的聲音評估 [SNAC](https://github.com/hubertsiuzdak/snac) 24 kHz 語音版：麥克風輸入、喇叭輸出，全部在瀏覽器裡運算。

**開啟網頁：https://sdgodee86.github.io/snac-web-evaluator/**

聲音不會上傳。第一次開啟需要下載約 45 MB。建議使用電腦版 Chrome 或 Edge。

## 通話介面

開啟後是像電話的畫面：按撥號，就能聽到自己的聲音經過 SNAC 傳回來。通話中可以靜音、聽原音、換播放裝置（Chrome 與 Edge），掛斷後顯示摘要。

## 評估工具

按右上角的設定進入。

- **錄音比較**：最長錄 30 秒，再以 984 bps 還原，可切換原音與 SNAC 試聽、比較分數，並下載 WAV 與 JSON 報告。
- **即時通話**：麥克風 → SNAC → 喇叭。建議戴耳機。能否順暢取決於裝置速度，跟不上時畫面會提示。

碼率固定為 984 bps（三層碼本全用）。只用前一兩層的 141 與 422 bps 已移除：SNAC 沒有為此訓練，56 句中文實測字錯率約 99% 與 45%，984 bps 約 3%。

## 指標

STOI、ESTOI 愈高愈好；Mel 誤差、LSD 愈低愈好。SI-SDR 對生成式編碼器偏低是正常的。客觀分數不能取代實際聆聽。總延遲是由程式估算，並非用儀器量測。

## 運作方式

| 檔案 | 內容 |
| --- | --- |
| `phone.js`、`phone.css` | 通話介面 |
| `app.js` | 評估工具與流程 |
| `codec.js`、`codec-worker.js` | 編碼端與解碼端，各在一個 Worker 同時運算，只交換 codes |
| `audio-worklet.js` | 收音、播放與延遲控制 |
| `metrics.js` | 音質指標 |
| `sw.js` | 補上跨來源隔離標頭，讓 GitHub Pages 也能多執行緒 |
| `tools/export_onnx.py` | 把原始權重轉成 `models/` 的 ONNX 檔 |

轉檔時的修改：權重以 float16 儲存、`sin²` 改用多項式近似、解碼器的隨機雜訊改為固定雜訊表（讓串流與整段處理結果一致）、編碼器拆成兩段以便快取。

在自己的電腦執行：`python -m http.server`，再開啟 `http://localhost:8000`。

## 授權

本專案以 MIT 授權釋出。第三方元件見 [THIRD_PARTY.md](THIRD_PARTY.md)。
