"""
GPU-Native Vectorized Traffic Signal RL Trainer (PyTorch CUDA / Tesla T4).
Simulates 4,096 parallel 4-arm Indonesian intersections directly as GPU tensors
matching Adaptive Signal's exact 22-feature schema, trains a Double-DQN agent,
benchmarks it against Fixed-Time and Rule-Based Adaptive baselines on 1,024
unseen parallel intersections, and exports lightweight JSON weights for TypeScript.

Usage (Google Colab T4 GPU):
  python3 gpu_rl_trainer.py
"""

import json
import os
import time

import matplotlib.pyplot as plt
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

# ==============================================================================
# CONFIGURATION (tuned to genuinely utilize Tesla T4 15 GB VRAM)
# ==============================================================================
NUM_ENVS = 4096          # parallel intersections simulated simultaneously on GPU
EVAL_ENVS = 1024         # unseen intersections for final A/B benchmark
TOTAL_STEPS = 1200       # env seconds per run (4096 * 1200 = 4.9M intersection-seconds!)
EPISODE_LEN = 300        # reset each env every 300 simulated seconds
MIN_GREEN = 5.0
MAX_GREEN = 30.0
CLEARANCE_SEC = 4.5      # 3.0s yellow + 1.5s all-red
BUFFER_CAP = 500_000     # GPU replay buffer capacity
BATCH_SIZE = 2048        # large GPU batch keeps T4 Tensor Cores busy
HIDDEN_SIZE = 512        # MLP: 22 -> 512 -> 512 -> 256 -> 2
UPDATES_PER_STEP = 2
LR = 5e-4
GAMMA = 0.96
EPS_START = 1.0
EPS_END = 0.05
EPS_DECAY_STEPS = 800
TAU = 0.01

OUT_DIR = "/content/adaptive-signal-ml"
os.makedirs(OUT_DIR, exist_ok=True)

STATE_COLS = [
    "q_n", "q_e", "q_s", "q_w",
    "w_n", "w_e", "w_s", "w_w",
    "occ_n", "occ_e", "occ_s", "occ_w",
    "hvy_n", "hvy_e", "hvy_s", "hvy_w",
    "act_n", "act_e", "act_s", "act_w",
    "phase_elapsed", "rain",
]


class VectorizedIntersectionEnv:
    """
    4-arm Indonesian intersection batch dynamics on CUDA:
    - Poisson vehicle arrivals (motor/car/heavy) with asymmetric N-S / E-W waves & rain
    - Heavy-truck launch inertia & rain grip penalty reducing saturation discharge
    - Realistic yellow (3.0s) + all-red (1.5s) phase-switch clearance cost
    - Queue-weighted max waiting time tracking matching collect_dataset schema
    """

    def __init__(self, n_envs: int, device: torch.device, seed: int = 42):
        self.n = n_envs
        self.dev = device
        torch.manual_seed(seed)
        if device.type == "cuda":
            torch.cuda.manual_seed_all(seed)
        self.gen = torch.Generator(device=device).manual_seed(seed)

        self.q_motor = torch.zeros(n_envs, 4, device=device)
        self.q_car = torch.zeros(n_envs, 4, device=device)
        self.q_heavy = torch.zeros(n_envs, 4, device=device)
        self.max_wait = torch.zeros(n_envs, 4, device=device)

        self.active_arm = torch.zeros(n_envs, dtype=torch.long, device=device)
        self.phase_elapsed = torch.zeros(n_envs, device=device)
        self.clearance = torch.zeros(n_envs, device=device)
        self.step_count = torch.zeros(n_envs, dtype=torch.long, device=device)

        # Per-env traffic scenario parameters (diverse Indonesian regimes)
        self.arrival_scale = torch.zeros(n_envs, 4, device=device)
        self.heavy_share = torch.zeros(n_envs, device=device)
        self.rain = torch.zeros(n_envs, device=device)
        self.reset_all()

    def _sample_scenarios(self, mask: torch.Tensor) -> None:
        m = int(mask.sum().item())
        if m == 0:
            return
        # Base total arrival rate per arm: ~0.10 to 0.36 veh/s (6..22 veh/min/arm)
        base = 0.08 + 0.16 * torch.rand(m, 1, generator=self.gen, device=self.dev)
        # Asymmetric weights (some NS-heavy, some EW-heavy, some balanced)
        asym = 0.55 + 1.05 * torch.rand(m, 4, generator=self.gen, device=self.dev)
        self.arrival_scale[mask] = base * asym
        self.heavy_share[mask] = 0.05 + 0.16 * torch.rand(m, generator=self.gen, device=self.dev)
        is_rain = torch.rand(m, generator=self.gen, device=self.dev) < 0.28
        rain_val = torch.rand(m, generator=self.gen, device=self.dev) * 0.9 + 0.1
        self.rain[mask] = torch.where(is_rain, rain_val, torch.zeros_like(rain_val))

    def reset_mask(self, mask: torch.Tensor) -> None:
        if not mask.any():
            return
        self._sample_scenarios(mask)
        m = int(mask.sum().item())
        self.q_motor[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 4.0
        self.q_car[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 3.0
        self.q_heavy[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 0.8
        self.max_wait[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 12.0
        self.active_arm[mask] = torch.randint(0, 4, (m,), generator=self.gen, device=self.dev)
        self.phase_elapsed[mask] = MIN_GREEN * torch.rand(m, generator=self.gen, device=self.dev)
        self.clearance[mask] = 0.0
        self.step_count[mask] = 0

    def reset_all(self) -> torch.Tensor:
        self.reset_mask(torch.ones(self.n, dtype=torch.bool, device=self.dev))
        return self.get_obs()

    def get_obs(self) -> torch.Tensor:
        total_q = self.q_motor + self.q_car + self.q_heavy
        # Occupancy calibrated to 2-lane 40m detector loop (~16m EMP equiv capacity)
        emp = self.q_motor * 0.25 + self.q_car * 1.0 + self.q_heavy * 1.5
        occ = torch.clamp(emp / 18.0, 0.0, 1.0)
        act_oh = F.one_hot(self.active_arm, num_classes=4).float()
        return torch.cat(
            [
                total_q,
                self.max_wait,
                occ,
                self.q_heavy,
                act_oh,
                self.phase_elapsed.unsqueeze(1),
                self.rain.unsqueeze(1),
            ],
            dim=1,
        )

    def step(self, action: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        # Enforce [MIN_GREEN, MAX_GREEN] safety guard just like real controller
        in_green = self.clearance <= 0.0
        do_switch = in_green & (
            ((action == 1) & (self.phase_elapsed >= MIN_GREEN))
            | (self.phase_elapsed >= MAX_GREEN)
        )

        # Start clearance phase when switching
        self.clearance = torch.where(
            do_switch, torch.full_like(self.clearance, CLEARANCE_SEC), self.clearance
        )
        self.active_arm = torch.where(do_switch, (self.active_arm + 1) % 4, self.active_arm)
        self.phase_elapsed = torch.where(do_switch, torch.zeros_like(self.phase_elapsed), self.phase_elapsed)

        # Poisson arrivals (motor ~54%, car ~37%, heavy ~9% scaled by scenario)
        lam = self.arrival_scale
        arr_total = torch.poisson(lam)
        hs = self.heavy_share.unsqueeze(1)
        arr_hvy = torch.binomial(arr_total, hs.expand_as(arr_total))
        rem = torch.clamp(arr_total - arr_hvy, min=0.0)
        arr_mot = torch.binomial(rem, torch.full_like(rem, 0.58))
        arr_car = rem - arr_mot

        self.q_motor += arr_mot
        self.q_car += arr_car
        self.q_heavy += arr_hvy

        # Advance phase timer & discharge active arm if green
        now_green = self.clearance <= 0.0
        self.phase_elapsed = torch.where(now_green, self.phase_elapsed + 1.0, self.phase_elapsed)
        self.clearance = torch.clamp(self.clearance - 1.0, min=0.0)

        # Saturation flow calibrated for 2-lane Indonesian intersection (SMP/s)
        # Motor filters faster; heavy trucks & rain slow discharge; launch ramp in first 3s
        launch_ramp = torch.clamp(0.45 + 0.2 * self.phase_elapsed, 0.45, 1.0)
        rain_pen = 1.0 - 0.28 * self.rain
        act_oh = F.one_hot(self.active_arm, num_classes=4).float()
        active_hvy = (self.q_heavy * act_oh).sum(dim=1)
        active_tot = ((self.q_motor + self.q_car + self.q_heavy) * act_oh).sum(dim=1)
        hvy_frac = active_hvy / torch.clamp(active_tot, min=1.0)
        sat_smp = (1.35 * launch_ramp * rain_pen * (1.0 - 0.25 * hvy_frac)) * now_green.float()

        # Discharge motors first slightly faster, then cars, then heavy
        ex_m = torch.minimum(self.q_motor, act_oh * (sat_smp.unsqueeze(1) * 1.45))
        rem_cap = torch.clamp(sat_smp.unsqueeze(1) - ex_m * 0.25, min=0.0)
        ex_c = torch.minimum(self.q_car, act_oh * rem_cap)
        rem_cap = torch.clamp(rem_cap - ex_c, min=0.0)
        ex_h = torch.minimum(self.q_heavy, act_oh * (rem_cap / 1.5))

        self.q_motor = torch.clamp(self.q_motor - ex_m, min=0.0, max=60.0)
        self.q_car = torch.clamp(self.q_car - ex_c, min=0.0, max=40.0)
        self.q_heavy = torch.clamp(self.q_heavy - ex_h, min=0.0, max=20.0)

        exited = (ex_m + ex_c + ex_h).sum(dim=1)
        total_q_mat = self.q_motor + self.q_car + self.q_heavy
        has_q = total_q_mat > 0.25
        # Decay max_wait smoothly on discharged arm, increment on waiting arms
        self.max_wait = torch.where(has_q, self.max_wait + 1.0, torch.zeros_like(self.max_wait))
        self.max_wait = torch.where(
            act_oh > 0.5, torch.clamp(self.max_wait - (exited.unsqueeze(1) * 4.5), min=0.0), self.max_wait
        )

        # Reward aligned directly with collect_dataset.ts / real simulator KPIs
        q_sum = total_q_mat.sum(dim=1)
        w_max = self.max_wait.max(dim=1).values
        reward = -0.1 * q_sum - 0.01 * w_max + 1.5 * exited - 0.25 * do_switch.float()

        self.step_count += 1
        done = self.step_count >= EPISODE_LEN
        if done.any():
            self.reset_mask(done)

        return self.get_obs(), reward, done.float()


class SignalQNet(nn.Module):
    def __init__(self, in_dim: int = 22, h: int = HIDDEN_SIZE):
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


class GpuReplayBuffer:
    def __init__(self, cap: int, state_dim: int, device: torch.device):
        self.cap = cap
        self.dev = device
        self.s = torch.empty(cap, state_dim, dtype=torch.float32, device=device)
        self.ns = torch.empty(cap, state_dim, dtype=torch.float32, device=device)
        self.a = torch.empty(cap, dtype=torch.long, device=device)
        self.r = torch.empty(cap, dtype=torch.float32, device=device)
        self.d = torch.empty(cap, dtype=torch.float32, device=device)
        self.ptr = 0
        self.size = 0

    def push_batch(self, s, a, r, ns, d) -> None:
        n = s.shape[0]
        if n >= self.cap:
            s, a, r, ns, d = s[-self.cap:], a[-self.cap:], r[-self.cap:], ns[-self.cap:], d[-self.cap:]
            n = self.cap
        end = self.ptr + n
        if end <= self.cap:
            self.s[self.ptr:end] = s
            self.a[self.ptr:end] = a
            self.r[self.ptr:end] = r
            self.ns[self.ptr:end] = ns
            self.d[self.ptr:end] = d
        else:
            first = self.cap - self.ptr
            self.s[self.ptr:] = s[:first]
            self.a[self.ptr:] = a[:first]
            self.r[self.ptr:] = r[:first]
            self.ns[self.ptr:] = ns[:first]
            self.d[self.ptr:] = d[:first]
            rem = n - first
            self.s[:rem] = s[first:]
            self.a[:rem] = a[first:]
            self.r[:rem] = r[first:]
            self.ns[:rem] = ns[first:]
            self.d[:rem] = d[first:]
        self.ptr = end % self.cap
        self.size = min(self.cap, self.size + n)

    def sample(self, batch_size: int):
        idx = torch.randint(0, self.size, (batch_size,), device=self.dev)
        return self.s[idx], self.a[idx], self.r[idx], self.ns[idx], self.d[idx]


def rule_based_policy(obs: torch.Tensor) -> torch.Tensor:
    q = obs[:, 0:4]
    w = obs[:, 4:8]
    act_oh = obs[:, 16:20]
    elapsed = obs[:, 20]
    act_q = (q * act_oh).sum(dim=1)
    other_q = (q * (1.0 - act_oh)).max(dim=1).values
    other_w = (w * (1.0 - act_oh)).max(dim=1).values
    switch = (
        ((act_q < 0.5) & (other_q > 0.5))
        | ((other_q >= act_q + 5.0) & (elapsed >= 8.0))
        | ((other_w >= 55.0) & (elapsed >= 10.0))
    )
    return switch.long()


def fixed_time_policy(obs: torch.Tensor, green_sec: float = 15.0) -> torch.Tensor:
    return (obs[:, 20] >= green_sec).long()


@torch.no_grad()
def evaluate(name: str, policy_fn, device: torch.device, seed: int = 9999) -> dict:
    env = VectorizedIntersectionEnv(EVAL_ENVS, device, seed=seed)
    obs = env.get_obs()
    tot_r = 0.0
    tot_q = 0.0
    tot_wmax = 0.0
    for _ in range(300):
        act = policy_fn(obs)
        obs, rew, _ = env.step(act)
        tot_r += rew.mean().item()
        tot_q += obs[:, 0:4].sum(dim=1).mean().item()
        tot_wmax += obs[:, 4:8].max(dim=1).values.mean().item()
    return {
        "policy": name,
        "meanReward": round(tot_r / 300.0, 3),
        "avgTotalQueue": round(tot_q / 300.0, 2),
        "avgMaxWaitSec": round(tot_wmax / 300.0, 1),
    }


def main() -> None:
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(
        f"[DEVICE] {device}"
        + (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else " (WARNING: no CUDA!)")
    )

    # Fixed normalization scale matching real intersection ranges (keeps TypeScript inference exact)
    mean = np.zeros(len(STATE_COLS), dtype=np.float32)
    std = np.array(
        [
            15, 15, 15, 15,   # queues
            40, 40, 40, 40,   # max wait (s)
            1, 1, 1, 1,       # occupancy
            5, 5, 5, 5,       # heavy count
            1, 1, 1, 1,       # active one-hot
            20, 1,            # phase_elapsed, rain
        ],
        dtype=np.float32,
    )
    mean_t = torch.from_numpy(mean).to(device)
    std_t = torch.from_numpy(std).to(device)

    env = VectorizedIntersectionEnv(NUM_ENVS, device, seed=1234)
    buf = GpuReplayBuffer(BUFFER_CAP, len(STATE_COLS), device)
    q_net = SignalQNet(len(STATE_COLS), HIDDEN_SIZE).to(device)
    tgt_net = SignalQNet(len(STATE_COLS), HIDDEN_SIZE).to(device)
    tgt_net.load_state_dict(q_net.state_dict())
    opt = torch.optim.AdamW(q_net.parameters(), lr=LR, weight_decay=1e-4)
    n_params = sum(p.numel() for p in q_net.parameters())

    print(
        f"[CONFIG] envs={NUM_ENVS:,} | steps={TOTAL_STEPS} "
        f"({NUM_ENVS * TOTAL_STEPS / 1e6:.2f}M transitions) | "
        f"buffer={BUFFER_CAP:,} | batch={BATCH_SIZE} | params={n_params:,}"
    )

    obs = env.get_obs()
    hist_rew, hist_q, hist_loss, hist_eps = [], [], [], []
    t0 = time.time()

    for step in range(1, TOTAL_STEPS + 1):
        eps = max(EPS_END, EPS_START - (EPS_START - EPS_END) * (step / EPS_DECAY_STEPS))
        with torch.no_grad():
            nobs_in = (obs - mean_t) / std_t
            greedy = q_net(nobs_in).argmax(dim=1)
            rand_mask = torch.rand(NUM_ENVS, device=device) < eps
            rand_act = torch.randint(0, 2, (NUM_ENVS,), device=device)
            action = torch.where(rand_mask, rand_act, greedy)

        next_obs, reward, done = env.step(action)
        buf.push_batch(obs, action, reward, next_obs, done)
        obs = next_obs

        loss_val = 0.0
        if buf.size >= BATCH_SIZE * 4:
            for _ in range(UPDATES_PER_STEP):
                bs, ba, br, bns, bd = buf.sample(BATCH_SIZE)
                bs_n = (bs - mean_t) / std_t
                bns_n = (bns - mean_t) / std_t
                q_sa = q_net(bs_n).gather(1, ba.unsqueeze(1)).squeeze(1)
                with torch.no_grad():
                    na = q_net(bns_n).argmax(dim=1, keepdim=True)
                    qn = tgt_net(bns_n).gather(1, na).squeeze(1)
                    target = br + GAMMA * (1.0 - bd) * qn
                loss = F.smooth_l1_loss(q_sa, target)
                opt.zero_grad()
                loss.backward()
                torch.nn.utils.clip_grad_norm_(q_net.parameters(), 5.0)
                opt.step()
                with torch.no_grad():
                    for p, tp in zip(q_net.parameters(), tgt_net.parameters()):
                        tp.data.mul_(1.0 - TAU).add_(TAU * p.data)
                loss_val += loss.item()
            loss_val /= UPDATES_PER_STEP

        hist_rew.append(reward.mean().item())
        hist_q.append(next_obs[:, 0:4].sum(dim=1).mean().item())
        hist_loss.append(loss_val)
        hist_eps.append(eps)

        if step == 1 or step % 150 == 0 or step == TOTAL_STEPS:
            dt = time.time() - t0
            tps = (step * NUM_ENVS) / max(1e-3, dt)
            vram = (
                f"{torch.cuda.memory_allocated() / (1024**2):.0f}MB / "
                f"peak {torch.cuda.max_memory_allocated() / (1024**2):.0f}MB"
                if device.type == "cuda"
                else "CPU"
            )
            print(
                f"Step {step:04d}/{TOTAL_STEPS} | eps={eps:.2f} | rew={hist_rew[-1]:.2f} "
                f"| q={hist_q[-1]:.1f} | loss={loss_val:.4f} | {tps/1000:.1f}k steps/s | VRAM={vram}",
                flush=True,
            )

    train_sec = time.time() - t0
    print(f"\n[TRAIN DONE] {NUM_ENVS * TOTAL_STEPS / 1e6:.2f}M steps in {train_sec:.1f}s")

    # A/B Benchmark on 1,024 unseen parallel intersections
    q_net.eval()
    eval_fixed = evaluate("Fixed-Time (15s)", lambda o: fixed_time_policy(o, 15.0), device)
    eval_rule = evaluate("Adaptive Rule-Based", rule_based_policy, device)
    eval_gpu = evaluate(
        "GPU Double-DQN (Trained)",
        lambda o: q_net((o - mean_t) / std_t).argmax(dim=1),
        device,
    )
    print("\n=== BENCHMARK ON 1,024 UNSEEN INTERSECTIONS (300s) ===")
    for row in (eval_fixed, eval_rule, eval_gpu):
        print(
            f"  {row['policy']:<26} | reward={row['meanReward']:>7.3f} "
            f"| avgQueue={row['avgTotalQueue']:>5.2f} | avgMaxWait={row['avgMaxWaitSec']:>5.1f}s"
        )

    # Export weights JSON for TypeScript integration
    weights_path = os.path.join(OUT_DIR, "trained_signal_ai_gpu.json")
    layers = []
    for mod in q_net.net:
        if isinstance(mod, nn.Linear):
            layers.append(
                {
                    "weight": mod.weight.detach().cpu().numpy().round(5).tolist(),
                    "bias": mod.bias.detach().cpu().numpy().round(5).tolist(),
                }
            )
    with open(weights_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "schema": "adaptive-signal-dqn/v2",
                "stateNames": STATE_COLS,
                "actions": ["hold_green", "switch_phase"],
                "activation": "relu",
                "mean": mean.tolist(),
                "std": std.tolist(),
                "layers": layers,
                "meta": {
                    "numEnvs": NUM_ENVS,
                    "totalEnvSteps": NUM_ENVS * TOTAL_STEPS,
                    "params": int(n_params),
                    "trainSeconds": round(train_sec, 1),
                    "device": str(device),
                    "benchmark": [eval_fixed, eval_rule, eval_gpu],
                },
            },
            f,
        )

    # Save training curves plot
    plot_path = os.path.join(OUT_DIR, "gpu_training_curves.png")
    fig, ax = plt.subplots(1, 3, figsize=(15, 4))
    w = 20
    sm = lambda a: np.convolve(a, np.ones(w) / w, mode="valid") if len(a) > w else a
    ax[0].plot(sm(hist_rew), color="#0F766E")
    ax[0].set_title("Mean Reward (higher = better)")
    ax[0].set_xlabel("Step")
    ax[0].grid(alpha=0.3)

    ax[1].plot(sm(hist_q), color="#B45309")
    ax[1].set_title("Mean Total Queue (lower = better)")
    ax[1].set_xlabel("Step")
    ax[1].grid(alpha=0.3)

    ax[2].plot(sm(hist_loss), color="#334155")
    ax[2].set_title("Double-DQN Loss")
    ax[2].set_xlabel("Step")
    ax[2].grid(alpha=0.3)

    plt.tight_layout()
    plt.savefig(plot_path, dpi=140)
    print(f"\n[SAVED] {weights_path} ({os.path.getsize(weights_path) / 1024:.1f} KB)")
    print(f"[SAVED] {plot_path} ({os.path.getsize(plot_path) / 1024:.1f} KB)")

    try:
        from google.colab import files
        files.download(weights_path)
        files.download(plot_path)
    except Exception:
        pass


if __name__ == "__main__":
    main()
