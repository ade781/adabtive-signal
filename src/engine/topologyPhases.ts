import {
  ArmDef,
  MovementKind,
  MovementPermission,
  SignalPhaseDef,
  SignalPhasePreset,
} from './topologyTypes';

export function normAngleDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

/**
 * Builds standard signal phases for any N-arm topology according to the selected preset.
 */
export function buildSignalPhasesForTopology(
  arms: ArmDef[],
  preset: SignalPhasePreset,
  yellowDuration: number,
  allRedDuration: number,
  fallbackGreen = 18
): SignalPhaseDef[] {
  if (arms.length === 0) return [];
  const y = Math.max(1, yellowDuration);
  const ar = Math.max(0, allRedDuration);

  // Order arms cleanly (keep N->E->S->W when standard 4-arm)
  const ordered = [...arms];

  if (preset === '2-phase-simultaneous' && ordered.length === 4) {
    // Group opposite pairs (0 & 2 vs 1 & 3 based on sorted angles)
    const byAngle = [...ordered].sort((a, b) => normAngleDeg(a.angleDeg) - normAngleDeg(b.angleDeg));
    const pairA = [byAngle[0], byAngle[2]];
    const pairB = [byAngle[1], byAngle[3]];
    // Keep North-South first if standard arms exist
    const hasNorth = ordered.find((a) => a.id === 'north');
    const firstPair = hasNorth && pairB.some((a) => a.id === 'north') ? pairB : pairA;
    const secondPair = firstPair === pairA ? pairB : pairA;

    const makePairPhase = (idx: number, pair: ArmDef[]): SignalPhaseDef => {
      const green = Math.max(...pair.map((a) => a.baseGreenDuration ?? fallbackGreen));
      const permissions: MovementPermission[] = [];
      for (const arm of pair) {
        permissions.push({ armId: arm.id, movements: ['left', 'straight'], mode: 'protected' });
        permissions.push({ armId: arm.id, movements: ['right', 'uturn'], mode: 'permissive' });
      }
      return {
        id: `phase-2p-${idx}`,
        label: `${pair[0].label} & ${pair[1].label}`,
        permissions,
        baseGreen: green,
        yellowDuration: y,
        allRedDuration: ar,
      };
    };

    return [makePairPhase(1, firstPair), makePairPhase(2, secondPair)];
  }

  if (preset === '3-phase') {
    if (ordered.length === 3) {
      return ordered.map((arm, idx) => ({
        id: `phase-3p-${idx + 1}`,
        label: arm.label,
        permissions: [{ armId: arm.id, movements: ['left', 'straight', 'right', 'uturn'], mode: 'protected' }],
        baseGreen: arm.baseGreenDuration ?? fallbackGreen,
        yellowDuration: y,
        allRedDuration: ar,
      }));
    }
    if (ordered.length >= 4) {
      // Major opposing pair simultaneous + remaining arms individually split
      const byAngle = [...ordered].sort((a, b) => normAngleDeg(a.angleDeg) - normAngleDeg(b.angleDeg));
      const p0 = [byAngle[0], byAngle[2]];
      const rem = byAngle.filter((a) => a.id !== p0[0].id && a.id !== p0[1].id);
      const phases: SignalPhaseDef[] = [
        {
          id: 'phase-3p-main',
          label: `${p0[0].label} & ${p0[1].label}`,
          permissions: p0.flatMap((arm) => [
            { armId: arm.id, movements: ['left', 'straight'] as MovementKind[], mode: 'protected' as const },
            { armId: arm.id, movements: ['right', 'uturn'] as MovementKind[], mode: 'permissive' as const },
          ]),
          baseGreen: Math.max(...p0.map((a) => a.baseGreenDuration ?? fallbackGreen)),
          yellowDuration: y,
          allRedDuration: ar,
        },
      ];
      for (const arm of rem) {
        phases.push({
          id: `phase-3p-${arm.id}`,
          label: arm.label,
          permissions: [{ armId: arm.id, movements: ['left', 'straight', 'right', 'uturn'], mode: 'protected' }],
          baseGreen: arm.baseGreenDuration ?? fallbackGreen,
          yellowDuration: y,
          allRedDuration: ar,
        });
      }
      return phases;
    }
  }

  if (preset === '4-phase-protected-right' && ordered.length === 4) {
    // 2 opposing straight+left phases + 2 opposing protected right-turn arrow phases
    const byAngle = [...ordered].sort((a, b) => normAngleDeg(a.angleDeg) - normAngleDeg(b.angleDeg));
    const pairA = [byAngle[0], byAngle[2]];
    const pairB = [byAngle[1], byAngle[3]];
    const hasNorth = ordered.find((a) => a.id === 'north');
    const p1 = hasNorth && pairB.some((a) => a.id === 'north') ? pairB : pairA;
    const p2 = p1 === pairA ? pairB : pairA;

    const g1 = Math.max(...p1.map((a) => a.baseGreenDuration ?? fallbackGreen));
    const g2 = Math.max(...p2.map((a) => a.baseGreenDuration ?? fallbackGreen));
    const rightG1 = Math.max(8, Math.round(g1 * 0.55));
    const rightG2 = Math.max(8, Math.round(g2 * 0.55));

    return [
      {
        id: 'phase-pr-1-st',
        label: `${p1[0].label} & ${p1[1].label} (Lurus)`,
        permissions: p1.map((arm) => ({ armId: arm.id, movements: ['left', 'straight'], mode: 'protected' })),
        baseGreen: g1,
        yellowDuration: y,
        allRedDuration: ar,
      },
      {
        id: 'phase-pr-1-rt',
        label: `${p1[0].label} & ${p1[1].label} (Panah Kanan)`,
        permissions: p1.map((arm) => ({ armId: arm.id, movements: ['right', 'uturn'], mode: 'protected' })),
        baseGreen: rightG1,
        yellowDuration: y,
        allRedDuration: ar,
      },
      {
        id: 'phase-pr-2-st',
        label: `${p2[0].label} & ${p2[1].label} (Lurus)`,
        permissions: p2.map((arm) => ({ armId: arm.id, movements: ['left', 'straight'], mode: 'protected' })),
        baseGreen: g2,
        yellowDuration: y,
        allRedDuration: ar,
      },
      {
        id: 'phase-pr-2-rt',
        label: `${p2[0].label} & ${p2[1].label} (Panah Kanan)`,
        permissions: p2.map((arm) => ({ armId: arm.id, movements: ['right', 'uturn'], mode: 'protected' })),
        baseGreen: rightG2,
        yellowDuration: y,
        allRedDuration: ar,
      },
    ];
  }

  // Default: split phase (1 arm at a time — 100% compatible with classic 4-phase N->E->S->W and generalizes to N arms)
  return ordered.map((arm) => ({
    id: `phase-split-${arm.id}`,
    label: arm.label,
    permissions: [{ armId: arm.id, movements: ['left', 'straight', 'right', 'uturn'], mode: 'protected' }],
    baseGreen: arm.baseGreenDuration ?? fallbackGreen,
    yellowDuration: y,
    allRedDuration: ar,
  }));
}
