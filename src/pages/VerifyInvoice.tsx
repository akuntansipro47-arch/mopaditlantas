import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import { formatCurrency, formatDate } from '@/lib/utils';
import { Loader2, CheckCircle2, XCircle, ShieldCheck } from 'lucide-react';

type VerifyResult = {
  valid: boolean;
  invoice_number?: string;
  invoice_date?: string;
  total_amount?: number | string;
  status?: string;
  customer_name?: string;
};

export default function VerifyInvoice() {
  const { code } = useParams();
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      setLoading(true);
      setError(null);
      setResult(null);
      try {
        const q = String(code || '').trim();
        if (!q) {
          if (!cancelled) setError('Kode verifikasi kosong.');
          return;
        }
        const { data, error: rpcError } = await supabase.rpc('verify_sales_invoice', {
          p_code: q,
        });
        if (cancelled) return;
        if (rpcError) {
          setError(rpcError.message);
          return;
        }
        setResult((data as VerifyResult) ?? { valid: false });
      } catch (e: any) {
        if (!cancelled) setError(String(e?.message || 'Terjadi kesalahan saat memverifikasi.'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [code]);

  const statusLabel = (s?: string) => {
    switch (String(s || '').toUpperCase()) {
      case 'PAID':
        return 'LUNAS';
      case 'PARTIAL':
        return 'DIBAYAR SEBAGIAN';
      case 'UNPAID':
        return 'BELUM DIBAYAR';
      default:
        return String(s || '-');
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-4 font-sans">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-lg border border-slate-200 overflow-hidden">
        <div className="px-6 py-5 bg-slate-900 text-white">
          <div className="flex items-center gap-3">
            <ShieldCheck className="h-8 w-8 text-emerald-400" />
            <div>
              <p className="font-bold text-lg leading-tight">Verifikasi Faktur</p>
              <p className="text-sm text-slate-300">Cek keaslian faktur penjualan</p>
            </div>
          </div>
        </div>

        <div className="px-6 py-6">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-10 text-slate-500">
              <Loader2 className="animate-spin h-8 w-8 mb-3" />
              <p className="text-sm">Memverifikasi kode...</p>
            </div>
          ) : error ? (
            <div className="text-center py-6">
              <XCircle className="h-12 w-12 text-red-500 mx-auto mb-3" />
              <p className="font-semibold text-red-600">Tidak dapat memverifikasi</p>
              <p className="text-sm text-slate-500 mt-2 break-words">{error}</p>
            </div>
          ) : result?.valid ? (
            <div>
              <div className="text-center mb-5">
                <CheckCircle2 className="h-14 w-14 text-emerald-500 mx-auto mb-2" />
                <p className="font-bold text-emerald-600 text-lg">Faktur VALID</p>
                <p className="text-sm text-slate-500 mt-1">
                  Dokumen ini benar diterbitkan oleh sistem.
                </p>
              </div>
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between border-b pb-2">
                  <dt className="text-slate-500">No. Invoice</dt>
                  <dd className="font-semibold">{result.invoice_number || '-'}</dd>
                </div>
                <div className="flex justify-between border-b pb-2">
                  <dt className="text-slate-500">Tanggal</dt>
                  <dd className="font-medium">{formatDate(result.invoice_date)}</dd>
                </div>
                <div className="flex justify-between border-b pb-2">
                  <dt className="text-slate-500">Pelanggan</dt>
                  <dd className="font-medium">{result.customer_name || '-'}</dd>
                </div>
                <div className="flex justify-between border-b pb-2">
                  <dt className="text-slate-500">Total</dt>
                  <dd className="font-bold">{formatCurrency(Number(result.total_amount || 0))}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-500">Status</dt>
                  <dd className="font-semibold">{statusLabel(result.status)}</dd>
                </div>
              </dl>
            </div>
          ) : (
            <div className="text-center py-6">
              <XCircle className="h-14 w-14 text-red-500 mx-auto mb-3" />
              <p className="font-bold text-red-600 text-lg">Faktur TIDAK VALID</p>
              <p className="text-sm text-slate-500 mt-1">
                Kode verifikasi tidak ditemukan. Dokumen ini bukan faktur yang
                diterbitkan oleh sistem.
              </p>
            </div>
          )}
        </div>

        <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 text-center text-xs text-slate-400">
          Kode diverifikasi: <span className="font-mono font-semibold text-slate-600">{code}</span>
        </div>
      </div>
    </div>
  );
}
