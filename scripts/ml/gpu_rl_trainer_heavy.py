"""
Heavy GPU-Native Traffic Signal RL Trainer (Tesla T4 15 GB VRAM target: ~9-11 GB).

Key upgrades over v1 (gpu_rl_trainer.py):
  1. 65,536 parallel 4-arm Indonesian intersections simultaneously on CUDA
  2. Dynamic GPU Replay Buffer sized safely up to 36M transitions (~6.8-9.5 GB VRAM)
  3. Larger Dueling Double-DQN Teacher (22 -> 1024 -> 1024 -> 512 -> V+A)
  4. Richer dynamics: platoon arrival bursts, dynamic rain shifts, quadratic anti-starvation
  5. Built-in Knowledge Distillation: compresses the heavy Teacher into a sleek,
     browser-ready Student MLP (22 -> 128 -> 128 -> 64 -> 2, < 500 KB JSON!)
  6. Benchmarks all 4 policies (Fixed-Time, Adaptive Rule-Based, Heavy Teacher, Distilled Student)
     on 4,096 unseen parallel intersections, exports JSON + .pt + training curves PNG.

Usage (Google Colab Tesla T4 GPU):
  python3 gpu_rl_trainer_heavy.py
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
# CONFIGURATION (tuned for Tesla T4 15 GB VRAM -> ~9-11 GB real usage)
# ==============================================================================
NUM_ENVS = 65_536        # 16x more parallel intersections than v1
EVAL_ENVS = 4_096        # unseen parallel intersections for A/B benchmark
TOTAL_STEPS = 1_200      # 65,536 * 1,200 = 78.6M simulated intersection-seconds!
EPISODE_LEN = 360        # simulated seconds per episode reset
MIN_GREEN = 5.0
MAX_GREEN = 30.0
CLEARANCE_SEC = 4.5      # 3.0s yellow + 1.5s all-red

BATCH_SIZE = 16_384      # keeps T4 Tensor Cores saturated
TEACHER_HIDDEN = 1024    # Dueling Double-DQN Teacher (~1.6M params)
STUDENT_HIDDEN = 128     # Browser-ready Student MLP (~28k params, < 500 KB JSON)
UPDATES_PER_STEP = 2
DISTILL_STEPS = 1_500
DISTILL_BATCH = 16_384

LR = 4e-4
GAMMA = 0.96
EPS_START = 1.0
EPS_END = 0.04
EPS_DECAY_STEPS = 850
TAU = 0.008
TARGET_FREE_VRAM_GB = 3.5  # safety headroom so T4 never hits OOM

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


def compute_safe_buffer_cap(state_dim: int, device: torch.device) -> int:
    """Dynamically size GPU replay buffer to fill ~9.5-11 GB total VRAM safely on T4."""
    if device.type != "cuda":
        return 250_000
    free_b, total_b = torch.cuda.mem_get_info()
    # Bytes per transition: s(f32) + ns(f32) + a(int64) + r(f32) + d(f32)
    bytes_per_row = (state_dim * 2 + 2) * 4 + 8
    usable_b = max(1_000_000_000, free_b - int(TARGET_FREE_VRAM_GB * (1024**3)))
    cap = int(usable_b // bytes_per_row)
    cap = max(2_000_000, min(42_000_000, (cap // 100_000) * 100_000))
    print(
        f"[VRAM PLAN] total={total_b / (1024**3):.1f}GB | free={free_b / (1024**3):.1f}GB "
        f"| replay_cap={cap:,} (~{cap * bytes_per_row / (1024**3):.2f}GB)"
    )
    return cap


class VectorizedIntersectionEnv:
    """
    High-realism 4-arm Indonesian intersection batch simulator on CUDA:
    - Poisson arrivals with platoon burst waves, asymmetric N-S/E-W corridors & dynamic rain
    - Heavy-truck launch drag & rain grip penalty
    - Realistic 3.0s yellow + 1.5s all-red clearance cost
    - Quadratic anti-starvation reward penalizing long waiting times strongly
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

        self.arrival_scale = torch.zeros(n_envs, 4, device=device)
        self.heavy_share = torch.zeros(n_envs, device=device)
        self.rain = torch.zeros(n_envs, device=device)
        self.wave_phase = torch.zeros(n_envs, device=device)
        self.wave_amp = torch.zeros(n_envs, device=device)
        self.reset_all()

    def _sample_scenarios(self, mask: torch.Tensor) -> None:
        m = int(mask.sum().item())
        if m == 0:
            return
        # Wide spectrum: light (0.06) to heavily congested rush hour (0.28) veh/s/arm
        base = 0.06 + 0.22 * torch.rand(m, 1, generator=self.gen, device=self.dev)
        asym = 0.40 + 1.35 * torch.rand(m, 4, generator=self.gen, device=self.dev)
        self.arrival_scale[mask] = base * asym
        self.heavy_share[mask] = 0.04 + 0.18 * torch.rand(m, generator=self.gen, device=self.dev)
        is_rain = torch.rand(m, generator=self.gen, device=self.dev) < 0.32
        rain_val = torch.rand(m, generator=self.gen, device=self.dev) * 0.9 + 0.1
        self.rain[mask] = torch.where(is_rain, rain_val, torch.zeros_like(rain_val))
        self.wave_phase[mask] = torch.rand(m, generator=self.gen, device=self.dev) * (2.0 * np.pi)
        self.wave_amp[mask] = 0.25 * torch.rand(m, generator=self.gen, device=self.dev)

    def reset_mask(self, mask: torch.Tensor) -> None:
        if not mask.any():
            return
        self._sample_scenarios(mask)
        m = int(mask.sum().item())
        self.q_motor[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 5.0
        self.q_car[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 4.0
        self.q_heavy[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 1.0
        self.max_wait[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 15.0
        self.active_arm[mask] = torch.randint(0, 4, (m,), generator=self.gen, device=self.dev)
        self.phase_elapsed[mask] = MIN_GREEN * torch.rand(m, generator=self.gen, device=self.dev)
        self.clearance[mask] = 0.0
        self.step_count[mask] = 0

    def reset_all(self) -> torch.Tensor:
        self.reset_mask(torch.ones(self.n, dtype=torch.bool, device=self.dev))
        return self.get_obs()

    def get_obs(self) -> torch.Tensor:
        total_q = self.q_motor + self.q_car + self.q_heavy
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
        in_green = self.clearance <= 0.0
        do_switch = in_green & (
            ((action == 1) & (self.phase_elapsed >= MIN_GREEN))
            | (self.phase_elapsed >= MAX_GREEN)
        )

        self.clearance = torch.where(
            do_switch, torch.full_like(self.clearance, CLEARANCE_SEC), self.clearance
        )
        self.active_arm = torch.where(do_switch, (self.active_arm + 1) % 4, self.active_arm)
        self.phase_elapsed = torch.where(do_switch, torch.zeros_like(self.phase_elapsed), self.phase_elapsed)

        # Platoon wave modulation + slight dynamic rain drift
        t_rad = self.wave_phase + self.step_count.float() * 0.045
        wave = 1.0 + (self.wave_amp * torch.sin(t_rad)).unsqueeze(1)
        lam = torch.clamp(self.arrival_scale * wave, min=0.01)

        arr_total = torch.poisson(lam)
        hs = self.heavy_share.unsqueeze(1)
        arr_hvy = torch.binomial(arr_total, hs.expand_as(arr_total))
        rem = torch.clamp(arr_total - arr_hvy, min=0.0)
        arr_mot = torch.binomial(rem, torch.full_like(rem, 0.58))
        arr_car = rem - arr_mot

        self.q_motor += arr_mot
        self.q_car += arr_car
        self.q_heavy += arr_hvy

        # Dynamic weather shift (rare smooth onset/clearing)
        drift = (torch.rand(self.n, generator=self.gen, device=self.dev) - 0.5) * 0.02
        self.rain = torch.where(self.rain > 0.0, torch.clamp(self.rain + drift, 0.0, 1.0), self.rain)

        now_green = self.clearance <= 0.0
        self.phase_elapsed = torch.where(now_green, self.phase_elapsed + 1.0, self.phase_elapsed)
        self.clearance = torch.clamp(self.clearance - 1.0, min=0.0)

        launch_ramp = torch.clamp(0.45 + 0.2 * self.phase_elapsed, 0.45, 1.0)
        rain_pen = 1.0 - 0.28 * self.rain
        act_oh = F.one_hot(self.active_arm, num_classes=4).float()
        active_hvy = (self.q_heavy * act_oh).sum(dim=1)
        active_tot = ((self.q_motor + self.q_car + self.q_heavy) * act_oh).sum(dim=1)
        hvy_frac = active_hvy / torch.clamp(active_tot, min=1.0)
        sat_smp = (1.35 * launch_ramp * rain_pen * (1.0 - 0.25 * hvy_frac)) * now_green.float()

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
        self.max_wait = torch.where(has_q, self.max_wait + 1.0, torch.zeros_like(self.max_wait))
        self.max_wait = torch.where(
            act_oh > 0.5, torch.clamp(self.max_wait - (exited.unsqueeze(1) * 4.5), min=0.0), self.max_wait
        )

        # Upgraded reward: stronger quadratic anti-starvation prevents long maxWait tails
        q_sum = total_q_mat.sum(dim=1)
        w_max = self.max_wait.max(dim=1).values
        starv_pen = 0.025 * w_max + 0.00045 * (w_max * w_max)
        reward = -0.1 * q_sum - starv_pen + 1.45 * exited - 0.30 * do_switch.float()

        self.step_count += 1
        done = self.step_count >= EPISODE_LEN
        if done.any():
            self.reset_mask(done)

        return self.get_obs(), reward, done.float()


class DuelingQNet(nn.Module):
    """Heavy Teacher: Dueling Double-DQN (value + advantage streams)."""

    def __init__(self, in_dim: int = 22, h: int = TEACHER_HIDDEN):
        super().__init__()
        self.trunk = nn.Sequential(
            nn.Linear(in_dim, h),
            nn.LayerNorm(h),
            nn.SiLU(),
            nn.Linear(h, h),
            nn.LayerNorm(h),
            nn.SiLU(),
            nn.Linear(h, h // 2),
            nn.SiLU(),
        )
        self.val_head = nn.Linear(h // 2, 1)
        self.adv_head = nn.Linear(h // 2, 2)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        z = self.trunk(x)
        v = self.val_head(z)
        a = self.adv_head(z)
        return v + (a - a.mean(dim=1, keepdim=True))


class StudentMLP(nn.Module):
    """Sleek browser-ready Student MLP (22 -> 128 -> 128 -> 64 -> 2, < 500 KB JSON)."""

    def __init__(self, in_dim: int = 22, h: int = STUDENT_HIDDEN):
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
        | ((other_w >= 50.0) & (elapsed >= 9.0))
    )
    return switch.long()


@torch.no_grad()
def evaluate(name: str, policy_fn, device: torch.device, seed: int = 202612) -> dict:
    env = VectorizedIntersectionEnv(EVAL_ENVS, device, seed=seed)
    obs = env.get_obs()
    tot_r = 0.0
    tot_q = 0.0
    tot_wmax = 0.0
    p95_wmax = 0.0
    for _ in range(360):
        act = policy_fn(obs)
        obs, rew, _ = env.step(act)
        tot_r += rew.mean().item()
        tot_q += obs[:, 0:4].sum(dim=1).mean().item()
        wm = obs[:, 4:8].max(dim=1).values
        tot_wmax += wm.mean().item()
        p95_wmax += torch.quantile(wm, 0.95).item()
    return {
        "policy": name,
        "meanReward": round(tot_r / 360.0, 3),
        "avgTotalQueue": round(tot_q / 360.0, 2),
        "avgMaxWaitSec": round(tot_wmax / 360.0, 1),
        "p95MaxWaitSec": round(p95_wmax / 360.0, 1),
    }


def main() -> None:
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(
        f"[DEVICE] {device}"
        + (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else " (WARNING: no CUDA!)")
    )

    mean = np.zeros(len(STATE_COLS), dtype=np.float32)
    std = np.array(
        [
            15, 15, 15, 15,
            40, 40, 40, 40,
            1, 1, 1, 1,
            5, 5, 5, 5,
            1, 1, 1, 1,
            20, 1,
        ],
        dtype=np.float32,
    )
    mean_t = torch.from_numpy(mean).to(device)
    std_t = torch.from_numpy(std).to(device)

    buf_cap = compute_safe_buffer_cap(len(STATE_COLS), device)
    env = VectorizedIntersectionEnv(NUM_ENVS, device, seed=1234)
    buf = GpuReplayBuffer(buf_cap, len(STATE_COLS), device)

    teacher = DuelingQNet(len(STATE_COLS), TEACHER_HIDDEN).to(device)
    tgt_net = DuelingQNet(len(STATE_COLS), TEACHER_HIDDEN).to(device)
    tgt_net.load_state_dict(teacher.state_dict())
    opt = torch.optim.AdamW(teacher.parameters(), lr=LR, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=TOTAL_STEPS)
    use_amp = device.type == "cuda"
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp)

    t_params = sum(p.numel() for p in teacher.parameters())
    print(
        f"[TEACHER] envs={NUM_ENVS:,} | steps={TOTAL_STEPS} "
        f"({NUM_ENVS * TOTAL_STEPS / 1e6:.2f}M steps) | "
        f"batch={BATCH_SIZE:,} | params={t_params:,} | amp={use_amp}"
    )

    obs = env.get_obs()
    hist_rew, hist_q, hist_loss, hist_distill = [], [], [], []
    t0 = time.time()

    for step in range(1, TOTAL_STEPS + 1):
        eps = max(EPS_END, EPS_START - (EPS_START - EPS_END) * (step / EPS_DECAY_STEPS))
        with torch.no_grad():
            nobs = (obs - mean_t) / std_t
            with torch.amp.autocast("cuda", dtype=torch.float16, enabled=use_amp):
                greedy = teacher(nobs).argmax(dim=1)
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
                with torch.amp.autocast("cuda", dtype=torch.float16, enabled=use_amp):
                    q_sa = teacher(bs_n).gather(1, ba.unsqueeze(1)).squeeze(1)
                    with torch.no_grad():
                        na = teacher(bns_n).argmax(dim=1, keepdim=True)
                        qn = tgt_net(bns_n).gather(1, na).squeeze(1)
                        target = br + GAMMA * (1.0 - bd) * qn
                    loss = F.smooth_l1_loss(q_sa, target)
                opt.zero_grad(set_to_none=True)
                scaler.scale(loss).backward()
                scaler.unscale_(opt)
                torch.nn.utils.clip_grad_norm_(teacher.parameters(), 5.0)
                scaler.step(opt)
                scaler.update()
                with torch.no_grad():
                    for p, tp in zip(teacher.parameters(), tgt_net.parameters()):
                        tp.data.mul_(1.0 - TAU).add_(TAU * p.data)
                loss_val += loss.item()
            loss_val /= UPDATES_PER_STEP
        scheduler.step()

        hist_rew.append(reward.mean().item())
        hist_q.append(next_obs[:, 0:4].sum(dim=1).mean().item())
        hist_loss.append(loss_val)

        if step == 1 or step % 100 == 0 or step == TOTAL_STEPS:
            dt = time.time() - t0
            tps = (step * NUM_ENVS) / max(1e-3, dt)
            vram = (
                f"{torch.cuda.memory_allocated() / (1024**3):.2f}GB / "
                f"peak {torch.cuda.max_memory_allocated() / (1024**3):.2f}GB"
                if device.type == "cuda"
                else "CPU"
            )
            print(
                f"Step {step:04d}/{TOTAL_STEPS} | eps={eps:.2f} | rew={hist_rew[-1]:.2f} "
                f"| q={hist_q[-1]:.1f} | loss={loss_val:.4f} | {tps/1e6:.2f}M steps/s | VRAM={vram}",
                flush=True,
            )

    teacher_sec = time.time() - t0
    print(f"\n[TEACHER DONE] {NUM_ENVS * TOTAL_STEPS / 1e6:.2f}M steps in {teacher_sec:.1f}s")

    # Save heavy Teacher PyTorch checkpoint
    teacher_pt = os.path.join(OUT_DIR, "trained_teacher_heavy.pt")
    torch.save(
        {
            "state_dict": teacher.state_dict(),
            "mean": mean,
            "std": std,
            "state_cols": STATE_COLS,
            "hidden": TEACHER_HIDDEN,
        },
        teacher_pt,
    )

    # Knowledge Distillation: compress heavy Teacher -> sleek browser-ready Student MLP
    print(f"\n[DISTILL] Compressing Teacher ({t_params:,} params) -> Student MLP...")
    teacher.eval()
    student = StudentMLP(len(STATE_COLS), STUDENT_HIDDEN).to(device)
    s_opt = torch.optim.AdamW(student.parameters(), lr=1e-3, weight_decay=1e-4)
    s_params = sum(p.numel() for p in student.parameters())

    t_d0 = time.time()
    for ds in range(1, DISTILL_STEPS + 1):
        bs, _, _, _, _ = buf.sample(DISTILL_BATCH)
        bs_n = (bs - mean_t) / std_t
        with torch.no_grad():
            with torch.amp.autocast("cuda", dtype=torch.float16, enabled=use_amp):
                tq = teacher(bs_n).float()
        sq = student(bs_n)
        # Match both Q-values (MSE) and greedy action margin (CE)
        loss_mse = F.mse_loss(sq, tq)
        loss_ce = F.cross_entropy(sq, tq.argmax(dim=1))
        d_loss = 0.25 * loss_mse + loss_ce
        s_opt.zero_grad(set_to_none=True)
        d_loss.backward()
        s_opt.step()
        hist_distill.append(d_loss.item())
        if ds == 1 or ds % 300 == 0 or ds == DISTILL_STEPS:
            with torch.no_grad():
                agree = (sq.argmax(dim=1) == tq.argmax(dim=1)).float().mean().item()
            print(f"  Distill {ds:04d}/{DISTILL_STEPS} | loss={d_loss.item():.4f} | teacher_agree={agree*100:.2f}%", flush=True)

    distill_sec = time.time() - t_d0
    student.eval()

    # Final A/B Benchmark on 4,096 unseen parallel intersections
    eval_fixed = evaluate("Fixed-Time (15s)", lambda o: (o[:, 20] >= 15.0).long(), device)
    eval_rule = evaluate("Adaptive Rule-Based", rule_based_policy, device)
    eval_teacher = evaluate(
        "Heavy Teacher (Dueling)",
        lambda o: teacher((o - mean_t) / std_t).argmax(dim=1),
        device,
    )
    eval_student = evaluate(
        "Distilled Student (Web)",
        lambda o: student((o - mean_t) / std_t).argmax(dim=1),
        device,
    )

    print("\n=== BENCHMARK ON 4,096 UNSEEN INTERSECTIONS (360s) ===")
    for row in (eval_fixed, eval_rule, eval_teacher, eval_student):
        print(
            f"  {row['policy']:<26} | rew={row['meanReward']:>7.3f} | q={row['avgTotalQueue']:>5.2f} "
            f"| avgMaxW={row['avgMaxWaitSec']:>5.1f}s | p95MaxW={row['p95MaxWaitSec']:>5.1f}s"
        )

    # Export sleek Student JSON (browser-ready, < 500 KB!)
    student_json = os.path.join(OUT_DIR, "trained_signal_ai_student.json")
    layers = []
    for mod in student.net:
        if isinstance(mod, nn.Linear):
            layers.append(
                {
                    "weight": mod.weight.detach().cpu().numpy().round(5).tolist(),
                    "bias": mod.bias.detach().cpu().numpy().round(5).tolist(),
                }
            )
    with open(student_json, "w", encoding="utf-8") as f:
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
                    "replayCap": buf_cap,
                    "totalEnvSteps": NUM_ENVS * TOTAL_STEPS,
                    "teacherParams": int(t_params),
                    "studentParams": int(s_params),
                    "teacherSeconds": round(teacher_sec, 1),
                    "distillSeconds": round(distill_sec, 1),
                    "peakVramGb": round(
                        torch.cuda.max_memory_allocated() / (1024**3), 2
                    )
                    if device.type == "cuda"
                    else 0.0,
                    "device": str(device),
                    "benchmark": [eval_fixed, eval_rule, eval_teacher, eval_student],
                },
            },
            f,
        )

    plot_path = os.path.join(OUT_DIR, "gpu_heavy_curves.png")
    fig, ax = plt.subplots(2, 2, figsize=(13, 8))
    w = 25
    sm = lambda a: np.convolve(a, np.ones(w) / w, mode="valid") if len(a) > w else a
    ax[0, 0].plot(sm(hist_rew), color="#0F766E")
    ax[0, 0].set_title("Teacher Mean Reward (higher = better)")
    ax[0, 0].grid(alpha=0.3)

    ax[0, 1].plot(sm(hist_q), color="#B45309")
    ax[0, 1].set_title("Teacher Mean Total Queue (lower = better)")
    ax[0, 1].grid(alpha=0.3)

    ax[1, 0].plot(sm(hist_loss), color="#334155")
    ax[1, 0].set_title("Dueling Double-DQN Loss")
    ax[1, 0].grid(alpha=0.3)

    ax[1, 1].plot(sm(hist_distill), color="#0369A1")
    ax[1, 1].set_title("Knowledge Distillation Loss (Teacher -> Student)")
    ax[1, 1].grid(alpha=0.3)

    plt.tight_layout()
    plt.savefig(plot_path, dpi=140)
    print(f"\n[SAVED] {student_json} ({os.path.getsize(student_json) / 1024:.1f} KB)")
    print(f"[SAVED] {teacher_pt} ({os.path.getsize(teacher_pt) / (1024**2):.2f} MB)")
    print(f"[SAVED] {plot_path} ({os.path.getsize(plot_path) / 1024:.1f} KB)")

    try:
        from google.colab import files
        files.download(student_json)
        files.download(plot_path)
    except Exception:
        pass


if __name__ == "__main__":
    main()
