import React, { useEffect } from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';

export interface ResetConfirmModalProps {
  open: boolean;
  isLive: boolean;
  uptimeLabel: string;
  totalExited: number;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ResetConfirmModal: React.FC<ResetConfirmModalProps> = ({
  open,
  isLive,
  uptimeLabel,
  totalExited,
  onCancel,
  onConfirm,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reset-confirm-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="w-full max-w-sm rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-rose-50 text-rose-600">
              <AlertTriangle className="w-4 h-4" />
            </span>
            <h2 id="reset-confirm-title" className="text-sm font-semibold text-slate-900">
              Konfirmasi Reset Simulasi
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Tutup konfirmasi reset"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors duration-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <p className="text-xs text-slate-600 leading-relaxed">
            {isLive ? (
              <>
                Mode <strong className="text-emerald-700">LIVE</strong> sedang aktif. Mereset simulasi
                akan mengulang ulang seluruh kendaraan, antrean, timer uptime, dan statistik{' '}
                <strong className="text-slate-900">untuk semua pengunjung website</strong>.
              </>
            ) : (
              <>
                Apakah kamu yakin ingin mereset simulasi? Seluruh kendaraan, antrean, dan statistik
                yang sedang berjalan akan diulang dari awal.
              </>
            )}
          </p>

          <div className="grid grid-cols-2 gap-2 text-center">
            <div className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 px-2">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-500">Durasi Jalan</div>
              <div className="font-mono text-xs font-bold text-slate-900">{uptimeLabel}</div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 py-1.5 px-2">
              <div className="text-[9.5px] uppercase tracking-wide text-slate-500">Total Keluar</div>
              <div className="font-mono text-xs font-bold text-slate-900">{totalExited}</div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors duration-100"
            >
              Batal
            </button>
            <button
              type="button"
              onClick={onConfirm}
              className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700 transition-colors duration-100"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Ya, Reset Simulasi</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
