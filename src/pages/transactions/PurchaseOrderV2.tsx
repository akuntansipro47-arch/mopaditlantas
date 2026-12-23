import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { Database } from '@/types/supabase';
import { 
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow 
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Plus, Search, Eye, Trash2, ShoppingCart, Pencil, Save, Printer, FileText, Check } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { toast } from 'sonner';
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList
} from "@/components/ui/command";
import { cn } from "@/lib/utils";

import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { formatCurrency, formatDate, generateTransactionNumber, getStartOfMonthInputValue, matchesFreeSearch, toDateInputValue } from '@/lib/utils';
import { useRealtimeRefetch } from '@/hooks/useRealtimeRefetch';
import { useAuth } from '@/context/AuthContext';
import { logActivity } from '@/lib/activityLog';
import { hasWoBeenPrinted } from '@/lib/woPrint';
import { hasMenuAccess } from '@/lib/permissions';

type PO = Database['public']['Tables']['purchase_orders']['Row'];
type POItem = Database['public']['Tables']['purchase_order_items']['Row'];
type Supplier = Database['public']['Tables']['suppliers']['Row'];
type Goods = Database['public']['Tables']['goods']['Row'];
type WO = Database['public']['Tables']['work_orders']['Row'];

type POWithDetails = PO & {
  suppliers: Supplier | null;
  work_orders: WO | null; // Optional link
};

const normalizeText = (v: string) =>
  String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

export default function PurchaseOrderV2() {
  const { user } = useAuth();
  const canEditPurchaseOrder = hasMenuAccess(user, 'trans_po_edit');
  const canDeletePurchaseOrder = hasMenuAccess(user, 'trans_po_delete');
  const [pos, setPos] = useState<POWithDetails[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isReadOnly, setIsReadOnly] = useState(false);
  const [returnedGoodsIds, setReturnedGoodsIds] = useState<string[]>([]);
  const [originalEditItems, setOriginalEditItems] = useState<any[]>([]);
  const [editableReturnIndexes, setEditableReturnIndexes] = useState<number[]>([]);
  
  // Master Data
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [goodsList, setGoodsList] = useState<Goods[]>([]);
  const [jobTypes, setJobTypes] = useState<any[]>([]);
  const [workOrders, setWorkOrders] = useState<any[]>([]); // To link PO to WO if needed
  const [woPrintMap, setWoPrintMap] = useState<Record<string, boolean>>({});

  const [poType, setPoType] = useState<'WO' | 'STOCK'>('WO');

  // Form State
  const [formData, setFormData] = useState({
    supplier_id: '',
    work_order_id: 'NONE', // Optional
    po_date: new Date().toISOString().split('T')[0],
    notes: '',
  });

  const isWoMode = poType === 'WO' && String(formData.work_order_id || '') !== 'NONE';
  const prBlockEditing = false;

  // Items State (Dynamic Form)
  const [poItems, setPoItems] = useState<{
    line_type?: 'PART' | 'JASA';
    goods_id: string;
    job_type_id?: string;
    service_name?: string;
    brand: string;
    quantity: number;
    unit_price: number | '';
    estimated_name?: string;
    locked_unit_price?: boolean;
    from_work_order?: boolean;
    part_source?: string;
    source_locked?: boolean;
  }[]>([{ line_type: 'PART', goods_id: '', job_type_id: '', service_name: '', brand: '', quantity: 1, unit_price: 0 }]);

  const [woDuplicateMap, setWoDuplicateMap] = useState<Record<string, any[]>>({});

  const [itemSearchOpen, setItemSearchOpen] = useState(false);
  const [itemSearchQuery, setItemSearchQuery] = useState('');
  const [activeItemIndex, setActiveItemIndex] = useState<number | null>(null);
  const [jobSearchOpen, setJobSearchOpen] = useState(false);
  const [jobSearchQuery, setJobSearchQuery] = useState('');
  const [activeJobItemIndex, setActiveJobItemIndex] = useState<number | null>(null);

  // Filter State
  const [dateFilter, setDateFilter] = useState({
    startDate: getStartOfMonthInputValue(), // First day of current month
    endDate: toDateInputValue() // Today
  });
  const [statusFilter, setStatusFilter] = useState('ALL');

  // --- Auto-refresh using interval ---
  useEffect(() => {
    // Fetch immediately on mount
    fetchPOs(); 

    // Then, fetch every 5 seconds
    const intervalId = setInterval(() => {
      // console.log('Polling for PO updates...');
      fetchPOs();
    }, 5000); // 5000 milliseconds = 5 seconds

    // Cleanup interval when component unmounts
    return () => {
      clearInterval(intervalId);
    };
  }, [dateFilter, statusFilter]); // Re-run if dateFilter/statusFilter changes

  useEffect(() => {
    if (isDialogOpen) fetchMasterData();
  }, [isDialogOpen]);

  useEffect(() => {
    if (!isDialogOpen) return;
    const onFocus = () => fetchMasterData();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [isDialogOpen]);

  useRealtimeRefetch({
    tables: ['suppliers', 'goods', 'work_orders', 'vehicle_entries', 'vehicles', 'vehicle_entry_spareparts', 'vehicle_entry_jobs', 'job_types'],
    enabled: isDialogOpen,
    onRefetch: fetchMasterData,
  });

  const [supplierSearchOpen, setSupplierSearchOpen] = useState(false);
  const [supplierSearchQuery, setSupplierSearchQuery] = useState('');
  
  const [woSearchOpen, setWoSearchOpen] = useState(false);
  const [woSearchQuery, setWoSearchQuery] = useState('');
  const valueOnlyWarnedRef = useRef(false);

  const makeItemKey = (it: any) => {
    const lt = String(it?.line_type || 'PART').toUpperCase();
    if (lt === 'JASA') {
      const jobId = String(it?.job_type_id || '').trim();
      if (jobId) return `JASA|JOB|${jobId}`;
      const name = normalizeText(String(it?.service_name || ''));
      if (name) return `JASA|NAME|${name}`;
      return '';
    }
    const gid = String(it?.goods_id || '').trim();
    if (gid) return `PART|${gid}`;
    return '';
  };

  const valueOnlyBlock = useMemo(() => {
    const isWO = poType === 'WO' && String(formData.work_order_id || '') !== 'NONE';
    if (!isWO) {
      return {
        isWO: false,
        partGoodsIds: new Set<string>(),
        partNameKeys: new Set<string>(),
        jobTypeIds: new Set<string>(),
        jobNameKeys: new Set<string>(),
      };
    }

    const woId = String(formData.work_order_id || '');
    const wo = workOrders.find((w: any) => String(w.id) === woId);
    const ve = wo?.vehicle_entries;
    const parts = Array.isArray(ve?.vehicle_entry_spareparts) ? ve.vehicle_entry_spareparts : [];
    const jobs = Array.isArray(ve?.vehicle_entry_jobs) ? ve.vehicle_entry_jobs : [];

    const partGoodsIds = new Set<string>();
    const partNameKeys = new Set<string>();
    parts.forEach((p: any) => {
      if (p?.value_only !== true) return;
      const gid = String(p?.goods_id || '').trim();
      if (gid) partGoodsIds.add(gid);
      const nameKey = normalizeText(String(p?.item_name || ''));
      if (nameKey) partNameKeys.add(nameKey);
      const g = gid ? goodsList.find((x: any) => String(x.id) === gid) : null;
      const gKey = normalizeText(String(g?.name || ''));
      if (gKey) partNameKeys.add(gKey);
    });

    const jobTypeIds = new Set<string>();
    const jobNameKeys = new Set<string>();
    jobs.forEach((j: any) => {
      if (j?.value_only !== true) return;
      const jid = String(j?.job_type_id || '').trim();
      if (jid) jobTypeIds.add(jid);
      const nameKey = normalizeText(String(j?.job_types?.job_name || j?.notes || ''));
      if (nameKey) jobNameKeys.add(nameKey);
    });

    return { isWO: true, partGoodsIds, partNameKeys, jobTypeIds, jobNameKeys };
  }, [formData.work_order_id, goodsList, poType, workOrders]);

  const isValueOnlyItem = (it: any) => {
    if (!valueOnlyBlock.isWO) return false;
    const lt = String(it?.line_type || 'PART').toUpperCase();
    if (lt === 'JASA') {
      const jid = String(it?.job_type_id || '').trim();
      if (!jid) return false;
      return valueOnlyBlock.jobTypeIds.has(jid);
    }
    const gid = String(it?.goods_id || '').trim();
    if (!gid) return false;
    return valueOnlyBlock.partGoodsIds.has(gid);
  };

  useEffect(() => {
    if (!isDialogOpen) return;
    if (poType !== 'WO') {
      setWoDuplicateMap({});
      return;
    }
    const woId = String(formData.work_order_id || '');
    if (!woId || woId === 'NONE') {
      setWoDuplicateMap({});
      return;
    }

    const keys = Array.from(new Set(poItems.map(makeItemKey).filter(Boolean)));
    if (keys.length === 0) {
      setWoDuplicateMap({});
      return;
    }

    const timer = window.setTimeout(async () => {
      try {
        const { data, error } = await supabase
          .from('purchase_order_items')
          .select(`
            id,
            po_id,
            line_type,
            goods_id,
            job_type_id,
            service_name,
            purchase_orders!inner(
              id,
              po_number,
              status,
              work_order_id,
              created_at,
              purchase_invoices (
                id,
                invoice_number,
                status,
                total_amount,
                paid_amount
              )
            )
          `)
          .eq('purchase_orders.work_order_id', woId)
          .order('purchase_orders(created_at)', { ascending: false })
          .limit(2000);

        if (error) throw error;

        const filtered = (data || []).filter((row: any) => {
          if (editingId && String(row.po_id) === String(editingId)) return false;
          const k = makeItemKey(row);
          return k && keys.includes(k);
        });

        const map: Record<string, any[]> = {};
        filtered.forEach((row: any) => {
          const k = makeItemKey(row);
          if (!k) return;
          if (!map[k]) map[k] = [];
          const po = row.purchase_orders || {};
          const invs = Array.isArray(po.purchase_invoices) ? po.purchase_invoices : [];
          const inv = invs.length > 0 ? invs[0] : null;
          map[k].push({
            po_id: row.po_id,
            po_number: po.po_number,
            po_status: po.status,
            invoice_number: inv?.invoice_number || '',
            invoice_status: inv?.status || '',
            paid_amount: inv?.paid_amount || 0,
            total_amount: inv?.total_amount || 0,
          });
        });

        setWoDuplicateMap(map);
      } catch (e: any) {
        setWoDuplicateMap({});
      }
    }, 300);

    return () => window.clearTimeout(timer);
  }, [editingId, formData.work_order_id, isDialogOpen, poItems, poType]);

  async function fetchMasterData() {
    const { data: s } = await supabase.from('suppliers').select('*').order('name', { ascending: true });
    setSuppliers(s || []);
    const { data: g } = await supabase.from('goods').select('*').order('name', { ascending: true });
    setGoodsList(g || []);
    const { data: j } = await supabase.from('job_types').select('*').or('is_active.is.null,is_active.eq.true').order('job_name', { ascending: true });
    setJobTypes((j as any[]) || []);
    {
      const supportsColumn = async (table: string, column: string) => {
        const { error } = await supabase.from(table as any).select(column as any).limit(1);
        return !error;
      };
      const [supportsJobEstimated, supportsJobValueOnly, supportsJobMappingPo, supportsPartGoodsId, supportsPartItemCode, supportsPartValueOnly, supportsPartSumber] = await Promise.all([
        supportsColumn('vehicle_entry_jobs', 'estimated_price'),
        supportsColumn('vehicle_entry_jobs', 'value_only'),
        supportsColumn('vehicle_entry_jobs', 'mapping_po'),
        supportsColumn('vehicle_entry_spareparts', 'goods_id'),
        supportsColumn('vehicle_entry_spareparts', 'item_code'),
        supportsColumn('vehicle_entry_spareparts', 'value_only'),
        supportsColumn('vehicle_entry_spareparts', 'sumber_part'),
      ]);

      if (!supportsPartValueOnly && !valueOnlyWarnedRef.current) {
        valueOnlyWarnedRef.current = true;
        toast.warning("Catatan: kolom 'value_only' untuk estimasi sparepart belum tersedia/terbaca. Item N/A mungkin belum bisa dikunci di PO.");
      }
      if (!supportsJobValueOnly && !valueOnlyWarnedRef.current) {
        valueOnlyWarnedRef.current = true;
        toast.warning("Catatan: kolom 'value_only' untuk estimasi jasa belum tersedia/terbaca. Item N/A mungkin belum bisa dikunci di PO.");
      }

      const jobCols = ['job_type_id', 'notes'];
      if (supportsJobEstimated) jobCols.push('estimated_price');
      if (supportsJobValueOnly) jobCols.push('value_only');
      if (supportsJobMappingPo) jobCols.push('mapping_po');
      jobCols.push('job_types (job_name, job_group, selling_price)');

      const partCols = ['item_name', 'qty', 'estimated_price'];
      if (supportsPartGoodsId) partCols.unshift('goods_id');
      if (supportsPartItemCode) partCols.unshift('item_code');
      if (supportsPartValueOnly) partCols.push('value_only');
      if (supportsPartSumber) partCols.push('sumber_part');

      const { data: w, error: wErr } = await supabase
        .from('work_orders')
        .select(
          `
          *,
          vehicle_entries (
            id,
            entry_number,
            vehicles (license_plate, brand_type),
            vehicle_entry_jobs (${jobCols.join(', ')}),
            vehicle_entry_spareparts (${partCols.join(', ')})
          )
        `
        )
        .in('status', ['OPEN', 'IN_PROGRESS', 'PROCESSED']);
      if (wErr) {
        toast.error('Gagal memuat Work Order: ' + wErr.message);
        setWorkOrders([]);
        setWoPrintMap({});
      } else {
        const workOrderList = w || [];
        setWorkOrders(workOrderList);

        const ids = workOrderList.map((wo: any) => String(wo.id)).filter(Boolean);
        if (ids.length > 0) {
          const entries = await Promise.all(
            ids.map(async (woId: string) => [woId, await hasWoBeenPrinted(woId)] as const)
          );
          setWoPrintMap(Object.fromEntries(entries));
        } else {
          setWoPrintMap({});
        }
      }
    }
  }

  async function fetchPOs() {
    setLoading(true);
    try {
      const startDate = String(dateFilter.startDate || '');
      const endDate = String(dateFilter.endDate || '');
      const startTs = startDate ? `${startDate}T00:00:00` : '';
      const endTs = endDate ? `${endDate}T23:59:59.999` : '';

      let query = supabase
        .from('purchase_orders')
        .select(`
          *,
          suppliers (*),
          purchase_returns (id, items:purchase_return_items(quantity_returned)),
          work_orders (
            wo_number,
            vehicle_entries (
              vehicles (
                license_plate,
                vehicle_type
              )
            )
          )
        `)
        .order('created_at', { ascending: false });

      if (startDate && endDate) {
        query = query.or(
          `and(po_date.gte.${startDate},po_date.lte.${endDate}),and(po_date.is.null,created_at.gte.${startTs},created_at.lte.${endTs})`
        );
      } else if (startDate) {
        query = query.or(`po_date.gte.${startDate},and(po_date.is.null,created_at.gte.${startTs})`);
      } else if (endDate) {
        query = query.or(`po_date.lte.${endDate},and(po_date.is.null,created_at.lte.${endTs})`);
      }

      if (statusFilter !== 'ALL') {
        query = query.eq('status', statusFilter);
      }

      const { data, error } = await query;

      if (error) throw error;

      setPos((data as any) || []);
    } catch (error: any) {
      toast.error('Gagal mengambil data PO: ' + error.message);
    } finally {
      setLoading(false);
    }
  }

  const handleAddItem = () => {
    if (poType === 'WO') {
      toast.error('Pengadaan berdasarkan WO: tambah item manual dinonaktifkan. Gunakan ambil item dari estimasi WO.');
      return;
    }
    setPoItems([...poItems, { line_type: 'PART', goods_id: '', job_type_id: '', service_name: '', brand: '', quantity: 1, unit_price: 0 }]);
  };

  const handleOpenSearch = (index: number) => {
    if (prBlockEditing) {
      toast.error('Tidak bisa input item: Purchase Request untuk WO ini belum dibuat / belum OPEN.');
      return;
    }
    const it = poItems[index];
    const lt = (it as any)?.line_type || 'PART';
    if (lt === 'JASA') {
      setActiveJobItemIndex(index);
      setJobSearchQuery('');
      setJobSearchOpen(true);
      return;
    }
    setActiveItemIndex(index);
    setItemSearchQuery('');
    setItemSearchOpen(true);
  };

  const handleRemoveItem = (index: number) => {
    if (prBlockEditing) return;
    setPoItems(poItems.filter((_, i) => i !== index));
  };

  const handleItemChange = (index: number, field: string, value: any) => {
    if (prBlockEditing) return;
    const newItems = [...poItems];
    (newItems[index] as any)[field] = value;
    setPoItems(newItems);
  };

  const calculateTotal = () => {
    return poItems.reduce((sum, item) => sum + (Number(item.quantity) || 0) * (Number(item.unit_price) || 0), 0);
  };

  const handlePoTypeChange = (type: 'WO' | 'STOCK') => {
    setPoType(type);
    if (type === 'STOCK') {
      setFormData(prev => ({ ...prev, work_order_id: 'NONE' }));
    }
  };

  const ensureWoHasBeenPrinted = async (woId: string | null | undefined) => {
    const id = String(woId || '').trim();
    if (!id) {
      toast.error('Silakan pilih Work Order terlebih dahulu.');
      return false;
    }

    const isPrinted = woPrintMap[id] ?? (await hasWoBeenPrinted(id));
    if (!isPrinted) {
      toast.error('PO berdasarkan WO hanya bisa dibuat setelah WO/ SPK dicetak. Cetak SPK Work Order terlebih dahulu.');
      return false;
    }

    if (id && !woPrintMap[id]) {
      setWoPrintMap(prev => ({ ...prev, [id]: true }));
    }

    return true;
  };

  const buildItemsFromWo = (wo: any) => {
    const ve = Array.isArray(wo?.vehicle_entries) ? wo.vehicle_entries[0] : wo.vehicle_entries;
    const jobs = Array.isArray(ve?.vehicle_entry_jobs) ? ve.vehicle_entry_jobs : [];
    const parts = Array.isArray(ve?.vehicle_entry_spareparts) ? ve.vehicle_entry_spareparts : [];

    const jobItems = jobs
      .filter((j: any) => {
        if (j?.value_only === true) return false;
        // Hanya jasa dengan Mapping PO = PO yang masuk daftar item PO.
        // Jasa dengan Mapping PO = None tidak dibuatkan PO.
        const mapping = String((j as any)?.mapping_po || 'PO').toUpperCase();
        return mapping !== 'NONE';
      })
      .map((j: any) => ({
        line_type: 'JASA' as const,
        goods_id: '',
        job_type_id: String(j.job_type_id || ''),
        service_name: String(j.job_types?.job_name || j.notes || '').trim() || '',
        brand: '',
        quantity: 1,
        unit_price: '',
        from_work_order: true,
        locked_unit_price: false,
      }))
      .filter((x: any) => Boolean(x.job_type_id) || Boolean(x.service_name));

    const partItems = parts
      .filter((p: any) => {
        if (p?.value_only === true) return false;
        // Hanya part yang sumbernya "PO" (harus dibeli) yang masuk daftar item PO.
        // Part Stok Gudang / Supply tidak perlu dibuat PO.
        const sumber = String((p as any)?.sumber_part || 'PO').toUpperCase();
        return sumber === 'PO';
      })
      .map((p: any) => {
        const codeNorm = String(p?.item_code || '')
          .toLowerCase()
          .replace(/\s+/g, '')
          .trim();
        const byCode = codeNorm
          ? goodsList.find((g: any) => String(g.item_code || '').toLowerCase().replace(/\s+/g, '').trim() === codeNorm)
          : null;
        const byNameExact = goodsList.find((g: any) => normalizeText(String(g.name || '')) === normalizeText(String(p.item_name || '')));
        const gid = String(p?.goods_id || '') || String(byCode?.id || '');
        const finalGid = gid || String(byNameExact?.id || '');
        return {
          line_type: 'PART' as const,
          goods_id: finalGid || '',
          job_type_id: '',
          service_name: '',
          brand: '',
          quantity: Number(p.qty || 1) || 1,
          unit_price: '',
          estimated_name: p.item_name ? String(p.item_name) : '',
          from_work_order: true,
          locked_unit_price: false,
          part_source: 'PO',
          source_locked: false,
        };
      })
      .filter((x: any) => Boolean(x.goods_id) || Boolean(x.estimated_name));

    return [...jobItems, ...partItems];
  };

  const resetForm = () => {
    setFormData({ 
      supplier_id: '', 
      work_order_id: 'NONE',
      po_date: new Date().toISOString().split('T')[0],
      notes: '',
    });
    setPoItems([{ line_type: 'PART', goods_id: '', job_type_id: '', service_name: '', brand: '', quantity: 1, unit_price: 0 }]);
    setPoType('WO');
    setEditingId(null);
    setIsReadOnly(false);
    setReturnedGoodsIds([]);
    setOriginalEditItems([]);
    setEditableReturnIndexes([]);
  };

  const handleDateChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedDateStr = e.target.value;
    setFormData({ ...formData, po_date: selectedDateStr });
  };

  const handleEdit = async (po: POWithDetails, readOnly: boolean = false) => {
    if (!readOnly && !canEditPurchaseOrder) {
      toast.error('Anda tidak memiliki izin untuk mengedit PO.');
      return;
    }

    const editCount = Number((po as any).edit_count || 0);
    if (!readOnly && editCount >= 2) {
      const { error } = await supabase
        .from('purchase_orders')
        .update({ status: 'CANCELLED' })
        .eq('id', po.id);
      if (error) {
        toast.error('PO sudah melewati batas edit, tetapi gagal dibatalkan: ' + error.message);
        return;
      }
      toast.error('PO sudah diedit 2 kali dan otomatis dibatalkan. PO harus dihapus.');
      fetchPOs();
      return;
    }

    const returns = Array.isArray((po as any).purchase_returns) ? (po as any).purchase_returns : [];
    const hasReturn =
      returns.length > 0 &&
      returns.some((r: any) => {
        const items = Array.isArray(r?.items) ? r.items : null;
        if (!items) return true;
        return items.some((it: any) => Number(it?.quantity_returned || 0) > 0);
      });
    const canEdit =
      po.status === 'ISSUED' ||
      po.status === 'DRAFT' ||
      (hasReturn && po.status !== 'RETURNED_FULL' && po.status !== 'CANCELLED');

    if (!readOnly && !canEdit) {
      toast.error(`PO dengan status ${po.status} tidak dapat diedit.`);
      return;
    }

    setLoading(true);
    setEditingId(po.id);
    setIsReadOnly(readOnly);
    setReturnedGoodsIds([]);
    setOriginalEditItems([]);
    setEditableReturnIndexes([]);

    try {
      let returnedSetForEdit: Set<string> | null = null;
      if (!readOnly && hasReturn && po.status !== 'RETURNED_FULL' && po.status !== 'CANCELLED') {
        const { data: ret, error: retErr } = await supabase
          .from('purchase_returns')
          .select('id')
          .eq('po_id', po.id);
        if (retErr) throw retErr;
        const returnIds = (ret || []).map((x: any) => x.id).filter(Boolean);
        if (returnIds.length > 0) {
          const { data: retItems, error: retItemErr } = await supabase
            .from('purchase_return_items')
            .select('goods_id, quantity_returned')
            .in('return_id', returnIds);
          if (retItemErr) throw retItemErr;
          const gidSet = new Set<string>();
          (retItems || []).forEach((it: any) => {
            const gid = String(it.goods_id || '');
            const qty = Number(it.quantity_returned || 0);
            if (gid && qty > 0) gidSet.add(gid);
          });
          setReturnedGoodsIds(Array.from(gidSet));
          returnedSetForEdit = gidSet;
        }
      }

      // Get items
      const { data: items, error } = await supabase
        .from('purchase_order_items')
        .select('*')
        .eq('po_id', po.id);
      
      if (error) throw error;

      // Fill Form
      setFormData({
        supplier_id: po.supplier_id || '',
        work_order_id: po.work_order_id || 'NONE',
        po_date: po.po_date || new Date().toISOString().split('T')[0],
        notes: String((po as any)?.notes || ''),
      });
      
      setPoType(po.work_order_id ? 'WO' : 'STOCK');
      
      if (items && items.length > 0) {
        const mapped = items.map((i: any) => {
          const sumberPart = String((i as any).part_source || '').toUpperCase();
          const sourceLocked = sumberPart === 'STOK_GUDANG' || sumberPart === 'SUPPLY';
          return {
            line_type: (i.line_type || (i.goods_id ? 'PART' : i.job_type_id ? 'JASA' : 'PART')) as any,
            goods_id: i.goods_id || '',
            job_type_id: i.job_type_id || '',
            service_name: i.service_name || '',
            brand: i.brand || '',
            quantity: i.quantity,
            unit_price: i.unit_price || 0,
            part_source: sumberPart,
            source_locked: sourceLocked,
            locked_unit_price: sourceLocked,
          };
        });
        setPoItems(mapped as any);
        setOriginalEditItems(mapped as any);
        if (!readOnly && hasReturn && po.status !== 'RETURNED_FULL' && po.status !== 'CANCELLED') {
          const returnedSet = returnedSetForEdit || new Set(returnedGoodsIds);
          const idxs = mapped
            .map((x: any, idx: number) => ({
              idx,
              isEditable: String(x?.line_type || 'PART') !== 'JASA' && returnedSet.has(String(x?.goods_id || '')),
            }))
            .filter((x: any) => x.isEditable)
            .map((x: any) => x.idx);
          setEditableReturnIndexes(idxs);
        }
      } else {
        const fallback = [{ line_type: 'PART', goods_id: '', job_type_id: '', service_name: '', brand: '', quantity: 1, unit_price: 0 }];
        setPoItems(fallback as any);
        setOriginalEditItems(fallback as any);
      }
      
      setIsDialogOpen(true);
    } catch (error: any) {
      toast.error('Gagal memuat detail PO: ' + error.message);
    } finally {
      setLoading(false);
    }
  };

  const handlePrint = (poId: string) => {
    // Open dedicated print page
    window.open(`/print/po/${poId}`, '_blank');
    toast.success('Printing PO...');
  };

  const handlePrintDotMatrix = (poId: string) => {
    window.open(`/print/po-dot/${poId}`, '_blank');
    toast.success('Printing PO (Dot Matrix)...');
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();

    const isReturnEditMode = Boolean(editingId) && !isReadOnly && returnedGoodsIds.length > 0;
    if (isReturnEditMode && Array.isArray(originalEditItems) && originalEditItems.length === poItems.length) {
      const editableSet = new Set(editableReturnIndexes);
      const changedLocked: number[] = [];
      poItems.forEach((it: any, idx: number) => {
        if (editableSet.has(idx)) return;
        const orig = originalEditItems[idx] || {};
        const curSig = [
          String(it?.line_type || ''),
          String(it?.goods_id || ''),
          String(it?.job_type_id || ''),
          String(it?.service_name || ''),
          String(it?.brand || ''),
          String(it?.quantity ?? ''),
          String(it?.unit_price ?? ''),
        ].join('|');
        const origSig = [
          String(orig?.line_type || ''),
          String(orig?.goods_id || ''),
          String(orig?.job_type_id || ''),
          String(orig?.service_name || ''),
          String(orig?.brand || ''),
          String(orig?.quantity ?? ''),
          String(orig?.unit_price ?? ''),
        ].join('|');
        if (curSig !== origSig) changedLocked.push(idx + 1);
      });
      if (changedLocked.length > 0) {
        toast.error(`Edit PO Retur: hanya item yang diretur yang boleh diubah. Cek baris: ${changedLocked.join(', ')}`);
        return;
      }
    }
    
    // Validation
    if (!formData.supplier_id) {
      toast.error('Silakan pilih supplier');
      return;
    }

    // Validasi estimasi WO hanya untuk PO baru.
    // Saat edit PO lama, daftar item sudah dimuat dari purchase_order_items,
    // jadi tidak boleh diblokir jika estimasi WO sudah berubah / sudah masuk PO.
    if (!editingId && poType === 'WO' && formData.work_order_id !== 'NONE') {
      const woId = String(formData.work_order_id || '');
      const wo = workOrders.find((w: any) => String(w.id) === woId);
      const built = wo ? buildItemsFromWo(wo) : [];
      if (!wo || built.length === 0) {
        toast.error('Tidak ada item estimasi yang bisa dibuat PO. Cek Sumber Part = PO pada part & Mapping PO = PO pada jasa.');
        return;
      }

      const isPrinted = woPrintMap[woId] ?? (await hasWoBeenPrinted(woId));
      if (!isPrinted) {
        toast.error('PO berdasarkan WO hanya bisa dibuat setelah WO/ SPK dicetak. Cetak SPK Work Order terlebih dahulu.');
        return;
      }
    }

    if (
      poItems.length === 0 ||
      poItems.some((i: any) => {
        const lt = i.line_type || 'PART';
        if (lt === 'JASA') return (!i.job_type_id && !String(i.service_name || '').trim()) || i.quantity <= 0;
        return !i.goods_id || i.quantity <= 0;
      })
    ) {
      toast.error('Mohon lengkapi daftar barang/jasa (minimal 1 item dengan Qty > 0)');
      return;
    }

    if (valueOnlyBlock.isWO) {
      const blockedIdx = poItems.findIndex((it: any) => isValueOnlyItem(it));
      if (blockedIdx >= 0) {
        toast.error(`Item N/A tidak boleh dibuat PO. Cek baris: ${blockedIdx + 1}`);
        return;
      }
    }

    if (poType === 'WO' && formData.work_order_id !== 'NONE') {
      const keys = Array.from(new Set(poItems.map(makeItemKey).filter(Boolean)));
      const overlap = keys.filter((k) => Array.isArray(woDuplicateMap[k]) && woDuplicateMap[k].length > 0);
      if (overlap.length > 0) {
        const label = overlap
          .slice(0, 5)
          .map((k) => {
            if (k.startsWith('PART|')) {
              const gid = k.split('|')[1] || '';
              const g = goodsList.find((x: any) => String(x.id) === String(gid));
              return g?.name || 'Part';
            }
            return 'Jasa';
          })
          .join(', ');
        const ok = window.confirm(
          `Ada item yang sudah pernah dibuatkan PO untuk WO ini (${label}${overlap.length > 5 ? ', ...' : ''}).\n\nLanjutkan simpan PO?`
        );
        if (!ok) return;
      }
    }

    setLoading(true);

    try {
      let targetPoId = editingId;
      let createdPO: any = null;
      const notesValue = String(formData.notes || '').trim();

      if (editingId) {
        // UPDATE Existing PO
        const basePayload: any = {
          supplier_id: formData.supplier_id,
          work_order_id: poType === 'WO' && formData.work_order_id !== 'NONE' ? formData.work_order_id : null,
          total_amount: calculateTotal(),
          po_date: formData.po_date,
          edit_count: Number((pos.find((p) => String(p.id) === String(editingId)) as any)?.edit_count || 0) + 1,
          ...(isReturnEditMode ? { status: 'ISSUED' as any } : {}),
        };

        const payloadWithNotes: any = {
          ...basePayload,
          notes: notesValue ? notesValue : null,
        };

        let { error: poError } = await supabase.from('purchase_orders').update(payloadWithNotes).eq('id', editingId);
        if (poError) {
          const msg = String((poError as any)?.message || poError);
          // Fallback kalau kolom notes belum ada di database (schema cache / migration belum diterapkan).
          if (msg.includes("Could not find the 'notes' column")) {
            toast.warning('Kolom "Keterangan" belum tersedia di database. Simpan tetap dilanjutkan tanpa keterangan. Mohon jalankan migration Supabase terlebih dulu.');
            ({ error: poError } = await supabase.from('purchase_orders').update(basePayload).eq('id', editingId));
          }
        }
        if (poError) throw poError;

        // Delete existing items to replace with new ones
        const { error: deleteError } = await supabase
          .from('purchase_order_items')
          .delete()
          .eq('po_id', editingId);

        if (deleteError) throw deleteError;

      } else {
        // CREATE New PO
        const basePayload: any = {
          po_number: generateTransactionNumber('PO'),
          supplier_id: formData.supplier_id,
          work_order_id: poType === 'WO' && formData.work_order_id !== 'NONE' ? formData.work_order_id : null,
          status: 'ISSUED',
          total_amount: calculateTotal(),
          po_date: formData.po_date,
        };

        const payloadWithNotes: any = {
          ...basePayload,
          notes: notesValue ? notesValue : null,
        };

        let { data: newPO, error: poError } = await supabase.from('purchase_orders').insert([payloadWithNotes]).select().single();
        if (poError) {
          const msg = String((poError as any)?.message || poError);
          if (msg.includes("Could not find the 'notes' column")) {
            toast.warning('Kolom "Keterangan" belum tersedia di database. Simpan tetap dilanjutkan tanpa keterangan. Mohon jalankan migration Supabase terlebih dulu.');
            ({ data: newPO, error: poError } = await supabase.from('purchase_orders').insert([basePayload]).select().single());
          }
        }

        if (poError) throw poError;
        createdPO = newPO;
        targetPoId = newPO.id;
      }

      // Insert Items (for both Create and Update)
      if (targetPoId) {
        const itemsPayload = poItems.map((item: any) => {
          const sumberPart = String((item as any).part_source || '').toUpperCase();
          return {
            po_id: targetPoId,
            line_type: item.line_type || (item.goods_id ? 'PART' : item.job_type_id ? 'JASA' : 'PART'),
            goods_id: (item.line_type || 'PART') === 'JASA' ? null : item.goods_id,
            job_type_id: (item.line_type || 'PART') === 'JASA' ? item.job_type_id : null,
            service_name:
              (item.line_type || 'PART') === 'JASA'
                ? (item.service_name || '')
                : String(
                    item.estimated_name ||
                      goodsList.find((g: any) => String(g.id) === String(item.goods_id))?.name ||
                      ''
                  ) || null,
            brand: item.brand || null,
            quantity: item.quantity,
            unit_price: Number(item.unit_price) || 0,
            total_price: (Number(item.quantity) || 0) * (Number(item.unit_price) || 0),
            part_source: sumberPart || null,
          };
        });

        let { error: itemsError } = await supabase
          .from('purchase_order_items')
          .insert(itemsPayload);

        // Fallback jika kolom part_source belum ada (migration belum dijalankan).
        if (itemsError && String((itemsError as any)?.message || '').includes('part_source')) {
          const fallbackPayload = itemsPayload.map(({ part_source, ...rest }: any) => rest);
          ({ error: itemsError } = await supabase
            .from('purchase_order_items')
            .insert(fallbackPayload));
        }

        if (itemsError) throw itemsError;
      }

      toast.success(editingId ? 'PO berhasil diperbarui' : 'Purchase Order berhasil dibuat');
      {
        const existingPo = editingId ? (pos.find((p) => String(p.id) === String(editingId)) as any) : null;
        const poNumber = String(existingPo?.po_number || createdPO?.po_number || '').trim() || null;
        const supplierName =
          String(existingPo?.suppliers?.name || suppliers.find((s: any) => String(s.id) === String(formData.supplier_id))?.name || '').trim() || null;
        const woId = poType === 'WO' && formData.work_order_id !== 'NONE' ? String(formData.work_order_id) : null;
        const woNumber =
          String(existingPo?.work_orders?.wo_number || workOrders.find((w: any) => String(w.id) === String(woId))?.wo_number || '').trim() || null;

        void logActivity({
          action: editingId ? 'PO_UPDATE' : 'PO_CREATE',
          module: 'PURCHASE_ORDER',
          entity_type: 'purchase_orders',
          entity_id: String(targetPoId || ''),
          details: `${editingId ? 'Update' : 'Create'} PO${poNumber ? ` ${poNumber}` : ''}${woNumber ? ` • WO ${woNumber}` : ''}${
            supplierName ? ` • ${supplierName}` : ''
          }`.trim(),
          meta: {
            po_id: targetPoId,
            po_number: poNumber,
            po_type: poType,
            supplier_id: formData.supplier_id,
            supplier_name: supplierName,
            work_order_id: woId,
            wo_number: woNumber,
            item_count: poItems.length,
            total_amount: calculateTotal(),
          },
        });
      }
      setIsDialogOpen(false);
      resetForm();
      fetchPOs();
      return targetPoId; // Return ID for chaining
    } catch (error: any) {
      toast.error('Gagal menyimpan PO: ' + error.message);
      return null;
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!canDeletePurchaseOrder) {
      toast.error('Anda tidak memiliki izin untuk menghapus PO.');
      return;
    }

    const poToDelete = pos.find(p => p.id === id);
    if (poToDelete && (poToDelete.status === 'RECEIVED_FULL' || poToDelete.status === 'RECEIVED_PART' || poToDelete.status === 'RETURNED_FULL')) {
       toast.error('PO yang sudah diterima (sebagian/penuh) tidak dapat dihapus. Gunakan menu Retur Pembelian.');
       return;
    }

    {
      const { data: returns, error: retErr } = await supabase
        .from('purchase_returns')
        .select('id')
        .eq('po_id', id)
        .limit(1);
      if (!retErr && returns && returns.length > 0) {
        toast.error('PO tidak dapat dihapus karena sudah ada transaksi retur pembelian.');
        return;
      }
    }

    if (!confirm('Hapus PO ini? Data yang dihapus tidak dapat dikembalikan.')) return;
    try {
      // 1. Manually delete related records to satisfy FK constraints
      
      // Delete Goods Receipts
      const { data: receipts } = await supabase.from('goods_receipts').select('id').eq('po_id', id);
      if (receipts && receipts.length > 0) {
          const receiptIds = receipts.map(r => r.id);
          await supabase.from('goods_receipt_items').delete().in('receipt_id', receiptIds);
          await supabase.from('goods_receipts').delete().in('id', receiptIds);
      }

      // Delete Purchase Invoices (Fixes "purchase_invoices_po_id_fkey")
      const { data: invoices } = await supabase.from('purchase_invoices').select('id').eq('po_id', id);
      if (invoices && invoices.length > 0) {
          const invoiceIds = invoices.map(i => i.id);
          // Delete invoice items if they exist (assuming table name)
          await supabase.from('purchase_invoice_items').delete().in('invoice_id', invoiceIds);
          // Delete the invoices themselves
          await supabase.from('purchase_invoices').delete().in('id', invoiceIds);
      }

      // 2. Delete PO Items
      await supabase.from('purchase_order_items').delete().eq('po_id', id);

      // 3. Delete PO
      const { error } = await supabase.from('purchase_orders').delete().eq('id', id);
      if (error) throw error;
      
      toast.success('PO dihapus');
      {
        const poNumber = String((poToDelete as any)?.po_number || '').trim() || null;
        const woNumber = String((poToDelete as any)?.work_orders?.wo_number || '').trim() || null;
        const supplierName = String((poToDelete as any)?.suppliers?.name || '').trim() || null;
        void logActivity({
          action: 'PO_DELETE',
          module: 'PURCHASE_ORDER',
          entity_type: 'purchase_orders',
          entity_id: String(id),
          details: `Delete PO${poNumber ? ` ${poNumber}` : ''}${woNumber ? ` • WO ${woNumber}` : ''}${supplierName ? ` • ${supplierName}` : ''}`.trim(),
          meta: {
            po_id: id,
            po_number: poNumber,
            wo_number: woNumber,
            supplier_name: supplierName,
          },
        });
      }
      fetchPOs();
    } catch (error: any) {
      const msg = String(error?.message || '');
      if (msg.includes('purchase_returns_po_id_fkey')) {
        toast.error('PO tidak dapat dihapus karena sudah ada transaksi retur pembelian.');
        return;
      }
      toast.error('Gagal menghapus: ' + msg);
    }
  };

  const filteredSuppliers = suppliers.filter(s => 
    s.name.toLowerCase().includes(supplierSearchQuery.toLowerCase()) || 
    (s as any).contact_person?.toLowerCase().includes(supplierSearchQuery.toLowerCase())
  );

  const handleSupplierSelect = (supplier: any) => {
    setFormData({ ...formData, supplier_id: supplier.id });
    setSupplierSearchOpen(false);
  };

  const filteredPOs = pos.filter((item: any) => {
    const v = item.work_orders?.vehicle_entries?.vehicles;
    if (statusFilter !== 'ALL' && String(item.status || '') !== statusFilter) return false;
    const statusLabel =
      item.status === 'RETURNED_FULL'
        ? 'RETUR PENUH'
        : item.status === 'CANCELLED'
          ? 'DIBATALKAN'
          : String(item.status || '').replace('_', ' ');
    return matchesFreeSearch(search, [
      item.po_number,
      item.po_date,
      item.created_at,
      item.notes,
      item.suppliers?.name,
      item.work_orders?.wo_number,
      v?.license_plate,
      v?.vehicle_type,
      statusLabel,
      item.work_order_id ? 'Project (WO)' : 'Stok Gudang',
      item.total_amount,
    ]);
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold tracking-tight text-green-700 sm:text-3xl">Purchase Order (PO)</h2>
          <p className="mt-1 text-sm text-slate-500">Kelola pengadaan barang dan jasa dengan tampilan yang lebih nyaman di mobile.</p>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => { resetForm(); setIsDialogOpen(true); }}>
            <Plus className="mr-2 h-4 w-4" /> Buat PO Baru
          </Button>
        </div>
        
        <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogContent
            className="flex h-[92vh] max-w-[calc(100vw-1rem)] flex-col p-3 sm:max-w-[90vw] sm:p-6"
            onInteractOutside={(e) => {
              if (supplierSearchOpen || itemSearchOpen || woSearchOpen) e.preventDefault();
            }}
            onPointerDownOutside={(e) => {
              if (supplierSearchOpen || itemSearchOpen || woSearchOpen) e.preventDefault();
            }}
            onFocusOutside={(e) => {
              if (supplierSearchOpen || itemSearchOpen || woSearchOpen) e.preventDefault();
            }}
          >
            <DialogHeader>
              <DialogTitle>{editingId ? (isReadOnly ? 'Detail Purchase Order' : 'Edit Purchase Order') : 'Buat Purchase Order'}</DialogTitle>
              <DialogDescription>{editingId ? (isReadOnly ? 'Lihat detail PO.' : 'Perbarui data Purchase Order.') : 'Pilih supplier dan daftar barang yang akan dibeli.'}</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSubmit} className="flex-1 flex flex-col overflow-hidden">
              <div className="grid flex-1 gap-4 overflow-y-auto px-1 py-4">
                {/* PO Type Selection */}
                <div className="flex flex-col space-y-3 border p-3 rounded-md bg-slate-50">
                  <Label>Tipe Pengadaan:</Label>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-6">
                    <div className="flex items-center space-x-2">
                      <input 
                        type="radio" id="po_wo" name="po_type" 
                        checked={poType === 'WO'} 
                        onChange={() => !isReadOnly && handlePoTypeChange('WO')}
                        disabled={isReadOnly}
                        className="h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-50"
                      />
                      <Label htmlFor="po_wo" className="cursor-pointer font-normal">Berdasarkan WO (Project)</Label>
                    </div>
                    <div className="flex items-center space-x-2">
                      <input 
                        type="radio" id="po_stock" name="po_type" 
                        checked={poType === 'STOCK'} 
                        onChange={() => !isReadOnly && handlePoTypeChange('STOCK')}
                        disabled={isReadOnly}
                        className="h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500 disabled:opacity-50"
                      />
                      <Label htmlFor="po_stock" className="cursor-pointer font-normal">Stok Gudang (Umum)</Label>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label>Tanggal PO</Label>
                    <Input 
                      type="date" 
                      value={formData.po_date} 
                      onChange={handleDateChange}
                      disabled={isReadOnly}
                    />
                  </div>

                  <div className="space-y-2">
                    <Label>Supplier</Label>
                    <div className="relative">
                      <Button 
                        type="button" 
                        variant="outline" 
                        className="w-full justify-between text-left font-normal border-lime-200 hover:border-lime-500"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!isReadOnly) setSupplierSearchOpen(true);
                        }}
                        disabled={isReadOnly}
                      >
                        {formData.supplier_id 
                          ? suppliers.find(s => s.id === formData.supplier_id)?.name || 'Pilih Supplier'
                          : 'Pilih Supplier'}
                        <Search className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                      </Button>
                    </div>
                  </div>
                  <div className="space-y-2 md:col-span-2">
                    <Label>Keterangan</Label>
                    <Textarea
                      value={formData.notes}
                      onChange={(e) => setFormData({ ...formData, notes: e.target.value })}
                      placeholder="Contoh: Mohon kirim secepatnya / Sesuai spesifikasi / Catatan khusus lainnya..."
                      className="min-h-[72px]"
                      disabled={isReadOnly}
                    />
                  </div>
                  
                {/* WO Selection Popup */}
                {poType === 'WO' && (
                  <div className="space-y-2">
                    <Label>Referensi No. WO</Label>
                    <Button 
                      type="button" 
                      variant="outline" 
                      className="w-full justify-between text-left font-normal h-auto py-2"
                      onClick={() => setWoSearchOpen(true)}
                      disabled={isReadOnly}
                    >
                      {formData.work_order_id && formData.work_order_id !== 'NONE'
                        ? (() => {
                            const wo = workOrders.find(w => w.id === formData.work_order_id);
                            return wo ? (
                              <div className="flex flex-col items-start gap-1">
                                <span className="font-bold">{wo.wo_number}</span>
                                <span className="text-xs text-muted-foreground">
                                  {wo.vehicle_entries?.vehicles?.license_plate || '-'} • {wo.vehicle_entries?.vehicles?.brand_type || '-'}
                                </span>
                              </div>
                            ) : <span className="text-muted-foreground">Pilih Work Order...</span>;
                          })()
                        : <span className="text-muted-foreground">Pilih Work Order...</span>}
                      <Search className="ml-2 h-4 w-4 opacity-50 shrink-0" />
                    </Button>
                  </div>
                )}
              </div>

              {/* WO Search Dialog */}
              <Dialog open={woSearchOpen} onOpenChange={setWoSearchOpen}>
                <DialogContent className="sm:max-w-[500px] p-0 gap-0">
                  <Command className="rounded-lg border shadow-md">
                    <CommandInput 
                      placeholder="Cari No. WO atau Nopol..." 
                      value={woSearchQuery}
                      onValueChange={(val: string) => setWoSearchQuery(val)}
                    />
                    <CommandList className="max-h-[300px] overflow-y-auto">
                      <CommandEmpty className="py-6 text-center text-sm">Work Order tidak ditemukan.</CommandEmpty>
                      <CommandGroup heading="Work Orders Aktif">
                        {workOrders
                          .filter((wo: any) => {
                             const searchLower = woSearchQuery.toLowerCase();
                             const woNumber = wo.wo_number?.toLowerCase() || '';
                             const entryNumber = String(wo.vehicle_entries?.entry_number || '').toLowerCase();
                             const licensePlate = wo.vehicle_entries?.vehicles?.license_plate?.toLowerCase() || '';

                             return (
                               woNumber.includes(searchLower) ||
                               entryNumber.includes(searchLower) ||
                               licensePlate.includes(searchLower)
                             );
                          })
                          .map((wo: any) => {
                            const isPrinted = Boolean(woPrintMap[String(wo.id)]);
                            return (
                              <CommandItem
                                key={wo.id}
                                onSelect={async () => {
                                  if (!isPrinted) {
                                    toast.error('WO belum dicetak. Cetak SPK terlebih dahulu sebelum membuat PO.');
                                    return;
                                  }

                                  setFormData({ ...formData, work_order_id: wo.id });
                                  setWoSearchOpen(false);
                                  const next = buildItemsFromWo(wo);
                                  if (next.length === 0) {
                                    toast.error('Tidak ada item estimasi yang bisa dibuat PO. Cek Sumber Part = PO pada part & Mapping PO = PO pada jasa.');
                                    setPoItems([{ line_type: 'PART', goods_id: '', job_type_id: '', service_name: '', brand: '', quantity: 1, unit_price: 0 }]);
                                    return;
                                  }
                                  setPoItems(next);
                                }}
                                className="cursor-pointer p-3 hover:bg-slate-100 border-b last:border-0 aria-selected:bg-slate-100"
                              >
                                <div className="flex flex-col w-full gap-1">
                                  <div className="flex justify-between items-center">
                                    <span className="font-bold text-sm">{wo.wo_number}</span>
                                    <span className={`text-[10px] px-2 py-0.5 rounded font-medium ${
                                        wo.status === 'OPEN' ? 'bg-green-100 text-green-700' : 'bg-blue-100 text-blue-700'
                                    }`}>
                                        {wo.status}
                                    </span>
                                  </div>
                                  <div className="flex justify-between items-center text-xs text-muted-foreground">
                                    <span className="font-medium text-slate-700">{wo.vehicle_entries?.vehicles?.license_plate || '-'}</span>
                                    <span>{wo.vehicle_entries?.vehicles?.brand_type || '-'}</span>
                                  </div>
                                  <div className="flex items-center justify-between text-[10px]">
                                    <span className={isPrinted ? 'text-emerald-600 font-medium' : 'text-amber-600 font-medium'}>
                                      {isPrinted ? 'Sudah dicetak' : 'Belum dicetak'}
                                    </span>
                                    {!isPrinted && <span className="text-[10px] text-amber-600">PO tidak aktif</span>}
                                  </div>
                                  {Array.isArray(wo.vehicle_entries?.vehicle_entry_jobs) && wo.vehicle_entries.vehicle_entry_jobs.length > 0 && (
                                    <div className="mt-1 text-[11px] text-slate-700">
                                      <div className="font-semibold text-[10px] text-slate-500 uppercase">Pekerjaan</div>
                                      <div className="space-y-0.5">
                                        {wo.vehicle_entries.vehicle_entry_jobs.slice(0, 3).map((j: any, idx: number) => (
                                          <div key={idx} className="flex items-start gap-2">
                                            <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700 text-[10px] font-bold shrink-0">
                                              {j.job_types?.job_group || '-'}
                                            </span>
                                            <span className="truncate">{j.job_types?.job_name || '-'}</span>
                                          </div>
                                        ))}
                                        {wo.vehicle_entries.vehicle_entry_jobs.length > 3 && (
                                          <div className="text-[10px] text-slate-500 italic">
                                            +{wo.vehicle_entries.vehicle_entry_jobs.length - 3} pekerjaan lainnya
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                  {Array.isArray(wo.vehicle_entries?.vehicle_entry_spareparts) && wo.vehicle_entries.vehicle_entry_spareparts.length > 0 && (
                                    <div className="mt-1 text-[11px] text-slate-700">
                                      <div className="font-semibold text-[10px] text-slate-500 uppercase">Sparepart</div>
                                      <div className="space-y-0.5">
                                        {wo.vehicle_entries.vehicle_entry_spareparts.slice(0, 3).map((p: any, idx: number) => (
                                          <div key={idx} className="flex justify-between gap-2">
                                            <span className="truncate">{p.item_name}</span>
                                            <span className="text-slate-500">x{p.qty || 1}</span>
                                          </div>
                                        ))}
                                        {wo.vehicle_entries.vehicle_entry_spareparts.length > 3 && (
                                          <div className="text-[10px] text-slate-500 italic">
                                            +{wo.vehicle_entries.vehicle_entry_spareparts.length - 3} sparepart lainnya
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                </div>
                                {formData.work_order_id === wo.id && <Check className="ml-2 h-4 w-4 text-green-600" />}
                              </CommandItem>
                            );
                          })}
                      </CommandGroup>
                    </CommandList>
                  </Command>
                </DialogContent>
              </Dialog>

              <div className="space-y-4 rounded-md border bg-slate-50 p-3 sm:p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <Label className="text-base font-semibold">Daftar Barang / Jasa</Label>
                      {poType === 'WO' && formData.work_order_id !== 'NONE' && (
                        <div className={cn("text-xs mt-0.5", "text-slate-500")}>Sumber: Estimasi Work Order</div>
                      )}
                    </div>
                    {!isReadOnly && returnedGoodsIds.length === 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleAddItem}
                        disabled={poType === 'WO'}
                        title={poType === 'WO' ? 'Pengadaan berdasarkan WO: item diambil dari estimasi WO.' : undefined}
                      >
                        + Tambah Item
                      </Button>
                    )}
                  </div>
                  {!isReadOnly && returnedGoodsIds.length > 0 && (
                    <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-md text-sm">
                      PO ini sudah ada retur. Untuk mencegah double/ubah histori, item non-retur dikunci. Ubah hanya item yang diretur (biasanya untuk qty pengganti).
                    </div>
                  )}
                  
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-[120px]">Jasa/Part</TableHead>
                        <TableHead className="w-[300px]">Barang / Jasa</TableHead>
                        <TableHead className="w-[200px]">Merk / Tipe</TableHead>
                        <TableHead className="w-[100px]">Qty</TableHead>
                        <TableHead className="w-[180px]">Harga Satuan</TableHead>
                        <TableHead className="w-[180px]">Total</TableHead>
                        <TableHead className="w-[50px]"></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {poItems.map((item, index) => {
                        const key = makeItemKey(item);
                        const dups = key ? (woDuplicateMap[key] || []) : [];
                        const isWO = poType === 'WO' && formData.work_order_id !== 'NONE';
                        const showDup = isWO && !isReadOnly && dups.length > 0;

                        const isBlockedValueOnly = isValueOnlyItem(item);
                        const sourceLocked = Boolean((item as any).source_locked);

                        return (
                          <Fragment key={index}>
                            <TableRow>
                              {(() => {
                                const isReturnEditMode = !isReadOnly && returnedGoodsIds.length > 0;
                                const editableSet = new Set(editableReturnIndexes);
                                const lockLine = isReturnEditMode && !editableSet.has(index);
                                const hardLock = !isReadOnly && isBlockedValueOnly;
                                const disabledRow = lockLine || hardLock;
                                return (
                                  <>
                          <TableCell>
                            <Select
                              value={(item as any).line_type || 'PART'}
                              onValueChange={(v: any) => {
                                const next = [...poItems] as any[];
                                const cur = next[index] || {};
                                if (v === 'JASA') {
                                  next[index] = {
                                    ...cur,
                                    line_type: 'JASA',
                                    goods_id: '',
                                    estimated_name: undefined,
                                    brand: '',
                                  };
                                } else {
                                  next[index] = {
                                    ...cur,
                                    line_type: 'PART',
                                    job_type_id: '',
                                    service_name: '',
                                  };
                                }
                                setPoItems(next as any);
                              }}
                              disabled={isReadOnly || isReturnEditMode || disabledRow || prBlockEditing || sourceLocked}
                            >
                              <SelectTrigger className="h-9">
                                <SelectValue placeholder="Pilih..." />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="PART">PART</SelectItem>
                                <SelectItem value="JASA">JASA</SelectItem>
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <Button 
                              type="button"
                              variant={(item as any).line_type === 'PART' && !item.goods_id && item.estimated_name ? "secondary" : "outline"}
                              className={cn(
                                "w-full justify-between text-left font-normal", 
                                (item as any).line_type === 'PART' && !item.goods_id && !item.estimated_name && "text-muted-foreground",
                                (item as any).line_type === 'JASA' && !(item as any).job_type_id && "text-muted-foreground",
                                (item as any).line_type === 'PART' && !item.goods_id && item.estimated_name && "bg-amber-100 text-amber-800 border-amber-300 hover:bg-amber-200",
                                hardLock && "bg-red-50 text-red-800 border-red-200 hover:bg-red-50"
                              )}
                              onClick={() => handleOpenSearch(index)}
                              disabled={isReadOnly || disabledRow || prBlockEditing || sourceLocked}
                            >
                              <span>
                                {((item as any).line_type || 'PART') === 'JASA'
                                  ? (() => {
                                      const id = String((item as any).job_type_id || '');
                                      const jt = jobTypes.find((j: any) => String(j.id) === id);
                                      const name = String((item as any).service_name || jt?.job_name || '');
                                      return name ? name : 'Klik untuk cari jasa...';
                                    })()
                                  : item.goods_id 
                                    ? (() => {
                                        const g = goodsList.find(g => g.id === item.goods_id);
                                        return g ? `${g.name} (${g.unit})` : "Barang tidak ditemukan";
                                      })()
                                    : item.estimated_name 
                                      ? `Pilih master untuk: ${item.estimated_name}`
                                      : "Klik untuk cari barang..."
                                }
                              </span>
                              <Search className="ml-2 h-4 w-4 opacity-50" />
                            </Button>
                            {hardLock && (
                              <div className="mt-1 text-[11px] text-red-700">
                                N/A (tidak boleh dibuat PO)
                              </div>
                            )}
                            {sourceLocked && (
                              <div className={`mt-1 text-[10px] font-semibold ${
                                String((item as any).part_source || '').toUpperCase() === 'STOK_GUDANG'
                                  ? 'text-emerald-700'
                                  : 'text-blue-700'
                              }`}>
                                by {String((item as any).part_source || '').toUpperCase() === 'STOK_GUDANG' ? 'stok gudang' : 'supply'}
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            <Input 
                              className="h-9" placeholder="Merk/Tipe..."
                              value={item.brand} 
                              onChange={(e) => handleItemChange(index, 'brand', e.target.value)} 
                              disabled={isReadOnly || disabledRow || prBlockEditing || sourceLocked}
                            />
                          </TableCell>
                          <TableCell>
                            <Input 
                              type="text" 
                              inputMode="numeric"
                              className="h-9 text-center" 
                              value={item.quantity} 
                              onChange={(e) => {
                                const val = e.target.value.replace(/[^0-9]/g, '');
                                handleItemChange(index, 'quantity', val ? parseInt(val) : 0);
                              }}
                              disabled={isReadOnly || disabledRow || prBlockEditing || sourceLocked}
                            />
                          </TableCell>
                          <TableCell>
                            <Input 
                              type="text"
                              inputMode="numeric"
                              className="h-9"
                              value={item.unit_price} 
                              onChange={(e) => {
                                const val = e.target.value.replace(/[^0-9]/g, '');
                                handleItemChange(index, 'unit_price', val ? parseInt(val) : '');
                              }} 
                              disabled={isReadOnly || disabledRow || prBlockEditing || sourceLocked || Boolean((item as any).locked_unit_price)}
                            />
                          </TableCell>
                          <TableCell className="text-right font-semibold">
                            {formatCurrency((Number(item.quantity) || 0) * (Number(item.unit_price) || 0))}
                          </TableCell>
                          <TableCell>
                            {!isReadOnly && !prBlockEditing && returnedGoodsIds.length === 0 && poItems.length > 1 && !sourceLocked && (
                              <Button type="button" variant="ghost" size="icon" className="h-8 w-8 text-red-500" onClick={() => handleRemoveItem(index)}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                          </TableCell>
                              </>
                            );
                          })()}
                            </TableRow>
                            {showDup && (
                              <TableRow>
                                <TableCell colSpan={7} className="py-2">
                                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                                    <div className="font-semibold">Item ini sudah pernah dibuat PO untuk WO yang sama.</div>
                                    <div className="mt-1 space-y-0.5">
                                      {dups.slice(0, 3).map((d: any, i: number) => {
                                        const poStatus = String(d.po_status || '');
                                        const received = poStatus === 'RECEIVED_FULL' || poStatus === 'RECEIVED_PART' || poStatus === 'RETURNED_FULL';
                                        const invStatus = String(d.invoice_status || '');
                                        const paid = invStatus === 'PAID';
                                        return (
                                          <div key={i}>
                                            PO {d.po_number || '-'} • Status: {poStatus || '-'}
                                            {received ? ' • Sudah diterima' : ''}
                                            {d.invoice_number ? ` • ${d.invoice_number}` : ''}
                                            {invStatus ? ` (${invStatus})` : ''}
                                            {paid ? ' • Sudah lunas' : ''}
                                          </div>
                                        );
                                      })}
                                      {dups.length > 3 && <div>+{dups.length - 3} PO lainnya</div>}
                                    </div>
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                  
                  <div className="flex justify-end border-t pt-2">
                    <span className="text-sm font-bold sm:text-base">Total: {formatCurrency(calculateTotal())}</span>
                  </div>
                </div>
              </div>
              <DialogFooter className="flex w-full flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap gap-2">
                  {isReadOnly && editingId && (
                    <Button type="button" variant="outline" onClick={() => handlePrint(editingId)}>
                      <Printer className="mr-2 h-4 w-4" /> Print PO
                    </Button>
                  )}
                  {isReadOnly && editingId && (
                    <Button type="button" variant="outline" onClick={() => handlePrintDotMatrix(editingId)}>
                      <Printer className="mr-2 h-4 w-4" /> Dot Matrix
                    </Button>
                  )}
                </div>
                <div className="flex flex-col-reverse gap-2 sm:flex-row">
                  {!isReadOnly && (
                    <>
                      <Button type="submit" disabled={loading || prBlockEditing} className="bg-green-600 hover:bg-green-700">
                        <Save className="mr-2 h-4 w-4" /> Simpan
                      </Button>
                      <Button type="button" variant="outline" disabled={loading || prBlockEditing} onClick={async () => {
                        const poId = await handleSubmit();
                        if (poId) {
                          handlePrint(poId);
                        }
                      }}>
                        <Printer className="mr-2 h-4 w-4" /> Simpan & Print
                      </Button>
                    </>
                  )}
                  <Button type="button" variant="ghost" onClick={() => setIsDialogOpen(false)}>Tutup</Button>
                </div>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
             <CardTitle>Daftar Purchase Order</CardTitle>
             <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                <div className="flex flex-col gap-2 rounded-md border bg-white px-3 py-2 sm:flex-row sm:items-center sm:px-2 sm:py-1">
                  <span className="text-sm text-gray-500">Periode:</span>
                  <Input 
                    type="date" 
                    className="h-9 w-full border-0 p-0 text-xs focus-visible:ring-0 sm:w-auto"
                    value={dateFilter.startDate} 
                    onChange={(e) => setDateFilter({...dateFilter, startDate: e.target.value})} 
                  />
                  <span className="text-sm text-gray-500">-</span>
                  <Input 
                    type="date" 
                    className="h-9 w-full border-0 p-0 text-xs focus-visible:ring-0 sm:w-auto"
                    value={dateFilter.endDate} 
                    onChange={(e) => setDateFilter({...dateFilter, endDate: e.target.value})} 
                  />
                </div>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="h-9 w-full sm:w-[160px]">
                    <SelectValue placeholder="Status" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ALL">Semua Status</SelectItem>
                    <SelectItem value="DRAFT">DRAFT</SelectItem>
                    <SelectItem value="ISSUED">ISSUED</SelectItem>
                    <SelectItem value="RECEIVED_PART">RECEIVED PART</SelectItem>
                    <SelectItem value="RECEIVED_FULL">RECEIVED FULL</SelectItem>
                    <SelectItem value="RETURNED_FULL">RETURNED FULL</SelectItem>
                    <SelectItem value="CANCELLED">CANCELLED</SelectItem>
                  </SelectContent>
                </Select>
                <div className="relative w-full sm:w-64 sm:min-w-[16rem]">
                  <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground pointer-events-none" />
                  <Input placeholder="Cari bebas berdasarkan kolom..." className="pl-8 h-9" value={search} onChange={e => setSearch(e.target.value)} />
                </div>
             </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[140px]">No. PO</TableHead>
                  <TableHead className="w-[110px]">Tanggal PO</TableHead>
                  <TableHead className="w-[90px]">Umur PO</TableHead>
                  <TableHead className="min-w-[180px]">Supplier</TableHead>
                  <TableHead className="w-[150px]">Tipe Pengadaan</TableHead>
                  <TableHead className="w-[150px]">Kendaraan</TableHead>
                  <TableHead className="w-[130px]">Status</TableHead>
                  <TableHead className="w-[140px] text-right">Total Amount</TableHead>
                  <TableHead className="w-[190px] text-right">Aksi</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredPOs.length === 0 ? (
                  <TableRow><TableCell colSpan={9} className="text-center py-8">Tidak ada data PO.</TableCell></TableRow>
                ) : (
                    filteredPOs.map((item: any) => {
                      const v = item.work_orders?.vehicle_entries?.vehicles;
                      const nopol = v?.license_plate || '-';
                      const vGroup = v?.vehicle_type || '';
                      const vText = item.work_order_id ? (vGroup ? `${nopol} (${vGroup})` : nopol) : '-';
                      const effectiveDateStr = String(item?.po_date || '').trim() || String(item?.created_at || '').split('T')[0];
                      const effectiveTs = Date.parse(effectiveDateStr);
                      const ageDays =
                        Number.isFinite(effectiveTs) && !Number.isNaN(effectiveTs)
                          ? Math.max(0, Math.floor((Date.now() - effectiveTs) / 86400000))
                          : 0;
                      const isOverdueIssued = String(item?.status || '') === 'ISSUED' && ageDays > 3;
                      const returns = Array.isArray((item as any).purchase_returns) ? (item as any).purchase_returns : [];
                      const hasReturn =
                        returns.length > 0 &&
                        returns.some((r: any) => {
                          const items = Array.isArray(r?.items) ? r.items : null;
                          if (!items) return true;
                          return items.some((it: any) => Number(it?.quantity_returned || 0) > 0);
                        });
                      const canEdit =
                        item.status === 'ISSUED' ||
                        item.status === 'DRAFT' ||
                        (hasReturn && item.status !== 'RETURNED_FULL' && item.status !== 'CANCELLED');
                      const statusLabel =
                        item.status === 'RETURNED_FULL'
                          ? 'RETUR PENUH'
                          : item.status === 'CANCELLED'
                            ? 'DIBATALKAN'
                            : hasReturn
                              ? 'ADA RETUR'
                              : String(item.status || '').replace('_', ' ');

                    return (
                      <TableRow key={item.id} className={isOverdueIssued ? 'bg-red-50' : ''}>
                        <TableCell className="font-medium">{item.po_number}</TableCell>
                        <TableCell>{formatDate(item.po_date || item.created_at)}</TableCell>
                        <TableCell>{String(item?.status || '') === 'ISSUED' ? `${ageDays} hari` : '-'}</TableCell>
                        <TableCell className="max-w-[220px] truncate" title={item.suppliers?.name || ''}>{item.suppliers?.name || '-'}</TableCell>
                        <TableCell>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            item.work_order_id ? 'bg-indigo-100 text-indigo-800' : 'bg-gray-100 text-gray-800'
                          }`}>
                            {item.work_order_id ? 'Project (WO)' : 'Stok Gudang'}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">{vText}</TableCell>
                        <TableCell>
                          <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            item.status === 'ISSUED' ? 'bg-blue-100 text-blue-800' : 
                            item.status === 'RECEIVED_FULL' ? 'bg-green-100 text-green-800' :
                            item.status === 'RETURNED_FULL' ? 'bg-red-100 text-red-800' :
                            item.status === 'CANCELLED' ? 'bg-gray-200 text-gray-800' :
                            hasReturn ? 'bg-amber-100 text-amber-800' :
                            'bg-gray-100'
                          }`}>
                            {statusLabel}
                          </span>
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right font-bold">{formatCurrency(item.total_amount)}</TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-0.5">
                            <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => handlePrint(item.id)} title="Print PO">
                              <Printer className="h-4 w-4" />
                            </Button>
                            <Button variant="outline" size="icon" className="h-8 w-8" onClick={() => handlePrintDotMatrix(item.id)} title="Print Dot Matrix (LX-310)">
                              <FileText className="h-4 w-4" />
                            </Button>
                            <Button variant="secondary" size="icon" className="h-8 w-8" onClick={() => handleEdit(item, true)} title="Lihat Detail">
                              <Eye className="h-4 w-4" />
                            </Button>
                            <Button
                              variant="default"
                              size="icon"
                              disabled={!canEdit || !canEditPurchaseOrder}
                              className="h-8 w-8 bg-yellow-600 hover:bg-yellow-700 text-white disabled:opacity-60"
                              onClick={() => handleEdit(item, false)}
                              title={!canEditPurchaseOrder ? 'Tidak memiliki izin edit PO' : canEdit ? 'Edit PO' : 'PO tidak dapat diedit'}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                            <Button variant="destructive" size="icon" className="h-8 w-8" disabled={!canDeletePurchaseOrder} onClick={() => handleDelete(item.id)} title={!canDeletePurchaseOrder ? 'Tidak memiliki izin hapus PO' : 'Hapus PO'}>
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={itemSearchOpen} onOpenChange={setItemSearchOpen}>
        <DialogContent className="sm:max-w-[500px] p-0">
          <Command className="rounded-lg border shadow-md">
            <CommandInput 
              placeholder="Cari nama barang..." 
              value={itemSearchQuery}
              onChange={(e) => setItemSearchQuery(e.target.value)}
            />
            <CommandList>
              <CommandEmpty>Barang tidak ditemukan.</CommandEmpty>
              <CommandGroup heading="Daftar Barang">
                {goodsList
                  .filter(g => g.name.toLowerCase().includes(itemSearchQuery.toLowerCase()))
                  .slice(0, 50)
                  .map((g) => {
                    const blocked = valueOnlyBlock.isWO && isValueOnlyItem({ line_type: 'PART', goods_id: String(g.id), estimated_name: g.name });
                    return (
                  <CommandItem
                    key={g.id}
                    onSelect={() => {
                      if (blocked) {
                        toast.error('Item ini bertanda N/A (tidak boleh dibuat PO).');
                        return;
                      }
                      if (activeItemIndex !== null) {
                        handleItemChange(activeItemIndex, 'line_type', 'PART');
                        handleItemChange(activeItemIndex, 'goods_id', g.id);
                        handleItemChange(activeItemIndex, 'job_type_id', '');
                        handleItemChange(activeItemIndex, 'service_name', '');
                        // Also update selling price if available
                        if (g.selling_price) {
                          handleItemChange(activeItemIndex, 'unit_price', g.selling_price);
                        }
                      }
                      setItemSearchOpen(false);
                      setActiveItemIndex(null);
                    }}
                    className={cn("cursor-pointer p-2 hover:bg-slate-100", blocked && "opacity-50")}
                  >
                    <Check
                      className={cn(
                        "mr-2 h-4 w-4",
                        activeItemIndex !== null && poItems[activeItemIndex]?.goods_id === g.id
                          ? "opacity-100"
                          : "opacity-0"
                      )}
                    />
                    <div className="flex flex-col">
                      <span className="font-medium">{g.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {g.unit} - Stok: {g.current_stock}
                        {blocked ? ' • N/A' : ''}
                      </span>
                    </div>
                  </CommandItem>
                );
                  })}
              </CommandGroup>
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>

      <Dialog open={jobSearchOpen} onOpenChange={setJobSearchOpen}>
        <DialogContent className="sm:max-w-[500px] p-0">
          <Command className="rounded-lg border shadow-md">
            <CommandInput
              placeholder="Cari jasa/pekerjaan..."
              value={jobSearchQuery}
              onChange={(e) => setJobSearchQuery(e.target.value)}
            />
            <CommandList>
              <CommandEmpty>Jasa tidak ditemukan.</CommandEmpty>
              <CommandGroup heading="Daftar Jasa / Pekerjaan">
                {jobTypes
                  .filter((j: any) => String(j.job_name || '').toLowerCase().includes(jobSearchQuery.toLowerCase()))
                  .slice(0, 50)
                  .map((j: any) => {
                    const blocked = valueOnlyBlock.isWO && isValueOnlyItem({ line_type: 'JASA', job_type_id: String(j.id), service_name: j.job_name });
                    return (
                    <CommandItem
                      key={j.id}
                      onSelect={() => {
                        if (blocked) {
                          toast.error('Jasa ini bertanda N/A (tidak boleh dibuat PO).');
                          return;
                        }
                        if (activeJobItemIndex !== null) {
                          handleItemChange(activeJobItemIndex, 'line_type', 'JASA');
                          handleItemChange(activeJobItemIndex, 'job_type_id', j.id);
                          handleItemChange(activeJobItemIndex, 'service_name', j.job_name);
                          handleItemChange(activeJobItemIndex, 'goods_id', '');
                          handleItemChange(activeJobItemIndex, 'estimated_name', undefined);
                          handleItemChange(activeJobItemIndex, 'brand', '');
                          handleItemChange(activeJobItemIndex, 'quantity', 1);
                          handleItemChange(activeJobItemIndex, 'unit_price', Number(j.hpp || 0));
                        }
                        setJobSearchOpen(false);
                        setActiveJobItemIndex(null);
                      }}
                      className={cn("cursor-pointer p-2 hover:bg-slate-100", blocked && "opacity-50")}
                    >
                      <Check
                        className={cn(
                          "mr-2 h-4 w-4",
                          activeJobItemIndex !== null && String((poItems[activeJobItemIndex] as any)?.job_type_id || '') === String(j.id)
                            ? "opacity-100"
                            : "opacity-0"
                        )}
                      />
                      <div className="flex flex-col">
                        <span className="font-medium">{j.job_name}</span>
                        <span className="text-xs text-muted-foreground">
                          {j.job_group || '-'} • HPP: {formatCurrency(Number(j.hpp || 0))}
                          {blocked ? ' • N/A' : ''}
                        </span>
                      </div>
                    </CommandItem>
                    );
                  })}
              </CommandGroup>
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>

      {/* Supplier Search Dialog - Radix Modal Sejajar dengan Form PO */}
      <Dialog open={supplierSearchOpen} onOpenChange={setSupplierSearchOpen}>
        <DialogContent className="sm:max-w-[600px] p-0 gap-0" style={{ zIndex: 100000 }}>
          <Command className="rounded-lg border shadow-md">
            <CommandInput
              placeholder="Cari supplier (nama/kontak/telp/kota)..."
              value={supplierSearchQuery}
              onValueChange={(val: string) => setSupplierSearchQuery(val)}
            />
            <CommandList className="max-h-[360px] overflow-y-auto">
              <CommandEmpty className="py-6 text-center text-sm">Supplier tidak ditemukan.</CommandEmpty>
              <CommandGroup heading="Supplier">
                {filteredSuppliers.map((s: any) => (
                  <CommandItem
                    key={s.id}
                    onSelect={() => {
                      handleSupplierSelect(s);
                      setSupplierSearchQuery('');
                    }}
                    className="cursor-pointer p-3 hover:bg-slate-100 border-b last:border-0 aria-selected:bg-slate-100"
                  >
                    <div className="flex flex-col w-full gap-1">
                      <div className="flex justify-between items-center">
                        <span className="font-bold text-sm">{s.name}</span>
                        <span className="text-[10px] text-muted-foreground">{s.city || '-'}</span>
                      </div>
                      <div className="flex justify-between items-center text-xs text-muted-foreground">
                        <span>{s.contact_person || '-'}</span>
                        <span>{s.phone || '-'}</span>
                      </div>
                      {s.address && (
                        <div className="text-[11px] text-slate-600 line-clamp-2">
                          {s.address}
                        </div>
                      )}
                    </div>
                    {formData.supplier_id === s.id && <Check className="ml-2 h-4 w-4 text-green-600" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </div>
  );
}
