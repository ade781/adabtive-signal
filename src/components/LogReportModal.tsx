import React, { useEffect, useMemo, useState } from 'react';
import { Bug, CheckCircle2, Copy, Download, Send, X } from 'lucide-react';
import {
  downloadFlightLogJson,
  FlightLogBundle,
  FlightRecorder,
  resolveLogsApiUrl,
} from '../engine/flightRecorder';
import { fetchLiveFlightLog } from '../engine/liveClient';
import { SimSnapshot } from '../engine/types';

export interface LogReportModalProps {
  open: boolean;
  focusVehicleId: number | null;
  recorder: FlightRecorder;
  snapshot: SimSnapshot;
  seed: number;
  isLive?: boolean;
  onClose: () => void;
}

type SubmitState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'ok'; id: string; storedCount?: number }
  | { kind: 'error'; message: string };

export const LogReportModal: React.FC<LogReportModalProps> = ({
  open,
  focusVehicleId,
  recorder,
  snapshot,
  seed,
  isLive = false,
  onClose,
}) => {
  const [note, setNote] = useState('');
  const [status, setStatus] = useState<SubmitState>({ kind: 'idle' });
  const [copied, setCopied] = useState(false);
  const [serverBundle, setServerBundle] = useState<FlightLogBundle | null>(null);
  const [loadingServerLog, setLoadingServerLog] = useState(false);

  // Build local fallback snapshot once when modal opens (never rebuild per keystroke!)
  const localBundle: FlightLogBundle | null = useMemo(() => {
    if (!open) return null;
    return recorder.buildBundle({
      snapshot,
      seed,
      note: '',
      focusVehicleId,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, focusVehicleId]);

  useEffect(() => {
    if (!open) {
      setServerBundle(null);
      setLoadingServerLog(false);
      return;
    }
    setNote('');
    setStatus({ kind: 'idle' });
    setCopied(false);
    setServerBundle(null);
    if (!isLive) return;

    let cancelled = false;
    setLoadingServerLog(true);
    void fetchLiveFlightLog(focusVehicleId).then((bundle) => {
      if (cancelled) return;
      if (bundle) setServerBundle(bundle);
      setLoadingServerLog(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, focusVehicleId, isLive]);

  const baseBundle = serverBundle ?? localBundle;

  const baseSizeKb = useMemo(() => {
    if (!baseBundle) return 0;
    return Math.max(1, Math.round(JSON.stringify(baseBundle).length / 1024));
  }, [baseBundle]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !baseBundle) return null;

  const makePayload = (): FlightLogBundle => ({
    ...baseBundle,
    meta: {
      ...baseBundle.meta,
      note: note.trim().slice(0, 500),
    },
  });

  const handleSendToVps = async () => {
    setStatus({ kind: 'sending' });
    try {
      const payload = makePayload();
      const resp = await fetch(resolveLogsApiUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok) {
        const errMsg =
          resp.status === 413
            ? 'Ukuran log melebihi batas 1 MB.'
            : resp.status === 429
              ? 'Terlalu sering mengirim log. Coba lagi sebentar.'
              : data?.error || `HTTP ${resp.status}`;
        setStatus({ kind: 'error', message: errMsg });
        return;
      }
      setStatus({
        kind: 'ok',
        id: String(data.id ?? data.filename ?? 'tersimpan'),
        storedCount: typeof data.storedCount === 'number' ? data.storedCount : undefined,
      });
    } catch {
      setStatus({
        kind: 'error',
        message: 'Tidak dapat menghubungi VPS collector. Gunakan Download JSON sebagai cadangan.',
      });
    }
  };

  const handleDownload = () => {
    downloadFlightLogJson(makePayload());
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(makePayload()));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setStatus({ kind: 'error', message: 'Gagal menyalin ke clipboard.' });
    }
  };

  const vehCount = Object.keys(baseBundle.trajectories).length;
  const evCount = baseBundle.events.length;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="log-report-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700">
              <Bug className="w-4 h-4" strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <h2 id="log-report-title" className="text-sm font-semibold text-slate-900 truncate">
                {focusVehicleId !== null
                  ? `Tandai Kendaraan #${focusVehicleId}`
                  : 'Kirim Log Flight Recorder'}
              </h2>
              <p className="text-[11px] text-slate-500">
                Seed <span className="font-mono">{baseBundle.meta.seed}</span> · t=
                <span className="font-mono">{baseBundle.meta.simTime.toFixed(1)}s</span>
                {' · '}
                <span className={serverBundle ? 'text-teal-700 font-medium' : 'text-slate-500'}>
                  {loadingServerLog
                    ? 'Memuat log server...'
                    : serverBundle
                      ? 'Autoritatif VPS'
                      : 'Lokal'}
                </span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup dialog"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors duration-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 px-2">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-500">Event (≤1j)</div>
              <div className="font-mono text-sm font-bold text-slate-900">{evCount}</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 px-2">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-500">Trajektori 30s</div>
              <div className="font-mono text-sm font-bold text-slate-900">{vehCount} unit</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 px-2">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-500">Ukuran Est.</div>
              <div className="font-mono text-sm font-bold text-slate-900">~{baseSizeKb} KB</div>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="flight-log-note" className="block text-[11px] font-medium text-slate-700">
              Catatan masalah (opsional)
            </label>
            <textarea
              id="flight-log-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              rows={3}
              placeholder={
                focusVehicleId !== null
                  ? `Contoh: kendaraan #${focusVehicleId} nyangkut / meliuk aneh saat belok kanan`
                  : 'Contoh: antrean barat macet di tengah kotak saat lampu kuning'
              }
              className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs text-stone-900 placeholder:text-stone-400 focus:border-teal-700 focus:outline-none focus:ring-1 focus:ring-teal-700 transition-colors duration-100 resize-none"
            />
          </div>

          {status.kind === 'ok' && (
            <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
              <div className="min-w-0">
                <div className="font-semibold">Terkirim ke VPS Inbox!</div>
                <div className="text-[11px] text-emerald-700 font-mono truncate">
                  ID: {status.id}
                  {status.storedCount !== undefined ? ` (${status.storedCount}/30 slot)` : ''}
                </div>
              </div>
            </div>
          )}

          {status.kind === 'error' && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {status.message}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors duration-100"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copied ? 'Tersalin' : 'Salin JSON'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors duration-100"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download JSON</span>
            </button>
            <button
              type="button"
              onClick={handleSendToVps}
              disabled={status.kind === 'sending' || loadingServerLog}
              className="inline-flex items-center gap-1.5 rounded-md bg-teal-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-teal-800 disabled:opacity-60 transition-colors duration-100"
            >
              <Send className="w-3.5 h-3.5" />
              <span>{status.kind === 'sending' ? 'Mengirim...' : 'Kirim ke VPS'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
