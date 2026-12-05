import { useState, useEffect, useMemo, useRef, Fragment } from 'react';
import { supabase } from '@/lib/supabase';
import { getStartOfMonthInputValue, toDateInputValue } from '@/lib/utils';
import { format, parseISO } from 'date-fns';
import { toast } from 'sonner';
import * as XLSX from 'xlsx';

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { id as localeID } from 'date-fns/locale';
import { Loader2, FileDown, Calendar, Search } from 'lucide-react';

type ReportData = {
  id: number;
  tgl: string;
  no_po: string;
  supplier: string | null;
  kendaraan: string;
  nopol: string;
  no_wo: string;
  nama_barang: string | null;
  qty: number;
  diterima: number;
  status_bayar: string;
  harga_satuan: number;
  total: number;
  // Pendukung pengelompokan
  line_type: string;
  group_sparepart: string | null;
  job_group: string | null;
  service_group: string | null;
  vehicle_type: string | null;
};

type SummaryRow = {
  key: string;
  name: string;
  unit: string | null;
  totalQty: number;
  lastPrice: number;
  lastDate: string;
  lastKey: string;
  maxPrice: number;
  vehicleGroups: string[];
  itemSejenis: string;
  totalValue: number; // Total pembelian (qty x harga) per item
};

function normalizeText(input: unknown) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesSearch(row: ReportData, rawQuery: string) {
  const q = normalizeText(rawQuery);
  if (!q) return true;

  const tokens = q.split(' ').filter(Boolean);
  const haystack = normalizeText(
    [
      row.no_po,
      row.supplier,
      row.kendaraan,
      row.nopol,
      row.no_wo,
      row.nama_barang,
    ].filter(Boolean).join(' ')
  );

  return tokens.every(t => haystack.includes(t));
}

// ===== Helper pengelompokan laporan rincian pembelian =====
// Level 1: Group Kendaraan (R2/R4).
// Prioritas: mapping Master Data Barang (group_sparepart) / Master Data Jasa (job_group)
//            -> fallback jenis kendaraan pada PO (service_group / vehicle_type).
function resolveVehicleGroup(row: ReportData): string {
  const lineType = String(row.line_type || '').toUpperCase();
  if (lineType === 'JASA') {
    const jobGrp = String(row.job_group || '').toUpperCase();
    if (jobGrp.includes('R4')) return 'R4';
    if (jobGrp.includes('R2')) return 'R2';
  } else {
    const grp = String(row.group_sparepart || '').toUpperCase();
    if (grp === 'R4') return 'R4';
    if (grp === 'R2' || grp === 'R2_KECIL') return 'R2';
  }
  // Fallback: jenis kendaraan pada PO
  const sg = String(row.service_group || '').toUpperCase();
  if (sg.includes('R4')) return 'R4';
  if (sg.includes('R2')) return 'R2';
  const vt = String(row.vehicle_type || '').toUpperCase();
  if (vt.includes('R4') || vt.includes('MOBIL') || vt.includes('CAR') || vt.includes('PICKUP') || vt.includes('TRUCK')) return 'R4';
  if (vt.includes('R2') || vt.includes('MOTOR') || vt.includes('BIKE')) return 'R2';
  return '-';
}

// Level 2: Group Item Sejenis - gabung item sama meski merek berbeda
// (mis. "Accu GS Astra", "Accu Yuasa", "Accu Incoe" -> "Accu").
function resolveItemSejenis(row: ReportData): string {
  const name = String(row.nama_barang || '').trim();
  if (!name || name === '-') return '-';
  const firstWord = name.split(/\s+/)[0] || name;
  return firstWord;
}

type GroupedItemRow = {
  itemKey: string;
  rows: ReportData[];
  totalQty: number;
  totalValue: number;
};

type GroupedVehicle = {
  vehicleKey: string;
  items: GroupedItemRow[];
  totalQty: number;
  totalValue: number;
  rowCount: number;
};

function vehicleGroupOrder(key: string) {
  const u = String(key || '').toUpperCase();
  if (u === 'R2') return 0;
  if (u === 'R4') return 1;
  return 2; // lainnya di belakang
}

// Susun data terkelompok: Level 1 (R2/R4) -> Level 2 (group item sejenis) -> Level 3 (qty desc)
function buildGroupedRows(rows: ReportData[]): GroupedVehicle[] {
  const vMap = new Map<string, Map<string, ReportData[]>>();
  rows.forEach((r) => {
    const vKey = resolveVehicleGroup(r) || '-';
    const iKey = resolveItemSejenis(r) || '-';
    if (!vMap.has(vKey)) vMap.set(vKey, new Map());
    const iMap = vMap.get(vKey)!;
    if (!iMap.has(iKey)) iMap.set(iKey, []);
    iMap.get(iKey)!.push(r);
  });

  const out: GroupedVehicle[] = [];
  Array.from(vMap.entries())
    .sort((a, b) => {
      const oa = vehicleGroupOrder(a[0]);
      const ob = vehicleGroupOrder(b[0]);
      if (oa !== ob) return oa - ob;
      return String(a[0]).localeCompare(String(b[0]));
    })
    .forEach(([vKey, iMap]) => {
      const items: GroupedItemRow[] = Array.from(iMap.entries())
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) // Level 2: abjad group item
        .map(([iKey, itemRows]) => {
          // Level 3: qty tertinggi -> terendah
          const sortedRows = [...itemRows].sort(
            (a, b) => Number(b.qty || 0) - Number(a.qty || 0) || String(a.nama_barang || '').localeCompare(String(b.nama_barang || ''))
          );
          return {
            itemKey: iKey,
            rows: sortedRows,
            totalQty: sortedRows.reduce((s, r) => s + Number(r.qty || 0), 0),
            totalValue: sortedRows.reduce((s, r) => s + Number(r.total || 0), 0),
          };
        });
      out.push({
        vehicleKey: vKey,
        items,
        totalQty: items.reduce((s, i) => s + i.totalQty, 0),
        totalValue: items.reduce((s, i) => s + i.totalValue, 0),
        rowCount: items.reduce((s, i) => s + i.rows.length, 0),
      });
    });
  return out;
}

function GroupBadge({ group }: { group: string }) {
  const g = String(group || '-').toUpperCase();
  return (
    <span
      className={`inline-block px-1.5 py-0.5 text-[11px] font-semibold rounded ${
        g === 'R4' ? 'bg-orange-100 text-orange-700' :
        g === 'R2' ? 'bg-emerald-100 text-emerald-700' :
        'bg-gray-100 text-gray-600'
      }`}
    >
      {group || '-'}
    </span>
  );
}

function DetailRow({ item }: { item: ReportData }) {
  return (
    <TableRow key={item.id}>
      <TableCell>{format(parseISO(item.tgl), 'dd-MM-yy', { locale: localeID })}</TableCell>
      <TableCell>{item.no_po}</TableCell>
      <TableCell>{item.supplier}</TableCell>
      <TableCell>{item.kendaraan}</TableCell>
      <TableCell>{item.nopol}</TableCell>
      <TableCell>{item.no_wo}</TableCell>
      <TableCell>{item.nama_barang}</TableCell>
      <TableCell><GroupBadge group={resolveVehicleGroup(item)} /></TableCell>
      <TableCell className="text-right">{item.qty}</TableCell>
      <TableCell className="text-right">{item.diterima}</TableCell>
      <TableCell>
        <span className={`px-2 py-1 text-xs font-medium rounded-full ${
          item.status_bayar === 'Lunas' ? 'bg-green-100 text-green-800' :
          item.status_bayar === 'Bayar Sebagian' ? 'bg-yellow-100 text-yellow-800' :
          item.status_bayar === 'Belum Lunas' ? 'bg-red-100 text-red-800' :
          'bg-gray-100 text-gray-800'
        }`}>
          {item.status_bayar}
        </span>
      </TableCell>
      <TableCell className="text-right">{new Intl.NumberFormat('id-ID').format(item.harga_satuan)}</TableCell>
      <TableCell className="text-right">{new Intl.NumberFormat('id-ID').format(item.total)}</TableCell>
    </TableRow>
  );
}

// Baris header group + seluruh baris item di dalamnya (Level 1 -> Level 2 -> Level 3)
function GroupedDetailRows({ vg }: { vg: GroupedVehicle }) {
  return (
    <>
      {/* Level 1: Group Kendaraan (R2/R4) */}
      <TableRow className="bg-blue-700 hover:bg-blue-700">
        <TableCell colSpan={7} className="text-white font-bold text-[13px]">
          GROUP KENDARAAN: {vg.vehicleKey}
          <span className="ml-2 text-[11px] font-normal text-blue-100">({vg.rowCount} baris item)</span>
        </TableCell>
        <TableCell className="text-center">
          <GroupBadge group={vg.vehicleKey} />
        </TableCell>
        <TableCell colSpan={2} className="text-center text-white font-bold text-[13px]">
          Qty: {vg.totalQty}
        </TableCell>
        <TableCell colSpan={2} className="text-white text-[11px] font-normal text-blue-100">
          {vg.items.length} item sejenis
        </TableCell>
        <TableCell className="text-right text-white font-bold text-[13px]">
          {new Intl.NumberFormat('id-ID').format(vg.totalValue)}
        </TableCell>
      </TableRow>
      {vg.items.map((ig) => (
        <Fragment key={`ig-${vg.vehicleKey}-${ig.itemKey}`}>
          {/* Level 2: Group Item Sejenis */}
          <TableRow className="bg-slate-200 hover:bg-slate-200">
            <TableCell colSpan={7} className="font-semibold text-slate-800 text-[13px]">
              <span className="mr-1 text-slate-500">▸</span>{ig.itemKey}
              <span className="ml-2 text-[11px] font-normal text-slate-500">({ig.rows.length} baris)</span>
            </TableCell>
            <TableCell className="text-center">
              <GroupBadge group={vg.vehicleKey} />
            </TableCell>
            <TableCell colSpan={2} className="text-center font-semibold text-slate-800 text-[13px]">
              Qty: {ig.totalQty}
            </TableCell>
            <TableCell colSpan={2} />
            <TableCell className="text-right font-semibold text-slate-800 text-[13px]">
              {new Intl.NumberFormat('id-ID').format(ig.totalValue)}
            </TableCell>
          </TableRow>
          {/* Level 3: baris item, qty tertinggi -> terendah */}
          {ig.rows.map((item) => (
            <DetailRow key={`${vg.vehicleKey}-${ig.itemKey}-${item.id}`} item={item} />
          ))}
        </Fragment>
      ))}
    </>
  );
}

export default function PurchaseOrderDetailReport() {
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [data, setData] = useState<ReportData[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeTab, setActiveTab] = useState<'detail' | 'summary'>('detail');
  const [detailView, setDetailView] = useState<'GROUP' | 'DETAIL'>('GROUP');
  const [summaryData, setSummaryData] = useState<SummaryRow[]>([]);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryLoaded, setSummaryLoaded] = useState(false);
  const [dateRange, setDateRange] = useState({
    start: getStartOfMonthInputValue(),
    end: toDateInputValue(),
  });
  const [currentPage, setCurrentPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const ITEMS_PER_PAGE = 50;
  const isInitialMount = useRef(true);

  useEffect(() => {
    // Skip initial mount, user will click button to load first.
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }

    const handler = setTimeout(() => {
      fetchData(1);
    }, 500); // Debounce search input

    return () => {
      clearTimeout(handler);
    };
  }, [searchQuery]);

  async function fetchData(page = 1, fetchAll = false) {
    if (!dateRange?.start || !dateRange?.end) {
      toast.error('Silakan pilih rentang tanggal terlebih dahulu.');
      return;
    }

    const hasSearch = normalizeText(searchQuery).length > 0;
    // Mode Kelompokkan butuh seluruh baris agar urutan & subtotal antar halaman konsisten.
    const useAll = fetchAll || detailView === 'GROUP';
    setLoading(true);
    setCurrentPage(hasSearch || useAll ? 1 : page);
    if (page === 1) {
      setData([]);
      setTotalPages(0);
    }

    try {
      const startDate = dateRange.start;
      const endDate = dateRange.end;
      const startTs = `${startDate}T00:00:00`;
      const endTs = `${endDate}T23:59:59.999`;

      const from = hasSearch || useAll ? 0 : (page - 1) * ITEMS_PER_PAGE;
      const to = hasSearch ? 4999 : useAll ? 9999 : from + ITEMS_PER_PAGE - 1;

      // 1. Main query for PO Items, POs, Suppliers, and Goods
      let poQuery = supabase
        .from('purchase_order_items')
        .select(`
          *,
          purchase_orders!inner(*, suppliers:supplier_id(name)),
          goods(name, group_sparepart),
          job_types:job_type_id(job_name, job_group)
        `, { count: 'exact' })
        .or(
          `and(po_date.gte.${startDate},po_date.lte.${endDate}),and(po_date.is.null,created_at.gte.${startTs},created_at.lte.${endTs})`,
          { foreignTable: 'purchase_orders' }
        )
        .order('po_date', { foreignTable: 'purchase_orders', ascending: false })
        .order('created_at', { foreignTable: 'purchase_orders', ascending: false })
        .range(from, to);

      const { data: poItems, error: poError, count: totalCount } = await poQuery;

      if (poError) throw poError;

      if (page === 1) {
        if (hasSearch || useAll) {
          setTotalPages(1);
        } else {
        setTotalPages(totalCount ? Math.ceil(totalCount / ITEMS_PER_PAGE) : 0);
        }
      }

      if (!poItems || poItems.length === 0) {
        if (page === 1) {
          setData([]);
          toast.info('Tidak ada data ditemukan untuk rentang tanggal yang dipilih.');
        }
        setLoading(false);
        return;
      }

      const poIds = [...new Set(poItems.map(item => item.purchase_orders.id))];
      const workOrderIds = [...new Set(poItems.map(item => item.purchase_orders.work_order_id).filter(Boolean))];

      // 2. Fetch related data in parallel
      const [
        { data: receipts, error: receiptError },
        { data: invoices, error: invoiceError },
        { data: workOrdersResult, error: woError }
      ] = await Promise.all([
        supabase.from('goods_receipts').select('po_id, items:goods_receipt_items(goods_id, quantity_received)').in('po_id', poIds),
        supabase.from('purchase_invoices').select('po_id, status').in('po_id', poIds),
        supabase.from('work_orders').select('id, wo_number, vehicle_entries(service_group, vehicles(id, license_plate, brand_type, vehicle_type))').in('id', workOrderIds)
      ]);

      if (receiptError) throw receiptError;
      if (invoiceError) throw invoiceError;
      if (woError) throw woError;
      
      // 3. Create maps for efficient data lookup
      const receivedQtyMap = new Map<string, number>();
      receipts?.forEach(receipt => {
        if (!receipt.po_id) return;
        receipt.items.forEach(item => {
          const key = `${receipt.po_id}-${item.goods_id}`;
          receivedQtyMap.set(key, (receivedQtyMap.get(key) || 0) + item.quantity_received);
        });
      });

      const paymentStatusMap = new Map<number, string>();
      invoices?.forEach(inv => paymentStatusMap.set(inv.po_id, inv.status));

      const workOrderMap = new Map(workOrdersResult?.map(wo => [wo.id, wo]));

      const getStatusBayar = (poStatusRaw: any, paymentStatus: any) => {
        const poStatus = String(poStatusRaw || '').toUpperCase();
        if (poStatus.startsWith('RETURNED') || poStatus === 'RETUR') return 'Diretur';
        if (paymentStatus === 'PAID') return 'Lunas';
        if (paymentStatus === 'PARTIAL') return 'Bayar Sebagian';
        if (paymentStatus) return 'Belum Lunas';
        return 'Belum Ditagih';
      };

      // 4. Combine all data
      const combinedData = poItems.map(item => {
        const po = item.purchase_orders;
        if (!po) return null;

        const workOrder = (po.work_order_id ? workOrderMap.get(po.work_order_id) : null) as any;
        const ve = Array.isArray((workOrder as any)?.vehicle_entries) ? (workOrder as any).vehicle_entries[0] : (workOrder as any)?.vehicle_entries;
        const vehicle = Array.isArray(ve?.vehicles) ? ve.vehicles[0] : ve?.vehicles;
        const paymentStatus = paymentStatusMap.get(po.id);

        const statusBayar = getStatusBayar(po.status, paymentStatus);

        const receivedQty = receivedQtyMap.get(`${po.id}-${item.goods_id}`) || 0;

        return {
          id: item.id,
          tgl: po.po_date || po.created_at,
          no_po: po.po_number,
          supplier: po.suppliers?.name || '-',
          kendaraan: vehicle?.brand_type || '-',
          nopol: vehicle?.license_plate || '-',
          no_wo: workOrder?.wo_number || '-',
          nama_barang: item.goods?.name || item.service_name || '-',
          qty: item.quantity,
          diterima: receivedQty,
          status_bayar: statusBayar,
          harga_satuan: item.unit_price,
          total: item.total_price,
          line_type: String(item.line_type || (item.job_type_id ? 'JASA' : 'PART')),
          group_sparepart: item.goods?.group_sparepart || null,
          job_group: item.job_types?.job_group || null,
          service_group: ve?.service_group || null,
          vehicle_type: vehicle?.vehicle_type || null,
        };
      }).filter(Boolean) as ReportData[];

      // Search filtering is now more comprehensive and done on the client-side
      const finalData = combinedData.filter(d => matchesSearch(d, searchQuery));

      setData(finalData);
    } catch (error: any) {
      console.error("Error fetching detailed PO report:", error);
      toast.error('Gagal memuat laporan: ' + error.message);
      setData([]);
    } finally {
      setLoading(false);
    }
  }

  async function fetchSummary() {
    if (!dateRange?.start || !dateRange?.end) {
      toast.error('Silakan pilih rentang tanggal terlebih dahulu.');
      return;
    }

    setSummaryLoading(true);
    setSummaryLoaded(true);

    try {
      const startDate = dateRange.start;
      const endDate = dateRange.end;
      const startTs = `${startDate}T00:00:00`;
      const endTs = `${endDate}T23:59:59.999`;
      const pageSize = 1000;
      const allItems: any[] = [];
      let from = 0;

      // Ambil semua item PO dalam rentang secara bertahap agar tidak terpotong limit.
      while (true) {
        const { data: rows, error } = await supabase
          .from('purchase_order_items')
          .select(`
            id,
            goods_id,
            line_type,
            quantity,
            unit_price,
            total_price,
            goods(name, unit, group_sparepart),
            purchase_orders!inner(id, po_date, created_at, work_order_id)
          `)
          .or(
            `and(po_date.gte.${startDate},po_date.lte.${endDate}),and(po_date.is.null,created_at.gte.${startTs},created_at.lte.${endTs})`,
            { foreignTable: 'purchase_orders' }
          )
          .order('id', { ascending: true })
          .range(from, from + pageSize - 1);

        if (error) throw error;
        const batch = (rows || []) as any[];
        allItems.push(...batch);
        if (batch.length < pageSize) break;
        from += pageSize;
      }

      // Peta WO -> service_group / vehicle_type (untuk fallback group kendaraan R2/R4)
      const woIds = [...new Set(allItems.map((i) => i?.purchase_orders?.work_order_id).filter(Boolean))] as string[];
      const woGroupMap = new Map<string, { service_group: string | null; vehicle_type: string | null }>();
      if (woIds.length > 0) {
        const { data: woRows, error: woErr } = await supabase
          .from('work_orders')
          .select('id, vehicle_entries(service_group, vehicles(vehicle_type))')
          .in('id', woIds);
        if (woErr) throw woErr;
        (woRows || []).forEach((wo: any) => {
          const ve = Array.isArray(wo?.vehicle_entries) ? wo.vehicle_entries[0] : wo?.vehicle_entries;
          const vehicle = Array.isArray(ve?.vehicles) ? ve.vehicles[0] : ve?.vehicles;
          woGroupMap.set(wo.id, {
            service_group: ve?.service_group || null,
            vehicle_type: vehicle?.vehicle_type || null,
          });
        });
      }

      const map = new Map<string, SummaryRow>();

      allItems.forEach((item) => {
        // Summary hanya untuk sparepart (baris jasa tidak dihitung).
        const lineType = String(item?.line_type || 'PART').toUpperCase();
        if (lineType === 'JASA') return;

        const name = String(item?.goods?.name || '').trim();
        if (!name) return;

        const qty = Number(item?.quantity || 0);
        const price = Number(item?.unit_price || 0);
        const lineTotal = Number(item?.total_price || 0) || qty * price;
        const po = item?.purchase_orders;
        const dateKey = `${po?.po_date ?? ''}|${po?.created_at ?? ''}`;
        const key = String(item?.goods_id || name.toLowerCase());

        // Group kendaraan: prioritas master barang, fallback jenis kendaraan pada PO/WO
        const woGroup = po?.work_order_id ? woGroupMap.get(po.work_order_id) : null;
        const group = resolveVehicleGroup({
          line_type: lineType,
          group_sparepart: item?.goods?.group_sparepart || null,
          job_group: null,
          service_group: woGroup?.service_group || null,
          vehicle_type: woGroup?.vehicle_type || null,
        } as ReportData);
        const itemSejenis = resolveItemSejenis({ nama_barang: name } as ReportData);

        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            key,
            name,
            unit: item?.goods?.unit ?? null,
            totalQty: qty,
            lastPrice: price,
            lastDate: String(po?.po_date || po?.created_at || ''),
            lastKey: dateKey,
            maxPrice: price,
            vehicleGroups: [group],
            itemSejenis,
            totalValue: lineTotal,
          });
          return;
        }

        existing.totalQty += qty;
        existing.totalValue += lineTotal;
        existing.maxPrice = Math.max(existing.maxPrice, price);
        if (!existing.vehicleGroups.includes(group)) existing.vehicleGroups.push(group);

        // Harga pembelian terakhir = harga dari PO terbaru (po_date, lalu created_at).
        if (dateKey > existing.lastKey) {
          existing.lastPrice = price;
          existing.lastDate = String(po?.po_date || po?.created_at || '');
          existing.lastKey = dateKey;
        }
      });

      const rows = Array.from(map.values()).sort((a, b) =>
        a.name.localeCompare(b.name, 'id', { sensitivity: 'base' })
      );

      setSummaryData(rows);
    } catch (error: any) {
      console.error('Error fetching purchase summary:', error);
      toast.error('Gagal memuat summary pembelian: ' + String(error?.message || error));
      setSummaryData([]);
    } finally {
      setSummaryLoading(false);
    }
  }

  async function fetchAllDataForExport() {
    if (!dateRange?.start || !dateRange?.end) {
      toast.error('Silakan pilih rentang tanggal terlebih dahulu.');
      return null;
    }
  
    try {
      let poQuery = supabase
        .from('purchase_order_items')
        .select(`
          *,
          purchase_orders!inner(*, suppliers:supplier_id(name)),
          goods(name, group_sparepart),
          job_types:job_type_id(job_name, job_group)
        `)
        .or(
          `and(po_date.gte.${dateRange.start},po_date.lte.${dateRange.end}),and(po_date.is.null,created_at.gte.${dateRange.start}T00:00:00,created_at.lte.${dateRange.end}T23:59:59.999)`,
          { foreignTable: 'purchase_orders' }
        )
        .order('po_date', { foreignTable: 'purchase_orders', ascending: false })
        .order('created_at', { foreignTable: 'purchase_orders', ascending: false });

      const { data: poItems, error: poError } = await poQuery;
  
      if (poError) throw poError;
      if (!poItems || poItems.length === 0) return [];
  
      const poIds = [...new Set(poItems.map(item => item.purchase_orders.id))];
      const workOrderIds = [...new Set(poItems.map(item => item.purchase_orders.work_order_id).filter(Boolean))];

      const [
        { data: receipts, error: receiptError },
        { data: invoices, error: invoiceError },
        { data: workOrdersResult, error: woError }
      ] = await Promise.all([
        supabase.from('goods_receipts').select('po_id, items:goods_receipt_items(goods_id, quantity_received)').in('po_id', poIds),
        supabase.from('purchase_invoices').select('po_id, status').in('po_id', poIds),
        supabase.from('work_orders').select('id, wo_number, vehicle_entries(service_group, vehicles(id, license_plate, brand_type, vehicle_type))').in('id', workOrderIds)
      ]);

      if (receiptError) throw receiptError;
      if (invoiceError) throw invoiceError;
      if (woError) throw woError;

      const receivedQtyMap = new Map<string, number>();
      receipts?.forEach(receipt => {
        if (!receipt.po_id) return;
        receipt.items.forEach(item => {
          const key = `${receipt.po_id}-${item.goods_id}`;
          receivedQtyMap.set(key, (receivedQtyMap.get(key) || 0) + item.quantity_received);
        });
      });

      const paymentStatusMap = new Map<number, string>();
      invoices?.forEach(inv => paymentStatusMap.set(inv.po_id, inv.status));

      const workOrderMap = new Map(workOrdersResult?.map(wo => [wo.id, wo]));

      const getStatusBayar = (poStatusRaw: any, paymentStatus: any) => {
        const poStatus = String(poStatusRaw || '').toUpperCase();
        if (poStatus.startsWith('RETURNED') || poStatus === 'RETUR') return 'Diretur';
        if (paymentStatus === 'PAID') return 'Lunas';
        if (paymentStatus === 'PARTIAL') return 'Bayar Sebagian';
        if (paymentStatus) return 'Belum Lunas';
        return 'Belum Ditagih';
      };

      const combinedData = poItems.map(item => {
        const po = item.purchase_orders;
        if (!po) return null;

        const workOrder = (po.work_order_id ? workOrderMap.get(po.work_order_id) : null) as any;
        const ve = Array.isArray((workOrder as any)?.vehicle_entries) ? (workOrder as any).vehicle_entries[0] : (workOrder as any)?.vehicle_entries;
        const vehicle = Array.isArray(ve?.vehicles) ? ve.vehicles[0] : ve?.vehicles;
        const paymentStatus = paymentStatusMap.get(po.id);

        const statusBayar = getStatusBayar(po.status, paymentStatus);

        const receivedQty = receivedQtyMap.get(`${po.id}-${item.goods_id}`) || 0;

        return {
          id: item.id,
          tgl: po.po_date || po.created_at,
          no_po: po.po_number,
          supplier: po.suppliers?.name || '-',
          kendaraan: vehicle?.brand_type || '-',
          nopol: vehicle?.license_plate || '-',
          no_wo: workOrder?.wo_number || '-',
          nama_barang: item.goods?.name || item.service_name || '-',
          qty: item.quantity,
          diterima: receivedQty,
          status_bayar: statusBayar,
          harga_satuan: item.unit_price,
          total: item.total_price,
          line_type: String(item.line_type || (item.job_type_id ? 'JASA' : 'PART')),
          group_sparepart: item.goods?.group_sparepart || null,
          job_group: item.job_types?.job_group || null,
          service_group: ve?.service_group || null,
          vehicle_type: vehicle?.vehicle_type || null,
        };
      }).filter(Boolean) as ReportData[];

      const finalData = combinedData.filter(d => matchesSearch(d, searchQuery));
  
      return finalData;
    } catch (error: any) {
      console.error("Error fetching all data for export:", error);
      toast.error('Gagal mengambil data untuk ekspor: ' + error.message);
      return null;
    }
  }

  const handleExport = async () => {
    if (data.length === 0 && totalPages === 0) {
      toast.warning('Tidak ada data untuk diekspor pada rentang tanggal ini.');
      return;
    }

    setExporting(true);
    toast.info('Mempersiapkan data untuk ekspor... Ini mungkin memakan waktu beberapa saat.');

    const allData = await fetchAllDataForExport();

    if (allData === null) {
      setExporting(false);
      return;
    }

    if (allData.length === 0) {
        toast.warning('Tidak ada data untuk diekspor.');
        setExporting(false);
        return;
    }

    const formattedData = allData.map(item => ({
      'Group Kendaraan': resolveVehicleGroup(item),
      'Group Item Sejenis': resolveItemSejenis(item),
      'Tgl': format(parseISO(item.tgl), 'dd-MM-yyyy'),
      'No. PO': item.no_po,
      'Supplier': item.supplier,
      'Kendaraan': item.kendaraan,
      'Nopol': item.nopol,
      'No. WO': item.no_wo,
      'Nama Barang': item.nama_barang,
      'Qty': item.qty,
      'Diterima': item.diterima,
      'Status Bayar': item.status_bayar,
      'Harga Beli / Item': item.harga_satuan,
      'Total Beli': item.total,
    }));

    // Mode Kelompokkan: urutkan Level 1 (R2/R4) -> Level 2 (group item sejenis) -> Level 3 (qty desc)
    if (detailView === 'GROUP') {
      formattedData.sort((a, b) => {
        const va = String(a['Group Kendaraan'] || '-');
        const vb = String(b['Group Kendaraan'] || '-');
        const oa = vehicleGroupOrder(va);
        const ob = vehicleGroupOrder(vb);
        if (oa !== ob) return oa - ob;
        const ca = va.localeCompare(vb);
        if (ca !== 0) return ca;
        const ia = String(a['Group Item Sejenis'] || '-');
        const ib = String(b['Group Item Sejenis'] || '-');
        const ci = ia.localeCompare(ib);
        if (ci !== 0) return ci;
        return Number(b['Qty'] || 0) - Number(a['Qty'] || 0);
      });
    }

    const worksheet = XLSX.utils.json_to_sheet(formattedData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Rincian Pembelian Detail');

    const colWidths = Object.keys(formattedData[0]).map(key => ({
      wch: Math.max(key.length, ...formattedData.map(row => String(row[key as keyof typeof row]).length)) + 2
    }));
    worksheet['!cols'] = colWidths;

    XLSX.writeFile(workbook, 'Laporan_Rincian_Pembelian_Detail_Lengkap.xlsx');
    setExporting(false);
  };

  const handleTabChange = (value: string) => {
    const next = value === 'summary' ? 'summary' : 'detail';
    setActiveTab(next);
    if (next === 'summary' && !summaryLoaded && !summaryLoading) {
      fetchSummary();
    }
  };

  const handleShow = () => {
    fetchData(1, detailView === 'GROUP');
    setSummaryData([]);
    setSummaryLoaded(false);
    if (activeTab === 'summary') {
      fetchSummary();
    }
  };

  const handleDetailViewChange = (next: 'GROUP' | 'DETAIL') => {
    if (next === detailView) return;
    setDetailView(next);
    // Ambil ulang dengan mode yang sesuai (GROUP = semua baris, DETAIL = berpaginasi)
    fetchData(1, next === 'GROUP');
  };

  const filteredSummary = useMemo(() => {
    const q = normalizeText(searchQuery);
    if (!q) return summaryData;
    return summaryData.filter((row) => normalizeText(row.name).includes(q));
  }, [summaryData, searchQuery]);

  const totalSummaryQty = useMemo(() => {
    return filteredSummary.reduce((acc, row) => acc + row.totalQty, 0);
  }, [filteredSummary]);

  const totalSummaryValue = useMemo(() => {
    return filteredSummary.reduce((acc, row) => acc + row.totalValue, 0);
  }, [filteredSummary]);

  // ===== Data turunan: mode Kelompokkan pada tab Rincian (Detail) =====
  const groupedDetail = useMemo(() => buildGroupedRows(data), [data]);
  const groupedDetailRowCount = useMemo(() => groupedDetail.reduce((s, v) => s + v.rowCount, 0), [groupedDetail]);

  // ===== Analisa Summary: Group R2/R4, Item Sejenis, Top 3 Qty Tertinggi =====
  const summaryByVehicleGroup = useMemo(() => {
    const m = new Map<string, { key: string; itemCount: number; totalQty: number }>();
    filteredSummary.forEach((row) => {
      (row.vehicleGroups.length > 0 ? row.vehicleGroups : ['-']).forEach((g) => {
        const cur = m.get(g) || { key: g, itemCount: 0, totalQty: 0 };
        cur.itemCount += 1;
        cur.totalQty += row.totalQty;
        m.set(g, cur);
      });
    });
    return Array.from(m.values()).sort((a, b) => vehicleGroupOrder(a.key) - vehicleGroupOrder(b.key) || a.key.localeCompare(b.key));
  }, [filteredSummary]);

  const summaryByItemSimilar = useMemo(() => {
    const m = new Map<string, { key: string; totalQty: number; parts: number }>();
    filteredSummary.forEach((row) => {
      const k = row.itemSejenis || row.name;
      const cur = m.get(k) || { key: k, totalQty: 0, parts: 0 };
      cur.totalQty += row.totalQty;
      cur.parts += 1;
      m.set(k, cur);
    });
    return Array.from(m.values()).sort((a, b) => b.totalQty - a.totalQty || a.key.localeCompare(b.key));
  }, [filteredSummary]);

  const summaryTop3Qty = useMemo(() => {
    return [...filteredSummary].sort((a, b) => b.totalQty - a.totalQty || a.name.localeCompare(b.name)).slice(0, 3);
  }, [filteredSummary]);

  const handleExportSummary = () => {
    if (filteredSummary.length === 0) {
      toast.warning('Tidak ada data summary untuk diekspor.');
      return;
    }

    const formattedData = filteredSummary.map((row) => ({
      'Nama Part': row.name,
      'Group Kendaraan': row.vehicleGroups.join(', ') || '-',
      'Item Sejenis': row.itemSejenis,
      'Total Qty': row.totalQty,
      'Satuan': row.unit || '-',
      'Harga Beli (Satuan)': row.lastPrice,
      'Total Pembelian': row.totalValue,
      'Harga Pembelian Terakhir': row.lastPrice,
      'Harga Pembelian Tertinggi': row.maxPrice,
      'Terakhir Dibeli': row.lastDate ? format(parseISO(row.lastDate), 'dd-MM-yyyy') : '-',
    }));

    const worksheet = XLSX.utils.json_to_sheet(formattedData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Summary Pembelian');
    worksheet['!cols'] = [
      { wch: 40 },
      { wch: 18 },
      { wch: 20 },
      { wch: 10 },
      { wch: 10 },
      { wch: 20 },
      { wch: 20 },
      { wch: 24 },
      { wch: 24 },
      { wch: 16 },
    ];
    XLSX.writeFile(workbook, `Summary_Pembelian_${dateRange.start}_sd_${dateRange.end}.xlsx`);
  };

  const totalPembelian = useMemo(() => {
    return data.reduce((acc, item) => acc + item.total, 0);
  }, [data]);

  return (
    <Card className="animate-in fade-in duration-500">
      <CardHeader>
        <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
          <div>
            <CardTitle className="text-2xl">Laporan Rincian Pembelian (Detail)</CardTitle>
            <p className="text-sm text-muted-foreground mt-1">Menampilkan semua item dari setiap Purchase Order.</p>
          </div>
          <div className="flex flex-col sm:flex-row items-center gap-2 w-full md:w-auto">
            <Button onClick={handleExport} variant="outline" disabled={exporting || (data.length === 0 && totalPages === 0)} className="w-full sm:w-auto">
              {exporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <FileDown className="mr-2 h-4 w-4" />}
              Ekspor Semua
            </Button>
          </div>
        </div>
        <div className="flex flex-col md:flex-row md:items-center gap-2 mt-4">
          <div className="flex items-center gap-2 bg-white border border-gray-300 p-1.5 rounded-md shadow-sm flex-grow">
             <Calendar className="h-4 w-4 text-gray-500 ml-2" />
             <Input type="date" className="border-0 h-9 w-36 focus-visible:ring-0 cursor-pointer" value={dateRange.start} onChange={e => setDateRange({...dateRange, start: e.target.value})} />
             <span className="text-gray-400 font-medium">-</span>
             <Input type="date" className="border-0 h-9 w-36 focus-visible:ring-0 cursor-pointer" value={dateRange.end} onChange={e => setDateRange({...dateRange, end: e.target.value})} />
          </div>
          <div className="relative flex-grow">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-gray-500" />
            <Input
              placeholder="Cari nopol, po, wo, kendaraan, barang, supplier..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="pl-10 w-full"
            />
          </div>
          <Button onClick={handleShow} disabled={loading} className="w-full md:w-auto">
            {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Tampilkan
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3">
            <TabsList>
              <TabsTrigger value="detail">Rincian (Detail)</TabsTrigger>
              <TabsTrigger value="summary">Summary Pembelian</TabsTrigger>
            </TabsList>
            {activeTab === 'summary' && (
              <Button
                onClick={handleExportSummary}
                variant="outline"
                size="sm"
                disabled={summaryLoading || filteredSummary.length === 0}
              >
                <FileDown className="mr-2 h-4 w-4" />
                Ekspor Summary
              </Button>
            )}
          </div>

          <TabsContent value="detail">
            {loading && currentPage === 1 ? (
              <div className="flex justify-center items-center h-64">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3 text-sm text-muted-foreground">
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-1 rounded-md border border-gray-300 bg-white p-1">
                  <Button
                    type="button"
                    variant={detailView === 'GROUP' ? 'default' : 'ghost'}
                    size="sm"
                    className="h-7 px-3 text-xs"
                    onClick={() => handleDetailViewChange('GROUP')}
                  >
                    Kelompokkan
                  </Button>
                  <Button
                    type="button"
                    variant={detailView === 'DETAIL' ? 'default' : 'ghost'}
                    size="sm"
                    className="h-7 px-3 text-xs"
                    onClick={() => handleDetailViewChange('DETAIL')}
                  >
                    Rincian Detail
                  </Button>
                </div>
                <div>
                  Hasil: {detailView === 'GROUP' ? groupedDetailRowCount : data.length} baris
                  {normalizeText(searchQuery).length > 0 ? ' (mode pencarian, ambil max 5000 baris)' : ''}
                  {detailView === 'GROUP' ? ` • ${groupedDetail.length} group kendaraan` : ''}
                </div>
              </div>
              <div className="sm:text-right">Tanggal PO: {dateRange.start} s/d {dateRange.end}</div>
            </div>
            <div className="rounded-md border overflow-hidden">
              <Table>
                <TableHeader className="bg-slate-50">
                  <TableRow>
                    <TableHead className="w-[100px]">Tgl</TableHead>
                    <TableHead className="min-w-[150px]">No. PO</TableHead>
                    <TableHead className="min-w-[200px]">Supplier</TableHead>
                    <TableHead className="min-w-[150px]">Kendaraan</TableHead>
                    <TableHead className="min-w-[120px]">Nopol</TableHead>
                    <TableHead className="min-w-[150px]">No. WO</TableHead>
                    <TableHead className="min-w-[250px]">Nama Barang</TableHead>
                    <TableHead className="w-[90px] text-center">Group</TableHead>
                    <TableHead className="w-[80px] text-right">Qty</TableHead>
                    <TableHead className="w-[80px] text-right">Diterima</TableHead>
                    <TableHead className="w-[120px]">Status Bayar</TableHead>
                    <TableHead className="w-[150px] text-right">Harga Beli / Item</TableHead>
                    <TableHead className="w-[150px] text-right">Total Beli (Qty × Harga)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={13} className="text-center h-24">
                        Tidak ada data.
                      </TableCell>
                    </TableRow>
                  ) : detailView === 'GROUP' ? (
                    groupedDetail.map((vg) => (
                      <GroupedDetailRows key={`vg-${vg.vehicleKey}`} vg={vg} />
                    ))
                  ) : (
                    data.map((item) => (
                      <DetailRow key={item.id} item={item} />
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            {detailView === 'DETAIL' && totalPages > 1 && (
              <div className="flex items-center justify-between mt-4">
                <div className="text-sm text-muted-foreground">
                  Halaman {currentPage} dari {totalPages}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => fetchData(currentPage - 1)}
                    disabled={currentPage <= 1 || loading}
                  >
                    Sebelumnya
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => fetchData(currentPage + 1)}
                    disabled={currentPage >= totalPages || loading}
                  >
                    Berikutnya
                  </Button>
                </div>
              </div>
            )}
            {data.length > 0 && (
              <div className="flex justify-end mt-4">
                <div className="text-right font-bold">
                  <div className="text-sm text-muted-foreground">Total Pembelian</div>
                  <div className="text-xl">
                    Rp {new Intl.NumberFormat('id-ID').format(totalPembelian)}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
          </TabsContent>

          <TabsContent value="summary">
            {summaryLoading ? (
              <div className="flex justify-center items-center h-64">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            ) : filteredSummary.length > 0 ? (
              <>
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3 text-sm text-muted-foreground">
                  <div>
                    Jumlah part: {filteredSummary.length}
                    {normalizeText(searchQuery).length > 0 ? ' (hasil pencarian)' : ''}
                  </div>
                  <div className="sm:text-right">Tanggal PO: {dateRange.start} s/d {dateRange.end}</div>
                </div>

                {/* Panel Ringkasan: Group R2/R4, Item Sejenis, Top 3 Qty Tertinggi */}
                <div className="grid gap-3 mb-4 lg:grid-cols-3">
                  {/* 1. Group Kendaraan R2/R4 */}
                  <div className="rounded-md border border-blue-200 bg-blue-50/50 p-3">
                    <div className="mb-2 text-xs font-bold uppercase tracking-wide text-blue-800">1. Group Kendaraan (R2/R4)</div>
                    <div className="space-y-2">
                      {summaryByVehicleGroup.map((g) => (
                        <div key={g.key} className="rounded-md bg-white p-2 shadow-sm">
                          <div className="flex items-center justify-between">
                            <span className={`text-sm font-bold ${
                              String(g.key).toUpperCase() === 'R4' ? 'text-orange-600' :
                              String(g.key).toUpperCase() === 'R2' ? 'text-emerald-600' : 'text-slate-600'
                            }`}>
                              {g.key}
                            </span>
                            <span className="text-xs text-slate-500">{g.itemCount} part</span>
                          </div>
                          <div className="mt-1 text-[13px] text-slate-600">
                            Qty total: <b>{new Intl.NumberFormat('id-ID').format(g.totalQty)}</b>
                          </div>
                        </div>
                      ))}
                      {summaryByVehicleGroup.length === 0 && (
                        <div className="py-3 text-center text-xs text-slate-500">Tidak ada data.</div>
                      )}
                    </div>
                  </div>

                  {/* 2. Item Sejenis */}
                  <div className="rounded-md border border-emerald-200 bg-emerald-50/50 p-3">
                    <div className="mb-2 text-xs font-bold uppercase tracking-wide text-emerald-800">2. Item Sejenis (Qty Tertinggi)</div>
                    <div className="max-h-[240px] space-y-1.5 overflow-auto pr-1">
                      {summaryByItemSimilar.slice(0, 15).map((it, idx) => (
                        <div key={it.key} className="rounded-md bg-white p-2 shadow-sm">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] font-medium text-slate-700">
                              <span className="mr-1 text-slate-400">{idx + 1}.</span>{it.key}
                            </span>
                            <span className="shrink-0 text-[13px] font-bold text-emerald-700">
                              {new Intl.NumberFormat('id-ID').format(it.totalQty)}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">{it.parts} jenis part</div>
                        </div>
                      ))}
                      {summaryByItemSimilar.length === 0 && (
                        <div className="py-3 text-center text-xs text-slate-500">Tidak ada data.</div>
                      )}
                    </div>
                    {summaryByItemSimilar.length > 15 && (
                      <div className="mt-2 text-[11px] text-slate-500">Menampilkan 15 dari {summaryByItemSimilar.length} item sejenis.</div>
                    )}
                  </div>

                  {/* 3. Top 3 Qty Tertinggi */}
                  <div className="rounded-md border border-amber-200 bg-amber-50/50 p-3">
                    <div className="mb-2 text-xs font-bold uppercase tracking-wide text-amber-800">3. Top 3 Qty Tertinggi</div>
                    <div className="space-y-2">
                      {summaryTop3Qty.map((t, idx) => (
                        <div key={t.key} className={`rounded-md p-2 shadow-sm ${idx === 0 ? 'bg-amber-100 ring-1 ring-amber-300' : 'bg-white'}`}>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                                  idx === 0 ? 'bg-amber-500 text-white' : idx === 1 ? 'bg-slate-400 text-white' : 'bg-orange-400 text-white'
                                }`}>
                                  {idx + 1}
                                </span>
                                <span className="truncate text-[13px] font-semibold text-slate-800">{t.name}</span>
                              </div>
                              <div className="mt-1 pl-6 text-[11px] text-slate-500">
                                {t.itemSejenis} • {t.vehicleGroups.join(', ')}
                              </div>
                            </div>
                            <div className="shrink-0 text-right">
                              <div className="text-base font-bold text-amber-700">
                                {new Intl.NumberFormat('id-ID').format(t.totalQty)}
                                <span className="text-[11px] font-normal text-slate-500"> {t.unit || ''}</span>
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {new Intl.NumberFormat('id-ID').format(t.maxPrice)}
                              </div>
                            </div>
                          </div>
                        </div>
                      ))}
                      {summaryTop3Qty.length === 0 && (
                        <div className="py-3 text-center text-xs text-slate-500">Tidak ada data.</div>
                      )}
                    </div>
                  </div>
                </div>

                <div className="rounded-md border overflow-hidden">
                  <Table>
                    <TableHeader className="bg-slate-50">
                      <TableRow>
                        <TableHead className="min-w-[240px]">Nama Part</TableHead>
                        <TableHead className="w-[110px]">Group</TableHead>
                        <TableHead className="min-w-[130px]">Item Sejenis</TableHead>
                        <TableHead className="w-[120px] text-right">Total Qty</TableHead>
                        <TableHead className="w-[180px] text-right">Harga Beli (Satuan)</TableHead>
                        <TableHead className="w-[180px] text-right">Total Pembelian</TableHead>
                        <TableHead className="w-[200px] text-right">Harga Pembelian Terakhir</TableHead>
                        <TableHead className="w-[200px] text-right">Harga Pembelian Tertinggi</TableHead>
                        <TableHead className="w-[150px]">Terakhir Dibeli</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredSummary.map((row) => (
                        <TableRow key={row.key}>
                          <TableCell className="font-medium">{row.name}</TableCell>
                          <TableCell>
                            {(row.vehicleGroups.length > 0 ? row.vehicleGroups : ['-']).map((g) => (
                              <span
                                key={g}
                                className={`mr-1 inline-block px-1.5 py-0.5 text-[11px] font-semibold rounded ${
                                  String(g).toUpperCase() === 'R4' ? 'bg-orange-100 text-orange-700' :
                                  String(g).toUpperCase() === 'R2' ? 'bg-emerald-100 text-emerald-700' :
                                  'bg-gray-100 text-gray-600'
                                }`}
                              >
                                {g}
                              </span>
                            ))}
                          </TableCell>
                          <TableCell className="text-slate-600">{row.itemSejenis}</TableCell>
                          <TableCell className="text-right">
                            {new Intl.NumberFormat('id-ID').format(row.totalQty)}
                            {row.unit ? (
                              <span className="text-xs text-muted-foreground ml-1">{row.unit}</span>
                            ) : null}
                          </TableCell>
                          <TableCell className="text-right font-medium">
                            {new Intl.NumberFormat('id-ID').format(row.lastPrice)}
                          </TableCell>
                          <TableCell className="text-right font-semibold text-slate-800">
                            {new Intl.NumberFormat('id-ID').format(row.totalValue)}
                          </TableCell>
                          <TableCell className="text-right">
                            {new Intl.NumberFormat('id-ID').format(row.lastPrice)}
                          </TableCell>
                          <TableCell className="text-right">
                            {new Intl.NumberFormat('id-ID').format(row.maxPrice)}
                          </TableCell>
                          <TableCell>
                            {row.lastDate
                              ? format(parseISO(row.lastDate), 'dd-MM-yy', { locale: localeID })
                              : '-'}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div className="flex justify-end mt-4">
                  <div className="text-right font-bold space-y-1">
                    <div className="text-sm text-muted-foreground">Total Qty Pembelian</div>
                    <div className="text-xl">
                      {new Intl.NumberFormat('id-ID').format(totalSummaryQty)}
                    </div>
                    <div className="text-sm text-muted-foreground">Total Pembelian (Nilai)</div>
                    <div className="text-xl text-emerald-700">
                      Rp {new Intl.NumberFormat('id-ID').format(totalSummaryValue)}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-col items-center justify-center h-48 gap-3 text-muted-foreground">
                <p>Tidak ada data summary untuk rentang tanggal ini.</p>
                <Button variant="outline" size="sm" onClick={fetchSummary}>
                  Muat Summary
                </Button>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
