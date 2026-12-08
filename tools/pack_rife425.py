"""Reproduce the bundled inference weights from the official Practical-RIFE v4.25 ZIP."""
import argparse
import hashlib
import io
import json
from pathlib import Path
from zipfile import ZipFile

import torch


CHECKPOINT_SHA256 = "6615790efd627772917205db291f51cd392528a157ecbb2ecaeec3bff8eb6de2"


def pack(archive, destination):
    with ZipFile(archive) as release:
        checkpoint = release.read("train_log/flownet.pkl")
    if hashlib.sha256(checkpoint).hexdigest() != CHECKPOINT_SHA256:
        raise ValueError("Expected the official 2024-09-19 v4.25 checkpoint")
    state = torch.load(io.BytesIO(checkpoint), map_location="cpu", weights_only=True)
    index = {}
    data = bytearray()
    for name, tensor in state.items():
        name = name.removeprefix("module.")
        if name.startswith(("teacher.", "caltime.")):
            continue
        if tensor.dtype != torch.float32:
            raise ValueError(f"Unexpected dtype for {name}: {tensor.dtype}")
        index[name] = {"offset": len(data) // 4, "shape": list(tensor.shape)}
        data.extend(tensor.numpy().astype("<f4", copy=False).tobytes(order="C"))
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "rife425.bin").write_bytes(data)
    (destination / "rife425.json").write_bytes(json.dumps(index, separators=(",", ":")).encode("ascii"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_zip", type=Path)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "engine" / "models")
    args = parser.parse_args()
    pack(args.release_zip, args.output)
