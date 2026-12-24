"""
Full standalone Google Colab pipeline for Adaptive Signal Offline RL training.
Runs parallel 2-CPU data collection (Node.js/tsx) + PyTorch Double-DQN+CQL training (GPU T4)
with automatic fallback when Google Drive is not mounted.

Usage:
  Copy or upload into a single Google Colab cell and run.
"""

import glob
import json
import os
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

# ==============================================================================
# CONFIGURATION (tuned fast for Colab 2 vCPU + T4 GPU)
# ==============================================================================
EPISODES = 18          # 18 episodes x 180s = 54 min simulated traffic (~5-6x faster!)
SECONDS_PER_EP = 180   # simulated seconds per episode
WORKERS = 2            # match Colab CPU cores (default free tier = 2 vCPU)
EPOCHS = 80            # PyTorch training epochs on GPU
BATCH_SIZE = 512
HIDDEN_SIZE = 256      # MLP: 22 -> 256 -> 256 -> 128 -> 2
LR = 3e-4
GAMMA = 0.95
CQL_ALPHA = 0.5
USE_DRIVE_IF_AVAILABLE = False  # set True if Google Drive mount is allowed

# ==============================================================================
# 1. OUTPUT DIRECTORY (safe fallback without Google Drive)
# ==============================================================================
OUT_DIR = "/content/adaptive-signal-ml"
USING_DRIVE = False
if USE_DRIVE_IF_AVAILABLE:
    try:
        from google.colab import drive
        drive.mount("/content/drive")
        OUT_DIR = "/content/drive/MyDrive/adaptive-signal-ml"
        USING_DRIVE = True
        print("[DRIVE] Connected:", OUT_DIR)
    except Exception as e:
        print(f"[INFO] Skipping Google Drive ({e}). Saving to {OUT_DIR}")

os.makedirs(OUT_DIR, exist_ok=True)
SHARD_DIR = "/content/ml_shards"
os.makedirs(SHARD_DIR, exist_ok=True)


def run_live(cmd: str, cwd: str | None = None) -> None:
    print(f"\n>>> {cmd}")
    p = subprocess.Popen(
        cmd,
        shell=True,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    assert p.stdout is not None
    for line in p.stdout:
        print(line, end="", flush=True)
    p.wait()
    if p.returncode != 0:
        raise RuntimeError(f"FAILED (exit {p.returncode}): {cmd}")


# ==============================================================================
# 2. CHECK SPECS, INSTALL NODE.JS 22, CLONE / UPDATE REPO
# ==============================================================================
run_live(
    "nproc && free -h && "
    "(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader || echo 'No GPU detected')"
)

need_node = True
if shutil.which("node"):
    ver = subprocess.check_output("node -v", shell=True, text=True).strip().lstrip("v").split(".")[0]
    need_node = int(ver) < 20
if need_node:
    print("\n[SETUP] Installing Node.js 22...")
    run_live(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - > /dev/null "
        "&& sudo apt-get install -y nodejs > /dev/null"
    )
print("[NODE]", subprocess.check_output("node -v", shell=True, text=True).strip())

REPO = "/content/adabtive-signal"
if not os.path.isdir(REPO):
    run_live(f"git clone --depth 1 https://github.com/ade781/adabtive-signal.git {REPO}")
else:
    run_live("git pull origin main", cwd=REPO)
if not os.path.isdir(f"{REPO}/node_modules"):
    run_live("npm ci --silent", cwd=REPO)

# ==============================================================================
# 3. WRITE PARALLEL EPISODE COLLECTOR v2 (22 FEATURES: QUEUE/WAIT/OCC/HEAVY/RAIN)
# ==============================================================================
COLLECTOR_TS = f"{REPO}/scripts/ml/collect_episode_v2.ts"
os.makedirs(os.path.dirname(COLLECTOR_TS), exist_ok=True)
collector_code = r'''
import fs from 'node:fs';
import { TrafficSimulation, DEFAULT_CONFIG } from '../../src/engine/simulation';
import type { ArmId, SimConfig, SimSnapshot } from '../../src/engine/types';

const ARMS: readonly ArmId[] = ['north', 'east', 'south', 'west'];
const MIN_GREEN_SEC = 5;
const MAX_GREEN_SEC = 30;

const SCENARIOS: readonly { name: string; patch: Partial<SimConfig> }[] = [
  { name: 'balanced', patch: { motorRate: 20, carRate: 14, heavyRate: 3, driverDiscipline: 0.72 } },
  { name: 'busy_balanced', patch: { motorRate: 28, carRate: 18, heavyRate: 4, driverDiscipline: 0.65 } },
  { name: 'asym_ns', patch: { motorRate: 24, carRate: 16, heavyRate: 3, armWeights: { north: 1.6, east: 0.6, south: 1.5, west: 0.6 } } },
  { name: 'asym_ew', patch: { motorRate: 24, carRate: 16, heavyRate: 3, armWeights: { north: 0.6, east: 1.6, south: 0.6, west: 1.5 } } },
  { name: 'heavy_corridor', patch: { motorRate: 16, carRate: 14, heavyRate: 8, driverDiscipline: 0.75 } },
  { name: 'low_disc_rain', patch: { motorRate: 26, carRate: 16, heavyRate: 3, driverDiscipline: 0.45, environment: { weather: 'heavy-rain', dynamicWeather: false, timeMode: 'static', startHour: 17, timeCompression: 0.75 } } },
];

const STATE_NAMES = [
  'q_n', 'q_e', 'q_s', 'q_w',
  'w_n', 'w_e', 'w_s', 'w_w',
  'occ_n', 'occ_e', 'occ_s', 'occ_w',
  'hvy_n', 'hvy_e', 'hvy_s', 'hvy_w',
  'act_n', 'act_e', 'act_s', 'act_w',
  'phase_elapsed', 'rain',
] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function extractState(snap: SimSnapshot): number[] {
  const q = snap.stats.queueByArm;
  const maxW: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };
  const hvy: Record<ArmId, number> = { north: 0, east: 0, south: 0, west: 0 };
  for (let i = 0; i < snap.vehicles.length; i++) {
    const v = snap.vehicles[i];
    if (v.distanceAlongPath < v.stopLineDist && v.speed < 1.2) {
      const a = v.originArm as ArmId;
      if (a in maxW) {
        if (v.waitingTime > maxW[a]) maxW[a] = v.waitingTime;
        if (v.vClass === 'heavy') hvy[a] += 1;
      }
    }
  }
  const loops = snap.signal.detectorLoops ?? {};
  const act = snap.signal.activeArm;
  const rain = snap.stats.environment?.rainIntensity ?? 0;
  return [
    q.north ?? 0, q.east ?? 0, q.south ?? 0, q.west ?? 0,
    Math.round(maxW.north * 10) / 10, Math.round(maxW.east * 10) / 10,
    Math.round(maxW.south * 10) / 10, Math.round(maxW.west * 10) / 10,
    Math.round((loops.north?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.east?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.south?.occupancy ?? 0) * 1000) / 1000,
    Math.round((loops.west?.occupancy ?? 0) * 1000) / 1000,
    hvy.north, hvy.east, hvy.south, hvy.west,
    act === 'north' ? 1 : 0, act === 'east' ? 1 : 0, act === 'south' ? 1 : 0, act === 'west' ? 1 : 0,
    Math.round(snap.signal.phaseElapsed * 10) / 10,
    Math.round(rain * 100) / 100,
  ];
}

function chooseAction(snap: SimSnapshot, policy: 'adaptive' | 'explore' | 'fixed', rng: () => number): 0 | 1 {
  const elapsed = snap.signal.phaseElapsed;
  if (elapsed < MIN_GREEN_SEC) return 0;
  if (elapsed >= MAX_GREEN_SEC) return 1;
  if (policy === 'fixed') return elapsed >= 15 ? 1 : 0;

  const act = snap.signal.activeArm;
  const actQ = snap.stats.queueByArm[act] ?? 0;
  let maxOtherQ = 0;
  for (const a of ARMS) {
    if (a !== act) maxOtherQ = Math.max(maxOtherQ, snap.stats.queueByArm[a] ?? 0);
  }
  if (policy === 'explore') {
    const p = actQ === 0 && maxOtherQ > 0 ? 0.65 : elapsed > 18 ? 0.35 : 0.14;
    return rng() < p ? 1 : 0;
  }
  if (actQ === 0 && maxOtherQ > 0) return 1;
  if (maxOtherQ >= actQ + 5 && elapsed >= 8) return 1;
  if (rng() < 0.08) return 1;
  return 0;
}

const ep = Number(process.argv[2] || 0);
const seconds = Number(process.argv[3] || 600);
const outFile = process.argv[4];
const policies = ['adaptive', 'explore', 'fixed'] as const;
const scenario = SCENARIOS[ep % SCENARIOS.length];
const policy = policies[ep % policies.length];
const seed = 1000 + ep * 37;
const rng = mulberry32(seed ^ 0x9e3779b9);

const sim = new TrafficSimulation({
  ...DEFAULT_CONFIG,
  ...scenario.patch,
  adaptiveSignal: false,
  signalPhasePreset: '4-phase-split',
  fixedTimestepHz: 20, // minimum supported physics rate (1.5x faster than 30 Hz, 3x faster than 60 Hz)
  greenDuration: MAX_GREEN_SEC + 5,
  yellowDuration: 3,
  allRedDuration: 1.5,
  incidentsEnabled: false,
  microHazardsEnabled: false,
  sideFrictionEnabled: ep % 2 === 0,
});
sim.setSeed(seed);
// Warm up 15s using max allowed dt=0.1 (2 substeps/call)
for (let w = 0; w < 150; w++) sim.step(0.1);

const totalDecisions = Math.floor(seconds);
const lines: string[] = [];
const header = ['episode', 'scenario', 'policy', 'seed', 'sim_time', ...STATE_NAMES, 'action', 'reward', ...STATE_NAMES.map((n) => `ns_${n}`), 'done'].join(',');
lines.push(header);

let snap = sim.getSnapshot();
for (let d = 0; d < totalDecisions; d++) {
  if (snap.signal.activeColor !== 'green') {
    for (let k = 0; k < 10; k++) sim.step(0.1);
    snap = sim.getSnapshot();
    continue;
  }
  const s = extractState(snap);
  const exitBefore = snap.stats.totalExitedAllTime;
  const simTimeBefore = snap.stats.simTime;
  const action = chooseAction(snap, policy, rng);
  if (action === 1) sim.forceAdvancePhase();
  for (let k = 0; k < 10; k++) sim.step(0.1);

  // Reuse snapshot for next iteration to cut allocations in half
  snap = sim.getSnapshot();
  const ns = extractState(snap);
  const dExit = Math.max(0, snap.stats.totalExitedAllTime - exitBefore);
  const qSum = ns[0] + ns[1] + ns[2] + ns[3];
  const wMax = Math.max(ns[4], ns[5], ns[6], ns[7]);
  const reward = Math.round((-0.1 * qSum - 0.01 * wMax + 1.5 * dExit - 0.25 * action) * 1000) / 1000;
  const done = d === totalDecisions - 1 ? 1 : 0;
  lines.push(`${ep},${scenario.name},${policy},${seed},${simTimeBefore.toFixed(1)},${s.join(',')},${action},${reward},${ns.join(',')},${done}`);
}

fs.writeFileSync(outFile, lines.join('\n') + '\n', 'utf8');
console.log(`[ep ${ep + 1}] ${scenario.name} | ${policy} | rows=${lines.length - 1} | exited=${snap.stats.totalExitedAllTime} | avgWait=${snap.stats.avgWaitTime.toFixed(1)}s`);
'''
with open(COLLECTOR_TS, "w", encoding="utf-8") as f:
    f.write(collector_code)

# ==============================================================================
# 4. PARALLEL DATA COLLECTION
# ==============================================================================
print(f"\n[DATA] Collecting {EPISODES} episodes x {SECONDS_PER_EP}s ({WORKERS} workers)...")
t_data = time.time()
for old in glob.glob(f"{SHARD_DIR}/ep_*.csv"):
    os.remove(old)

tsx_bin = f"{REPO}/node_modules/.bin/tsx"


def run_ep(ep: int) -> tuple[str, str]:
    shard = f"{SHARD_DIR}/ep_{ep:04d}.csv"
    p = subprocess.run(
        [tsx_bin, COLLECTOR_TS, str(ep), str(SECONDS_PER_EP), shard],
        cwd=REPO,
        capture_output=True,
        text=True,
    )
    if p.returncode != 0:
        raise RuntimeError(f"Episode {ep} failed:\n{p.stdout}\n{p.stderr}")
    return p.stdout.strip(), shard


shards: list[str] = []
with ThreadPoolExecutor(max_workers=WORKERS) as ex:
    futs = [ex.submit(run_ep, ep) for ep in range(EPISODES)]
    for fut in as_completed(futs):
        msg, shard = fut.result()
        shards.append(shard)
        print(msg, flush=True)

DATASET_CSV = f"{OUT_DIR}/signal_dataset_v2.csv"
shards.sort()
total_rows = 0
with open(DATASET_CSV, "w", encoding="utf-8") as out_f:
    for idx, sh in enumerate(shards):
        with open(sh, "r", encoding="utf-8") as in_f:
            lines = in_f.readlines()
            if idx == 0:
                out_f.writelines(lines)
                total_rows += max(0, len(lines) - 1)
            else:
                out_f.writelines(lines[1:])
                total_rows += max(0, len(lines) - 1)

size_mb = os.path.getsize(DATASET_CSV) / (1024 * 1024)
print(
    f"[DATA DONE] {total_rows:,} transitions ({size_mb:.2f} MB) in "
    f"{time.time() - t_data:.1f}s -> {DATASET_CSV}"
)

# ==============================================================================
# 5. PYTORCH DOUBLE-DQN + CQL TRAINING ON GPU
# ==============================================================================
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import DataLoader, TensorDataset

STATE_COLS = [
    "q_n", "q_e", "q_s", "q_w",
    "w_n", "w_e", "w_s", "w_w",
    "occ_n", "occ_e", "occ_s", "occ_w",
    "hvy_n", "hvy_e", "hvy_s", "hvy_w",
    "act_n", "act_e", "act_s", "act_w",
    "phase_elapsed", "rain",
]
NEXT_COLS = [f"ns_{c}" for c in STATE_COLS]

device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
print(
    f"\n[TRAIN] Device: {device}"
    + (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else "")
)

df = pd.read_csv(DATASET_CSV)
print("[TRAIN] Action distribution:", df["action"].value_counts().sort_index().to_dict())
print(
    f"[TRAIN] Reward mean={df['reward'].mean():.3f} std={df['reward'].std():.3f} "
    f"min={df['reward'].min():.3f} max={df['reward'].max():.3f}"
)

eps = sorted(df["episode"].unique())
rng = np.random.default_rng(42)
rng.shuffle(eps)
n_val = max(1, int(len(eps) * 0.15)) if len(eps) > 1 else 0
val_set = set(eps[:n_val])
tr_df = df[~df["episode"].isin(val_set)]
va_df = df[df["episode"].isin(val_set)] if n_val > 0 else tr_df.sample(frac=0.15, random_state=42)

S_raw = tr_df[STATE_COLS].to_numpy(dtype=np.float32)
mean = S_raw.mean(axis=0)
std = np.where(S_raw.std(axis=0) < 1e-6, 1.0, S_raw.std(axis=0))


def make_tensors(frame: pd.DataFrame):
    s = (frame[STATE_COLS].to_numpy(dtype=np.float32) - mean) / std
    ns = (frame[NEXT_COLS].to_numpy(dtype=np.float32) - mean) / std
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


tr_loader = DataLoader(TensorDataset(*make_tensors(tr_df)), batch_size=BATCH_SIZE, shuffle=True)
va_s, va_a, va_r, va_ns, va_d = [t.to(device) for t in make_tensors(va_df)]


class SignalQNet(nn.Module):
    def __init__(self, in_dim: int, h: int = HIDDEN_SIZE):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(in_dim, h),
            nn.ReLU(),
            nn.Linear(h, h),
            nn.ReLU(),
            nn.Linear(h, h // 2),
            nn.ReLU(),
            nn.Linear(h // 2, 2),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


q_net = SignalQNet(len(STATE_COLS)).to(device)
target_net = SignalQNet(len(STATE_COLS)).to(device)
target_net.load_state_dict(q_net.state_dict())
opt = torch.optim.AdamW(q_net.parameters(), lr=LR, weight_decay=1e-4)
scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=EPOCHS)

n_params = sum(p.numel() for p in q_net.parameters())
print(
    f"[MODEL] MLP {len(STATE_COLS)}->{HIDDEN_SIZE}->{HIDDEN_SIZE}->{HIDDEN_SIZE // 2}->2 "
    f"({n_params:,} params)"
)

hist_loss, hist_td, hist_cql, hist_sw, hist_qmean = [], [], [], [], []
t_tr = time.time()
for ep_i in range(1, EPOCHS + 1):
    q_net.train()
    tot_l = tot_td = tot_cql = 0.0
    nb = 0
    for bs, ba, br, bns, bd in tr_loader:
        bs = bs.to(device)
        ba = ba.to(device)
        br = br.to(device)
        bns = bns.to(device)
        bd = bd.to(device)

        q_all = q_net(bs)
        q_sa = q_all.gather(1, ba.unsqueeze(1)).squeeze(1)
        with torch.no_grad():
            na = q_net(bns).argmax(dim=1, keepdim=True)
            qn = target_net(bns).gather(1, na).squeeze(1)
            tgt = br + GAMMA * (1.0 - bd) * qn
        td = F.smooth_l1_loss(q_sa, tgt)
        cql = (torch.logsumexp(q_all, dim=1) - q_sa).mean()
        loss = td + CQL_ALPHA * cql

        opt.zero_grad()
        loss.backward()
        torch.nn.utils.clip_grad_norm_(q_net.parameters(), 5.0)
        opt.step()
        with torch.no_grad():
            for p, tp in zip(q_net.parameters(), target_net.parameters()):
                tp.data.mul_(0.995).add_(0.005 * p.data)

        tot_l += loss.item()
        tot_td += td.item()
        tot_cql += cql.item()
        nb += 1
    scheduler.step()

    q_net.eval()
    with torch.no_grad():
        vq = q_net(va_s)
        vp = vq.argmax(dim=1)
        sw = vp.float().mean().item()
        ag = (vp == va_a).float().mean().item()
        qm = vq.max(dim=1).values.mean().item()
    hist_loss.append(tot_l / max(1, nb))
    hist_td.append(tot_td / max(1, nb))
    hist_cql.append(tot_cql / max(1, nb))
    hist_sw.append(sw)
    hist_qmean.append(qm)
    if ep_i == 1 or ep_i % 10 == 0 or ep_i == EPOCHS:
        vram = (
            f"{torch.cuda.max_memory_allocated() / (1024**2):.1f}MB"
            if device.type == "cuda"
            else "CPU"
        )
        print(
            f"Epoch {ep_i:02d}/{EPOCHS} | loss={hist_loss[-1]:.4f} "
            f"(td={hist_td[-1]:.4f} cql={hist_cql[-1]:.4f}) | "
            f"val_switch={sw * 100:.1f}% | agree={ag * 100:.1f}% | Q={qm:.2f} | peakVRAM={vram}"
        )

train_sec = time.time() - t_tr
print(f"[TRAIN DONE] {EPOCHS} epochs in {train_sec:.1f}s")

# ==============================================================================
# 6. EXPORT WEIGHTS JSON, PLOT & AUTO-DOWNLOAD
# ==============================================================================
WEIGHTS_JSON = f"{OUT_DIR}/trained_signal_ai_v2.json"
PLOT_PNG = f"{OUT_DIR}/training_curves_v2.png"

layers_export = []
for mod in q_net.net:
    if isinstance(mod, nn.Linear):
        layers_export.append(
            {
                "weight": mod.weight.detach().cpu().numpy().round(6).tolist(),
                "bias": mod.bias.detach().cpu().numpy().round(6).tolist(),
            }
        )

with open(WEIGHTS_JSON, "w", encoding="utf-8") as f:
    json.dump(
        {
            "schema": "adaptive-signal-dqn/v2",
            "stateNames": STATE_COLS,
            "actions": ["hold_green", "switch_phase"],
            "activation": "relu",
            "mean": mean.round(6).tolist(),
            "std": std.round(6).tolist(),
            "layers": layers_export,
            "meta": {
                "episodes": EPISODES,
                "secondsPerEpisode": SECONDS_PER_EP,
                "transitions": int(len(df)),
                "epochs": EPOCHS,
                "params": int(n_params),
                "finalLoss": round(hist_loss[-1], 5),
                "finalSwitchRate": round(hist_sw[-1], 4),
                "finalMeanQ": round(hist_qmean[-1], 3),
                "device": str(device),
                "trainSeconds": round(train_sec, 1),
            },
        },
        f,
    )

fig, ax = plt.subplots(1, 3, figsize=(15, 4))
ax[0].plot(hist_loss, label="Total")
ax[0].plot(hist_td, "--", label="TD")
ax[0].plot(hist_cql, ":", label="CQL")
ax[0].set_title("Training Loss (Double DQN + CQL)")
ax[0].set_xlabel("Epoch")
ax[0].legend()
ax[0].grid(alpha=0.3)

ax[1].plot([x * 100 for x in hist_sw], color="#0F766E")
ax[1].set_title("Validation Switch Rate (%)")
ax[1].set_xlabel("Epoch")
ax[1].grid(alpha=0.3)

ax[2].plot(hist_qmean, color="#B45309")
ax[2].set_title("Validation Max Q-Value")
ax[2].set_xlabel("Epoch")
ax[2].grid(alpha=0.3)

plt.tight_layout()
plt.savefig(PLOT_PNG, dpi=140)
plt.show()

print(f"\n[ALL DONE] Output saved in: {OUT_DIR}")
for fn in sorted(os.listdir(OUT_DIR)):
    fp = os.path.join(OUT_DIR, fn)
    print(f"  - {fn} ({os.path.getsize(fp) / 1024:.1f} KB)")

if not USING_DRIVE:
    try:
        from google.colab import files
        files.download(WEIGHTS_JSON)
        files.download(PLOT_PNG)
    except Exception:
        print("Download manually via the Files panel on the left -> adaptive-signal-ml/")
