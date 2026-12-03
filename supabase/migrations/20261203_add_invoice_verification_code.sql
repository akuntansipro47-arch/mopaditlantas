-- =============================================================
-- Kode Verifikasi Unik Faktur Penjualan (Anti Pemalsuan)
-- Setiap faktur mendapat kode unik "INV-XXXXXXXXXXXXXXXX" yang
-- tercetak & termuat di QR. Halaman /verify/factur/:code memastikan
-- faktur benar-benar diterbitkan oleh sistem.
-- =============================================================

-- 1) Tambah kolom kode verifikasi
alter table public.sales_invoices
  add column if not exists verification_code text;

-- 2) Isi kode untuk faktur yang sudah ada (backfill)
update public.sales_invoices
set verification_code = 'INV-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 16))
where verification_code is null or verification_code = '';

-- 3) Wajib terisi & unik
alter table public.sales_invoices
  alter column verification_code set not null;

create unique index if not exists uq_sales_invoices_verification_code
  on public.sales_invoices (verification_code);

-- 4) Otomatis isi kode saat faktur baru dibuat
create or replace function public.set_sales_invoice_verification_code()
returns trigger
language plpgsql
as $$
begin
  if new.verification_code is null or new.verification_code = '' then
    new.verification_code := 'INV-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 16));
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sales_invoice_verification_code on public.sales_invoices;
create trigger trg_sales_invoice_verification_code
  before insert on public.sales_invoices
  for each row
  execute function public.set_sales_invoice_verification_code();

-- 5) Fungsi verifikasi publik (dipanggil halaman verifikasi tanpa login)
create or replace function public.verify_sales_invoice(p_code text)
returns jsonb
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(
    jsonb_build_object(
      'valid', true,
      'invoice_number', i.invoice_number,
      'invoice_date', to_char(i.invoice_date, 'YYYY-MM-DD'),
      'total_amount', i.total_amount,
      'status', i.status,
      'customer_name', coalesce(i.customer_name, '')
    ),
    jsonb_build_object('valid', false)
  )
  from public.sales_invoices i
  where upper(trim(i.verification_code)) = upper(trim(p_code))
  limit 1;
$$;

revoke all on function public.verify_sales_invoice(text) from public;
grant execute on function public.verify_sales_invoice(text) to anon, authenticated;
