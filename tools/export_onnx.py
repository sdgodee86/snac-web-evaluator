"""把 SNAC 24 kHz 轉成瀏覽器用的 ONNX。

用法：python export_onnx.py <含 config.json 與 pytorch_model.bin 的資料夾> <輸出資料夾>
需要：torch snac onnx onnxruntime
"""
import json
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime
import torch
from onnx import TensorProto, helper, numpy_helper
from snac import SNAC
from snac.layers import DecoderBlock, NoiseBlock, Snake1d
from torch import nn
from torch.nn.utils import parametrize

FRAME, LATENT = 2048, 512       # 大幀與一格潛在特徵的取樣點數
NOISE_PERIOD = 256              # 雜訊表長度 (大幀)


def sine_square_terms(count=5):
    """sin(pi r)^2 在 |r| <= 0.5 的偶次多項式係數 (r^2, r^4, ...)。"""
    r = np.linspace(0, 0.5, 4001)
    powers = np.stack([r ** (2 * k) for k in range(1, count + 1)], axis=1)
    target = np.sin(np.pi * r) ** 2
    terms = np.linalg.lstsq(powers, target, rcond=None)[0]
    print("正弦平方近似的最大誤差", float(np.abs(powers @ terms - target).max()))
    return [float(t) for t in terms]


TERMS = sine_square_terms()


class Snake(nn.Module):
    """x + sin(alpha x)^2 / alpha。瀏覽器的 Sin 很慢，改用多項式。"""

    def __init__(self, alpha):
        super().__init__()
        alpha = alpha.detach()
        self.turns = nn.Parameter(alpha / torch.pi)
        self.scale = nn.Parameter((alpha + 1e-9).reciprocal())

    def forward(self, x):
        r = x * self.turns
        r = r - torch.floor(r + 0.5)
        q = r * r
        y = q * TERMS[-1]
        for term in TERMS[-2::-1]:
            y = (y + term) * q
        return x + self.scale * y


def replace_snakes(module):
    for name, child in module.named_children():
        if isinstance(child, Snake1d):
            setattr(module, name, Snake(child.alpha))
        else:
            replace_snakes(child)


class Front(nn.Module):
    """編碼器前段 (耗時但只看附近的聲音)：每 8 點輸出一格特徵，串流時可以快取。"""

    def __init__(self, model):
        super().__init__()
        self.layers = model.encoder.block[:3]

    def forward(self, audio, begin, end):
        return self.layers(audio)[..., begin:end]


class Back(nn.Module):
    """編碼器後段與量化：特徵 → 三層碼。"""

    def __init__(self, model):
        super().__init__()
        self.layers, self.quantizers = model.encoder.block[3:], model.quantizer.quantizers

    def forward(self, features):
        residual, codes = self.layers(features), []
        for q in self.quantizers:
            z = residual
            if q.stride > 1:
                z = nn.functional.avg_pool1d(z, q.stride, q.stride)
            z = nn.functional.normalize(q.in_proj(z), dim=1)
            book = nn.functional.normalize(q.codebook.weight, dim=1)
            index = torch.matmul(book, z).argmax(1)         # 單位向量：內積最大即距離最近
            part = q.out_proj(q.decode_code(index))
            residual = residual - part.repeat_interleave(q.stride, dim=-1)
            codes.append(index)
        return tuple(codes)


class Decoder(nn.Module):
    """輸出第 begin 到 end 個取樣點，並逐層裁掉用不到的前後文。

    雜訊由絕對時間位置決定，分塊解碼才會與整段解碼相同。
    """

    def __init__(self, model, rates):
        super().__init__()
        self.quantizers, self.layers = model.quantizer.quantizers, model.decoder.model
        blocks = [m for m in self.layers if isinstance(m, DecoderBlock)]
        generator = torch.Generator().manual_seed(0)
        step = LATENT
        for block, rate in zip(blocks, rates):
            step //= rate
            noise = next(m for m in block.modules() if isinstance(m, NoiseBlock))
            table = torch.randn(NOISE_PERIOD * FRAME // step, generator=generator)
            noise.forward = self.make_noise(noise, table, step)
        self.margins, need, step = {}, 3, 1
        for block, rate in zip(reversed(blocks), reversed(rates)):
            need += 39 * step
            step *= rate
            need += 2 * step
            self.margins[block] = (step, need)

    def make_noise(self, noise, table, step):
        def forward(x):
            index = (torch.arange(x.shape[-1]) + self.position // step) % len(table)
            return x + table[index] * noise.linear(x)
        return forward

    def forward(self, c0, c1, c2, gains, start_frame, begin, end):
        x = 0
        for i, (q, code) in enumerate(zip(self.quantizers, (c0, c1, c2))):
            part = q.out_proj(q.decode_code(code)) * gains[i]
            x = x + part.repeat_interleave(q.stride, dim=-1)
        origin = torch.zeros((), dtype=torch.int64)
        for layer in self.layers:
            if isinstance(layer, DecoderBlock):
                step, need = self.margins[layer]
                left = torch.clamp(begin - need - origin, min=0) // step
                right = (end + need - origin + step - 1) // step
                x, origin = x[..., left:right], origin + left * step
                self.position = start_frame * FRAME + origin
            x = layer(x)
        return x[0, 0, begin - origin:end - origin]


def halve_weights(path):
    """權重存成 float16、載入時轉回 float32：檔案減半，運算精度不變。"""
    model = onnx.load(path)
    casts, kept = [], []
    for tensor in model.graph.initializer:
        if tensor.data_type == TensorProto.FLOAT and len(tensor.raw_data) > 256:
            small = numpy_helper.to_array(tensor).astype(np.float16)
            casts.append(helper.make_node("Cast", [tensor.name + "_16"], [tensor.name],
                                          to=TensorProto.FLOAT))
            kept.append(numpy_helper.from_array(small, tensor.name + "_16"))
        else:
            kept.append(tensor)
    del model.graph.initializer[:]
    model.graph.initializer.extend(kept)
    nodes = list(model.graph.node)
    del model.graph.node[:]
    model.graph.node.extend(casts + nodes)
    onnx.checker.check_model(model)
    onnx.save(model, path)


def main(source, target):
    source, target = Path(source), Path(target)
    config = json.loads((source / "config.json").read_text(encoding="utf-8"))
    model = SNAC(**config)
    model.load_state_dict(torch.load(source / "pytorch_model.bin", map_location="cpu",
                                     weights_only=True))
    for module in model.modules():
        if parametrize.is_parametrized(module):
            parametrize.remove_parametrizations(module, "weight")
    replace_snakes(model)
    model.eval()
    front, back = Front(model).eval(), Back(model).eval()
    decoder = Decoder(model, config["decoder_rates"]).eval()

    def encode(audio):
        return back(front(audio, torch.tensor(0), torch.tensor(audio.shape[-1] // 8)))

    audio = torch.randn(1, 1, 6 * FRAME) * 0.1
    codes = encode(audio)
    names = ["c0", "c1", "c2"]
    lengths = {n: {1: n + "_len"} for n in names}
    options = dict(opset_version=17, dynamo=False, do_constant_folding=True)
    torch.onnx.export(front, (audio, torch.tensor(5), torch.tensor(900)), target / "front.onnx",
                      input_names=["audio", "begin", "end"], output_names=["features"],
                      dynamic_axes={"audio": {2: "samples"}, "features": {2: "steps"}}, **options)
    torch.onnx.export(back, (torch.randn(1, 192, 6 * FRAME // 8),), target / "back.onnx",
                      input_names=["features"], output_names=names,
                      dynamic_axes={"features": {2: "steps"}, **lengths}, **options)
    scalar = [torch.tensor(v) for v in (1, 3 * FRAME, 5 * FRAME)]
    torch.onnx.export(decoder, (*codes, torch.ones(3), *scalar), target / "decoder.onnx",
                      input_names=[*names, "gains", "start_frame", "begin", "end"],
                      output_names=["audio"],
                      dynamic_axes={**lengths, "audio": {0: "samples"}}, **options)

    # 換一個長度核對，確認動態長度與 float16 權重都沒有問題
    audio = torch.randn(1, 1, 9 * FRAME) * 0.1
    with torch.inference_mode():
        codes = encode(audio)
        inputs = [*codes, torch.tensor([1.0, 1.0, 0.0]),
                  *[torch.tensor(v) for v in (40, 2 * FRAME, 7 * FRAME + 240)]]
        expected = decoder(*inputs).numpy()
    for name in ("front", "back", "decoder"):
        halve_weights(target / f"{name}.onnx")
    front, back, dec = [
        onnxruntime.InferenceSession(target / f"{name}.onnx", providers=["CPUExecutionProvider"])
        for name in ("front", "back", "decoder")]
    features = front.run(None, {"audio": audio.numpy(), "begin": np.array(0),
                                "end": np.array(audio.shape[-1] // 8)})[0]
    got = back.run(None, {"features": features})
    print("碼相同比例", [float((a == b.numpy()).mean()) for a, b in zip(got, codes)])
    keys = [i.name for i in dec.get_inputs()]
    out = dec.run(None, {k: v.numpy() for k, v in zip(keys, inputs)})[0]
    print("解碼最大誤差", float(np.abs(out - expected).max()), "峰值", float(np.abs(expected).max()))


if __name__ == "__main__":
    with torch.no_grad():
        main(*sys.argv[1:3])
