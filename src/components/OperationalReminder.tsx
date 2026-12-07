import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Camera, ShoppingCart, PackageX, RefreshCw, ArrowRight, Loader2, CheckCircle2, BellRing } from 'lucide-react';

const POPUP_INTERVAL_MS = 2 * 60 * 1000; // muncul setiap 2 menit
const MIN_PHOTOS = 4;
const LOOKBACK_DAYS = 30;

type NoPhotoEntry = {
  id: string;
  entry_number: string | null;
  plate: string;
  entry_date: string | null;
  photoCount: number;
};

type PendingPo = {
  id: string;
  po_number: string;
  status: string;
  supplier: string | null;
  po_date: string | null;
};

type UnissuedWo = {
  id: string;
  wo_number: string;
  plate: string;
  missingCount: number;
  missingSample: string[];
  photoCount: number;
  pendingPoCount: number;
  pendingPoNumbers: string[];
  issues: string[];
};

type ReminderData = {
  noPhotoEntries: NoPhotoEntry[];
  pendingPos: PendingPo[];
  unissuedWos: UnissuedWo[];
};

const EMPTY_DATA: ReminderData = { noPhotoEntries: [], pendingPos: [], unissuedWos: [] };

const normalizeName = (v: any) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const chunkArray = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

async function fetchReminders(): Promise<ReminderData> {
  const data: ReminderData = { ...EMPTY_DATA };

  // ===== 1. Kendaraan (estimasi) yang fotonya belum lengkap =====
  try {
    const since = new Date();
    since.setDate(since.getDate() - LOOKBACK_DAYS);
    const sinceStr = since.toISOString().slice(0, 10);

    const { data: entries, error: entryErr } = await supabase
      .from('vehicle_entries')
      .select('id, entry_number, entry_date, vehicles(license_plate)')
      .gte('entry_date', sinceStr)
      .order('entry_date', { ascending: false })
      .limit(500);
    if (entryErr) throw entryErr;

    const entryRows = (entries || []) as any[];
    const entryIds = entryRows.map((e) => String(e.id)).filter(Boolean);

    const photoCountByEntry = new Map<string, number>();
    for (const ids of chunkArray(entryIds, 100)) {
      const { data: attachments, error: attErr } = await supabase
        .from('vehicle_entry_attachments')
        .select('vehicle_entry_id, file_name, mime_type')
        .in('vehicle_entry_id', ids)
        .limit(5000);
      if (attErr) throw attErr;
      (attachments || []).forEach((a: any) => {
        const mime = String(a?.mime_type || '').toLowerCase();
        const name = String(a?.file_name || '').toLowerCase();
        const isImage = mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|heic|heif)$/.test(name);
        if (!isImage) return;
        const id = String(a?.vehicle_entry_id || '');
        if (!id) return;
        photoCountByEntry.set(id, (photoCountByEntry.get(id) || 0) + 1);
      });
    }

    data.noPhotoEntries = entryRows
      .map((e) => {
        const id = String(e.id);
        const vehicle = Array.isArray(e?.vehicles) ? e.vehicles[0] : e?.vehicles;
        return {
          id,
          entry_number: e?.entry_number || null,
          plate: String(vehicle?.license_plate || '-'),
          entry_date: e?.entry_date || null,
          photoCount: photoCountByEntry.get(id) || 0,
        };
      })
      .filter((e) => e.photoCount < MIN_PHOTOS);
  } catch (e) {
    console.warn('Reminder: gagal cek foto kendaraan', e);
  }

  // ===== 2. PO yang belum close =====
  try {
    const { data: pos, error: poErr } = await supabase
      .from('purchase_orders')
      .select('id, po_number, status, po_date, suppliers(name)')
      .in('status', ['ISSUED', 'RECEIVED_PART'])
      .order('po_date', { ascending: true })
      .limit(100);
    if (poErr) throw poErr;
    data.pendingPos = ((pos || []) as any[]).map((p) => {
      const supplier = Array.isArray(p?.suppliers) ? p.suppliers[0] : p?.suppliers;
      return {
        id: String(p.id),
        po_number: String(p.po_number || '-'),
        status: String(p.status || ''),
        supplier: supplier?.name || null,
        po_date: p.po_date || null,
      };
    });
  } catch (e) {
    console.warn('Reminder: gagal cek PO belum close', e);
  }

  // ===== 3. Unit kendaraan yang barangnya belum dikeluarkan =====
  try {
    const { data: wos, error: woErr } = await supabase
      .from('work_orders')
      .select('id, wo_number, vehicle_entry_id, status, vehicle_entries(vehicles(license_plate))')
      .in('status', ['OPEN', 'IN_PROGRESS'])
      .limit(300);
    if (woErr) throw woErr;

    const woRows = (wos || []) as any[];
    const woIds = woRows.map((w) => String(w.id)).filter(Boolean);
    const entryIds = Array.from(new Set(woRows.map((w) => String(w.vehicle_entry_id || '')).filter(Boolean)));

    // Foto kendaraan per entry (syarat close: minimal MIN_PHOTOS)
    const photoCountByEntry = new Map<string, number>();
    for (const ids of chunkArray(entryIds, 100)) {
      const { data: attachments, error } = await supabase
        .from('vehicle_entry_attachments')
        .select('vehicle_entry_id, file_name, mime_type')
        .in('vehicle_entry_id', ids)
        .limit(5000);
      if (error) throw error;
      (attachments || []).forEach((a: any) => {
        const mime = String(a?.mime_type || '').toLowerCase();
        const name = String(a?.file_name || '').toLowerCase();
        const isImage = mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|heic|heif)$/.test(name);
        if (!isImage) return;
        const entryId = String(a?.vehicle_entry_id || '');
        if (!entryId) return;
        photoCountByEntry.set(entryId, (photoCountByEntry.get(entryId) || 0) + 1);
      });
    }

    // PO milik WO yang belum close (belum diterima / diterima sebagian)
    const pendingPoByWo = new Map<string, string[]>();
    for (const ids of chunkArray(woIds, 80)) {
      const { data: rows, error } = await supabase
        .from('purchase_orders')
        .select('id, po_number, work_order_id, status')
        .in('work_order_id', ids)
        .in('status', ['ISSUED', 'RECEIVED_PART'])
        .limit(5000);
      if (error) throw error;
      (rows || []).forEach((p: any) => {
        const woId = String(p?.work_order_id || '');
        if (!woId) return;
        const arr = pendingPoByWo.get(woId) || [];
        arr.push(String(p?.po_number || 'PO'));
        pendingPoByWo.set(woId, arr);
      });
    }

    // Kebutuhan sparepart dari estimasi
    const parts: any[] = [];
    for (const ids of chunkArray(entryIds, 80)) {
      const { data: rows, error } = await supabase
        .from('vehicle_entry_spareparts')
        .select('vehicle_entry_id, goods_id, item_name, qty, value_only')
        .in('vehicle_entry_id', ids)
        .limit(5000);
      if (error) throw error;
      parts.push(...((rows || []) as any[]));
    }

    // Barang keluar per WO
    const issues: any[] = [];
    for (const ids of chunkArray(woIds, 80)) {
      const { data: rows, error } = await supabase
        .from('goods_issues')
        .select('id, work_order_id')
        .in('work_order_id', ids)
        .limit(5000);
      if (error) throw error;
      issues.push(...((rows || []) as any[]));
    }

    const issueWoMap = new Map<string, string>(); // issue_id -> work_order_id
    issues.forEach((i) => issueWoMap.set(String(i.id), String(i.work_order_id || '')));

    const issueIds = Array.from(issueWoMap.keys());
    const issueItems: any[] = [];
    for (const ids of chunkArray(issueIds, 80)) {
      const { data: rows, error } = await supabase
        .from('goods_issue_items')
        .select('issue_id, goods_id, quantity, value_only, goods(name)')
        .in('issue_id', ids)
        .limit(5000);
      if (error) throw error;
      issueItems.push(...((rows || []) as any[]));
    }

    // Aggregasi barang keluar per WO
    type IssuedAgg = { byId: Map<string, number>; byName: Map<string, number> };
    const issuedByWo = new Map<string, IssuedAgg>();
    issueItems.forEach((it: any) => {
      if (Boolean(it?.value_only)) return;
      const woId = issueWoMap.get(String(it.issue_id));
      if (!woId) return;
      const qty = Number(it.quantity || 0);
      if (!(qty > 0)) return;
      let agg = issuedByWo.get(woId);
      if (!agg) {
        agg = { byId: new Map(), byName: new Map() };
        issuedByWo.set(woId, agg);
      }
      const gid = String(it?.goods_id || '');
      if (gid) agg.byId.set(gid, (agg.byId.get(gid) || 0) + qty);
      const nameKey = normalizeName(it?.goods?.name);
      if (nameKey) agg.byName.set(nameKey, (agg.byName.get(nameKey) || 0) + qty);
    });

    const partsByEntry = new Map<string, any[]>();
    parts.forEach((p: any) => {
      if (Boolean(p?.value_only)) return;
      const entryId = String(p?.vehicle_entry_id || '');
      if (!entryId) return;
      const arr = partsByEntry.get(entryId) || [];
      arr.push(p);
      partsByEntry.set(entryId, arr);
    });

    data.unissuedWos = woRows
      .map((wo) => {
        const entryId = String(wo.vehicle_entry_id || '');
        const required = partsByEntry.get(entryId) || [];
        const agg = issuedByWo.get(String(wo.id));
        const missing: string[] = [];

        required.forEach((part) => {
          const req = Number(part.qty || 0);
          if (!(req > 0)) return;
          const gid = String(part?.goods_id || '');
          const nameKey = normalizeName(part?.item_name);
          const issuedId = gid && agg ? Number(agg.byId.get(gid) || 0) : 0;
          const issuedName = nameKey && agg ? Number(agg.byName.get(nameKey) || 0) : 0;
          const issuedQty = Math.max(issuedId, issuedName);
          if (issuedQty < req) {
            missing.push(`${part?.item_name || 'Item'} (butuh ${req}, keluar ${issuedQty})`);
          }
        });

        const vehicle = Array.isArray(wo?.vehicle_entries) ? wo.vehicle_entries[0] : wo?.vehicle_entries;
        const veh = Array.isArray(vehicle?.vehicles) ? vehicle.vehicles[0] : vehicle?.vehicles;
        const photoCount = photoCountByEntry.get(entryId) || 0;
        const pendingPoNumbers = pendingPoByWo.get(String(wo.id)) || [];
        const issues: string[] = [];
        if (photoCount < MIN_PHOTOS) issues.push(`Foto ${photoCount}/${MIN_PHOTOS}`);
        if (pendingPoNumbers.length > 0) issues.push(`PO belum full: ${pendingPoNumbers.join(', ')}`);
        if (missing.length > 0) issues.push(`${missing.length} item belum keluar`);
        return {
          id: String(wo.id),
          wo_number: String(wo.wo_number || '-'),
          plate: String(veh?.license_plate || '-'),
          missingCount: missing.length,
          missingSample: missing.slice(0, 3),
          photoCount,
          pendingPoCount: pendingPoNumbers.length,
          pendingPoNumbers,
          issues,
        };
      })
      .filter((w) => w.issues.length > 0);
  } catch (e) {
    console.warn('Reminder: gagal cek barang keluar', e);
  }

  return data;
}

function Section({
  icon,
  title,
  count,
  color,
  children,
  actionLabel,
  onAction,
}: {
  icon: React.ReactNode;
  title: string;
  count: number;
  color: 'amber' | 'blue' | 'rose' | 'emerald';
  children: React.ReactNode;
  actionLabel: string;
  onAction: () => void;
}) {
  const palette: Record<string, string> = {
    amber: 'border-amber-200 bg-amber-50 text-amber-900',
    blue: 'border-blue-200 bg-blue-50 text-blue-900',
    rose: 'border-rose-200 bg-rose-50 text-rose-900',
    emerald: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  };
  return (
    <div className={`rounded-md border p-2 ${palette[color]}`}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-bold">
          {icon}
          <span>{title}</span>
        </div>
        <span className="rounded-full bg-white/80 px-1.5 py-0.5 text-[10px] font-bold">{count}</span>
      </div>
      <div className="max-h-[110px] space-y-0.5 overflow-auto pr-1">{children}</div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="mt-1 h-5 w-full justify-between px-1 text-[10px] font-medium hover:bg-white/70"
        onClick={onAction}
      >
        {actionLabel}
        <ArrowRight className="h-3 w-3" />
      </Button>
    </div>
  );
}

export function OperationalReminder() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ReminderData>(EMPTY_DATA);
  const [lastUpdated, setLastUpdated] = useState<string>('');
  const fetchingRef = useRef(false);

  const load = useCallback(async (showPopup = true) => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    setLoading(true);
    try {
      const result = await fetchReminders();
      setData(result);
      setLastUpdated(new Date().toLocaleTimeString('id-ID'));
      if (showPopup) setOpen(true);
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
  }, []);

  useEffect(() => {
    // Muncul saat aplikasi dibuka (setelah login)
    load(true);
    const timer = window.setInterval(() => load(true), POPUP_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const totalIssues = data.noPhotoEntries.length + data.pendingPos.length + data.unissuedWos.length;

  const go = (path: string) => {
    setOpen(false);
    navigate(path);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[80vh] max-w-[calc(100vw-1rem)] overflow-y-auto p-3 sm:max-w-sm">
        <DialogHeader className="pr-6">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <BellRing className="h-3.5 w-3.5 text-amber-500" />
            Pengingat Operasional
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center justify-between gap-1 text-[10px]">
            <span>
              {loading
                ? 'Memuat data...'
                : totalIssues === 0
                  ? 'Tidak ada pekerjaan tertunda. Semua beres.'
                  : `${totalIssues} hal perlu ditindaklanjuti`}
            </span>
            <span className="flex items-center gap-1 text-slate-400">
              {lastUpdated ? `Diperbarui ${lastUpdated}` : ''}
              <button
                type="button"
                onClick={() => load(false)}
                className="rounded p-0.5 hover:bg-slate-100"
                title="Muat ulang data"
              >
                {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              </button>
            </span>
          </DialogDescription>
        </DialogHeader>

        {loading && totalIssues === 0 ? (
          <div className="flex h-24 items-center justify-center text-[11px] text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Memuat data operasional...
          </div>
        ) : totalIssues === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1 py-5 text-center">
            <CheckCircle2 className="h-6 w-6 text-emerald-500" />
            <p className="text-[13px] font-medium text-slate-700">Semua operasional sudah beres</p>
            <p className="text-[10px] text-slate-500">
              Semua kendaraan sudah difoto, PO sudah close, barang keluar selesai, dan tidak ada WO tertunda.
            </p>
          </div>
        ) : (
          <div className="grid gap-2">
            <Section
              icon={<Camera className="h-3.5 w-3.5" />}
              title={`Kendaraan foto kurang dari ${MIN_PHOTOS}`}
              count={data.noPhotoEntries.length}
              color="amber"
              actionLabel="Buka Estimasi Kendaraan"
              onAction={() => go('/transactions/entry')}
            >
              {data.noPhotoEntries.slice(0, 5).map((e) => (
                <div key={e.id} className="flex items-center justify-between gap-2 rounded bg-white/80 px-1.5 py-0.5 text-[10px]">
                  <span className="truncate">
                    <b>{e.plate}</b>
                    <span className="text-slate-500"> • {e.entry_number || '-'}</span>
                  </span>
                  <span className="shrink-0 font-semibold text-amber-700">{e.photoCount}/{MIN_PHOTOS} foto</span>
                </div>
              ))}
              {data.noPhotoEntries.length > 5 && (
                <div className="px-2 text-[10px] text-slate-500">+{data.noPhotoEntries.length - 5} kendaraan lainnya</div>
              )}
            </Section>

            <Section
              icon={<ShoppingCart className="h-3.5 w-3.5" />}
              title="PO belum close"
              count={data.pendingPos.length}
              color="blue"
              actionLabel="Buka Purchase Order"
              onAction={() => go('/transactions/po')}
            >
              {data.pendingPos.slice(0, 5).map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-2 rounded bg-white/80 px-1.5 py-0.5 text-[10px]">
                  <span className="truncate">
                    <b>{p.po_number}</b>
                    <span className="text-slate-500"> • {p.supplier || '-'}</span>
                  </span>
                  <span className="shrink-0 font-semibold text-blue-700">
                    {p.status === 'RECEIVED_PART' ? 'Diterima sebagian' : 'Belum diterima'}
                  </span>
                </div>
              ))}
              {data.pendingPos.length > 5 && (
                <div className="px-2 text-[10px] text-slate-500">+{data.pendingPos.length - 5} PO lainnya</div>
              )}
            </Section>

            <Section
              icon={<PackageX className="h-3.5 w-3.5" />}
              title="WO belum selesai — sisa pekerjaan"
              count={data.unissuedWos.length}
              color="rose"
              actionLabel="Buka Work Order"
              onAction={() => go('/transactions/wo')}
            >
              {data.unissuedWos.slice(0, 5).map((w) => (
                <div key={w.id} className="rounded bg-white/80 px-1.5 py-0.5 text-[10px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      <b>{w.wo_number}</b>
                      <span className="text-slate-500"> • {w.plate}</span>
                    </span>
                    <span className="shrink-0 font-semibold text-rose-700">{w.issues.length} kendala</span>
                  </div>
                  <div className="truncate text-[10px] text-slate-600">{w.issues.join(' • ')}</div>
                  {w.missingSample.length > 0 && (
                    <div className="truncate text-[10px] text-slate-400">{w.missingSample.join(', ')}</div>
                  )}
                </div>
              ))}
              {data.unissuedWos.length > 5 && (
                <div className="px-2 text-[10px] text-slate-500">+{data.unissuedWos.length - 5} WO lainnya</div>
              )}
            </Section>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[9px] text-slate-400">Pengingat muncul otomatis setiap 2 menit.</span>
          <Button type="button" size="sm" className="h-6 px-3 text-[10px]" onClick={() => setOpen(false)}>
            Tutup
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
