"""
Offline RL Trainer (Double DQN + Conservative Q-Learning penalty) for Adaptive Signal.
Designed for Google Colab GPU (Tesla T4 15 GB VRAM) with automatic fallback to CPU.

Exports:
  - trained_signal_ai.json : lightweight MLP weights + feature normalization (loads directly in TypeScript)
  - training_curves.png    : loss, Q-values, and action-ratio plot
"""

import argparse
import json
import os
import time
import numpy as np
import pandas as pd
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, TensorDataset
import matplotlib.pyplot as plt

STATE_COLS = [
    "q_n", "q_e", "q_s", "q_w",
    "w_n", "w_e", "w_s", "w_w",
    "occ_n", "occ_e", "occ_s", "occ_w",
    "act_n", "act_e", "act_s", "act_w",
    "phase_elapsed", "rain",
]
NEXT_STATE_COLS = [f"ns_{c}" for c in STATE_COLS]


class SignalQNet(nn.Module):
    def __init__(self, in_dim: int = 18, hidden=(128, 128, 64), out_dim: int = 2):
        super().__init__()
        layers = []
        prev = in_dim
        for h in hidden:
            layers.append(nn.Linear(prev, h))
            layers.append(nn.ReLU())
            prev = h
        layers.append(nn.Linear(prev, out_dim))
        self.net = nn.Sequential(*layers)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


def export_weights_json(model: nn.Module, mean: np.ndarray, std: np.ndarray, out_path: str, meta: dict):
    layers = []
    for mod in model.net:
        if isinstance(mod, nn.Linear):
            layers.append({
                "weight": mod.weight.detach().cpu().numpy().round(6).tolist(),
                "bias": mod.bias.detach().cpu().numpy().round(6).tolist(),
            })
    payload = {
        "schema": "adaptive-signal-dqn/v1",
        "stateNames": STATE_COLS,
        "actions": ["hold_green", "switch_phase"],
        "activation": "relu",
        "mean": mean.round(6).tolist(),
        "std": std.round(6).tolist(),
        "layers": layers,
        "meta": meta,
    }
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    size_kb = os.path.getsize(out_path) / 1024.0
    print(f"[EXPORT] Saved {out_path} ({size_kb:.1f} KB)")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default="./ml_data/signal_dataset.csv")
    parser.add_argument("--out-weights", default="./ml_data/trained_signal_ai.json")
    parser.add_argument("--out-plot", default="./ml_data/training_curves.png")
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch-size", type=int, default=512)
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--gamma", type=float, default=0.95)
    parser.add_argument("--cql-alpha", type=float, default=0.5)
    args = parser.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"[DEVICE] Using {device}" + (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else ""))

    df = pd.read_csv(args.data)
    print(f"[DATA] Loaded {len(df):,} transitions from {args.data}")
    print("[DATA] Action balance:", df["action"].value_counts().sort_index().to_dict())
    print(f"[DATA] Reward mean={df['reward'].mean():.3f} std={df['reward'].std():.3f} min={df['reward'].min():.3f} max={df['reward'].max():.3f}")

    # Episode-level split (85% train, 15% val) to prevent leakage
    episodes = sorted(df["episode"].unique())
    rng = np.random.default_rng(42)
    rng.shuffle(episodes)
    n_val = max(1, int(len(episodes) * 0.15)) if len(episodes) > 1 else 0
    val_eps = set(episodes[:n_val])
    train_df = df[~df["episode"].isin(val_eps)]
    val_df = df[df["episode"].isin(val_eps)] if n_val > 0 else train_df.sample(frac=0.15, random_state=42)

    S_raw = train_df[STATE_COLS].to_numpy(dtype=np.float32)
    mean = S_raw.mean(axis=0)
    std = np.where(S_raw.std(axis=0) < 1e-6, 1.0, S_raw.std(axis=0))

    def to_tensors(frame: pd.DataFrame):
        s = (frame[STATE_COLS].to_numpy(dtype=np.float32) - mean) / std
        ns = (frame[NEXT_STATE_COLS].to_numpy(dtype=np.float32) - mean) / std
        a = frame["action"].to_numpy(dtype=np.int64)
        r = frame["reward"].to_numpy(dtype=np.float32)
        d = frame["done"].to_numpy(dtype=np.float32)
        return (
            torch.from_numpy(s),
            torch.from_numpy(a),
            torch.from_numpy(r),
            torch.from_numpy(ns),
            torch.from_numpy(d),
        )

    tr_ds = TensorDataset(*to_tensors(train_df))
    va_s, va_a, va_r, va_ns, va_d = [t.to(device) for t in to_tensors(val_df)]
    loader = DataLoader(tr_ds, batch_size=args.batch_size, shuffle=True, drop_last=False)

    q_net = SignalQNet(len(STATE_COLS)).to(device)
    target_net = SignalQNet(len(STATE_COLS)).to(device)
    target_net.load_state_dict(q_net.state_dict())
    opt = torch.optim.AdamW(q_net.parameters(), lr=args.lr, weight_decay=1e-4)

    hist_loss, hist_td, hist_cql, hist_switch_rate = [], [], [], []
    t0 = time.time()

    for epoch in range(1, args.epochs + 1):
        q_net.train()
        ep_loss = ep_td = ep_cql = 0.0
        n_batches = 0

        for bs, ba, br, bns, bd in loader:
            bs = bs.to(device)
            ba = ba.to(device)
            br = br.to(device)
            bns = bns.to(device)
            bd = bd.to(device)

            q_all = q_net(bs)
            q_sa = q_all.gather(1, ba.unsqueeze(1)).squeeze(1)

            with torch.no_grad():
                # Double DQN target
                next_act = q_net(bns).argmax(dim=1, keepdim=True)
                q_next = target_net(bns).gather(1, next_act).squeeze(1)
                target = br + args.gamma * (1.0 - bd) * q_next

            td_loss = F.smooth_l1_loss(q_sa, target)
            # Conservative Q-Learning regularizer prevents Q overestimation offline
            cql_loss = (torch.logsumexp(q_all, dim=1) - q_sa).mean()
            loss = td_loss + args.cql_alpha * cql_loss

            opt.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(q_net.parameters(), 5.0)
            opt.step()

            # Soft target update
            with torch.no_grad():
                for p, tp in zip(q_net.parameters(), target_net.parameters()):
                    tp.data.mul_(0.995).add_(0.005 * p.data)

            ep_loss += loss.item()
            ep_td += td_loss.item()
            ep_cql += cql_loss.item()
            n_batches += 1

        q_net.eval()
        with torch.no_grad():
            vq = q_net(va_s)
            v_pred = vq.argmax(dim=1)
            switch_rate = v_pred.float().mean().item()
            agree = (v_pred == va_a).float().mean().item()

        hist_loss.append(ep_loss / max(1, n_batches))
        hist_td.append(ep_td / max(1, n_batches))
        hist_cql.append(ep_cql / max(1, n_batches))
        hist_switch_rate.append(switch_rate)

        if epoch == 1 or epoch % 5 == 0 or epoch == args.epochs:
            vram = f"{torch.cuda.memory_allocated() / (1024**2):.1f}MB" if device.type == "cuda" else "CPU"
            print(
                f"Epoch {epoch:02d}/{args.epochs} | loss={hist_loss[-1]:.4f} (td={hist_td[-1]:.4f} cql={hist_cql[-1]:.4f}) "
                f"| val_switch={switch_rate*100:.1f}% | agree_teacher={agree*100:.1f}% | vram={vram}"
            )

    elapsed = time.time() - t0
    print(f"[TRAIN DONE] {args.epochs} epochs in {elapsed:.1f}s")

    # Save training curves
    fig, axes = plt.subplots(1, 2, figsize=(11, 4))
    axes[0].plot(hist_loss, label="Total Loss")
    axes[0].plot(hist_td, label="TD Loss", linestyle="--")
    axes[0].plot(hist_cql, label="CQL Penalty", linestyle=":")
    axes[0].set_title("Training Loss (Double DQN + CQL)")
    axes[0].set_xlabel("Epoch")
    axes[0].legend()
    axes[0].grid(True, alpha=0.3)

    axes[1].plot([r * 100 for r in hist_switch_rate], color="#0F766E", label="Switch Rate (%)")
    axes[1].set_title("Validation Policy Switch Rate")
    axes[1].set_xlabel("Epoch")
    axes[1].set_ylabel("% switch_phase")
    axes[1].grid(True, alpha=0.3)
    axes[1].legend()

    plt.tight_layout()
    os.makedirs(os.path.dirname(os.path.abspath(args.out_plot)), exist_ok=True)
    plt.savefig(args.out_plot, dpi=140)
    print(f"[PLOT] Saved {args.out_plot}")

    export_weights_json(
        q_net,
        mean,
        std,
        args.out_weights,
        meta={
            "transitions": int(len(df)),
            "trainRows": int(len(train_df)),
            "valRows": int(len(val_df)),
            "epochs": args.epochs,
            "gamma": args.gamma,
            "cqlAlpha": args.cql_alpha,
            "finalLoss": round(hist_loss[-1], 5),
            "finalSwitchRate": round(hist_switch_rate[-1], 4),
            "trainedOn": str(device),
            "trainSeconds": round(elapsed, 1),
        },
    )


if __name__ == "__main__":
    main()
