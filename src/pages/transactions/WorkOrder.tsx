import { useState, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { supabase } from '@/lib/supabase';
import { Database } from '@/types/supabase';
import { 
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow 
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Plus, Search, Eye, Pencil, Trash2, Play, CheckCircle, RefreshCw, Printer, FileText, AlertTriangle, FileDown, Loader2, Truck } from 'lucide-react';
import * as XLSX from 'xlsx';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { formatDate, formatCurrency, generateTransactionNumber, getStartOfMonthInputValue, toDateInputValue } from '@/lib/utils';
import { Badge } from "@/components/ui/badge";
import { useReactToPrint } from 'react-to-print';
import PrintSPK from '@/components/ui/PrintSPK';
import { useAuth } from '@/context/AuthContext';
import { incrementDocumentPrintCounter } from '@/lib/printCounter';
import { logActivity } from '@/lib/activityLog';
import { ensureCanPrintSpk, logSpkPrintActivity } from '@/lib/woPrint';
import { getWorkOrderStatusLabel, normalizeWorkOrderStatus } from '@/lib/workOrderRules';

type WO = Database['public']['Tables']['work_orders']['Row'];
type VehicleEntry = Database['public']['Tables']['vehicle_entries']['Row'];
type Vehicle = Database['public']['Tables']['vehicles']['Row'];
type Mechanic = Database['public']['Tables']['mechanics']['Row'];
type WorkOrderStatus = 'OPEN' | 'IN_PROGRESS' | 'COMPLETED';

export type WOWithDetails = WO & {
  vehicle_entries: (VehicleEntry & { vehicles: Vehicle | null }) | null;
  mechanics: Mechanic | null;
  issuancePending?: boolean;
  issuanceMissing?: string[];
};

const normalizeIssueName = (v: any) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const IN_CHUNK = 80;
const PAGE_SIZE = 1000;

async function fetchPagedRows(buildQuery: (from: number, to: number) => any): Promise<any[]> {
  const out: any[] = [];
  let from = 0;
  while (from < 50000) {
    const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const batch = data || [];
    out.push(...batch);
    if (batch.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return out;
}

// Tandai WO yang masih punya sparepart estimasi belum dikeluarkan (barang keluar).
// Dipakai untuk menampilkan flag merah sebelum WO di-close.
async function attachIssuanceFlags(rows: WOWithDetails[]): Promise<WOWithDetails[]> {
  const pendingRows = rows.filter((r) => normalizeWorkOrderStatus(r.status) !== 'COMPLETED');
  const woIds = Array.from(new Set(pendingRows.map((r) => String(r.id)).filter(Boolean)));
  if (woIds.length === 0) {
    return rows.map((r) => ({ ...r, issuancePending: false, issuanceMissing: [] }));
  }

  try {
    // 1) Ambil header barang keluar per WO (dipecah agar URL tidak terlalu panjang).
    const issueRows: any[] = [];
    for (let i = 0; i < woIds.length; i += IN_CHUNK) {
      const chunk = woIds.slice(i, i + IN_CHUNK);
      const part = await fetchPagedRows((from, to) =>
        supabase
          .from('goods_issues')
          .select('id, work_order_id')
          .in('work_order_id', chunk)
          .order('id', { ascending: true })
          .range(from, to)
      );
      issueRows.push(...part);
    }

    const issueToWo = new Map<string, string>();
    issueRows.forEach((issue: any) => {
      if (issue?.id && issue?.work_order_id) {
        issueToWo.set(String(issue.id), String(issue.work_order_id));
      }
    });
    const issueIds = Array.from(issueToWo.keys());

    // 2) Ambil item barang keluar.
    const issuedItems: any[] = [];
    for (let i = 0; i < issueIds.length; i += IN_CHUNK) {
      const chunk = issueIds.slice(i, i + IN_CHUNK);
      const part = await fetchPagedRows((from, to) =>
        supabase
          .from('goods_issue_items')
          .select('id, issue_id, goods_id, quantity, value_only, goods(name)')
          .in('issue_id', chunk)
          .order('id', { ascending: true })
          .range(from, to)
      );
      issuedItems.push(...part);
    }

    const issuedByWo = new Map<string, { byId: Map<string, number>; byName: Map<string, number> }>();
    issuedItems.forEach((item: any) => {
      if (Boolean(item.value_only)) return;
      const woId = issueToWo.get(String(item.issue_id)) || '';
      if (!woId) return;
      const qty = Number(item.quantity || 0);
      if (!qty) return;

      let agg = issuedByWo.get(woId);
      if (!agg) {
        agg = { byId: new Map<string, number>(), byName: new Map<string, number>() };
        issuedByWo.set(woId, agg);
      }
      if (item.goods_id) {
        const key = String(item.goods_id);
        agg.byId.set(key, (agg.byId.get(key) || 0) + qty);
      }
      const nameKey = normalizeIssueName(item.goods?.name);
      if (nameKey) {
        agg.byName.set(nameKey, (agg.byName.get(nameKey) || 0) + qty);
      }
    });

    // 3) Ambil kebutuhan sparepart dari setiap entry.
    const entryIds = Array.from(
      new Set(pendingRows.map((r) => (r as any).vehicle_entry_id).filter(Boolean).map((v: any) => String(v)))
    );

    const parts: any[] = [];
    for (let i = 0; i < entryIds.length; i += IN_CHUNK) {
      const chunk = entryIds.slice(i, i + IN_CHUNK);
      const part = await fetchPagedRows((from, to) =>
        supabase
          .from('vehicle_entry_spareparts')
          .select('id, vehicle_entry_id, goods_id, item_name, qty, value_only')
          .in('vehicle_entry_id', chunk)
          .order('id', { ascending: true })
          .range(from, to)
      );
      parts.push(...part);
    }

    const partsByEntry = new Map<string, any[]>();
    parts.forEach((p: any) => {
      if (Boolean(p.value_only)) return;
      const key = String(p.vehicle_entry_id || '');
      if (!key) return;
      const arr = partsByEntry.get(key) || [];
      arr.push(p);
      partsByEntry.set(key, arr);
    });

    return rows.map((row) => {
      if (normalizeWorkOrderStatus(row.status) === 'COMPLETED') {
        return { ...row, issuancePending: false, issuanceMissing: [] };
      }

      const required = partsByEntry.get(String((row as any).vehicle_entry_id || '')) || [];
      if (required.length === 0) {
        return { ...row, issuancePending: false, issuanceMissing: [] };
      }

      const agg = issuedByWo.get(String(row.id));
      const missing: string[] = [];

      required.forEach((part) => {
        const req = Number(part.qty || 0);
        if (!(req > 0)) return;
        const idKey = part.goods_id ? String(part.goods_id) : '';
        const nameKey = normalizeIssueName(part.item_name);
        const issuedById = idKey && agg ? Number(agg.byId.get(idKey) || 0) : 0;
        const issuedByName = nameKey && agg ? Number(agg.byName.get(nameKey) || 0) : 0;
        const issuedQty = Math.max(issuedById, issuedByName);
        if (issuedQty < req) {
          missing.push(`${part.item_name || 'Item'} (butuh ${req}, keluar ${issuedQty})`);
        }
      });

      return { ...row, issuancePending: missing.length > 0, issuanceMissing: missing };
    });
  } catch (e) {
    console.warn('Gagal memuat status barang keluar WO:', e);
    return rows;
  }
}

export default function WorkOrder() {
  const { user } = useAuth();
  const [wos, setWos] = useState<WOWithDetails[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OPEN' | 'IN_PROGRESS' | 'COMPLETED'>('ALL');
  const [dateFilter, setDateFilter] = useState({ startDate: getStartOfMonthInputValue(), endDate: toDateInputValue() });
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [printData, setPrintData] = useState<{ wo: WOWithDetails; entry: any } | null>(null);
  const [printingSPKId, setPrintingSPKId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailWo, setDetailWo] = useState<WOWithDetails | null>(null);
  const [detailJobs, setDetailJobs] = useState<any[]>([]);
  const [detailParts, setDetailParts] = useState<any[]>([]);
  const [detailIssues, setDetailIssues] = useState<any[]>([]);
  const [detailBillings, setDetailBillings] = useState<any[]>([]);
  const [detailInvoice, setDetailInvoice] = useState<any | null>(null);
  const [detailRemaining, setDetailRemaining] = useState<string[]>([]);
  const [spkPrintCount, setSpkPrintCount] = useState<number>(1);
  const printComponentRef = useRef<HTMLDivElement>(null);
  const printingIdRef = useRef<string | null>(null);

  const [entries, setEntries] = useState<(VehicleEntry & { vehicles: Vehicle | null })[]>([]);
  const [mechanics, setMechanics] = useState<Mechanic[]>([]);
  
  const [isVehicleSearchOpen, setIsVehicleSearchOpen] = useState(false);
  const [vehicleSearchQuery, setVehicleSearchQuery] = useState('');
  
  const [formData, setFormData] = useState({
    work_date: new Date().toISOString().split('T')[0],
    vehicle_entry_id: '',
    mechanic_id: '',
  });

  const [selectedEntryDetails, setSelectedEntryDetails] = useState<any>(null);

  const triggerSPKPrint = useReactToPrint({
    contentRef: printComponentRef,
    documentTitle: printData?.wo?.wo_number ? `SPK-${printData.wo.wo_number}` : 'SPK',
    onAfterPrint: () => {
      setPrintData(null);
      setPrintingSPKId(null);
      printingIdRef.current = null;
    },
  });

  useEffect(() => {
    fetchWOs();
    fetchMasterData();
  }, []);

  useEffect(() => {
    if (formData.vehicle_entry_id && entries.length > 0) {
      const entry = entries.find(e => e.id === formData.vehicle_entry_id);
      setSelectedEntryDetails(entry);
    } else {
      setSelectedEntryDetails(null);
    }
  }, [formData.vehicle_entry_id, entries]);

  useEffect(() => {
    if (isVehicleSearchOpen) {
      fetchMasterData();
    }
  }, [isVehicleSearchOpen]);

  async function fetchMasterData() {
    console.log('Fetching master data for Work Order...');
    const { data: e, error } = await supabase
      .from('vehicle_entries')
      .select(`
        *, 
        vehicles (*),
        vehicle_entry_jobs (
          *,
          job_types (*)
        ),
        work_orders (
          id,
          status,
          wo_number
        )
      `)
      .eq('status', 'OPEN')
      .order('entry_date', { ascending: false });
    
    if (error) {
      console.error('Error fetching vehicle entries:', error);
      toast.error('Gagal mengambil data kendaraan masuk');
    } else {
      console.log('Fetched vehicle entries with OPEN status:', e?.length, 'entries');
      setEntries(e as any || []);
    }

    const { data: m } = await supabase.from('mechanics').select('*');
    setMechanics(m || []);
  }

  async function fetchWOs() {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('work_orders')
        .select(`
          *,
          mechanics (*),
          vehicle_entries (
            *,
            vehicles (*)
          )
        `)
        .order('created_at', { ascending: false });

      if (error) throw error;
      const normalizedRows = ((data || []) as WOWithDetails[]).map((row) => {
        const status = normalizeWorkOrderStatus(row?.status);
        return status === 'UNKNOWN' ? row : { ...row, status };
      });
      const withFlags = await attachIssuanceFlags(normalizedRows);

      // Fallback: bila pengecekan massal gagal, cek per-WO (maks 50) agar flag tetap akurat.
      const pendingUnchecked = withFlags.filter(
        (r) => normalizeWorkOrderStatus(r.status) !== 'COMPLETED' && typeof r.issuancePending === 'undefined'
      );
      if (pendingUnchecked.length > 0) {
        await Promise.all(
          pendingUnchecked.slice(0, 50).map(async (row) => {
            try {
              const res = await checkSparepartsIssued(row);
              row.issuancePending = !res.valid && res.unissued.length > 0;
              row.issuanceMissing = res.unissued;
            } catch {
              // biarkan tanpa flag jika pengecekan juga gagal
            }
          })
        );
      }

      setWos(withFlags);
    } catch (error: any) {
      toast.error('Gagal mengambil data WO: ' + error.message);
    } finally {
      setLoading(false);
    }
  }

  const handleSelectChange = (name: string, value: string) => {
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const resetForm = () => {
    setFormData({
      work_date: new Date().toISOString().split('T')[0],
      vehicle_entry_id: '',
      mechanic_id: '',
    });
    setIsEditing(false);
    setCurrentId(null);
  };

  const handleEdit = async (item: WOWithDetails) => {
    if (item.status !== 'IN_PROGRESS') {
      toast.warning('Hanya Work Order dengan status IN_PROGRESS yang dapat diedit.');
      return;
    }
    // fetchMasterData hanya mengambil estimasi berstatus OPEN, sedangkan estimasi
    // milik WO ini berstatus PROCESSED. Ambil manual dan suntikkan ke daftar agar
    // detail kendaraan & keluhan tampil saat edit.
    if (item.vehicle_entry_id && !entries.some((e) => String(e.id) === String(item.vehicle_entry_id))) {
      const { data: currentEntry, error: currentEntryError } = await supabase
        .from('vehicle_entries')
        .select(`
          *,
          vehicles (*),
          vehicle_entry_jobs (
            *,
            job_types (*)
          ),
          work_orders (
            id,
            status,
            wo_number
          )
        `)
        .eq('id', item.vehicle_entry_id)
        .single();
      if (currentEntryError) {
        console.warn('Gagal mengambil estimasi milik WO:', currentEntryError);
      } else if (currentEntry) {
        setEntries((prev) => [currentEntry as any, ...prev]);
      }
    }
    setFormData({
      work_date: toDateInputValue(item.work_date) || toDateInputValue(),
      vehicle_entry_id: item.vehicle_entry_id || '',
      mechanic_id: item.mechanic_id || '',
    });
    setIsEditing(true);
    setCurrentId(item.id);
    setIsDialogOpen(true);
  };

  const handlePrintSPK = async (wo: WOWithDetails) => {
    if (wo.status !== 'IN_PROGRESS') {
      toast.warning('Print SPK hanya tersedia untuk WO dengan status IN_PROGRESS.');
      return;
    }
    try {
      const res = await ensureCanPrintSpk(user as any, wo.id);
      await logSpkPrintActivity(user as any, wo.id, res, { source: 'WorkOrder.tsx', method: 'react-to-print' });
    } catch (e: any) {
      toast.error(String(e?.message || e));
      return;
    }

    setPrintingSPKId(wo.id);
    printingIdRef.current = wo.id;
    try {
      const cnt = await incrementDocumentPrintCounter('SPK', String(wo.id));
      setSpkPrintCount(cnt);
      let entry: any = null;
      if (wo.vehicle_entry_id) {
        const { data: entryData, error: entryError } = await supabase
          .from('vehicle_entries')
          .select(`
            *,
            vehicle_entry_jobs (
              *,
              job_types (*)
            ),
            vehicle_entry_spareparts (*)
          `)
          .eq('id', wo.vehicle_entry_id)
          .single();

        if (entryError) throw entryError;

        let enrichedSpareparts = entryData?.vehicle_entry_spareparts || [];
        if (enrichedSpareparts.length > 0) {
          const goodsIds = enrichedSpareparts.map((sp: any) => sp.goods_id).filter(Boolean);
          if (goodsIds.length > 0) {
            const { data: goodsData, error: goodsError } = await supabase
              .from('goods')
              .select('*')
              .in('id', goodsIds);
            if (goodsError) throw goodsError;
            const goodsMap = new Map((goodsData || []).map((g: any) => [g.id, g]));
            enrichedSpareparts = enrichedSpareparts.map((sp: any) => ({
              ...sp,
              spareparts: sp.goods_id ? goodsMap.get(sp.goods_id) || null : null,
            }));
          }
        }

        entry = { ...entryData, vehicle_entry_spareparts: enrichedSpareparts };
      }

      flushSync(() => {
        setPrintData({ wo, entry });
      });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          try {
            triggerSPKPrint();
          } catch (e: any) {
            toast.error('Gagal memulai proses print: ' + String(e?.message || e));
            setPrintData(null);
            setPrintingSPKId(null);
            printingIdRef.current = null;
          }
        });
      });
    } catch (error: any) {
      toast.error('Gagal mempersiapkan data print SPK: ' + (error?.message || 'Unknown error'));
      setPrintData(null);
      setPrintingSPKId(null);
      printingIdRef.current = null;
    } finally {
    }
  };

  const handlePrintSPKDotMatrix = (wo: WOWithDetails) => {
    if (wo.status !== 'IN_PROGRESS') {
      toast.warning('Print SPK Dot Matrix hanya tersedia untuk WO dengan status IN_PROGRESS.');
      return;
    }
    (async () => {
      try {
        const res = await ensureCanPrintSpk(user as any, wo.id);
        await logSpkPrintActivity(user as any, wo.id, res, { source: 'WorkOrder.tsx', method: 'dotmatrix' });
        window.open(`/print/spk-dot/${wo.id}`, '_blank');
      } catch (e: any) {
        toast.error(String(e?.message || e));
      }
    })();
  };

  const checkSparepartsIssued = async (wo: WOWithDetails): Promise<{ valid: boolean; message: string; unissued: string[] }> => {
    if (!wo.vehicle_entry_id) {
      return { valid: true, message: 'Tidak ada sparepart', unissued: [] };
    }

    let estItems: any[] | null = null;
    {
      const { data, error } = await supabase
        .from('vehicle_entry_spareparts')
        .select('id, goods_id, item_name, qty, value_only, sumber_part')
        .eq('vehicle_entry_id', wo.vehicle_entry_id);
      if (!error) {
        estItems = (data as any[]) || [];
      } else {
        // Fallback bila kolom sumber_part belum ada di database.
        const { data: fallback, error: fallbackErr } = await supabase
          .from('vehicle_entry_spareparts')
          .select('id, goods_id, item_name, qty, value_only')
          .eq('vehicle_entry_id', wo.vehicle_entry_id);
        if (fallbackErr) {
          return { valid: false, message: 'Gagal mengambil data sparepart', unissued: [] };
        }
        estItems = (fallback as any[]) || [];
      }
    }

    const nonValueOnlyItems = (estItems || []).filter((item: any) => !item.value_only);
    if (nonValueOnlyItems.length === 0) {
      return { valid: true, message: 'Tidak ada sparepart yang perlu dikeluarkan', unissued: [] };
    }

    const { data: issuedItems, error: issuedError } = await supabase
      .from('goods_issue_items')
      .select('goods_id, quantity, value_only, goods(name), goods_issues!inner(work_order_id)')
      .eq('goods_issues.work_order_id', wo.id);

    if (issuedError) {
      return { valid: false, message: 'Gagal mengambil data barang keluar', unissued: [] };
    }

    const normalizeText = (v: string) =>
      String(v || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');

    const issuedByGoodsId = new Map<string, number>();
    const issuedByName = new Map<string, number>();
    (issuedItems || []).forEach((item: any) => {
      if (Boolean(item.value_only)) return;
      const goodsId = item.goods_id ? String(item.goods_id) : '';
      const qty = Number(item.quantity || 0);
      if (goodsId && qty) {
        issuedByGoodsId.set(goodsId, (issuedByGoodsId.get(goodsId) || 0) + qty);
      }
      const nameKey = normalizeText(String(item.goods?.name || ''));
      if (nameKey && qty) {
        issuedByName.set(nameKey, (issuedByName.get(nameKey) || 0) + qty);
      }
    });

    const unissued: string[] = [];
    const unissuedWithDetail: string[] = [];
    for (const item of nonValueOnlyItems) {
      const req = Number(item.qty || 0);
      if (!(req > 0)) continue;
      const goodsId = item.goods_id ? String(item.goods_id) : '';
      const name = String(item.item_name || '');
      const nameKey = normalizeText(name);

      const issuedById = goodsId ? Number(issuedByGoodsId.get(goodsId) || 0) : 0;
      const issuedByNm = nameKey ? Number(issuedByName.get(nameKey) || 0) : 0;
      const issuedQty = Math.max(issuedById, issuedByNm);

      if (issuedQty < req) {
        const sumber = String((item as any)?.sumber_part || 'PO').toUpperCase();
        const sumberLabel = sumber === 'STOK_GUDANG' ? 'stok gudang' : sumber === 'SUPPLY' ? 'supply' : 'PO';
        const label = name || 'Item';
        unissued.push(label);
        unissuedWithDetail.push(`${label} [${sumberLabel}] (butuh ${req}, keluar ${issuedQty})`);
      }
    }

    if (unissued.length > 0) {
      return { 
        valid: false, 
        message: `Sparepart berikut belum/tidak cukup keluar: ${unissuedWithDetail.slice(0, 5).join(', ')}${unissuedWithDetail.length > 5 ? '...' : ''}`,
        unissued 
      };
    }

    return { valid: true, message: 'Semua sparepart sudah dikeluarkan', unissued: [] };
  };

  const MIN_CLOSE_PHOTOS = 4;

  // Syarat close WO #1: minimal 4 foto terupload di modul Estimasi Kendaraan.
  const checkEntryPhotos = async (wo: WOWithDetails): Promise<string | null> => {
    const entryId = String((wo as any)?.vehicle_entry_id || '').trim();
    if (!entryId) return 'WO tidak terhubung ke data Estimasi Kendaraan.';
    try {
      const { data, error } = await supabase
        .from('vehicle_entry_attachments')
        .select('id, file_name, mime_type')
        .eq('vehicle_entry_id', entryId);
      if (error) throw error;
      const photoCount = (data || []).filter((a: any) => {
        const mime = String(a?.mime_type || '').toLowerCase();
        const name = String(a?.file_name || '').toLowerCase();
        return mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|heic|heif)$/.test(name);
      }).length;
      if (photoCount < MIN_CLOSE_PHOTOS) {
        return `Foto kendaraan minimal ${MIN_CLOSE_PHOTOS} foto (saat ini ${photoCount}). Upload di modul Estimasi Kendaraan.`;
      }
      return null;
    } catch (e) {
      console.warn('Gagal cek foto estimasi kendaraan:', e);
      return null;
    }
  };

  // Syarat close WO #2: seluruh penerimaan barang dari PO milik WO ini sudah FULL.
  const checkPoReceiptsFull = async (wo: WOWithDetails): Promise<string | null> => {
    try {
      const { data: pos, error: poErr } = await supabase
        .from('purchase_orders')
        .select('id, po_number, status')
        .eq('work_order_id', wo.id);
      if (poErr) throw poErr;

      const activePos = (pos || []).filter((p: any) => {
        const st = String(p?.status || '').toUpperCase();
        return !['CANCELLED', 'RETURNED_FULL'].includes(st);
      });
      if (activePos.length === 0) return null;

      const poIds = activePos.map((p: any) => p.id);
      const poNumberById = new Map<string, string>(
        activePos.map((p: any) => [String(p.id), String(p.po_number || 'PO')])
      );

      const [itemsRes, receiptsRes, returnsRes] = await Promise.all([
        supabase
          .from('purchase_order_items')
          .select('po_id, goods_id, quantity, line_type, goods(name)')
          .in('po_id', poIds),
        supabase
          .from('goods_receipts')
          .select('id, po_id, items:goods_receipt_items(goods_id, quantity_received)')
          .in('po_id', poIds),
        supabase
          .from('purchase_returns')
          .select('id, po_id, items:purchase_return_items(goods_id, quantity_returned)')
          .in('po_id', poIds),
      ]);

      if (itemsRes.error) throw itemsRes.error;
      if (receiptsRes.error) throw receiptsRes.error;

      const ordered = new Map<string, { poId: string; name: string; qty: number }>();
      (itemsRes.data || []).forEach((it: any) => {
        const lineType = String(it?.line_type || 'PART').toUpperCase();
        const gid = String(it?.goods_id || '').trim();
        if (lineType === 'JASA' || !gid) return; // jasa tidak butuh penerimaan barang
        const key = `${String(it.po_id)}:${gid}`;
        const name = String((it as any)?.goods?.name || 'Item');
        const cur = ordered.get(key) || { poId: String(it.po_id), name, qty: 0 };
        cur.qty += Number(it.quantity || 0);
        ordered.set(key, cur);
      });

      const received = new Map<string, number>();
      (receiptsRes.data || []).forEach((r: any) => {
        const pid = String(r?.po_id || '');
        const items = Array.isArray(r?.items) ? r.items : [];
        items.forEach((ri: any) => {
          const gid = String(ri?.goods_id || '').trim();
          if (!gid) return;
          const key = `${pid}:${gid}`;
          received.set(key, (received.get(key) || 0) + Number(ri.quantity_received || 0));
        });
      });

      const returned = new Map<string, number>();
      if (!returnsRes.error) {
        (returnsRes.data || []).forEach((r: any) => {
          const pid = String(r?.po_id || '');
          const items = Array.isArray(r?.items) ? r.items : [];
          items.forEach((ri: any) => {
            const gid = String(ri?.goods_id || '').trim();
            if (!gid) return;
            const key = `${pid}:${gid}`;
            returned.set(key, (returned.get(key) || 0) + Number(ri.quantity_returned || 0));
          });
        });
      }

      const pending: string[] = [];
      ordered.forEach((ord, key) => {
        const netReceived = Math.max(0, (received.get(key) || 0) - (returned.get(key) || 0));
        const remaining = ord.qty - netReceived;
        if (remaining > 0) {
          const poNumber = poNumberById.get(ord.poId) || 'PO';
          pending.push(`${poNumber} - ${ord.name} (sisa ${remaining})`);
        }
      });

      if (pending.length > 0) {
        const shown = pending.slice(0, 5).join(', ');
        const more = pending.length > 5 ? ` dan ${pending.length - 5} item lainnya` : '';
        return `Penerimaan barang dari PO belum FULL: ${shown}${more}.`;
      }
      return null;
    } catch (e) {
      console.warn('Gagal cek penerimaan PO untuk close WO:', e);
      return null;
    }
  };

  const handleCompleteWO = async (wo: WOWithDetails) => {
    const issues: string[] = [];

    const [photoIssue, poIssue, partsCheck] = await Promise.all([
      checkEntryPhotos(wo),
      checkPoReceiptsFull(wo),
      checkSparepartsIssued(wo),
    ]);

    if (photoIssue) issues.push(photoIssue);
    if (poIssue) issues.push(poIssue);
    if (!partsCheck.valid) issues.push(`Pengeluaran barang belum selesai: ${partsCheck.message}`);

    if (issues.length > 0) {
      toast.error('Tidak dapat menyelesaikan WO', {
        description: issues.map((i, idx) => `${idx + 1}. ${i}`).join('\n'),
        duration: 8000,
      });
      return;
    }

    if (!window.confirm(`Yakin ingin menyelesaikan Work Order "${wo.wo_number}"?\n\nSemua syarat sudah terpenuhi:\n- Foto estimasi minimal ${MIN_CLOSE_PHOTOS}\n- Penerimaan PO full\n- Pengeluaran barang selesai (stok/supply/PO)`)) {
      return;
    }

    await handleStatusChange(wo.id, 'COMPLETED');
  };

  const handleReopenWO = async (wo: WOWithDetails) => {
    const canReopen = user?.role === 'SUPER_ADMIN' || 
                      (user?.role === 'ADMIN' && user?.allowed_menus?.includes('trans_wo_reopen'));

    if (!canReopen) {
      toast.error('Anda tidak memiliki akses untuk me-reopen Work Order. Hubungi Super Admin.');
      return;
    }

    if (!window.confirm(`Yakin ingin me-reopen Work Order "${wo.wo_number}"?`)) {
      return;
    }

    await handleStatusChange(wo.id, 'IN_PROGRESS');
  };

  const handleStatusChange = async (id: string, newStatus: WorkOrderStatus) => {
    try {
      const completedAt = newStatus === 'COMPLETED' ? new Date().toISOString() : null;
      const { error } = await supabase
        .from('work_orders')
        .update({ status: newStatus, completed_at: completedAt } as any)
        .eq('id', id);

      if (error) throw error;

      toast.success(`Status WO diubah menjadi ${getWorkOrderStatusLabel(newStatus)}`);
      await fetchWOs();
    } catch (error: any) {
      toast.error('Gagal update status: ' + error.message);
    }
  };

  const handleDelete = async (id: string, vehicleEntryId: string | null) => {
    if (window.confirm('Apakah Anda yakin ingin menghapus Work Order ini? Tindakan ini tidak dapat dibatalkan.')) {
      try {
        const { error: deleteError } = await supabase.from('work_orders').delete().eq('id', id);
        if (deleteError) throw deleteError;

        if (vehicleEntryId) {
          const { error: updateError } = await supabase
            .from('vehicle_entries')
            .update({ status: 'OPEN' })
            .eq('id', vehicleEntryId);
          
          if (updateError) {
            toast.warning('WO dihapus, tapi gagal mengembalikan status Nota Dinas. Harap periksa manual.');
          }
        }

        toast.success('Work Order berhasil dihapus');
        if (user) {
          const wo = wos.find((x) => String(x.id) === String(id)) as any;
          const woNumber = String(wo?.wo_number || '').trim();
          const licensePlate = String(wo?.vehicle_entries?.vehicles?.license_plate || '').trim();
          void logActivity({
            user_id: user.id,
            username: user.username,
            role: user.role,
            action: 'WO_DELETE',
            module: 'WORK_ORDER',
            entity_type: 'work_orders',
            entity_id: String(id),
            details: `Delete WO ${woNumber}${licensePlate ? ` • ${licensePlate}` : ''}`.trim(),
            meta: { vehicle_entry_id: vehicleEntryId, wo_number: woNumber || null, license_plate: licensePlate || null },
          });
        }
        await fetchWOs();
        await fetchMasterData();
      } catch (error: any) {
        const msg = String(error?.message || '');
        if (msg.includes('purchase_orders_work_order_id_fkey') || msg.includes('purchase_orders')) {
          toast.error(
            'Gagal menghapus WO: WO masih terhubung dengan Purchase Order (PO). ' +
              'Solusi: jalankan migrasi FK agar `purchase_orders.work_order_id` menjadi ON DELETE SET NULL, ' +
              'atau hapus/lepaskan PO yang terkait terlebih dahulu.'
          );
        } else if (msg.includes('purchase_requests_work_order_id_fkey') || msg.includes('purchase_requests')) {
          toast.error(
            'Gagal menghapus WO: WO masih punya Purchase Request (PR). ' +
              'Solusi: hapus PR terkait terlebih dahulu atau jalankan migrasi FK agar PR ikut terhapus saat WO dihapus.'
          );
        } else if (msg.includes('sales_invoices_work_order_id_fkey') || msg.includes('sales_invoices')) {
          toast.error(
            'Gagal menghapus WO: WO masih terhubung dengan Sales Invoice. ' +
              'Solusi: jalankan migrasi FK agar `sales_invoices.work_order_id` menjadi ON DELETE SET NULL, ' +
              'atau lepas relasi invoice terlebih dahulu.'
          );
        } else {
          toast.error('Gagal menghapus WO: ' + msg);
        }
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);

    try {
      if (isEditing && currentId) {
        // Hard-lock setelah cetak dihapus dari flow. Kontrol cetak ulang via permission.
      }
      const payload = {
        work_date: formData.work_date,
        vehicle_entry_id: formData.vehicle_entry_id || null,
        mechanic_id: formData.mechanic_id || null,
      };

      if (isEditing && currentId) {
        const currentWo = wos.find((x) => String(x.id) === String(currentId)) as any;
        const oldEntryId = String(currentWo?.vehicle_entry_id || '');
        const newEntryId = String(formData.vehicle_entry_id || '');
        const entryChanged = oldEntryId !== newEntryId;

        // Bila estimasi diganti, validasi entry baru dengan aturan yang sama
        // seperti saat membuat WO: harus OPEN dan belum punya WO aktif lain.
        if (entryChanged && newEntryId) {
          const { data: veCheck, error: veCheckError } = await supabase
            .from('vehicle_entries')
            .select('status, entry_number')
            .eq('id', newEntryId)
            .single();
          if (veCheckError || veCheck?.status !== 'OPEN') {
            toast.error('Kendaraan masuk yang dipilih sudah tidak berstatus OPEN. Tidak bisa dipakai untuk Work Order.');
            setLoading(false);
            return;
          }
          const { data: existingWo } = await supabase
            .from('work_orders')
            .select('id, wo_number, status')
            .eq('vehicle_entry_id', newEntryId);
          const dup = ((existingWo || []) as any[]).find(
            (w) => String(w?.id) !== String(currentId) && String(w?.status || '').trim().toUpperCase() !== 'CANCELLED'
          );
          if (dup) {
            toast.error(`Estimasi ${(veCheck as any)?.entry_number || ''} sudah memiliki WO aktif (${dup.wo_number}). Satu estimasi hanya boleh punya satu WO.`);
            setLoading(false);
            return;
          }
        }

        const { error } = await supabase
          .from('work_orders')
          .update(payload as any)
          .eq('id', currentId);
        if (error) throw error;

        // Sinkronkan status estimasi bila referensi diganti: entry baru menjadi
        // PROCESSED, entry lama dikembalikan ke OPEN (pola sama seperti hapus WO).
        if (entryChanged) {
          if (newEntryId) {
            const { error: markErr } = await supabase
              .from('vehicle_entries')
              .update({ status: 'PROCESSED' } as any)
              .eq('id', newEntryId);
            if (markErr) console.warn('Gagal menandai estimasi baru sebagai PROCESSED:', markErr);
          }
          if (oldEntryId) {
            const { error: reopenErr } = await supabase
              .from('vehicle_entries')
              .update({ status: 'OPEN' } as any)
              .eq('id', oldEntryId);
            if (reopenErr) console.warn('Gagal mengembalikan status estimasi lama ke OPEN:', reopenErr);
          }
        }

        toast.success('WO diperbarui');
        if (user) {
          const wo = wos.find((x) => String(x.id) === String(currentId)) as any;
          const woNumber = String(wo?.wo_number || '').trim();
          const licensePlate = String(wo?.vehicle_entries?.vehicles?.license_plate || '').trim();
          void logActivity({
            user_id: user.id,
            username: user.username,
            role: user.role,
            action: 'WO_UPDATE',
            module: 'WORK_ORDER',
            entity_type: 'work_orders',
            entity_id: String(currentId),
            details: `Update WO ${woNumber}${licensePlate ? ` • ${licensePlate}` : ''}`.trim(),
            meta: { ...payload, wo_number: woNumber || null, license_plate: licensePlate || null },
          });
        }
      } else {
        if (formData.vehicle_entry_id) {
          const { data: veCheck, error: veCheckError } = await supabase
            .from('vehicle_entries')
            .select('status, entry_number')
            .eq('id', formData.vehicle_entry_id)
            .single();
          if (veCheckError || veCheck?.status !== 'OPEN') {
            toast.error('Kendaraan masuk yang dipilih sudah tidak berstatus OPEN. Tidak bisa membuat Work Order.');
            setLoading(false);
            return;
          }

          // Aturan: 1 estimasi (entry) = maksimal 1 WO. Estimasi yang WO-nya
          // sudah COMPLETED juga tidak boleh dibuatkan WO baru (perbaikan
          // estimasi dilakukan lewat Re-open WO).
          // Nopol boleh punya banyak WO asal entry/estimasinya berbeda.
          const { data: existingWo } = await supabase
            .from('work_orders')
            .select('id, wo_number, status')
            .eq('vehicle_entry_id', formData.vehicle_entry_id);
          const dup = ((existingWo || []) as any[]).find(
            (w) => String(w?.status || '').trim().toUpperCase() !== 'CANCELLED'
          );
          if (dup) {
            const dupStatus = String(dup?.status || '').toUpperCase();
            const isDone = normalizeWorkOrderStatus(dupStatus) === 'COMPLETED';
            toast.error(
              isDone
                ? `Estimasi ${(veCheck as any)?.entry_number || ''} sudah memiliki WO ${dup.wo_number} berstatus ${normalizeWorkOrderStatus(dupStatus)}. Estimasi yang sudah selesai tidak bisa dibuatkan WO baru — gunakan Re-open WO bila memang perlu dikerjakan ulang.`
                : `Estimasi ${(veCheck as any)?.entry_number || ''} sudah memiliki WO aktif (${dup.wo_number}, status ${dupStatus}). ` +
                  'Selesaikan atau hapus WO tersebut dulu — satu estimasi hanya boleh punya satu WO.'
            );
            setLoading(false);
            return;
          }
        }
        let insertError: any = null;
        let createdWoNumber: string | null = null;
        let createdWoId: string | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const woNumber = generateTransactionNumber('WO');
          const { data: createdRow, error } = await supabase
            .from('work_orders')
            .insert([{ ...payload, wo_number: woNumber, status: 'OPEN' } as any])
            .select('id, wo_number')
            .single();
          if (!error) {
            insertError = null;
            createdWoNumber = String(createdRow?.wo_number || woNumber);
            createdWoId = String(createdRow?.id || '');
            break;
          }

          insertError = error;
          const code = (error as any)?.code;
          const message = String((error as any)?.message || '');
          const isWoNumberProblem =
            (code === '23505' && message.toLowerCase().includes('wo_number')) ||
            (code === '23502' && message.toLowerCase().includes('wo_number')) ||
            message.toLowerCase().includes('wo_number');

          if (!isWoNumberProblem) {
            break;
          }
        }
        if (insertError) throw insertError;
        
        if (formData.vehicle_entry_id) {
           const { error: markErr } = await supabase
             .from('vehicle_entries')
             .update({ status: 'PROCESSED' } as any)
             .eq('id', formData.vehicle_entry_id);
           if (markErr) {
             console.warn('Gagal menandai entry kendaraan sebagai PROCESSED:', markErr);
           }
        }

        toast.success('WO berhasil dibuat');
        if (user) {
          const licensePlate = String(selectedEntryDetails?.vehicles?.license_plate || '').trim();
          void logActivity({
            user_id: user.id,
            username: user.username,
            role: user.role,
            action: 'WO_CREATE',
            module: 'WORK_ORDER',
            entity_type: 'work_orders',
            entity_id: String(createdWoId || ''),
            details: `Create WO ${String(createdWoNumber || '').trim()}${licensePlate ? ` • ${licensePlate}` : ''}`.trim(),
            meta: { ...payload, wo_id: createdWoId, wo_number: createdWoNumber, license_plate: licensePlate || null },
          });
        }
      }
      
      setIsDialogOpen(false);
      resetForm();
      fetchWOs();
      fetchMasterData();
    } catch (error: any) {
      const errMsg = String(error?.message || '');
      if (error?.code === '23505' && errMsg.includes('work_orders_one_active_wo_per_entry')) {
        toast.error('Gagal menyimpan WO: estimasi (entry) ini sudah memiliki WO aktif. Satu estimasi hanya boleh punya satu WO aktif.');
      } else {
        toast.error('Gagal menyimpan WO: ' + error.message);
      }
    } finally {
      setLoading(false);
    }
  };

  const filteredWOs = wos.filter(w => 
    (w.wo_number.toLowerCase().includes(search.toLowerCase()) ||
      w.vehicle_entries?.vehicles?.license_plate.toLowerCase().includes(search.toLowerCase())) &&
    (statusFilter === 'ALL' || w.status === statusFilter) &&
    (!dateFilter.startDate || String(w.work_date || '').slice(0, 10) >= dateFilter.startDate) &&
    (!dateFilter.endDate || String(w.work_date || '').slice(0, 10) <= dateFilter.endDate)
  );

  const openDetailWO = async (wo: WOWithDetails) => {
    setDetailWo(wo);
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailJobs([]);
    setDetailParts([]);
    setDetailIssues([]);
    setDetailBillings([]);
    setDetailInvoice(null);
    setDetailRemaining([]);

    const entryId = wo.vehicle_entry_id;

    // Sisa pekerjaan/kelengkapan sebelum WO bisa di-close (dijalankan paralel).
    const remainingPromise: Promise<string[]> =
      normalizeWorkOrderStatus(wo.status) !== 'COMPLETED'
        ? Promise.all([checkEntryPhotos(wo), checkPoReceiptsFull(wo), checkSparepartsIssued(wo)])
            .then(([photoMsg, poMsg, issueRes]) => {
              const remaining: string[] = [];
              if (photoMsg) remaining.push(photoMsg);
              if (poMsg) remaining.push(poMsg);
              if (!issueRes.valid && issueRes.unissued.length > 0) remaining.push(issueRes.message);
              return remaining;
            })
            .catch((e) => {
              console.warn('Gagal memuat sisa pekerjaan WO:', e);
              return [];
            })
        : Promise.resolve([]);

    try {
      const [jobsRes, partsRes, billingsRes, invoiceRes, issuesRes] = await Promise.all([
        entryId
          ? supabase
              .from('vehicle_entry_jobs')
              .select('*, job_types(job_name, job_group)')
              .eq('vehicle_entry_id', entryId)
          : Promise.resolve({ data: [], error: null } as any),
        entryId
          ? supabase
              .from('vehicle_entry_spareparts')
              .select('*')
              .eq('vehicle_entry_id', entryId)
          : Promise.resolve({ data: [], error: null } as any),
        supabase.from('work_order_billings').select('*').eq('work_order_id', wo.id),
        supabase.from('sales_invoices').select('*').eq('work_order_id', wo.id).maybeSingle(),
        supabase
          .from('goods_issues')
          .select('id, issue_number, issue_date')
          .eq('work_order_id', wo.id)
          .order('issue_date', { ascending: false }),
      ]);

      if (jobsRes.error) throw jobsRes.error;
      if (partsRes.error) throw partsRes.error;
      if (billingsRes.error) throw billingsRes.error;
      if (invoiceRes.error) throw invoiceRes.error;
      if (issuesRes.error) throw issuesRes.error;

      let issues = (issuesRes.data || []) as any[];
      const issueIds = issues.map((i) => i.id).filter(Boolean);
      if (issueIds.length > 0) {
        const { data: items, error: itemsError } = await supabase
          .from('goods_issue_items')
          .select('issue_id, quantity, value_only, goods(name)')
          .in('issue_id', issueIds);
        if (itemsError) throw itemsError;

        const byIssue = new Map<string, any[]>();
        (items || []).forEach((it: any) => {
          const key = String(it.issue_id || '');
          if (!key) return;
          const arr = byIssue.get(key) || [];
          arr.push(it);
          byIssue.set(key, arr);
        });
        issues = issues.map((issue) => ({ ...issue, items: byIssue.get(String(issue.id)) || [] }));
      }

      setDetailJobs(jobsRes.data || []);
      setDetailParts(partsRes.data || []);
      setDetailBillings(billingsRes.data || []);
      setDetailInvoice(invoiceRes.data || null);
      setDetailIssues(issues);
      setDetailRemaining(await remainingPromise);
    } catch (e: any) {
      toast.error('Gagal memuat detail WO: ' + String(e?.message || e));
    } finally {
      setDetailLoading(false);
    }
  };

  const handleExportExcel = () => {
    if (filteredWOs.length === 0) {
      toast.warning('Tidak ada data Work Order untuk diekspor.');
      return;
    }

    try {
      setExporting(true);

      const rows = filteredWOs.map((w) => {
        const rev = Number((w.vehicle_entries as any)?.estimation_revision || 0) || 0;
        const issuance =
          w.status === 'COMPLETED'
            ? 'Selesai'
            : w.issuancePending
              ? `Belum lengkap: ${(w.issuanceMissing || []).join('; ')}`
              : 'Lengkap';

        return {
          'No. WO': w.wo_number,
          'Tanggal': w.work_date ? formatDate(w.work_date) : '-',
          'No. Polisi': w.vehicle_entries?.vehicles?.license_plate || '-',
          'Merek/Tipe': w.vehicle_entries?.vehicles?.brand_type || '-',
          'No. Nota Dinas': w.vehicle_entries?.nota_dinas_number || '-',
          'Mekanik': w.mechanics?.name || '-',
          'Spesialisasi': w.mechanics?.specialization || '-',
          'Status': getWorkOrderStatusLabel(w.status),
          'Revisi Estimasi': rev > 0 ? `ke-${rev}` : '-',
          'Barang Keluar': issuance,
        };
      });

      const worksheet = XLSX.utils.json_to_sheet(rows);
      worksheet['!cols'] = [
        { wch: 22 },
        { wch: 14 },
        { wch: 14 },
        { wch: 24 },
        { wch: 18 },
        { wch: 22 },
        { wch: 14 },
        { wch: 14 },
        { wch: 14 },
        { wch: 47 },
      ];

      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Work Order');
      XLSX.writeFile(workbook, `Data_Work_Order_${dateFilter.startDate}_sd_${dateFilter.endDate}.xlsx`);
      toast.success('Data Work Order berhasil diekspor.');
    } catch (e: any) {
      toast.error('Gagal mengekspor data: ' + String(e?.message || e));
    } finally {
      setExporting(false);
    }
  };

  // Picker "Cari Kendaraan Masuk": selain status OPEN di DB, entry juga harus
  // benar-benar belum punya WO. Status PROCESSED di modul Estimasi adalah
  // turunan dari keberadaan WO (bukan status Work Order).
  const selectableEntries = entries.filter((e) => {
    const linkedWos: any[] = Array.isArray((e as any).work_orders) ? ((e as any).work_orders as any[]) : [];
    const hasWo = linkedWos.some((w) => String(w?.status || '').trim().toUpperCase() !== 'CANCELLED');
    // Estimasi yang sedang dipakai WO ini tetap ditampilkan saat edit agar
    // pengguna bisa melihat dan mempertahankan pilihan saat ini.
    const isCurrentSelection = String(e.id) === String(formData.vehicle_entry_id);
    if (hasWo && !isCurrentSelection) return false;
    const q = vehicleSearchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      (e.vehicles?.license_plate || '').toLowerCase().includes(q) ||
      (e.vehicles?.brand_type || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Work Order (WO)</h2>
          <p className="mt-1 text-sm text-slate-500">Atur penugasan mekanik dan progres WO dengan tampilan yang lebih nyaman di mobile.</p>
        </div>
        <Dialog open={isDialogOpen} onOpenChange={(open) => { setIsDialogOpen(open); if(!open) resetForm(); }}>
          <DialogTrigger asChild>
            <Button><Plus className="mr-2 h-4 w-4" /> Buat WO Baru</Button>
          </DialogTrigger>
          <DialogContent className="max-w-[calc(100vw-1rem)] p-3 sm:max-w-[600px] sm:p-6 lg:max-w-[900px] xl:max-w-[1100px]">
            <DialogHeader>
              <DialogTitle>{isEditing ? 'Edit Work Order' : 'Buat Work Order Baru'}</DialogTitle>
              <DialogDescription>Tugaskan mekanik untuk perbaikan kendaraan.</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSubmit}>
              <div className="grid gap-4 py-4">
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                   <div className="space-y-2">
                    <Label>Tanggal WO</Label>
                    <Input type="date" value={formData.work_date} onChange={(e) => setFormData({...formData, work_date: e.target.value})} required />
                  </div>
                  <div className="space-y-2">
                    <Label>Pilih Mekanik</Label>
                    <Select value={formData.mechanic_id} onValueChange={(v) => handleSelectChange('mechanic_id', v)}>
                      <SelectTrigger><SelectValue placeholder="Pilih Mekanik" /></SelectTrigger>
                      <SelectContent>
                        {mechanics.map(m => (
                          <SelectItem key={m.id} value={m.id}>{m.name} ({m.specialization})</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Referensi Nota Dinas (Entry Kendaraan)</Label>
                  <Dialog open={isVehicleSearchOpen} onOpenChange={setIsVehicleSearchOpen}>
                    <DialogTrigger asChild>
                      <Button variant="outline" className="w-full justify-start text-left font-normal">
                        {selectedEntryDetails ? 
                          `${selectedEntryDetails.vehicles?.license_plate} (${selectedEntryDetails.vehicles?.brand_type})` : 
                          "Pilih Kendaraan Masuk..."}
                      </Button>
                    </DialogTrigger>
                    <DialogContent className="max-w-[calc(100vw-1rem)] p-3 sm:max-w-[600px] sm:p-6">
                      <DialogHeader>
                        <DialogTitle>Cari Kendaraan Masuk</DialogTitle>
                        <DialogDescription>Cari berdasarkan plat nomor atau tipe kendaraan.</DialogDescription>
                      </DialogHeader>
                      <div className="py-4">
                        <Input 
                          placeholder="Ketik untuk mencari..." 
                          value={vehicleSearchQuery}
                          onChange={(e) => setVehicleSearchQuery(e.target.value)}
                          className="mb-4"
                        />
                        <div className="max-h-[300px] overflow-y-auto space-y-2">
                          {selectableEntries
                            .map(e => {
                              const isCurrentSelection = String(e.id) === String(formData.vehicle_entry_id);
                              return (
                              <div 
                                key={e.id}
                                onClick={() => {
                                  if (e.status !== 'OPEN' && !isCurrentSelection) {
                                    toast.error('Kendaraan masuk tidak berstatus OPEN. Tidak bisa dipilih.');
                                    return;
                                  }
                                  handleSelectChange('vehicle_entry_id', e.id);
                                  setIsVehicleSearchOpen(false);
                                  setVehicleSearchQuery('');
                                }}
                                className={`p-3 border rounded-md hover:bg-accent cursor-pointer ${isCurrentSelection ? 'border-primary bg-accent' : ''}`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <p className="font-semibold">{e.vehicles?.license_plate} ({e.vehicles?.brand_type})</p>
                                  {isCurrentSelection && <Badge variant="secondary" className="text-[10px]">Estimasi WO ini</Badge>}
                                </div>
                                <p className="text-sm text-muted-foreground">Tgl Masuk: {new Date(e.entry_date).toLocaleDateString('id-ID')}</p>
                              </div>
                              );
                            })
                          }
                          {entries.length === 0 && <p className="text-center text-sm text-muted-foreground">Tidak ada kendaraan masuk status OPEN.</p>}
                          {entries.length > 0 && selectableEntries.length === 0 && (
                            <p className="text-center text-sm text-muted-foreground">
                              {vehicleSearchQuery.trim()
                                ? 'Tidak ada kendaraan yang cocok dengan pencarian.'
                                : 'Semua kendaraan masuk sudah memiliki WO (berjalan atau sudah selesai).'}
                            </p>
                          )}
                        </div>
                      </div>
                    </DialogContent>
                  </Dialog>
                  <p className="text-xs text-muted-foreground">Hanya menampilkan estimasi (Nota Dinas) yang statusnya OPEN dan belum memiliki WO.</p>
                </div>

                {selectedEntryDetails && (
                  <div className="space-y-3 border rounded-md p-3 bg-slate-50">
                    <div className="flex justify-between">
                      <Label className="text-sm font-semibold">Detail Kendaraan & Keluhan</Label>
                      <Badge variant="outline">{selectedEntryDetails.nota_dinas_number}</Badge>
                    </div>
                    
                    <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
                      <div>
                        <span className="text-xs text-muted-foreground block">Nopol</span>
                        <span className="font-medium">{selectedEntryDetails.vehicles?.license_plate}</span>
                      </div>
                      <div>
                        <span className="text-xs text-muted-foreground block">Tipe</span>
                        <span className="font-medium">{selectedEntryDetails.vehicles?.brand_type}</span>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground block">Daftar Pekerjaan (Entry)</span>
                      {selectedEntryDetails.vehicle_entry_jobs && selectedEntryDetails.vehicle_entry_jobs.length > 0 ? (
                        <div className="space-y-1 pl-1">
                          {selectedEntryDetails.vehicle_entry_jobs.map((job: any, idx: number) => (
                            <div key={idx} className="flex items-center gap-2 text-xs">
                              <Badge variant="secondary" className="text-[10px] px-1 h-4">
                                {job.job_types?.job_group === 'PERBAIKAN' ? 'PRB' : 'SRV'}
                              </Badge>
                              <span>{job.job_types?.job_name}</span>
                              {job.notes && <span className="text-muted-foreground italic">- {job.notes}</span>}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <span className="text-xs italic text-muted-foreground">Tidak ada detail pekerjaan</span>
                      )}
                    </div>

                    {selectedEntryDetails.notes && (
                      <div className="text-xs bg-yellow-50 p-2 rounded text-yellow-800 border border-yellow-100">
                        <span className="font-semibold">Catatan Entry:</span> {selectedEntryDetails.notes}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button type="submit" disabled={loading}>{loading ? 'Menyimpan...' : 'Simpan WO'}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <CardTitle>Daftar Work Order</CardTitle>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <div className="flex flex-col gap-2 rounded-md border bg-white px-3 py-2 sm:flex-row sm:items-center sm:px-2 sm:py-1">
                <span className="text-sm text-gray-500">Periode:</span>
                <Input 
                  type="date" 
                  className="h-9 w-full border-0 p-0 text-xs focus-visible:ring-0 sm:w-auto"
                  value={dateFilter.startDate} 
                  onChange={(e) => setDateFilter(prev => ({ ...prev, startDate: e.target.value }))}
                />
                <span className="text-sm text-gray-500">-</span>
                <Input 
                  type="date" 
                  className="h-9 w-full border-0 p-0 text-xs focus-visible:ring-0 sm:w-auto"
                  value={dateFilter.endDate} 
                  onChange={(e) => setDateFilter(prev => ({ ...prev, endDate: e.target.value }))}
                />
              </div>
              <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as typeof statusFilter)}>
                <SelectTrigger className="h-9 w-full sm:w-[160px]">
                  <SelectValue placeholder="Semua Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">Semua Status</SelectItem>
                  <SelectItem value="OPEN">Open</SelectItem>
                  <SelectItem value="IN_PROGRESS">Proses</SelectItem>
                  <SelectItem value="COMPLETED">Selesai</SelectItem>
                </SelectContent>
              </Select>
              <div className="relative w-full sm:w-64 sm:min-w-[16rem]">
                <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input placeholder="Cari No. WO / Nopol..." className="pl-8" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
              <Button
                variant="outline"
                onClick={handleExportExcel}
                disabled={exporting || loading || filteredWOs.length === 0}
              >
                {exporting ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <FileDown className="mr-1 h-4 w-4" />}
                Ekspor Excel
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border">
            <Table className="[&_td]:px-2.5 [&_td]:py-1 [&_td]:text-[12px] [&_th]:h-8 [&_th]:px-2.5 [&_th]:text-[10px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[160px]">No. WO</TableHead>
                  <TableHead className="w-[110px]">Tanggal</TableHead>
                  <TableHead className="min-w-[220px]">Kendaraan</TableHead>
                  <TableHead className="w-[150px]">Mekanik</TableHead>
                  <TableHead className="w-[170px]">Status</TableHead>
                  <TableHead className="w-[240px] text-right">Aksi</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredWOs.length === 0 ? (
                  <TableRow><TableCell colSpan={6} className="text-center py-8">Tidak ada data WO.</TableCell></TableRow>
                ) : (
                  filteredWOs.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell className="whitespace-nowrap font-medium">{item.wo_number}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatDate(item.work_date)}</TableCell>
                      <TableCell>
                        <div className="leading-tight">
                          <div className="font-medium">{item.vehicle_entries?.vehicles?.license_plate}</div>
                          <div className="flex items-center gap-1 text-[12px] text-muted-foreground">
                            <span>{item.vehicle_entries?.nota_dinas_number || '-'}</span>
                            {(() => {
                              const ve: any = item.vehicle_entries as any;
                              const rev = Number(ve?.estimation_revision || 0) || 0;
                              if (rev <= 0) return null;
                              const at = ve?.last_estimation_changed_at || null;
                              const summary = String(ve?.last_estimation_change_summary || '').trim();
                              const title = [at ? `Tanggal: ${formatDate(at)}` : '', summary ? `Detail: ${summary}` : '']
                                .filter(Boolean)
                                .join('\n');
                              return (
                                <span className="font-medium text-purple-700" title={title || undefined}>
                                  • Est. rev {rev}
                                </span>
                              );
                            })()}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>{item.mechanics?.name || '-'}</TableCell>
                      <TableCell>
                        <div className="flex flex-col items-start gap-1">
                          <Badge
                            variant={item.status === 'OPEN' ? 'secondary' : item.status === 'IN_PROGRESS' ? 'default' : 'outline'}
                            className={`text-[11px] ${item.status === 'COMPLETED' ? 'bg-green-100 text-green-800 border-transparent' : ''}`}
                          >
                            {getWorkOrderStatusLabel(item.status)}
                          </Badge>
                          {item.issuancePending && item.status !== 'COMPLETED' && (
                            <Badge
                              variant="outline"
                              className="gap-1 border-red-200 bg-red-50 text-[11px] font-medium text-red-700"
                              title={`Belum dilakukan sebelum close WO:\n- ${(item.issuanceMissing || []).join('\n- ')}`}
                            >
                              <AlertTriangle className="h-3 w-3" />
                              Barang keluar belum
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-0.5">
                          {item.status === 'OPEN' && (
                            <Button size="icon" className="h-8 w-8" title="Mulai WO" onClick={() => handleStatusChange(item.id, 'IN_PROGRESS')}>
                              <Play className="h-4 w-4" />
                            </Button>
                          )}
                          {item.status === 'IN_PROGRESS' && (
                            <Button
                              size="icon"
                              className={`h-8 w-8 bg-green-600 hover:bg-green-700 ${item.issuancePending ? 'ring-2 ring-red-500 ring-offset-1' : ''}`}
                              title={
                                item.issuancePending
                                  ? `Selesaikan WO — masih ada kendala:\n- Barang keluar belum lengkap:\n  ${(item.issuanceMissing || []).join('\n  ')}\nSyarat lain: foto min 4, penerimaan PO full.`
                                  : 'Selesaikan WO (syarat: foto min 4, penerimaan PO full, pengeluaran barang selesai)'
                              }
                              onClick={() => handleCompleteWO(item)}
                            >
                              <CheckCircle className="h-4 w-4" />
                            </Button>
                          )}
                          {item.status === 'IN_PROGRESS' && (
                            <Button
                              size="icon"
                              variant="outline"
                              className="h-8 w-8 bg-amber-50 hover:bg-amber-100 text-amber-700 border-amber-200"
                              title="Cetak Surat Jalan Sementara (kendaraan keluar sebelum WO selesai)"
                              onClick={() => window.open(`/print/surat-jalan-sementara/${item.id}`, '_blank')}
                            >
                              <Truck className="h-4 w-4" />
                            </Button>
                          )}
                          {item.status === 'COMPLETED' && (
                            <Button size="icon" variant="outline" className="h-8 w-8 bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200" title="Cetak Surat Jalan" onClick={() => window.open(`/print/surat-jalan/${item.id}`, '_blank')}>
                              <Printer className="h-4 w-4" />
                            </Button>
                          )}
                          {item.status === 'COMPLETED' && (
                            <Button size="icon" variant="secondary" className="h-8 w-8" title="Re-open WO" onClick={() => handleReopenWO(item)}>
                              <RefreshCw className="h-4 w-4" />
                            </Button>
                          )}
                          <Button variant="outline" size="icon" className="h-8 w-8" title="Cetak SPK" onClick={() => handlePrintSPK(item)} disabled={item.status !== 'IN_PROGRESS' || printingSPKId === item.id}>
                            <FileText className="h-4 w-4" />
                          </Button>
                          <Button variant="outline" size="icon" className="h-8 w-8" title="Cetak SPK (Dot Matrix)" onClick={() => handlePrintSPKDotMatrix(item)} disabled={item.status !== 'IN_PROGRESS'}>
                            <Printer className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-8 w-8"
                            title="Detail proses (estimasi s/d selesai)"
                            onClick={() => openDetailWO(item)}
                          >
                            <Eye className="h-4 w-4" />
                          </Button>
                          {item.status === 'IN_PROGRESS' && (
                            <Button
                              variant="outline"
                              size="icon"
                              className="h-8 w-8"
                              title="Edit WO"
                              onClick={() => handleEdit(item)}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                          )}
                          {item.status !== 'COMPLETED' && (
                            <Button
                              variant="destructive"
                              size="icon"
                              className="h-8 w-8"
                              title="Hapus WO"
                              onClick={() => handleDelete(item.id, item.vehicle_entry_id)}
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-w-[calc(100vw-1rem)] sm:max-w-[900px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Detail Proses WO {detailWo?.wo_number || ''}</DialogTitle>
            <DialogDescription>
              {detailWo
                ? `${detailWo.vehicle_entries?.vehicles?.license_plate || '-'} • ${detailWo.vehicle_entries?.vehicles?.brand_type || '-'} • ${detailWo.vehicle_entries?.entry_number || '-'}`
                : ''}
            </DialogDescription>
          </DialogHeader>

          {detailLoading ? (
            <div className="flex items-center justify-center py-10 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Memuat detail...
            </div>
          ) : detailWo ? (() => {
            const ve: any = detailWo.vehicle_entries || {};

            const entryTotal =
              (detailJobs || []).reduce(
                (sum, j) => sum + (Number(j.estimated_price || 0) || Number(j.job_types?.selling_price || 0)),
                0
              ) + (detailParts || []).reduce((sum, p) => sum + Number(p.total_price || 0), 0);

            const billingTotal = (detailBillings || [])
              .filter((b: any) => b?.is_info_only !== true)
              .reduce((sum, b: any) => sum + Number(b.total_price || 0), 0);

            const invoiceStatus = detailInvoice
              ? ({ PAID: 'Lunas', PARTIAL: 'Bayar Sebagian', UNPAID: 'Belum Lunas' } as any)[
                  String(detailInvoice.status || '').toUpperCase()
                ] || detailInvoice.status || '-'
              : '-';

            const infoItems: { label: string; value: string }[] = [
              { label: 'No. Entry', value: ve.entry_number || '-' },
              { label: 'Tgl Masuk', value: ve.entry_date ? formatDate(ve.entry_date) : '-' },
              { label: 'Est. Selesai', value: ve.estimated_finish_date ? formatDate(ve.estimated_finish_date) : '-' },
              { label: 'Group', value: ve.service_group?.replace('_', ' ') || ve.vehicle_type || '-' },
              { label: 'Nota Dinas', value: ve.nota_dinas_number || '-' },
              { label: 'Total Estimasi', value: formatCurrency(entryTotal) },
              {
                label: 'Revisi Estimasi',
                value:
                  Number(ve.estimation_revision || 0) > 0
                    ? `ke-${Number(ve.estimation_revision)}${ve.last_estimation_changed_at ? ` • ${formatDate(ve.last_estimation_changed_at)}` : ''}`
                    : '-',
              },
              { label: 'No. WO', value: detailWo.wo_number || '-' },
              { label: 'Tgl WO', value: detailWo.work_date ? formatDate(detailWo.work_date) : '-' },
              { label: 'Mekanik', value: detailWo.mechanics?.name || '-' },
              { label: 'Status', value: getWorkOrderStatusLabel(detailWo.status) },
              { label: 'Selesai Pada', value: (detailWo as any).completed_at ? formatDate((detailWo as any).completed_at) : '-' },
              { label: 'Total Billing', value: formatCurrency(billingTotal) },
              { label: 'No. Faktur', value: detailInvoice?.invoice_number || '-' },
              { label: 'Status Faktur', value: invoiceStatus },
              { label: 'Total Faktur', value: detailInvoice ? formatCurrency(Number(detailInvoice.total_amount || 0)) : '-' },
            ];

            return (
              <div className="space-y-3 text-[12px]">
                <div className="grid grid-cols-2 gap-1.5 md:grid-cols-4">
                  {infoItems.map((it) => (
                    <div key={it.label} className="rounded border bg-slate-50/60 px-2 py-1">
                      <div className="truncate text-[9px] uppercase tracking-wide text-muted-foreground">{it.label}</div>
                      <div className="truncate text-[11px] font-semibold leading-tight text-slate-800" title={it.value}>
                        {it.value}
                      </div>
                    </div>
                  ))}
                </div>

                {normalizeWorkOrderStatus(detailWo.status) !== 'COMPLETED' && (
                  <section className="rounded-md border border-amber-200 bg-amber-50/70 p-2">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                      <h4 className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-amber-900">
                        <AlertTriangle className="h-3.5 w-3.5" /> Sisa Pekerjaan / Kelengkapan
                      </h4>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 gap-1 border-amber-300 bg-white px-2 text-[10px] text-amber-800 hover:bg-amber-100"
                        onClick={() => window.open(`/print/surat-jalan-sementara/${detailWo.id}`, '_blank')}
                      >
                        <Truck className="h-3.5 w-3.5" /> Surat Jalan Sementara
                      </Button>
                    </div>
                    {detailRemaining.length === 0 ? (
                      <p className="text-[11px] text-emerald-700">Semua syarat close WO sudah terpenuhi.</p>
                    ) : (
                      <ol className="list-decimal space-y-0.5 pl-4 text-[11px] text-amber-900">
                        {detailRemaining.map((msg, idx) => (
                          <li key={idx}>{msg}</li>
                        ))}
                      </ol>
                    )}
                  </section>
                )}

                <section>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Daftar Pekerjaan</h4>
                  {detailJobs.length > 0 ? (
                    <div className="rounded-md border divide-y">
                      {detailJobs.map((job: any, idx: number) => (
                        <div key={job.id || idx} className="flex items-start justify-between gap-3 px-2 py-1">
                          <div className="min-w-0">
                            <div className="font-medium">
                              {job.job_types?.job_name || '-'}
                              {job.value_only ? <span className="ml-1 text-[10px] text-muted-foreground">(N/A)</span> : null}
                            </div>
                            <div className="text-[10px] leading-tight text-muted-foreground">
                              {job.job_types?.job_group?.replace('_', ' ') || '-'}
                              {job.notes ? ` • ${job.notes}` : ''}
                            </div>
                          </div>
                          <div className="whitespace-nowrap text-[11px] font-medium">
                            {formatCurrency(Number(job.estimated_price || 0) || Number(job.job_types?.selling_price || 0))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs italic text-muted-foreground">Tidak ada pekerjaan.</p>
                  )}
                </section>

                <section>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Sparepart Estimasi</h4>
                  {detailParts.length > 0 ? (
                    <div className="rounded-md border divide-y">
                      {detailParts.map((part: any, idx: number) => (
                        <div key={part.id || idx} className="flex items-start justify-between gap-3 px-2 py-1">
                          <div className="min-w-0">
                            <div className="font-medium">{part.item_name || '-'}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {Number(part.qty || 0)} x {formatCurrency(Number(part.estimated_price || 0))}
                              {part.value_only ? ' • N/A' : ''}
                            </div>
                          </div>
                          <div className="whitespace-nowrap text-[11px] font-medium">
                            {formatCurrency(Number(part.total_price || 0))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs italic text-muted-foreground">Tidak ada sparepart.</p>
                  )}
                </section>

                <section>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Barang Keluar</h4>
                  {detailIssues.length > 0 ? (
                    <div className="space-y-2">
                      {detailIssues.map((issue: any) => (
                        <div key={issue.id} className="rounded-md border">
                          <div className="flex items-center justify-between gap-2 border-b bg-slate-50/60 px-2 py-1">
                            <span className="font-semibold">{issue.issue_number || 'Barang Keluar'}</span>
                            <span className="text-[10px] text-muted-foreground">
                              {issue.issue_date ? formatDate(issue.issue_date) : '-'}
                            </span>
                          </div>
                          <div className="divide-y">
                            {(issue.items || []).length > 0 ? (
                              issue.items.map((it: any, idx: number) => (
                                <div key={idx} className="flex items-center justify-between gap-3 px-2 py-0.5">
                                  <span className="min-w-0">
                                    {it.goods?.name || '-'}
                                    {it.value_only ? <span className="ml-1 text-[10px] text-muted-foreground">(N/A)</span> : null}
                                  </span>
                                  <span className="whitespace-nowrap text-[11px] font-medium">{Number(it.quantity || 0)}</span>
                                </div>
                              ))
                            ) : (
                              <div className="px-2 py-1 text-[10px] italic text-muted-foreground">Tidak ada item.</div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs italic text-red-600">Belum ada barang keluar untuk WO ini.</p>
                  )}
                </section>

                <section>
                  <h4 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Billing & Faktur</h4>
                  {detailBillings.length > 0 ? (
                    <div className="rounded-md border divide-y">
                      {detailBillings.map((b: any, idx: number) => (
                        <div key={b.id || idx} className="flex items-start justify-between gap-3 px-2 py-1">
                          <div className="min-w-0">
                            <div className="font-medium">{b.item_name || '-'}</div>
                            <div className="text-[10px] text-muted-foreground">
                              {String(b.item_type || '').toUpperCase() === 'JOB' ? 'Jasa' : 'Part'} • {Number(b.qty || 0)} x{' '}
                              {formatCurrency(Number(b.unit_price || 0))}
                              {b.is_info_only ? ' • Info' : ''}
                            </div>
                          </div>
                          <div className="whitespace-nowrap text-[11px] font-medium">
                            {formatCurrency(Number(b.total_price || 0))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs italic text-muted-foreground">Belum ada billing.</p>
                  )}

                  {detailInvoice && (
                    <div className="mt-1.5 rounded border bg-blue-50/50 px-2 py-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-[9px] uppercase tracking-wide text-muted-foreground">Faktur Penjualan</div>
                          <div className="text-[11px] font-semibold">{detailInvoice.invoice_number}</div>
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-muted-foreground">{invoiceStatus}</div>
                          <div className="text-[11px] font-bold">{formatCurrency(Number(detailInvoice.total_amount || 0))}</div>
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              </div>
            );
          })() : null}
        </DialogContent>
      </Dialog>

      <div className="printable-area" style={{ position: 'absolute', left: '-100000px', top: 0 }} aria-hidden="true">
        {printData && (
          <div ref={printComponentRef}>
            <PrintSPK data={printData} printCount={spkPrintCount} />
          </div>
        )}
      </div>
    </div>
  );
}
