-- =============================================================
-- Mapping PO pada daftar pekerjaan / service (estimasi kendaraan)
-- Menandai apakah jasa dapat dibuat Purchase Order.
-- Nilai: 'PO' (masuk daftar item PO) atau 'NONE' (tidak dibuat PO).
-- =============================================================

alter table public.vehicle_entry_jobs
  add column if not exists mapping_po text not null default 'PO';

alter table public.vehicle_entry_jobs
  drop constraint if exists vehicle_entry_jobs_mapping_po_check;

alter table public.vehicle_entry_jobs
  add constraint vehicle_entry_jobs_mapping_po_check
  check (mapping_po in ('PO', 'NONE'));

create index if not exists vehicle_entry_jobs_mapping_po_idx
  on public.vehicle_entry_jobs (mapping_po);
