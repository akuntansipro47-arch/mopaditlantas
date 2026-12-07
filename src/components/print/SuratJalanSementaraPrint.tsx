import { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import { formatDate } from '@/lib/utils';
import { Loader2 } from 'lucide-react';
import { incrementDocumentPrintCounter } from '@/lib/printCounter';

interface SuratJalanSementaraPrintProps {
  id: string;
}

const MIN_PHOTOS = 4;

const normalizeName = (v: any) =>
  String(v ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');

const sumberLabel = (v: any) => {
  const s = String(v || 'PO').toUpperCase();
  if (s === 'STOK_GUDANG') return 'Stok Gudang';
  if (s === 'SUPPLY') return 'Supply';
  return 'PO';
};

export default function SuratJalanSementaraPrint({ id }: SuratJalanSementaraPrintProps) {
  const [wo, setWo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [agency, setAgency] = useState<any>(null);
  const [printCount, setPrintCount] = useState<number>(1);
  const [photoCount, setPhotoCount] = useState<number>(0);
  const [pendingPos, setPendingPos] = useState<string[]>([]);
  const [parts, setParts] = useState<
    { name: string; sumber: string; required: number; issued: number; missing: number }[]
  >([]);

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function fetchData() {
    try {
      const { data: agencyData } = await supabase.from('agency_profile').select('*').single();
      setAgency(agencyData);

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
        .eq('id', id)
        .single();
      if (error) throw error;
      setWo(data);

      const entryId = String((data as any)?.vehicle_entry_id || '');

      // 1) Foto estimasi
      if (entryId) {
        const { data: attachments } = await supabase
          .from('vehicle_entry_attachments')
          .select('file_name, mime_type')
          .eq('vehicle_entry_id', entryId);
        const count = (attachments || []).filter((a: any) => {
          const mime = String(a?.mime_type || '').toLowerCase();
          const name = String(a?.file_name || '').toLowerCase();
          return mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|bmp|heic|heif)$/.test(name);
        }).length;
        setPhotoCount(count);
      }

      // 2) PO belum full (belum diterima / diterima sebagian)
      const { data: pos } = await supabase
        .from('purchase_orders')
        .select('id, po_number, status')
        .eq('work_order_id', String(id));
      setPendingPos(
        (pos || [])
          .filter((p: any) => ['ISSUED', 'RECEIVED_PART'].includes(String(p?.status || '').toUpperCase()))
          .map((p: any) => String(p.po_number || 'PO'))
      );

      // 3) Barang keluar (stok / supply / PO)
      let estItems: any[] = [];
      if (entryId) {
        const { data: est } = await supabase
          .from('vehicle_entry_spareparts')
          .select('goods_id, item_name, qty, value_only, sumber_part')
          .eq('vehicle_entry_id', entryId);
        estItems = (est || []) as any[];
      }

      const { data: issues } = await supabase
        .from('goods_issues')
        .select('id')
        .eq('work_order_id', String(id));
      const issueIds = (issues || []).map((i: any) => String(i.id)).filter(Boolean);

      const issuedById = new Map<string, number>();
      const issuedByName = new Map<string, number>();
      if (issueIds.length > 0) {
        const { data: issueItems } = await supabase
          .from('goods_issue_items')
          .select('goods_id, quantity, value_only, goods(name)')
          .in('issue_id', issueIds);
        (issueItems || []).forEach((it: any) => {
          if (Boolean(it?.value_only)) return;
          const qty = Number(it.quantity || 0);
          if (!(qty > 0)) return;
          const gid = String(it?.goods_id || '');
          if (gid) issuedById.set(gid, (issuedById.get(gid) || 0) + qty);
          const nm = normalizeName(it?.goods?.name);
          if (nm) issuedByName.set(nm, (issuedByName.get(nm) || 0) + qty);
        });
      }

      const map = new Map<string, { name: string; sumber: string; required: number; issued: number }>();
      estItems.forEach((it: any) => {
        if (Boolean(it?.value_only)) return;
        const req = Number(it?.qty || 0);
        if (!(req > 0)) return;
        const gid = String(it?.goods_id || '');
        const nm = normalizeName(it?.item_name);
        const issued = Math.max(gid ? issuedById.get(gid) || 0 : 0, nm ? issuedByName.get(nm) || 0 : 0);
        const key = gid || nm || String(it?.item_name || '');
        const prev = map.get(key);
        if (prev) {
          prev.required += req;
          prev.issued = Math.max(prev.issued, issued);
        } else {
          map.set(key, {
            name: String(it?.item_name || 'Item'),
            sumber: sumberLabel(it?.sumber_part),
            required: req,
            issued,
          });
        }
      });
      setParts(
        Array.from(map.values()).map((p) => ({
          ...p,
          missing: Math.max(0, p.required - p.issued),
        }))
      );

      const cnt = await incrementDocumentPrintCounter('SURAT_JALAN_SEMENTARA', String(id));
      setPrintCount(cnt);

      setTimeout(() => {
        window.print();
      }, 1000);
    } catch (error) {
      console.error('Error fetching WO (surat jalan sementara):', error);
    } finally {
      setLoading(false);
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center items-center h-screen">
        <Loader2 className="animate-spin h-8 w-8" />
      </div>
    );
  }

  if (!wo) return <div>Data Surat Jalan tidak ditemukan.</div>;

  const isCopy = printCount > 1;
  const missingParts = parts.filter((p) => p.missing > 0);
  const photoOk = photoCount >= MIN_PHOTOS;
  const poOk = pendingPos.length === 0;
  const partsOk = missingParts.length === 0;
  const allDone = photoOk && poOk && partsOk;

  const issues: string[] = [];
  if (!photoOk) issues.push(`Foto kendaraan ${photoCount}/${MIN_PHOTOS} (belum lengkap)`);
  if (!poOk) issues.push(`Penerimaan PO belum FULL: ${pendingPos.join(', ')}`);
  if (!partsOk) issues.push(`Pengeluaran barang belum selesai: ${missingParts.length} item`);

  return (
    <div className="printable-area p-2 max-w-[210mm] mx-auto bg-white min-h-screen text-[10px] font-sans leading-tight relative">
      {/* Watermark sementara */}
      <div
        style={{
          position: 'fixed',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
          zIndex: 0,
        }}
      >
        <div
          style={{
            transform: 'rotate(-30deg)',
            fontSize: '80px',
            fontWeight: 900,
            color: '#000',
            opacity: 0.06,
            letterSpacing: '4px',
            textTransform: 'uppercase',
            whiteSpace: 'nowrap',
          }}
        >
          SEMENTARA
        </div>
      </div>
      <div className="relative z-10">
        {/* Header */}
        <div className="border-b-2 border-black pb-1 mb-2">
          <div className="flex justify-between items-start">
            <div className="flex items-center gap-3">
              {agency?.logo_url && <img src={agency.logo_url} alt="Logo" className="h-12 w-auto object-contain" />}
              <div>
                <h1 className="text-lg font-bold uppercase tracking-wider">
                  {agency?.name || 'INSTANSI BELUM DISETTING'}
                </h1>
                <p className="text-sm font-bold mt-0.5">SURAT JALAN SEMENTARA</p>
                <p className="text-gray-600 w-64 text-[9px] mt-0.5 leading-tight">
                  {agency?.address}
                  <br />
                  {agency?.phone && `Telp: ${agency.phone}`} {agency?.email && `| Email: ${agency.email}`}
                </p>
              </div>
            </div>
            <div className="text-right">
              <div className="mb-0.5">
                <span className="font-bold block text-sm">SJS/{String(wo.wo_number || '').replace('WO-', '')}</span>
                <span className="text-gray-500 text-[9px]">NO. SJ SEMENTARA</span>
              </div>
              <div>
                <span className="block text-[10px]">{formatDate(wo.work_date || new Date())}</span>
                <span className="text-gray-500 text-[9px]">TANGGAL</span>
              </div>
              <div>
                <span className={`block text-[9px] ${isCopy ? 'font-bold text-red-700' : 'text-gray-500'}`}>
                  Cetakan ke-{printCount}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Info Grid */}
        <div className="border border-gray-400 p-1.5 rounded-sm mb-2">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <span className="text-[9px] text-gray-500 block uppercase">Ref Work Order</span>
              <span className="font-bold">{wo.wo_number}</span>
            </div>
            <div>
              <span className="text-[9px] text-gray-500 block uppercase">No. Nota Dinas</span>
              <span className="font-bold">{wo.vehicle_entries?.nota_dinas_number || '-'}</span>
            </div>
            <div>
              <span className="text-[9px] text-gray-500 block uppercase">Kendaraan / Nopol</span>
              <span className="font-bold text-sm bg-gray-100 px-1 border rounded">
                {wo.vehicle_entries?.vehicles?.license_plate}
              </span>
            </div>
            <div>
              <span className="text-[9px] text-gray-500 block uppercase">Merk / Tipe</span>
              <span className="font-bold">{wo.vehicle_entries?.vehicles?.brand_type}</span>
            </div>
          </div>
        </div>

        {/* Status & Kekurangan */}
        <div className="mb-2 border border-black">
          <div className="grid grid-cols-12 border-b border-black bg-gray-100">
            <div className="col-span-1 p-1 font-bold border-r border-black text-center text-[9px]">NO</div>
            <div className="col-span-11 p-1 font-bold text-center text-[9px]">INFORMASI KENDARAAN</div>
          </div>

          <div className="grid grid-cols-12 border-b border-gray-300">
            <div className="col-span-1 p-1 border-r border-black text-center">1</div>
            <div className="col-span-11 p-1">
              <span className="font-bold block">UNIT KENDARAAN: {wo.vehicle_entries?.vehicles?.license_plate}</span>
              <span className="text-[9px] text-gray-600 block">Merk: {wo.vehicle_entries?.vehicles?.brand_type}</span>
            </div>
          </div>

          <div className="grid grid-cols-12 border-b border-gray-300">
            <div className="col-span-1 p-1 border-r border-black text-center">2</div>
            <div className="col-span-11 p-1">
              <span className="font-bold block">
                STATUS: {allDone ? 'PEKERJAAN SELESAI' : 'PEKERJAAN BELUM SELESAI (SEMENTARA)'}
              </span>
              <span className="text-[9px] text-gray-600 block">
                {allDone
                  ? 'Seluruh pekerjaan dan kelengkapan sudah terpenuhi.'
                  : 'Kendaraan dikeluarkan sementara. Kekurangan wajib diselesaikan dan diterbitkan surat jalan final.'}
              </span>
            </div>
          </div>

          <div className="p-1.5">
            <span className="font-bold block text-[9px] uppercase mb-1">
              Kekurangan yang belum dilakukan:
            </span>
            {issues.length === 0 ? (
              <div className="text-[9px] text-gray-700">- Tidak ada kekurangan. Semua syarat sudah terpenuhi.</div>
            ) : (
              <ol className="list-decimal pl-4 text-[9px] space-y-0.5">
                {issues.map((it, idx) => (
                  <li key={idx}>{it}</li>
                ))}
                {!partsOk && (
                  <li>
                    Rincian part belum keluar:
                    <ul className="list-disc pl-4">
                      {missingParts.slice(0, 10).map((p, i) => (
                        <li key={i}>
                          {p.name} [{p.sumber}] butuh {p.required}, keluar {p.issued}, kurang {p.missing}
                        </li>
                      ))}
                      {missingParts.length > 10 && <li>+{missingParts.length - 10} item lainnya</li>}
                    </ul>
                  </li>
                )}
              </ol>
            )}
          </div>
        </div>

        {/* Rincian part */}
        {parts.length > 0 && (
          <div className="mb-2 border border-black">
            <div className="border-b border-black bg-gray-100 p-1 font-bold text-center text-[9px]">
              RINCIAN PART / BAHAN
            </div>
            <table className="w-full border-collapse text-[9px]">
              <thead>
                <tr className="border-b border-black">
                  <th className="border-r border-black p-0.5 text-left w-7">NO</th>
                  <th className="border-r border-black p-0.5 text-left">NAMA ITEM</th>
                  <th className="border-r border-black p-0.5 text-center w-16">SUMBER</th>
                  <th className="border-r border-black p-0.5 text-center w-10">BUTUH</th>
                  <th className="border-r border-black p-0.5 text-center w-10">KELUAR</th>
                  <th className="p-0.5 text-center w-10">KURANG</th>
                </tr>
              </thead>
              <tbody>
                {parts.map((p, idx) => (
                  <tr key={idx} className="border-b border-gray-300">
                    <td className="border-r border-black p-0.5 text-center">{idx + 1}</td>
                    <td className="border-r border-black p-0.5">{p.name}</td>
                    <td className="border-r border-black p-0.5 text-center">{p.sumber}</td>
                    <td className="border-r border-black p-0.5 text-center">{p.required}</td>
                    <td className="border-r border-black p-0.5 text-center">{p.issued}</td>
                    <td className={`p-0.5 text-center ${p.missing > 0 ? 'font-bold text-red-700' : ''}`}>
                      {p.missing}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pernyataan */}
        <div className="mb-4 px-1">
          <p className="text-[9px] text-justify leading-tight text-gray-600">
            <span className="font-bold text-black">Pernyataan:</span> Surat jalan ini bersifat SEMENTARA. Kendaraan
            dikeluarkan sebelum seluruh pekerjaan/kelengkapan selesai. Pihak bengkel wajib menyelesaikan kekurangan yang
            tercantum di atas dan menerbitkan surat jalan final. Pemilik/Pengemudi menerima kendaraan dalam kondisi saat
            ini dan menyetujui penyelesaian kekurangan.
          </p>
        </div>

        {/* Signatures */}
        <div className="grid grid-cols-3 gap-2 mt-4 text-center page-break-inside-avoid">
          <div>
            <p className="mb-8 font-medium text-[9px] uppercase text-gray-500">Diserahkan (Bengkel)</p>
            <div className="border-t border-black w-3/4 mx-auto pt-0.5">
              <p className="font-bold text-[10px]">{wo.mechanics?.name || 'Kepala Bengkel'}</p>
            </div>
          </div>
          <div>
            <p className="mb-8 font-medium text-[9px] uppercase text-gray-500">Diperiksa (Security)</p>
            <div className="border-t border-black w-3/4 mx-auto pt-0.5">
              <p className="font-bold text-[10px]">Security / Gate</p>
            </div>
          </div>
          <div>
            <p className="mb-8 font-medium text-[9px] uppercase text-gray-500">Diterima (Driver/Owner)</p>
            <div className="border-t border-black w-3/4 mx-auto pt-0.5">
              <p className="font-bold text-[10px]">.........................</p>
            </div>
          </div>
        </div>

        <div className="mt-8 text-center text-[9px] text-gray-400 border-t pt-2">
          Dokumen ini dicetak otomatis oleh sistem OtoSmart pada {new Date().toLocaleString('id-ID')}
        </div>

        <style>{`
          @media print {
            @page { margin: 0mm !important; size: 215mm 297mm !important; }
            body { margin: 0mm !important; padding: 1mm !important; background: white !important; -webkit-print-color-adjust: exact !important; }
            .no-print { display: none !important; }
          }
        `}</style>
      </div>
    </div>
  );
}
