import { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import { Database } from '@/types/supabase';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow
} from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Plus, Search } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { toast } from 'sonner';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { logActivity } from '@/lib/activityLog';

type Goods = Database['public']['Tables']['goods']['Row'];

export default function PenyesuaianStok() {
  const [goods, setGoods] = useState<Goods[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [selectedGoodsId, setSelectedGoodsId] = useState('');
  const [delta, setDelta] = useState('');

  useEffect(() => {
    fetchGoods();
  }, []);

  async function fetchGoods() {
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('goods')
        .select('*')
        .order('item_code', { ascending: true });
      if (error) throw error;
      setGoods(data || []);
    } catch (error: any) {
      toast.error('Gagal mengambil data barang: ' + error.message);
    } finally {
      setLoading(false);
    }
  }

  const filteredGoods = goods.filter(g =>
    g.name.toLowerCase().includes(search.toLowerCase()) ||
    (g.item_code || '').toLowerCase().includes(search.toLowerCase())
  );

  const selectedGood = goods.find(g => g.id === selectedGoodsId);
  const deltaValue = Number(delta);
  const isDeltaValid = delta.trim() !== '' && Number.isInteger(deltaValue) && deltaValue !== 0;
  const previewNewStock =
    selectedGood && isDeltaValid
      ? Number((selectedGood as any).current_stock || 0) + deltaValue
      : null;
  const canPreviewNewStock = previewNewStock !== null && previewNewStock >= 0;

  const resetDialogForm = () => {
    setSelectedGoodsId('');
    setDelta('');
  };

  const handleDialogOpenChange = (open: boolean) => {
    setIsDialogOpen(open);
    if (!open) resetDialogForm();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedGoodsId) return toast.error('Pilih barang');
    if (delta.trim() === '') return toast.error('Masukkan penyesuaian (mis. 10 atau -5)');
    if (!Number.isInteger(deltaValue)) return toast.error('Penyesuaian harus berupa angka bulat');
    if (deltaValue === 0) return toast.error('Penyesuaian tidak boleh nol');

    const good = goods.find(g => g.id === selectedGoodsId) as any;
    if (!good) return toast.error('Barang tidak ditemukan');

    const currentStock = Number(good.current_stock || 0);
    const nextStock = currentStock + deltaValue;
    if (nextStock < 0) {
      return toast.error(`Stok baru tidak boleh negatif untuk "${good.name}". Stok saat ini: ${currentStock}`);
    }

    try {
      const { error } = await supabase
        .from('goods')
        .update({ current_stock: nextStock } as any)
        .eq('id', selectedGoodsId);
      if (error) throw error;

      toast.success(`Stok "${good.name}" diperbarui: ${currentStock} → ${nextStock}`);
      void logActivity({
        action: 'STOCK_ADJUSTMENT',
        module: 'TRANSACTIONS',
        entity_type: 'goods',
        entity_id: String(selectedGoodsId),
        details: `Penyesuaian stok ${good.name} (${delta})`.trim(),
        meta: { goods_id: selectedGoodsId, name: String(good.name || '').trim() || null, delta: deltaValue, from: currentStock, to: nextStock },
      });

      setIsDialogOpen(false);
      resetDialogForm();
      fetchGoods();
    } catch (error: any) {
      toast.error('Gagal memperbarui stok: ' + error.message);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Penyesuaian Stok</h2>
          <p className="mt-1 text-sm text-slate-500">Sesuaikan stok barang secara manual tanpa harus melalui penerimaan atau pengeluaran barang.</p>
        </div>
        <Dialog open={isDialogOpen} onOpenChange={handleDialogOpenChange}>
          <DialogTrigger asChild>
            <Button><Plus className="mr-2 h-4 w-4" /> Penyesuaian Baru</Button>
          </DialogTrigger>
          <DialogContent className="max-w-[calc(100vw-1rem)] p-3 sm:max-w-[500px] sm:p-6">
            <DialogHeader>
              <DialogTitle>Penyesuaian Stok</DialogTitle>
              <DialogDescription>Pilih barang dan tentukan penyesuaian (positif = menambah, negatif = mengurangi).</DialogDescription>
            </DialogHeader>
            <form onSubmit={handleSubmit}>
              <div className="grid gap-4 py-4">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:items-center sm:gap-4">
                  <Label className="text-left sm:text-right">Barang</Label>
                  <Select value={selectedGoodsId} onValueChange={setSelectedGoodsId}>
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Pilih Barang" />
                    </SelectTrigger>
                    <SelectContent>
                      {goods.map((g) => (
                        <SelectItem key={g.id} value={g.id}>{g.name} (Stok: {Number((g as any).current_stock || 0)})</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:items-center sm:gap-4">
                  <Label className="text-left sm:text-right">Penyesuaian</Label>
                  <Input
                    value={delta}
                    onChange={(e) => setDelta(e.target.value)}
                    placeholder="Contoh: 10 (tambah 10) atau -5 (kurang 5)"
                  />
                </div>
                {canPreviewNewStock && (
                  <p className="text-sm text-slate-500">
                    Stok baru: {previewNewStock} (stok saat ini: {Number((selectedGood as any)?.current_stock || 0)})
                  </p>
                )}
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => handleDialogOpenChange(false)}>Batal</Button>
                <Button type="submit">Simpan Penyesuaian</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Data Barang</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="mb-4 flex items-center gap-2">
            <Search className="h-4 w-4 shrink-0 text-slate-400" />
            <Input
              placeholder="Cari barang..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="max-w-sm"
            />
          </div>
          <div className="rounded-md border">
            <Table className="[&_td]:px-2.5 [&_td]:py-1 [&_td]:text-[12px] [&_th]:h-8 [&_th]:px-2.5 [&_th]:text-[10px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Kode Barang</TableHead>
                  <TableHead>Nama Barang</TableHead>
                  <TableHead>Satuan</TableHead>
                  <TableHead className="text-right">Stok</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredGoods.length === 0 ? (
                  <TableRow><TableCell colSpan={4} className="text-center h-24">Tidak ada data.</TableCell></TableRow>
                ) : (
                  filteredGoods.map((item) => (
                    <TableRow key={item.id}>
                      <TableCell>{item.item_code || 'Auto'}</TableCell>
                      <TableCell className="font-medium">{item.name}</TableCell>
                      <TableCell>{item.unit}</TableCell>
                      <TableCell className="text-right">{Number((item as any).current_stock || 0)}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
