import type { SimEvent } from './simEvents';
import type { ManualInputState, SignalControlMode, SimConfig, SimSnapshot } from './types';

export type LiveConnectionState = 'live' | 'reconnecting' | 'local';

export interface LiveBroadcastPayload {
  type: 'state';
  seq: number;
  serverTimeMs: number;
  startedAtMs: number;
  uptimeSec: number;
  viewers: number;
  running: boolean;
  speed: number;
  seed: number;
  snapshot: SimSnapshot;
  events: SimEvent[];
}

export type LiveAction =
  | { type: 'setRunning'; running: boolean }
  | { type: 'toggleRun' }
  | { type: 'setSpeed'; speed: number }
  | { type: 'reset' }
  | { type: 'updateConfig'; patch: Partial<SimConfig> }
  | { type: 'setSignalMode'; mode: SignalControlMode; holdArmId?: string | null }
  | { type: 'toggleHoldArm'; armId: string }
  | { type: 'forceAdvancePhase' }
  | { type: 'overrideSignalToArm'; armId: string }
  | { type: 'spawnEmergency'; armId?: string; kind?: 'ambulance' | 'fire' }
  | { type: 'toggleRoadworkAt'; x: number; y: number }
  | { type: 'clearHazards' }
  | { type: 'setActiveChallenge'; challengeId: string | null }
  | { type: 'setPlayerVehicle'; id: number | null }
  | { type: 'setPlayerInput'; input: ManualInputState | null };

export function resolveLiveApiUrl(pathSuffix: string): string {
  const base = (import.meta.env?.BASE_URL || '/').replace(/\/+$/, '');
  const clean = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
  return `${base}/api/live${clean}`;
}

export async function sendLiveAction(action: LiveAction): Promise<boolean> {
  try {
    const resp = await fetch(resolveLiveApiUrl('/action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
    });
    return resp.ok;
  } catch {
    return false;
  }
}
