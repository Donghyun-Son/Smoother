# /// script
# requires-python = ">=3.10"
# dependencies = ["onnx==1.19.1", "numpy==2.3.5"]
# ///
"""Generate a tiny synthetic High graph pair for browser integration tests.

Run `uv run tools/make_test_ema32.py <temporary-directory>`. These graphs have
no learned parameters. They produce zero motion and a predictable cross-fade,
not frame interpolation. At t=.25/.5/.75, a pair of gray images (80 and 100)
should yield approximately 85/90/95. Larger changes may trigger shot detection.
"""

import argparse
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

W, H = 320, 192
IMAGES = {"imgs_pad": [2, 3, H, W]}
FEATURES = {
    f"b{stage}_{kind}_ps": [2, 8 * stride, H // stride, W // stride]
    for stage, stride in [(4, 2), (5, 4)]
    for kind in ("mot", "app")
}


def parameter(name, value, dtype=np.float16):
    return numpy_helper.from_array(np.asarray(value, dtype=dtype), name)


def node(op, inputs, output, **attrs):
    return helper.make_node(op, inputs, [output], **attrs)


def graph(name, inputs, outputs, nodes, initializers):
    def interface(items):
        return [helper.make_tensor_value_info(k, TensorProto.FLOAT16, shape)
                for k, shape in items.items()]

    body = helper.make_graph(nodes, name, interface(inputs), interface(outputs), initializers)
    model = helper.make_model(body, ir_version=9, opset_imports=[helper.make_opsetid("", 17)],
                              producer_name="Smoother synthetic pipeline check")
    onnx.checker.check_model(model, full_check=True)
    return model


def backbone():
    nodes = []
    params = [parameter("slope", [0.25]), parameter("mid", [0.5])]
    for stage, stride in [(4, 2), (5, 4)]:
        prefix = f"b{stage}_"
        params.append(parameter(prefix + "rgb", np.full((8 * stride, 3, 1, 1), 1 / 3)))
        nodes.extend([
            node("Conv", ["imgs_pad", prefix + "rgb"], prefix + "app_ps",
                 kernel_shape=[1, 1], strides=[stride, stride]),
            node("Sub", [prefix + "app_ps", "mid"], prefix + "centered"),
            node("PRelu", [prefix + "centered", "slope"], prefix + "mot_ps"),
        ])
    return graph("synthetic_backbone", IMAGES, FEATURES, nodes, params)


def flow():
    inputs = {**IMAGES, **FEATURES, "timestep": [1, 1, 1, 1]}
    outputs = {"flow": [1, 8, H, W], "mask": [1, 4, H, W]}
    params = [
        parameter("center", np.zeros((2, 1, 1, 2)), np.float32),
        parameter("starts", [0] * 4, np.int64), parameter("ends", [1] * 4, np.int64),
        parameter("flow_shape", outputs["flow"], np.int64),
        parameter("mask_shape", outputs["mask"], np.int64),
        parameter("half", [0.5]), parameter("scale", [2 * np.log(3)]),
    ]
    nodes = [
        node("Cast", ["imgs_pad"], "images32", to=TensorProto.FLOAT),
        node("GridSample", ["images32", "center"], "sample32", mode="bilinear",
             padding_mode="border", align_corners=1),
        node("Cast", ["sample32"], "sample", to=TensorProto.FLOAT16),
        node("Slice", ["sample", "starts", "ends"], "sum0"),
    ]
    # Keep each bound feature and the sampled input live without introducing motion.
    for i, key in enumerate(FEATURES):
        nodes.append(node("Slice", [key, "starts", "ends"], "first" + str(i)))
        nodes.append(node("Add", [f"sum{i}", f"first{i}"], f"sum{i + 1}"))
    nodes.extend([
        node("Sub", ["sum4", "sum4"], "zero"),
        node("Expand", ["zero", "flow_shape"], "flow"),
        node("Sub", ["timestep", "half"], "dt"),
        node("Mul", ["dt", "scale"], "current"),
        node("Sub", ["zero", "current"], "previous"),
        node("Concat", ["previous", "current"] * 2, "scores", axis=1),
        node("Expand", ["scores", "mask_shape"], "mask"),
    ])
    return graph("synthetic_flow", inputs, outputs, nodes, params)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    directory = parser.parse_args().directory
    directory.mkdir(parents=True, exist_ok=True)
    for role, model in [("backbone", backbone()), ("flow", flow())]:
        path = directory / f"vfg_ema32_{role}_{W}x{H}_fp16.onnx"
        # Never replace a user's real model with a test fixture.
        with path.open("xb") as output:
            output.write(model.SerializeToString())
        print(path)
