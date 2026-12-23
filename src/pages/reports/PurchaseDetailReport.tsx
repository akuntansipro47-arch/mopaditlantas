import { Fragment, useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Download, Calendar, Search } from 'lucide-react';
import { formatCurrency, formatDate, getStartOfMonthInputValue, toDateInputValue } from '@/lib/utils';
import * as XLSX from 'xlsx';
import { toast } from 'sonner';

type PurchaseDetailRow = {
  total_count: number | null;
  po_id: string | null;
  po_number: string | null;
  po_date: string | null;
  po_created_at: string | null;
  po_status: string | null;
  supplier_id: string | null;
  supplier_name: string | null;
  work_order_id: string | null;
  wo_number: string | null;
  license_plate: string | null;
  vehicle_brand_type: string | null;
  vehicle_type: string | null;
  service_group: string | null;
  line_type: string | null;
  item_type: string | null;
  item_code: string | null;
  item_name: string | null;
  item_brand: string | null;
  unit: string | null;
  qty: number | null;
  unit_price: number | null;
  total_price: number | null;
  received_qty: number | null;
  returned_qty: number | null;
  payment_status_label: string | null;
};

export default function PurchaseDetailReport() {
  const [exporting, setExporting] = useState(false);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('ALL');
  const [viewMode, setViewMode] = useState<'GROUP' | 'DETAIL'>('GROUP');
  const pageSize = 200;
  const [page, setPage] = useState(1);
  const [dateRange, setDateRange] = useState({
    start: getStartOfMonthInputValue(),
    end: toDateInputValue()
  });

  useEffect(() => {
    setPage(1);
  }, [dateRange, supplierFilter, debouncedSearch]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const suppliersQuery = useQuery({
    queryKey: ['suppliers'],
    queryFn: async () => {
      const { data, error } = await supabase.from('suppliers').select('*').order('name');
      if (error) throw error;
      return data || [];
    },
    staleTime: 1000 * 60 * 60,
    gcTime: 1000 * 60 * 60 * 6,
  });

  const detailQuery = useQuery({
    queryKey: ['purchaseDetailReport', dateRange.start, dateRange.end, supplierFilter, debouncedSearch, page],
    queryFn: async () => {
      const p_start_date = dateRange.start || null;
      const p_end_date = dateRange.end || null;
      const p_supplier_id = supplierFilter === 'ALL' ? null : supplierFilter;
      const p_query = String(debouncedSearch || '').trim() || null;
      const p_limit = pageSize;
      const p_offset = (page - 1) * pageSize;

      const [{ data: summaryRows, error: summaryErr }, { data: rows, error: rowsErr }] = await Promise.all([
        supabase.rpc('purchase_detail_report_summary', {
          p_start_date,
          p_end_date,
          p_supplier_id,
          p_query,
        }),
        supabase.rpc('purchase_detail_report_rows', {
          p_start_date,
          p_end_date,
          p_supplier_id,
          p_query,
          p_limit,
          p_offset,
        }),
      ]);

      if (summaryErr) throw summaryErr;
      if (rowsErr) throw rowsErr;

      const summary = Array.isArray(summaryRows) ? (summaryRows[0] as any) : null;
      return {
        summary: {
          total_count: Number(summary?.total_count || 0),
          total_amount: Number(summary?.total_amount || 0),
          total_received_value: Number(summary?.total_received_value || 0),
          item_rows: Number(summary?.item_rows || 0),
        },
        rows: (rows as PurchaseDetailRow[]) || [],
      };
    },
    placeholderData: keepPreviousData,
    staleTime: 1000 * 30,
  });

  // Master Data Barang (untuk mapping R2/R4 per item) & Master Data Jasa (job_group R2/R4)
  const goodsMasterQuery = useQuery({
    queryKey: ['goodsMasterForPoDetail'],
    queryFn: async () => {
      const { data, error } = await supabase.from('goods').select('item_code, name, group_sparepart');
      if (error) throw error;
      return (data as any[]) || [];
    },
    staleTime: 1000 * 60 * 60,
    gcTime: 1000 * 60 * 60 * 6,
  });

  const jobMasterQuery = useQuery({
    queryKey: ['jobTypesMasterForPoDetail'],
    queryFn: async () => {
      const { data, error } = await supabase.from('job_types').select('job_name, job_group');
      if (error) throw error;
      return (data as any[]) || [];
    },
    staleTime: 1000 * 60 * 60,
    gcTime: 1000 * 60 * 60 * 6,
  });

  // Mode "Kelompokkan": ambil seluruh baris (tanpa paginasi server) agar sorting/grouping konsisten antar halaman.
  // Juga dipakai untuk panel Ringkasan (R2/R4, item sejenis, top 3 qty) sehingga selalu aktif.
  const groupedQuery = useQuery({
    queryKey: ['purchaseDetailReportGrouped', dateRange.start, dateRange.end, supplierFilter, debouncedSearch],
    queryFn: async () => {
      const p_start_date = dateRange.start || null;
      const p_end_date = dateRange.end || null;
      const p_supplier_id = supplierFilter === 'ALL' ? null : supplierFilter;
      const p_query = String(debouncedSearch || '').trim() || null;

      const exportLimit = 2000;
      const allRows: PurchaseDetailRow[] = [];
      let offset = 0;
      const maxRows = 50000;

      while (offset < maxRows) {
        const { data, error } = await supabase.rpc('purchase_detail_report_rows', {
          p_start_date,
          p_end_date,
          p_supplier_id,
          p_query,
          p_limit: exportLimit,
          p_offset: offset,
        });
        if (error) throw error;
        const batch = (data as PurchaseDetailRow[]) || [];
        allRows.push(...batch);
        if (batch.length < exportLimit) break;
        offset += exportLimit;
      }
      return allRows;
    },
    placeholderData: keepPreviousData,
    staleTime: 1000 * 30,
  });

  useEffect(() => {
    if (suppliersQuery.error) toast.error('Gagal memuat supplier: ' + String((suppliersQuery.error as any)?.message || suppliersQuery.error));
  }, [suppliersQuery.error]);

  useEffect(() => {
    if (detailQuery.error) toast.error('Gagal memuat rincian pembelian: ' + String((detailQuery.error as any)?.message || detailQuery.error));
  }, [detailQuery.error]);

  useEffect(() => {
    if (groupedQuery.error) toast.error('Gagal memuat data terkelompok: ' + String((groupedQuery.error as any)?.message || groupedQuery.error));
  }, [groupedQuery.error]);

  const suppliers = suppliersQuery.data || [];
  const data = detailQuery.data?.rows || [];
  const totalRows = Number(detailQuery.data?.summary?.total_count || 0);
  const totalAmount = Number(detailQuery.data?.summary?.total_amount || 0);
  const totalReceivedValue = Number(detailQuery.data?.summary?.total_received_value || 0);
  const totalItems = Number(detailQuery.data?.summary?.item_rows || 0);
  const loading = suppliersQuery.isLoading || detailQuery.isLoading;
  const getPaymentStatusLabel = (row: PurchaseDetailRow) => {
    const poStatus = String(row.po_status || '').toUpperCase();
    if (poStatus.startsWith('RETURNED') || poStatus === 'RETUR') return 'Diretur';
    return String(row.payment_status_label || 'Belum Ditagih');
  };
  const getVehicleGroupLabel = (row: PurchaseDetailRow) => {
    const sg = String(row.service_group || '').toUpperCase();
    if (sg.includes('R4')) return 'R4';
    if (sg.includes('R2')) return 'R2';
    const vt = String(row.vehicle_type || '').toUpperCase();
    if (vt.includes('R4') || vt.includes('MOBIL') || vt.includes('CAR') || vt.includes('PICKUP') || vt.includes('TRUCK')) return 'R4';
    if (vt.includes('R2') || vt.includes('MOTOR') || vt.includes('BIKE')) return 'R2';
    return '-';
  };

  const getReceiveStatus = (row: PurchaseDetailRow) => {
    const ordered = Number(row.qty || 0);
    const received = Number(row.received_qty || 0);
    if (ordered <= 0) return 'N/A';
    if (received <= 0) return 'Belum';
    if (received + 1e-9 < ordered) return 'Parsial';
    return 'Sudah';
  };

  // ===== Pengelompokan laporan rincian pembelian =====
  // Peta master: kode/nama barang -> group_sparepart (R4/R2/R2_KECIL)
  const goodsGroupMap = useMemo(() => {
    const m = new Map<string, string>();
    (goodsMasterQuery.data || []).forEach((g: any) => {
      const grp = String(g?.group_sparepart || '').trim().toUpperCase();
      if (!grp) return;
      const code = String(g?.item_code || '').trim().toLowerCase();
      const name = String(g?.name || '').trim().toLowerCase();
      if (code) m.set(`code:${code}`, grp);
      if (name) m.set(`name:${name}`, grp);
    });
    return m;
  }, [goodsMasterQuery.data]);

  // Peta master: nama jasa -> job_group (mis. "PERBAIKAN R4", "SERVICE RINGAN R2")
  const jobGroupMap = useMemo(() => {
    const m = new Map<string, string>();
    (jobMasterQuery.data || []).forEach((j: any) => {
      const name = String(j?.job_name || '').trim().toLowerCase();
      const grp = String(j?.job_group || '').trim().toUpperCase();
      if (name && grp) m.set(name, grp);
    });
    return m;
  }, [jobMasterQuery.data]);

  const isJasaRow = (row: PurchaseDetailRow) => {
    const lt = String(row.line_type || '').toUpperCase();
    const it = String(row.item_type || '').toUpperCase();
    return lt === 'JASA' || it === 'JASA';
  };

  // Level 1: Group Kendaraan (R2/R4).
  // Prioritas: mapping Master Data Barang/Jasa -> fallback jenis kendaraan pada PO.
  const getVehicleGroup = (row: PurchaseDetailRow) => {
    if (isJasaRow(row)) {
      const jobGrp = jobGroupMap.get(String(row.item_name || '').trim().toLowerCase()) || '';
      if (jobGrp.includes('R4')) return 'R4';
      if (jobGrp.includes('R2')) return 'R2';
    } else {
      const code = String(row.item_code || '').trim().toLowerCase();
      const name = String(row.item_name || '').trim().toLowerCase();
      const grp = (code && goodsGroupMap.get(`code:${code}`)) || (name && goodsGroupMap.get(`name:${name}`)) || '';
      if (grp === 'R4') return 'R4';
      if (grp === 'R2' || grp === 'R2_KECIL') return 'R2';
    }
    // Fallback: jenis kendaraan yang terdapat pada PO (service_group / vehicle_type)
    return getVehicleGroupLabel(row);
  };

  // Level 2: Group Item Sejenis (gabung item sama meski merek berbeda, mis. "Accu GS", "Accu Yuasa" -> "Accu")
  const getItemSejenis = (row: PurchaseDetailRow) => {
    if (isJasaRow(row)) return String(row.item_name || '').trim() || '-';
    const name = String(row.item_name || '').trim();
    if (!name || name === '-') return '-';
    const firstWord = name.split(/\s+/)[0] || name;
    return firstWord;
  };

  type GroupedVehicle = {
    vehicleKey: string;
    totalQty: number;
    totalValue: number;
    rowCount: number;
    items: {
      itemKey: string;
      totalQty: number;
      totalValue: number;
      rows: PurchaseDetailRow[];
    }[];
  };

  const groupedData = useMemo<GroupedVehicle[]>(() => {
    const rows = groupedQuery.data || [];
    if (rows.length === 0) return [];

    const vehicleOrder = (v: string) => {
      const u = String(v || '').toUpperCase();
      if (u === 'R2') return 0;
      if (u === 'R4') return 1;
      return 2; // lainnya / '-' di belakang
    };

    const vMap = new Map<string, Map<string, PurchaseDetailRow[]>>();
    rows.forEach((r) => {
      const vKey = getVehicleGroup(r) || '-';
      const iKey = getItemSejenis(r) || '-';
      if (!vMap.has(vKey)) vMap.set(vKey, new Map());
      const iMap = vMap.get(vKey)!;
      if (!iMap.has(iKey)) iMap.set(iKey, []);
      iMap.get(iKey)!.push(r);
    });

    const out: GroupedVehicle[] = [];
    Array.from(vMap.entries())
      .sort((a, b) => {
        const oa = vehicleOrder(a[0]);
        const ob = vehicleOrder(b[0]);
        if (oa !== ob) return oa - ob;
        return String(a[0]).localeCompare(String(b[0]));
      })
      .forEach(([vKey, iMap]) => {
        const items = Array.from(iMap.entries())
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) // Level 2: abjad group item
          .map(([iKey, itemRows]) => {
            // Level 3: qty tertinggi -> terendah
            const sortedRows = [...itemRows].sort(
              (a, b) => Number(b.qty || 0) - Number(a.qty || 0) || String(a.item_name || '').localeCompare(String(b.item_name || ''))
            );
            return {
              itemKey: iKey,
              rows: sortedRows,
              totalQty: sortedRows.reduce((s, r) => s + Number(r.qty || 0), 0),
              totalValue: sortedRows.reduce((s, r) => s + Number(r.total_price || 0), 0),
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupedQuery.data, goodsGroupMap, jobGroupMap]);

  // ===== Panel Ringkasan: Group R2/R4, Item Sejenis, Top 3 Qty Tertinggi =====
  const summaryGroups = useMemo(() => {
    const map = new Map<string, { key: string; rowCount: number; itemSimilarCount: number; totalQty: number; totalValue: number }>();
    groupedData.forEach((v) => {
      const cur = map.get(v.vehicleKey) || { key: v.vehicleKey, rowCount: 0, itemSimilarCount: 0, totalQty: 0, totalValue: 0 };
      cur.rowCount += v.rowCount;
      cur.itemSimilarCount += v.items.length;
      cur.totalQty += v.totalQty;
      cur.totalValue += v.totalValue;
      map.set(v.vehicleKey, cur);
    });
    const order = (k: string) => {
      const u = String(k || '').toUpperCase();
      if (u === 'R2') return 0;
      if (u === 'R4') return 1;
      return 2;
    };
    return Array.from(map.values()).sort((a, b) => order(a.key) - order(b.key) || String(a.key).localeCompare(String(b.key)));
  }, [groupedData]);

  // Item sejenis (digabung lintas group kendaraan) diurutkan qty total tertinggi
  const summaryItemSimilar = useMemo(() => {
    const map = new Map<string, { key: string; vehicleKeys: Set<string>; rowCount: number; totalQty: number; totalValue: number }>();
    groupedData.forEach((v) => {
      v.items.forEach((i) => {
        const cur = map.get(i.itemKey) || { key: i.itemKey, vehicleKeys: new Set<string>(), rowCount: 0, totalQty: 0, totalValue: 0 };
        cur.vehicleKeys.add(v.vehicleKey);
        cur.rowCount += i.rows.length;
        cur.totalQty += i.totalQty;
        cur.totalValue += i.totalValue;
        map.set(i.itemKey, cur);
      });
    });
    return Array.from(map.values())
      .map((x) => ({ ...x, vehicleKeys: Array.from(x.vehicleKeys) }))
      .sort((a, b) => b.totalQty - a.totalQty || b.totalValue - a.totalValue || a.key.localeCompare(b.key));
  }, [groupedData]);

  // Top 3 qty tertinggi (per nama item, digabung lintas PO & group)
  const top3Qty = useMemo(() => {
    const map = new Map<string, { name: string; itemSimilar: string; vehicleKeys: Set<string>; totalQty: number; totalValue: number; units: Set<string> }>();
    groupedData.forEach((v) => {
      v.items.forEach((i) => {
        i.rows.forEach((r) => {
          const name = String(r.item_name || '').trim() || '-';
          const key = name.toLowerCase();
          const cur = map.get(key) || { name, itemSimilar: i.itemKey, vehicleKeys: new Set<string>(), totalQty: 0, totalValue: 0, units: new Set<string>() };
          cur.vehicleKeys.add(v.vehicleKey);
          cur.totalQty += Number(r.qty || 0);
          cur.totalValue += Number(r.total_price || 0);
          if (r.unit) cur.units.add(String(r.unit));
          map.set(key, cur);
        });
      });
    });
    return Array.from(map.values())
      .map((x) => ({ ...x, vehicleKeys: Array.from(x.vehicleKeys), unit: Array.from(x.units)[0] || '' }))
      .sort((a, b) => b.totalQty - a.totalQty || b.totalValue - a.totalValue)
      .slice(0, 3);
  }, [groupedData]);

  const summaryLoading = groupedQuery.isLoading;

  const totalDiff = totalAmount - totalReceivedValue;
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));

  const exportToExcel = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const p_start_date = dateRange.start || null;
      const p_end_date = dateRange.end || null;
      const p_supplier_id = supplierFilter === 'ALL' ? null : supplierFilter;
      const p_query = String(debouncedSearch || '').trim() || null;

      const exportLimit = 2000;
      const rowsAll: PurchaseDetailRow[] = [];
      let offset = 0;
      const maxRows = 50000;

      while (offset < totalRows && offset < maxRows) {
        const { data: rows, error } = await supabase.rpc('purchase_detail_report_rows', {
          p_start_date,
          p_end_date,
          p_supplier_id,
          p_query,
          p_limit: exportLimit,
          p_offset: offset,
        });
        if (error) throw error;
        const batch = (rows as PurchaseDetailRow[]) || [];
        rowsAll.push(...batch);
        if (batch.length < exportLimit) break;
        offset += exportLimit;
      }

      const flattenData = rowsAll.map((r) => ({
        'Group Kendaraan': getVehicleGroup(r),
        'Group Item Sejenis': getItemSejenis(r),
        'No. PO': r.po_number,
        'Tanggal': formatDate(r.po_date || r.po_created_at),
        'Supplier': r.supplier_name,
        'Status PO': r.po_status,
        'Status Bayar': getPaymentStatusLabel(r),
        'No. WO': r.wo_number || '-',
        'Group': getVehicleGroupLabel(r),
        'Nopol': r.license_plate || '-',
        'Nama Kendaraan': r.vehicle_brand_type || '-',
        'Tipe': r.item_type || '-',
        'Kode Barang': r.item_code || '',
        'Nama Barang': r.item_name || '',
        'Merk/Tipe Barang': String(r.item_brand || '').trim(),
        'Qty': Number(r.qty || 0),
        'Qty Diterima': Number(r.received_qty || 0),
        'Qty Retur': Number(r.returned_qty || 0),
        'Status Terima': getReceiveStatus(r),
        'Satuan': r.unit || '',
        'Harga Satuan': Number(r.unit_price || 0),
        'Total Harga': Number(r.total_price || 0),
      }));

      // Mode Kelompokkan: urutkan Level 1 (R2/R4) -> Level 2 (group item sejenis) -> Level 3 (qty desc)
      if (viewMode === 'GROUP') {
        const vehicleOrder = (v: string) => {
          const u = String(v || '').toUpperCase();
          if (u === 'R2') return 0;
          if (u === 'R4') return 1;
          return 2;
        };
        flattenData.sort((a, b) => {
          const va = String(a['Group Kendaraan'] || '-');
          const vb = String(b['Group Kendaraan'] || '-');
          const oa = vehicleOrder(va);
          const ob = vehicleOrder(vb);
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

      const ws = XLSX.utils.json_to_sheet(flattenData);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Rincian Pembelian');
      XLSX.writeFile(wb, `Rincian_Pembelian_${dateRange.start}_${dateRange.end}.xlsx`);
    } catch (error) {
      toast.error('Gagal export: ' + String((error as any)?.message || error));
    } finally {
      setExporting(false);
    }
  };

  const renderDetailRow = (item: PurchaseDetailRow, key: string | number) => (
    <TableRow key={key}>
      <TableCell>{formatDate(item.po_date || item.po_created_at)}</TableCell>
      <TableCell className="font-medium">{item.po_number}</TableCell>
      <TableCell>{item.supplier_name}</TableCell>
      <TableCell>{String(item.po_status || '-')}</TableCell>
      <TableCell>{getPaymentStatusLabel(item)}</TableCell>
      <TableCell>{item.wo_number || '-'}</TableCell>
      <TableCell>{getVehicleGroup(item)}</TableCell>
      <TableCell>
        <div className="font-medium">{item.license_plate || '-'}</div>
        <div className="text-xs text-gray-500">{item.vehicle_brand_type || '-'}</div>
      </TableCell>
      <TableCell>{item.item_type || '-'}</TableCell>
      <TableCell>
        <div className="font-medium">{item.item_name || ''}</div>
        <div className="text-xs text-gray-500">
          {(() => {
            const code = String(item.item_code || '').trim();
            const merk = String(item.item_brand || '').trim();
            if (code && merk) return `${code} • ${merk}`;
            if (merk) return merk;
            return code;
          })()}
        </div>
      </TableCell>
      <TableCell className="text-center">
        {Number(item.qty || 0)} <span className="text-xs text-gray-500">{item.unit || ''}</span>
      </TableCell>
      <TableCell className="text-center">
        {Number(item.received_qty || 0)} <span className="text-xs text-gray-500">{item.unit || ''}</span>
      </TableCell>
      <TableCell className="text-center">
        {Number(item.returned_qty || 0)} <span className="text-xs text-gray-500">{item.unit || ''}</span>
      </TableCell>
      <TableCell>
        {(() => {
          const s = getReceiveStatus(item);
          const cls =
            s === 'Sudah'
              ? 'bg-green-100 text-green-800'
              : s === 'Parsial'
                ? 'bg-yellow-100 text-yellow-800'
                : s === 'Belum'
                  ? 'bg-red-100 text-red-800'
                  : 'bg-slate-100 text-slate-700';
          return <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${cls}`}>{s}</span>;
        })()}
      </TableCell>
      <TableCell className="text-right">{formatCurrency(Number(item.unit_price || 0))}</TableCell>
      <TableCell className="text-right font-bold">{formatCurrency(Number(item.total_price || 0))}</TableCell>
    </TableRow>
  );

  const groupedLoading = viewMode === 'GROUP' && groupedQuery.isLoading;
  const groupedRowCount = groupedData.reduce((s, v) => s + v.rowCount, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between gap-4">
        <h2 className="text-2xl font-bold">Laporan Rincian Pembelian (Detail)</h2>
        <div className="flex flex-wrap gap-2">
           <div className="flex items-center gap-2 bg-white border border-gray-300 p-1.5 rounded-md shadow-sm">
              <Calendar className="h-4 w-4 text-gray-500 ml-2" />
              <Input type="date" className="border-0 h-9 w-36 focus-visible:ring-0 cursor-pointer" value={dateRange.start} onChange={e => setDateRange({...dateRange, start: e.target.value})} />
              <span className="text-gray-400 font-medium">-</span>
              <Input type="date" className="border-0 h-9 w-36 focus-visible:ring-0 cursor-pointer" value={dateRange.end} onChange={e => setDateRange({...dateRange, end: e.target.value})} />
           </div>
           <Select value={supplierFilter} onValueChange={setSupplierFilter}>
            <SelectTrigger className="w-[180px] h-10">
              <SelectValue placeholder="Supplier" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Semua Supplier</SelectItem>
              {suppliers.map(s => (
                <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
           <div className="flex items-center gap-1 rounded-md border border-gray-300 bg-white p-1 shadow-sm">
             <Button
               type="button"
               variant={viewMode === 'GROUP' ? 'default' : 'ghost'}
               size="sm"
               className="h-8 px-3 text-xs"
               onClick={() => setViewMode('GROUP')}
             >
               Kelompokkan
             </Button>
             <Button
               type="button"
               variant={viewMode === 'DETAIL' ? 'default' : 'ghost'}
               size="sm"
               className="h-8 px-3 text-xs"
               onClick={() => setViewMode('DETAIL')}
             >
               Rincian Detail
             </Button>
           </div>
           <Button variant="outline" disabled={loading || exporting || totalRows === 0} onClick={exportToExcel}>
             <Download className="mr-2 h-4 w-4" /> Export
           </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <div className="rounded-md border bg-white px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Total Nilai Pembelian</div>
          <div className="mt-0.5 text-sm font-semibold tabular-nums">{formatCurrency(totalAmount)}</div>
        </div>
        <div className="rounded-md border bg-white px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Total Nilai Diterima</div>
          <div className="mt-0.5 text-sm font-semibold tabular-nums">{formatCurrency(totalReceivedValue)}</div>
        </div>
        <div className="rounded-md border bg-white px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Jumlah Item Barang</div>
          <div className="mt-0.5 text-sm font-semibold tabular-nums">{totalItems}</div>
        </div>
        <div className="rounded-md border bg-white px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Selisih (PO - Terima)</div>
          <div className="mt-0.5 text-sm font-semibold tabular-nums">{formatCurrency(totalDiff)}</div>
        </div>
      </div>

      {/* Panel Ringkasan: Group Kendaraan R2/R4, Item Sejenis, Top 3 Qty Tertinggi */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle>Ringkasan Analisa Pembelian</CardTitle>
            <span className="text-xs text-muted-foreground">
              {summaryLoading ? 'Memuat...' : `${groupedData.length} group kendaraan • ${summaryItemSimilar.length} item sejenis`}
            </span>
          </div>
        </CardHeader>
        <CardContent>
          {summaryLoading ? (
            <div className="py-6 text-center text-sm text-muted-foreground">Memuat ringkasan...</div>
          ) : summaryGroups.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">Tidak ada data.</div>
          ) : (
            <div className="grid gap-4 lg:grid-cols-3">
              {/* 1. Group Kendaraan R2/R4 */}
              <div className="rounded-md border border-blue-200 bg-blue-50/50 p-3">
                <div className="mb-2 text-xs font-bold uppercase tracking-wide text-blue-800">1. Group Kendaraan (R2/R4)</div>
                <div className="space-y-2">
                  {summaryGroups.map((g) => (
                    <div key={g.key} className="rounded-md bg-white p-2 shadow-sm">
                      <div className="flex items-center justify-between">
                        <span className={`text-sm font-bold ${String(g.key).toUpperCase() === 'R4' ? 'text-orange-600' : String(g.key).toUpperCase() === 'R2' ? 'text-emerald-600' : 'text-slate-600'}`}>
                          {g.key}
                        </span>
                        <span className="text-xs text-slate-500">{g.rowCount} baris • {g.itemSimilarCount} item</span>
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[12px]">
                        <span className="text-slate-600">Qty total: <b>{g.totalQty}</b></span>
                        <span className="font-semibold text-slate-800">{formatCurrency(g.totalValue)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* 2. Item Sejenis */}
              <div className="rounded-md border border-emerald-200 bg-emerald-50/50 p-3">
                <div className="mb-2 text-xs font-bold uppercase tracking-wide text-emerald-800">2. Item Sejenis (Qty Tertinggi)</div>
                <div className="max-h-[260px] space-y-1.5 overflow-auto pr-1">
                  {summaryItemSimilar.slice(0, 15).map((it, idx) => (
                    <div key={it.key} className="rounded-md bg-white p-2 shadow-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px] font-medium text-slate-700">
                          <span className="mr-1 text-slate-400">{idx + 1}.</span>{it.key}
                        </span>
                        <span className="shrink-0 text-[12px] font-bold text-emerald-700">{it.totalQty}</span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between text-[11px] text-slate-500">
                        <span>{it.vehicleKeys.join(', ')} • {it.rowCount} baris</span>
                        <span>{formatCurrency(it.totalValue)}</span>
                      </div>
                    </div>
                  ))}
                  {summaryItemSimilar.length === 0 && <div className="py-3 text-center text-xs text-slate-500">Tidak ada data.</div>}
                </div>
                {summaryItemSimilar.length > 15 && (
                  <div className="mt-2 text-[11px] text-slate-500">Menampilkan 15 dari {summaryItemSimilar.length} item sejenis.</div>
                )}
              </div>

              {/* 3. Top 3 Qty Tertinggi */}
              <div className="rounded-md border border-amber-200 bg-amber-50/50 p-3">
                <div className="mb-2 text-xs font-bold uppercase tracking-wide text-amber-800">3. Top 3 Qty Tertinggi</div>
                <div className="space-y-2">
                  {top3Qty.map((t, idx) => (
                    <div key={t.name.toLowerCase()} className={`rounded-md p-2 shadow-sm ${idx === 0 ? 'bg-amber-100 ring-1 ring-amber-300' : 'bg-white'}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${idx === 0 ? 'bg-amber-500 text-white' : idx === 1 ? 'bg-slate-400 text-white' : 'bg-orange-400 text-white'}`}>
                              {idx + 1}
                            </span>
                            <span className="truncate text-[12px] font-semibold text-slate-800">{t.name}</span>
                          </div>
                          <div className="mt-1 pl-6 text-[11px] text-slate-500">
                            {t.itemSimilar} • {t.vehicleKeys.join(', ')}
                          </div>
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="text-base font-bold text-amber-700">{t.totalQty} <span className="text-[11px] font-normal text-slate-500">{t.unit}</span></div>
                          <div className="text-[11px] text-slate-500">{formatCurrency(t.totalValue)}</div>
                        </div>
                      </div>
                    </div>
                  ))}
                  {top3Qty.length === 0 && <div className="py-3 text-center text-xs text-slate-500">Tidak ada data.</div>}
                </div>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex justify-between items-center">
            <CardTitle>Daftar Barang Dibeli</CardTitle>
            <div className="relative w-64">
              <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input placeholder="Cari bebas berdasarkan kolom laporan..." className="pl-8" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Tanggal</TableHead>
                <TableHead>No. PO</TableHead>
                <TableHead>Supplier</TableHead>
                <TableHead>Status PO</TableHead>
                <TableHead>Pembayaran</TableHead>
                <TableHead>No. WO</TableHead>
                <TableHead>Group</TableHead>
                <TableHead>Kendaraan</TableHead>
                <TableHead>Tipe</TableHead>
                <TableHead>Nama Barang</TableHead>
                <TableHead className="text-center">Qty</TableHead>
                <TableHead className="text-center">Diterima</TableHead>
                <TableHead className="text-center">Retur</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Harga Satuan</TableHead>
                <TableHead className="text-right">Total</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {viewMode === 'GROUP' ? (
                groupedLoading ? (
                  <TableRow><TableCell colSpan={16} className="text-center py-8">Memuat data terkelompok...</TableCell></TableRow>
                ) : groupedData.length === 0 ? (
                  <TableRow><TableCell colSpan={16} className="text-center py-8">Tidak ada data.</TableCell></TableRow>
                ) : (
                  groupedData.map((vg) => (
                    <Fragment key={`vg-${vg.vehicleKey}`}>
                      {/* Header Level 1: Group Kendaraan */}
                      <TableRow className="bg-blue-700 hover:bg-blue-700">
                        <TableCell colSpan={10} className="text-white font-bold text-[12px]">
                          GROUP KENDARAAN: {vg.vehicleKey}
                          <span className="ml-2 text-[11px] font-normal text-blue-100">
                            ({vg.rowCount} baris item)
                          </span>
                        </TableCell>
                        <TableCell colSpan={3} className="text-center text-white font-bold text-[12px]">
                          Qty: {vg.totalQty}
                        </TableCell>
                        <TableCell colSpan={3} className="text-right text-white font-bold text-[12px]">
                          {formatCurrency(vg.totalValue)}
                        </TableCell>
                      </TableRow>
                      {vg.items.map((ig) => (
                        <Fragment key={`ig-${vg.vehicleKey}-${ig.itemKey}`}>
                          {/* Header Level 2: Group Item Sejenis */}
                          <TableRow className="bg-slate-200 hover:bg-slate-200">
                            <TableCell colSpan={10} className="font-semibold text-slate-800 text-[12px]">
                              <span className="mr-1 text-slate-500">▸</span>{ig.itemKey}
                              <span className="ml-2 text-[11px] font-normal text-slate-500">
                                ({ig.rows.length} baris)
                              </span>
                            </TableCell>
                            <TableCell colSpan={3} className="text-center font-semibold text-slate-800 text-[12px]">
                              Qty: {ig.totalQty}
                            </TableCell>
                            <TableCell colSpan={3} className="text-right font-semibold text-slate-800 text-[12px]">
                              {formatCurrency(ig.totalValue)}
                            </TableCell>
                          </TableRow>
                          {/* Level 3: baris item, qty tertinggi -> terendah */}
                          {ig.rows.map((item, idx) => renderDetailRow(item, `row-${vg.vehicleKey}-${ig.itemKey}-${idx}`))}
                        </Fragment>
                      ))}
                    </Fragment>
                  ))
                )
              ) : data.length === 0 ? (
                <TableRow><TableCell colSpan={16} className="text-center py-8">Tidak ada data.</TableCell></TableRow>
              ) : (
                data.map((item, idx) => renderDetailRow(item, idx))
              )}
            </TableBody>
          </Table>

          <div className="flex flex-wrap items-center justify-between gap-3 mt-4">
            <div className="text-sm text-muted-foreground">
              {viewMode === 'GROUP'
                ? (groupedLoading
                    ? 'Memuat data terkelompok...'
                    : groupedRowCount === 0
                      ? 'Tidak ada data'
                      : `Menampilkan ${groupedRowCount} baris dalam ${groupedData.length} group kendaraan (R2/R4 -> group item sejenis -> qty desc)`)
                : (totalRows === 0
                    ? 'Tidak ada data'
                    : `Menampilkan ${(page - 1) * pageSize + 1}-${Math.min((page - 1) * pageSize + data.length, totalRows)} dari ${totalRows} baris`)}
            </div>
            {viewMode === 'DETAIL' && (
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                disabled={loading || page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Sebelumnya
              </Button>
              <div className="text-sm">
                Halaman {page} / {totalPages}
              </div>
              <Button
                variant="outline"
                disabled={loading || page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Berikutnya
              </Button>
            </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
