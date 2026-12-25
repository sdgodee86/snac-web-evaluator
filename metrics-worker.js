import { quality, codeStats } from "./metrics.js";

self.onmessage = ({ data: { id, original, decoded, codes, layers } }) => {
  try {
    const result = { quality: quality(original, decoded), codes: codes ? codeStats(codes, layers) : null };
    postMessage({ type: "reply", id, result });
  } catch (error) {
    postMessage({ type: "reply", id, error: String(error?.message ?? error) });
  }
};
