#!/usr/bin/env python3
"""Line-oriented inference process for the deployed Transformer V3 policy."""

from __future__ import annotations

import argparse
from collections import deque
import json
from pathlib import Path
import sys

import numpy as np
import torch

from models import TransformerPolicyValue
from rl_tensor_v3 import C, H, W


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", required=True)
    parser.add_argument("--device", default="cpu")
    args = parser.parse_args()

    checkpoint_path = Path(args.checkpoint).resolve()
    if not checkpoint_path.is_file():
        raise FileNotFoundError(f"checkpoint not found: {checkpoint_path}")

    requested = args.device.lower()
    device = torch.device("cuda" if requested == "cuda" and torch.cuda.is_available() else "cpu")
    checkpoint = torch.load(checkpoint_path, map_location=device, weights_only=False)
    model_name = checkpoint.get("model")
    if model_name != "transformer_policy_value":
        raise ValueError(f"expected transformer_policy_value checkpoint, got {model_name!r}")

    cfg = checkpoint.get("args", {})
    history_len = int(cfg.get("history", 8))
    model = TransformerPolicyValue(
        history=history_len,
        embed_dim=int(cfg.get("embed_dim", 256)),
        layers=int(cfg.get("layers", 2)),
        heads=int(cfg.get("heads", 4)),
        ffn_dim=int(cfg.get("ffn_dim", 512)),
        dropout=float(cfg.get("dropout", 0.1)),
        use_self_attention=not bool(cfg.get("no_self_attention", False)),
        use_ffn=not bool(cfg.get("no_ffn", False)),
    ).to(device)
    model.load_state_dict(checkpoint["model_state_dict"])
    model.eval()

    histories: dict[str, deque[np.ndarray]] = {}
    print(json.dumps({
        "ready": True,
        "checkpoint": str(checkpoint_path),
        "device": str(device),
        "model": model_name,
        "history": history_len,
    }), flush=True)

    with torch.no_grad():
        for raw in sys.stdin:
            raw = raw.strip()
            if not raw:
                continue
            if raw == "__quit__":
                break
            try:
                req = json.loads(raw)
                room_id = str(req["roomId"])
                if req.get("reset"):
                    histories.pop(room_id, None)
                    print(json.dumps({"id": req.get("id"), "reset": True}), flush=True)
                    continue

                state = np.asarray(req["state"], dtype=np.float32).reshape(C, H, W)
                mask = np.asarray(req["mask"], dtype=np.bool_)
                if mask.shape != (128,) or not mask.any():
                    raise ValueError(f"invalid legal action mask: shape={mask.shape} legal={int(mask.sum())}")

                history = histories.setdefault(room_id, deque(maxlen=history_len))
                history.append(state.copy())
                sequence = np.zeros((history_len, C, H, W), dtype=np.float32)
                valid = np.zeros((history_len,), dtype=np.bool_)
                frames = list(history)
                sequence[-len(frames):] = np.stack(frames, axis=0)
                valid[-len(frames):] = True

                x = torch.from_numpy(sequence).unsqueeze(0).to(device)
                hm = torch.from_numpy(valid).unsqueeze(0).to(device)
                legal = torch.from_numpy(mask).unsqueeze(0).to(device)
                logits, value = model(x, hm)
                probabilities = torch.softmax(logits.masked_fill(~legal, -1e9), dim=-1)
                action = int(torch.argmax(probabilities, dim=-1).item())
                print(json.dumps({
                    "id": req.get("id"),
                    "action": action,
                    "prob": float(probabilities[0, action].item()),
                    "value": float(value[0].item()),
                }, separators=(",", ":")), flush=True)
            except Exception as exc:
                print(json.dumps({"id": req.get("id") if "req" in locals() else None, "error": str(exc)}), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
