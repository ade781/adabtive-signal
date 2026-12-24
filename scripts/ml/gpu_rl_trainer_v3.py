"""
Stable GPU-Native Traffic Signal RL Trainer v3 (PyTorch FP32 / Tesla T4).

Fixes every failure mode measured in v1 & v2:
  1. Staggered episode resets (eliminates 300-step sawtooth curves)
  2. Full FP32 precision + linear clipped reward [-10, +10] (no fp16 / w_max^2 explosion)
  3. Behavioral Cloning warm-start from Adaptive Rule-Based policy before RL fine-tuning
  4. Fresh FIFO GPU replay buffer (default 8M transitions) + soft target TAU=0.002
  5. On-policy Knowledge Distillation from fresh Teacher rollouts (targets >= 97% agreement)
     exporting a browser-ready Student JSON (< 600 KB, schema: adaptive-signal-dqn/v2).

Usage (Google Colab Tesla T4 GPU):
  python3 gpu_rl_trainer_v3.py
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
# CONFIGURATION
# ==============================================================================
NUM_ENVS = 16_384        # smooth large parallel batch on T4
EVAL_ENVS = 4_096        # unseen parallel test intersections
BC_STEPS = 120           # warm-start Behavioral Cloning steps from Rule-Based teacher
RL_STEPS = 1_000         # Double-DQN fine-tuning steps (16.4M fresh transitions)
EPISODE_LEN = 360
MIN_GREEN = 6.0
MAX_GREEN = 26.0
CLEARANCE_SEC = 4.5      # 3.0s yellow + 1.5s all-red

BUFFER_CAP = 6_000_000   # fresh FIFO replay buffer (~1.1 GB VRAM, avoids stale eps=1 data)
BATCH_SIZE = 8_192
UPDATES_PER_STEP = 2
TEACHER_HIDDEN = 512     # Dueling Double-DQN Teacher (512 -> 512 -> 256 -> V+A)
STUDENT_HIDDEN = 128     # Browser-ready Student MLP (22 -> 128 -> 128 -> 64 -> 2, < 600 KB)

DISTILL_ROLLOUT_STEPS = 40
DISTILL_EPOCHS = 18
DISTILL_BATCH = 8_192

LR_BC = 1e-3
LR_RL = 1.5e-4
GAMMA = 0.95
EPS_START = 0.30         # low start because Teacher is already warm-started!
EPS_END = 0.03
EPS_DECAY_STEPS = 700
TAU = 0.002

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
    """4-arm Indonesian intersection CUDA batch simulator with staggered resets."""

    def __init__(self, n_envs: int, device: torch.device, seed: int = 42, stagger: bool = True):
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

        self.reset_mask(torch.ones(n_envs, dtype=torch.bool, device=device))
        if stagger:
            # Stagger initial episode ages so envs never all reset on the same tick
            self.step_count = torch.randint(0, EPISODE_LEN, (n_envs,), generator=self.gen, device=device)

    def _sample_scenarios(self, mask: torch.Tensor) -> None:
        m = int(mask.sum().item())
        if m == 0:
            return
        base = 0.06 + 0.19 * torch.rand(m, 1, generator=self.gen, device=self.dev)
        asym = 0.45 + 1.30 * torch.rand(m, 4, generator=self.gen, device=self.dev)
        self.arrival_scale[mask] = base * asym
        self.heavy_share[mask] = 0.04 + 0.16 * torch.rand(m, generator=self.gen, device=self.dev)
        is_rain = torch.rand(m, generator=self.gen, device=self.dev) < 0.30
        rain_val = torch.rand(m, generator=self.gen, device=self.dev) * 0.9 + 0.1
        self.rain[mask] = torch.where(is_rain, rain_val, torch.zeros_like(rain_val))
        self.wave_phase[mask] = torch.rand(m, generator=self.gen, device=self.dev) * (2.0 * np.pi)
        self.wave_amp[mask] = 0.20 * torch.rand(m, generator=self.gen, device=self.dev)

    def reset_mask(self, mask: torch.Tensor) -> None:
        if not mask.any():
            return
        self._sample_scenarios(mask)
        m = int(mask.sum().item())
        self.q_motor[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 4.5
        self.q_car[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 3.5
        self.q_heavy[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 0.8
        self.max_wait[mask] = torch.rand(m, 4, generator=self.gen, device=self.dev) * 14.0
        self.active_arm[mask] = torch.randint(0, 4, (m,), generator=self.gen, device=self.dev)
        self.phase_elapsed[mask] = MIN_GREEN * torch.rand(m, generator=self.gen, device=self.dev)
        self.clearance[mask] = 0.0
        self.step_count[mask] = 0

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

        # Stable linear reward clipped cleanly to [-10, +10]
        q_sum = total_q_mat.sum(dim=1)
        w_max = self.max_wait.max(dim=1).values
        raw_reward = -0.10 * q_sum - 0.03 * w_max + 1.50 * exited - 0.35 * do_switch.float()
        reward = torch.clamp(raw_reward, min=-10.0, max=10.0)

        self.step_count += 1
        done = self.step_count >= EPISODE_LEN
        if done.any():
            self.reset_mask(done)

        return self.get_obs(), reward, done.float()


class DuelingQNet(nn.Module):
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
        ((act_q < 0.5) & (other_q > 0.5) & (elapsed >= 7.0))
        | ((other_q >= act_q + 5.0) & (elapsed >= 9.0))
        | ((other_w >= 45.0) & (elapsed >= 8.0))
    )
    return switch.long()


@torch.no_grad()
def evaluate(name: str, policy_fn, device: torch.device, seed: int = 202612) -> dict:
    env = VectorizedIntersectionEnv(EVAL_ENVS, device, seed=seed, stagger=False)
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
        f"[DEVICE] {device} (FP32 stable)"
        + (f" ({torch.cuda.get_device_name(0)})" if device.type == "cuda" else "")
    )

    mean = np.zeros(len(STATE_COLS), dtype=np.float32)
    std = np.array(
        [15, 15, 15, 15, 40, 40, 40, 40, 1, 1, 1, 1, 5, 5, 5, 5, 1, 1, 1, 1, 20, 1],
        dtype=np.float32,
    )
    mean_t = torch.from_numpy(mean).to(device)
    std_t = torch.from_numpy(std).to(device)

    env = VectorizedIntersectionEnv(NUM_ENVS, device, seed=1234, stagger=True)
    buf = GpuReplayBuffer(BUFFER_CAP, len(STATE_COLS), device)
    teacher = DuelingQNet(len(STATE_COLS), TEACHER_HIDDEN).to(device)
    tgt_net = DuelingQNet(len(STATE_COLS), TEACHER_HIDDEN).to(device)

    # Phase 1: Warm-start Behavioral Cloning from Rule-Based teacher
    print(f"\n[PHASE 1: BC WARM-START] {BC_STEPS} steps imitating Adaptive Rule-Based...")
    bc_opt = torch.optim.AdamW(teacher.parameters(), lr=LR_BC, weight_decay=1e-4)
    obs = env.get_obs()
    for step in range(1, BC_STEPS + 1):
        with torch.no_grad():
            rb_act = rule_based_policy(obs)
        next_obs, rew, done = env.step(rb_act)
        buf.push_batch(obs, rb_act, rew, next_obs, done)

        nobs = (obs - mean_t) / std_t
        logits = teacher(nobs)
        bc_loss = F.cross_entropy(logits, rb_act)
        bc_opt.zero_grad(set_to_none=True)
        bc_loss.backward()
        bc_opt.step()
        obs = next_obs
        if step == 1 or step % 40 == 0 or step == BC_STEPS:
            with torch.no_grad():
                acc = (logits.argmax(dim=1) == rb_act).float().mean().item()
            print(f"  BC {step:03d}/{BC_STEPS} | loss={bc_loss.item():.4f} | rule_agree={acc * 100:.2f}%", flush=True)

    tgt_net.load_state_dict(teacher.state_dict())

    # Phase 2: Stable FP32 Double-DQN fine-tuning
    print(f"\n[PHASE 2: DOUBLE-DQN FINE-TUNE] {RL_STEPS} steps ({NUM_ENVS * RL_STEPS / 1e6:.2f}M transitions)...")
    opt = torch.optim.AdamW(teacher.parameters(), lr=LR_RL, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=RL_STEPS)
    hist_rew, hist_q, hist_loss, hist_distill = [], [], [], []
    t0 = time.time()

    for step in range(1, RL_STEPS + 1):
        eps = max(EPS_END, EPS_START - (EPS_START - EPS_END) * (step / EPS_DECAY_STEPS))
        with torch.no_grad():
            nobs = (obs - mean_t) / std_t
            greedy = teacher(nobs).argmax(dim=1)
            rand_mask = torch.rand(NUM_ENVS, device=device) < eps
            rand_act = torch.randint(0, 2, (NUM_ENVS,), device=device)
            action = torch.where(rand_mask, rand_act, greedy)

        next_obs, reward, done = env.step(action)
        buf.push_batch(obs, action, reward, next_obs, done)
        obs = next_obs

        loss_val = 0.0
        for _ in range(UPDATES_PER_STEP):
            bs, ba, br, bns, bd = buf.sample(BATCH_SIZE)
            bs_n = (bs - mean_t) / std_t
            bns_n = (bns - mean_t) / std_t
            q_sa = teacher(bs_n).gather(1, ba.unsqueeze(1)).squeeze(1)
            with torch.no_grad():
                na = teacher(bns_n).argmax(dim=1, keepdim=True)
                qn = tgt_net(bns_n).gather(1, na).squeeze(1)
                target = br + GAMMA * (1.0 - bd) * qn
            loss = F.smooth_l1_loss(q_sa, target)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(teacher.parameters(), 2.0)
            opt.step()
            with torch.no_grad():
                for p, tp in zip(teacher.parameters(), tgt_net.parameters()):
                    tp.data.mul_(1.0 - TAU).add_(TAU * p.data)
            loss_val += loss.item()
        loss_val /= UPDATES_PER_STEP
        scheduler.step()

        hist_rew.append(reward.mean().item())
        hist_q.append(next_obs[:, 0:4].sum(dim=1).mean().item())
        hist_loss.append(loss_val)

        if step == 1 or step % 100 == 0 or step == RL_STEPS:
            dt = time.time() - t0
            vram = (
                f"{torch.cuda.memory_allocated() / (1024**3):.2f}GB / peak {torch.cuda.max_memory_allocated() / (1024**3):.2f}GB"
                if device.type == "cuda"
                else "CPU"
            )
            print(
                f"  RL {step:04d}/{RL_STEPS} | eps={eps:.2f} | rew={hist_rew[-1]:.3f} "
                f"| q={hist_q[-1]:.2f} | loss={loss_val:.4f} | elapsed={dt:.1f}s | VRAM={vram}",
                flush=True,
            )

    teacher.eval()
    teacher_sec = time.time() - t0

    # Phase 3: On-policy Knowledge Distillation (fresh Teacher rollouts only!)
    print(f"\n[PHASE 3: ON-POLICY DISTILLATION] Collecting {DISTILL_ROLLOUT_STEPS} fresh Teacher rollout steps...")
    d_states = []
    d_labels = []
    d_env = VectorizedIntersectionEnv(NUM_ENVS, device, seed=7777, stagger=True)
    d_obs = d_env.get_obs()
    with torch.no_grad():
        for _ in range(DISTILL_ROLLOUT_STEPS):
            nobs = (d_obs - mean_t) / std_t
            t_act = teacher(nobs).argmax(dim=1)
            d_states.append(d_obs)
            d_labels.append(t_act)
            d_obs, _, _ = d_env.step(t_act)
    ds_x = torch.cat(d_states, dim=0)
    ds_y = torch.cat(d_labels, dim=0)
    n_dist = ds_x.shape[0]
    print(f"  Distill dataset: {n_dist:,} fresh on-policy states (switch_rate={ds_y.float().mean().item()*100:.1f}%)")

    student = StudentMLP(len(STATE_COLS), STUDENT_HIDDEN).to(device)
    s_opt = torch.optim.AdamW(student.parameters(), lr=2e-3, weight_decay=1e-4)
    s_sched = torch.optim.lr_scheduler.CosineAnnealingLR(s_opt, T_max=DISTILL_EPOCHS)

    t_d0 = time.time()
    for ep in range(1, DISTILL_EPOCHS + 1):
        perm = torch.randperm(n_dist, device=device)
        tot_l = 0.0
        nb = 0
        for i in range(0, n_dist, DISTILL_BATCH):
            idx = perm[i:i + DISTILL_BATCH]
            bx = (ds_x[idx] - mean_t) / std_t
            by = ds_y[idx]
            logits = student(bx)
            loss = F.cross_entropy(logits, by)
            s_opt.zero_grad(set_to_none=True)
            loss.backward()
            s_opt.step()
            tot_l += loss.item()
            nb += 1
        s_sched.step()
        hist_distill.append(tot_l / max(1, nb))
        if ep == 1 or ep % 6 == 0 or ep == DISTILL_EPOCHS:
            with torch.no_grad():
                agree = (student((ds_x[:16384] - mean_t) / std_t).argmax(dim=1) == ds_y[:16384]).float().mean().item()
            print(f"  Distill Ep {ep:02d}/{DISTILL_EPOCHS} | loss={hist_distill[-1]:.4f} | teacher_agree={agree * 100:.2f}%", flush=True)

    distill_sec = time.time() - t_d0
    student.eval()

    # Final A/B Benchmark on 4,096 unseen parallel intersections
    eval_fixed = evaluate("Fixed-Time (15s)", lambda o: (o[:, 20] >= 15.0).long(), device)
    eval_rule = evaluate("Adaptive Rule-Based", rule_based_policy, device)
    eval_teacher = evaluate(
        "Teacher v3 (Dueling)",
        lambda o: teacher((o - mean_t) / std_t).argmax(dim=1),
        device,
    )
    eval_student = evaluate(
        "Student v3 (Web <600KB)",
        lambda o: student((o - mean_t) / std_t).argmax(dim=1),
        device,
    )

    print("\n=== BENCHMARK ON 4,096 UNSEEN INTERSECTIONS (360s) ===")
    for row in (eval_fixed, eval_rule, eval_teacher, eval_student):
        print(
            f"  {row['policy']:<26} | rew={row['meanReward']:>7.3f} | q={row['avgTotalQueue']:>5.2f} "
            f"| avgMaxW={row['avgMaxWaitSec']:>5.1f}s | p95MaxW={row['p95MaxWaitSec']:>5.1f}s"
        )

    out_json = os.path.join(OUT_DIR, "trained_signal_ai_v3.json")
    layers = []
    for mod in student.net:
        if isinstance(mod, nn.Linear):
            layers.append(
                {
                    "weight": mod.weight.detach().cpu().numpy().round(5).tolist(),
                    "bias": mod.bias.detach().cpu().numpy().round(5).tolist(),
                }
            )
    with open(out_json, "w", encoding="utf-8") as f:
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
                    "version": "v3",
                    "numEnvs": NUM_ENVS,
                    "rlTransitions": NUM_ENVS * RL_STEPS,
                    "distillStates": int(n_dist),
                    "teacherSeconds": round(teacher_sec, 1),
                    "distillSeconds": round(distill_sec, 1),
                    "peakVramGb": round(torch.cuda.max_memory_allocated() / (1024**3), 2) if device.type == "cuda" else 0.0,
                    "benchmark": [eval_fixed, eval_rule, eval_teacher, eval_student],
                },
            },
            f,
        )

    plot_path = os.path.join(OUT_DIR, "gpu_v3_curves.png")
    fig, ax = plt.subplots(2, 2, figsize=(13, 8))
    w = 20
    sm = lambda a: np.convolve(a, np.ones(w) / w, mode="valid") if len(a) > w else a
    ax[0, 0].plot(sm(hist_rew), color="#0F766E")
    ax[0, 0].set_title("Teacher Mean Reward (staggered, FP32)")
    ax[0, 0].grid(alpha=0.3)

    ax[0, 1].plot(sm(hist_q), color="#B45309")
    ax[0, 1].set_title("Teacher Mean Total Queue (lower = better)")
    ax[0, 1].grid(alpha=0.3)

    ax[1, 0].plot(sm(hist_loss), color="#334155")
    ax[1, 0].set_title("Double-DQN Huber Loss (TAU=0.002)")
    ax[1, 0].grid(alpha=0.3)

    ax[1, 1].plot(hist_distill, color="#0369A1")
    ax[1, 1].set_title("On-Policy Distillation Loss (Teacher -> Student)")
    ax[1, 1].grid(alpha=0.3)

    plt.tight_layout()
    plt.savefig(plot_path, dpi=140)
    print(f"\n[SAVED] {out_json} ({os.path.getsize(out_json) / 1024:.1f} KB)")
    print(f"[SAVED] {plot_path} ({os.path.getsize(plot_path) / 1024:.1f} KB)")

    try:
        from google.colab import files
        files.download(out_json)
        files.download(plot_path)
    except Exception:
        pass


if __name__ == "__main__":
    main()
