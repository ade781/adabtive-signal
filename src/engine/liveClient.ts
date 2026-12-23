import type { FlightLogBundle } from './flightRecorder';
import type { ManualInputState, SignalControlMode, SimConfig, Vehicle } from './types';

export type LiveConnectionState = 'live' | 'reconnecting' | 'local';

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

export async function fetchLiveVehicleDetail(id: number): Promise<Vehicle | null> {
  try {
    const resp = await fetch(resolveLiveApiUrl(`/vehicle?id=${encodeURIComponent(String(id))}`));
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.ok && data?.vehicle ? (data.vehicle as Vehicle) : null;
  } catch {
    return null;
  }
}

export async function fetchLiveFlightLog(
  focusVehicleId: number | null
): Promise<FlightLogBundle | null> {
  try {
    const qs =
      focusVehicleId !== null
        ? `?mode=vehicle&id=${encodeURIComponent(String(focusVehicleId))}`
        : '?mode=global';
    const resp = await fetch(resolveLiveApiUrl(`/log${qs}`));
    if (!resp.ok) return null;
    const data = await resp.json();
    return data?.meta?.schema === 'adaptive-signal-flight-log/v1'
      ? (data as FlightLogBundle)
      : null;
  } catch {
    return null;
  }
}
