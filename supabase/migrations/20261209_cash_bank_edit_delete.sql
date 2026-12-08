-- ============================================================
-- MODUL KAS/BANK — EDIT & HAPUS TRANSAKSI (ATOMIK)
-- Tanggal: 2026-12-09 (revisi 2)
--
-- RPC:
--   update_cash_receipt / update_cash_payment
--   delete_cash_receipt / delete_cash_payment
--
-- Revisi ini menangani jurnal lama yang belum terhubung lewat kolom
-- `reference`: jurnal dicari berdasarkan reference ATAU (reference
-- kosong DAN voucher_no sama). Setelah ditemukan, jurnal langsung
-- dinormalisasi (entry_type + reference + source_table) sehingga
-- Buku Bank ikut berubah dan edit/hapus berikutnya tetap konsisten.
-- ============================================================

-- ------------------------------------------------------------
-- 1. UPDATE PENERIMAAN
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_cash_receipt(
  p_id              uuid,
  p_receipt_date    date,
  p_cash_account_id uuid,
  p_account_id      uuid,
  p_amount          numeric,
  p_description     text,
  p_reference_no    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_no       text;
  v_je       uuid;
  v_cash     RECORD;
  v_contra   RECORD;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'ID transaksi tidak valid.';
  END IF;
  IF p_receipt_date IS NULL OR p_receipt_date > CURRENT_DATE THEN
    RAISE EXCEPTION 'Tanggal penerimaan tidak boleh di masa depan.';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Jumlah harus lebih dari Rp 0.';
  END IF;
  IF p_description IS NULL OR char_length(btrim(p_description)) < 3 THEN
    RAISE EXCEPTION 'Uraian wajib diisi (min. 3 karakter).';
  END IF;

  SELECT receipt_no INTO v_no
    FROM public.cash_receipts
   WHERE id = p_id AND status = 'POSTED';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaksi tidak ditemukan atau sudah dibatalkan.';
  END IF;

  SELECT * INTO v_cash FROM public.chart_of_accounts WHERE id = p_cash_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pilih akun kas/bank yang valid.';
  END IF;
  IF v_cash.account_type <> 'DETAIL'
     OR NOT (v_cash.is_cash_bank
             OR v_cash.account_name ILIKE '%kas%'
             OR v_cash.account_name ILIKE '%bank%') THEN
    RAISE EXCEPTION 'Pilih akun kas/bank yang valid.';
  END IF;

  SELECT * INTO v_contra FROM public.chart_of_accounts WHERE id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pilih akun lawan yang valid.';
  END IF;
  IF v_contra.id = v_cash.id OR v_contra.is_cash_bank THEN
    RAISE EXCEPTION 'Akun lawan tidak boleh sama dengan akun kas/bank.';
  END IF;

  -- Cari jurnal: utamakan yang sudah tertaut, lalu jurnal lama
  -- (reference kosong) dengan nomor bukti yang sama.
  SELECT id INTO v_je
    FROM public.journal_entries
   WHERE (
           reference = p_id::text
           OR (COALESCE(reference, '') = '' AND v_no IS NOT NULL AND voucher_no = v_no)
         )
     AND UPPER(COALESCE(entry_type, '')) IN ('CASH_RECEIPT', 'DEPOSIT')
   ORDER BY (reference = p_id::text) DESC, created_at
   LIMIT 1;

  UPDATE public.cash_receipts
     SET receipt_date    = p_receipt_date,
         cash_account_id = p_cash_account_id,
         account_id      = p_account_id,
         amount          = p_amount,
         description     = btrim(p_description),
         reference_no    = NULLIF(btrim(COALESCE(p_reference_no, '')), '')
   WHERE id = p_id;

  IF v_je IS NOT NULL THEN
    UPDATE public.journal_entries
       SET entry_date   = p_receipt_date,
           voucher_no   = COALESCE(NULLIF(btrim(COALESCE(voucher_no, '')), ''), v_no),
           description  = btrim(p_description),
           total_amount = p_amount,
           reference    = p_id::text,
           entry_type   = 'CASH_RECEIPT',
           source_table = 'cash_receipts'
     WHERE id = v_je;

    DELETE FROM public.journal_entry_items WHERE journal_entry_id = v_je;

    INSERT INTO public.journal_entry_items
      (journal_entry_id, account_id, debit, credit, description)
    VALUES
      (v_je, p_cash_account_id, p_amount, 0, btrim(p_description)),
      (v_je, p_account_id, 0, p_amount, btrim(p_description));
  END IF;

  RETURN jsonb_build_object('id', p_id, 'status', 'UPDATED', 'journal_updated', v_je IS NOT NULL);
END;
$$;

-- ------------------------------------------------------------
-- 2. UPDATE PEMBAYARAN
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_cash_payment(
  p_id              uuid,
  p_payment_date    date,
  p_cash_account_id uuid,
  p_account_id      uuid,
  p_amount          numeric,
  p_description     text,
  p_reference_no    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_no       text;
  v_je       uuid;
  v_cash     RECORD;
  v_contra   RECORD;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'ID transaksi tidak valid.';
  END IF;
  IF p_payment_date IS NULL OR p_payment_date > CURRENT_DATE THEN
    RAISE EXCEPTION 'Tanggal pembayaran tidak boleh di masa depan.';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Jumlah harus lebih dari Rp 0.';
  END IF;
  IF p_description IS NULL OR char_length(btrim(p_description)) < 3 THEN
    RAISE EXCEPTION 'Uraian wajib diisi (min. 3 karakter).';
  END IF;

  SELECT payment_no INTO v_no
    FROM public.cash_payments
   WHERE id = p_id AND status = 'POSTED';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaksi tidak ditemukan atau sudah dibatalkan.';
  END IF;

  SELECT * INTO v_cash FROM public.chart_of_accounts WHERE id = p_cash_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pilih akun kas/bank yang valid.';
  END IF;
  IF v_cash.account_type <> 'DETAIL'
     OR NOT (v_cash.is_cash_bank
             OR v_cash.account_name ILIKE '%kas%'
             OR v_cash.account_name ILIKE '%bank%') THEN
    RAISE EXCEPTION 'Pilih akun kas/bank yang valid.';
  END IF;

  SELECT * INTO v_contra FROM public.chart_of_accounts WHERE id = p_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pilih akun lawan yang valid.';
  END IF;
  IF v_contra.id = v_cash.id OR v_contra.is_cash_bank THEN
    RAISE EXCEPTION 'Akun lawan tidak boleh sama dengan akun kas/bank.';
  END IF;

  SELECT id INTO v_je
    FROM public.journal_entries
   WHERE (
           reference = p_id::text
           OR (COALESCE(reference, '') = '' AND v_no IS NOT NULL AND voucher_no = v_no)
         )
     AND UPPER(COALESCE(entry_type, '')) IN ('CASH_PAYMENT', 'PAYMENT')
   ORDER BY (reference = p_id::text) DESC, created_at
   LIMIT 1;

  UPDATE public.cash_payments
     SET payment_date    = p_payment_date,
         cash_account_id = p_cash_account_id,
         account_id      = p_account_id,
         amount          = p_amount,
         description     = btrim(p_description),
         reference_no    = NULLIF(btrim(COALESCE(p_reference_no, '')), '')
   WHERE id = p_id;

  IF v_je IS NOT NULL THEN
    UPDATE public.journal_entries
       SET entry_date   = p_payment_date,
           voucher_no   = COALESCE(NULLIF(btrim(COALESCE(voucher_no, '')), ''), v_no),
           description  = btrim(p_description),
           total_amount = p_amount,
           reference    = p_id::text,
           entry_type   = 'CASH_PAYMENT',
           source_table = 'cash_payments'
     WHERE id = v_je;

    DELETE FROM public.journal_entry_items WHERE journal_entry_id = v_je;

    INSERT INTO public.journal_entry_items
      (journal_entry_id, account_id, debit, credit, description)
    VALUES
      (v_je, p_account_id, p_amount, 0, btrim(p_description)),
      (v_je, p_cash_account_id, 0, p_amount, btrim(p_description));
  END IF;

  RETURN jsonb_build_object('id', p_id, 'status', 'UPDATED', 'journal_updated', v_je IS NOT NULL);
END;
$$;

-- ------------------------------------------------------------
-- 3. HAPUS PENERIMAAN
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_cash_receipt(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_no text;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'ID transaksi tidak valid.';
  END IF;

  SELECT receipt_no INTO v_no FROM public.cash_receipts WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaksi tidak ditemukan.';
  END IF;

  DELETE FROM public.journal_entries
   WHERE (
           reference = p_id::text
           OR (COALESCE(reference, '') = '' AND v_no IS NOT NULL AND voucher_no = v_no)
         )
     AND UPPER(COALESCE(entry_type, '')) IN ('CASH_RECEIPT', 'DEPOSIT');

  DELETE FROM public.cash_receipts WHERE id = p_id;

  RETURN jsonb_build_object('id', p_id, 'status', 'DELETED');
END;
$$;

-- ------------------------------------------------------------
-- 4. HAPUS PEMBAYARAN
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_cash_payment(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_no text;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'ID transaksi tidak valid.';
  END IF;

  SELECT payment_no INTO v_no FROM public.cash_payments WHERE id = p_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transaksi tidak ditemukan.';
  END IF;

  DELETE FROM public.journal_entries
   WHERE (
           reference = p_id::text
           OR (COALESCE(reference, '') = '' AND v_no IS NOT NULL AND voucher_no = v_no)
         )
     AND UPPER(COALESCE(entry_type, '')) IN ('CASH_PAYMENT', 'PAYMENT');

  DELETE FROM public.cash_payments WHERE id = p_id;

  RETURN jsonb_build_object('id', p_id, 'status', 'DELETED');
END;
$$;

-- ------------------------------------------------------------
-- 5. HAK AKSES & RELOAD SKEMA POSTGREST
-- ------------------------------------------------------------
GRANT EXECUTE ON FUNCTION public.update_cash_receipt(uuid, date, uuid, uuid, numeric, text, text)
  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_cash_payment(uuid, date, uuid, uuid, numeric, text, text)
  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.delete_cash_receipt(uuid)
  TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.delete_cash_payment(uuid)
  TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
