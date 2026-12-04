-- =============================================================
-- Sumber Part pada Estimasi Sparepart & Purchase Order
-- Menandai asal part: PO (harus dibeli), STOK_GUDANG, atau SUPPLY.
-- Part dengan sumber STOK_GUDANG / SUPPLY tetap muncul di PO
-- tetapi read-only dan diberi keterangan "by stok gudang"/"by supply".
-- =============================================================

-- 1) Kolom sumber part pada estimasi sparepart kendaraan
alter table public.vehicle_entry_spareparts
  add column if not exists sumber_part text not null default 'PO';

alter table public.vehicle_entry_spareparts
  drop constraint if exists vehicle_entry_spareparts_sumber_part_check;

alter table public.vehicle_entry_spareparts
  add constraint vehicle_entry_spareparts_sumber_part_check
  check (sumber_part in ('PO', 'STOK_GUDANG', 'SUPPLY'));

create index if not exists vehicle_entry_spareparts_sumber_part_idx
  on public.vehicle_entry_spareparts (sumber_part);

-- 2) Simpan sumber part pada item PO agar keterangannya tetap ada saat diedit/dilihat
alter table public.purchase_order_items
  add column if not exists part_source text;

create index if not exists purchase_order_items_part_source_idx
  on public.purchase_order_items (part_source);
