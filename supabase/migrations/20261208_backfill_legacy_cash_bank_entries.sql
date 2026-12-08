-- ============================================================
-- BACKFILL TRANSAKSI KAS & BANK LAMA
-- Tanggal: 2026-12-08
--
-- Masalah:
--   Modul Kas & Bank versi lama hanya menyimpan transaksi ke
--   journal_entries (entry_type 'DEPOSIT' / 'PAYMENT'). Modul baru
--   membaca tabel cash_receipts / cash_payments, sehingga transaksi
--   lama muncul di Buku Bank tetapi TIDAK muncul di tab
--   Penerimaan / Pembayaran.
--
-- Solusi:
--   Salin jurnal lama (DEPOSIT -> cash_receipts,
--   PAYMENT -> cash_payments), lalu hubungkan kembali jurnal lama
--   ke baris sub-ledger baru (reference + entry_type), sehingga
--   tombol Detail dan Void tetap berfungsi.
--
-- Catatan:
--   - Hanya jurnal Kas & Bank lama yang diambil, yaitu yang
--     reference-nya masih kosong. Jurnal pelunasan piutang (Sales)
--     dan pelunasan hutang (Purchase Payment) memiliki reference
--     dan TIDAK ikut dimigrasi.
--   - Hanya entri dengan tepat 1 baris akun kas/bank yang
--     dimigrasi. Transfer antar kas/bank tidak dimigrasi.
--   - Aman dijalankan berulang: setelah migrasi, entry_type jurnal
--     berubah menjadi CASH_RECEIPT / CASH_PAYMENT dan reference
--     terisi, sehingga tidak ikut diproses lagi.
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. PENERIMAAN (jurnal lama entry_type = 'DEPOSIT')
-- ------------------------------------------------------------
WITH cash_lines AS (
  SELECT
    je.id                          AS entry_id,
    SUM(ji.debit)                  AS amount,
    (ARRAY_AGG(ji.account_id ORDER BY ji.debit DESC, ji.id))[1] AS cash_account_id,
    COUNT(*)                       AS line_count
  FROM public.journal_entries je
  JOIN public.journal_entry_items ji ON ji.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = ji.account_id
  WHERE UPPER(COALESCE(je.entry_type, '')) = 'DEPOSIT'
    AND COALESCE(je.reference, '') = ''
    AND ji.debit > 0
    AND (
      coa.is_cash_bank
      OR coa.account_name ILIKE '%kas%'
      OR coa.account_name ILIKE '%bank%'
    )
  GROUP BY je.id
  HAVING COUNT(*) = 1
),
contra AS (
  SELECT
    je.id AS entry_id,
    (ARRAY_AGG(ji.account_id ORDER BY ji.credit DESC, ji.id))[1] AS account_id
  FROM public.journal_entries je
  JOIN public.journal_entry_items ji ON ji.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = ji.account_id
  WHERE UPPER(COALESCE(je.entry_type, '')) = 'DEPOSIT'
    AND COALESCE(je.reference, '') = ''
    AND ji.credit > 0
    AND NOT (
      coa.is_cash_bank
      OR coa.account_name ILIKE '%kas%'
      OR coa.account_name ILIKE '%bank%'
    )
  GROUP BY je.id
),
inserted AS (
  INSERT INTO public.cash_receipts
    (receipt_no, receipt_date, cash_account_id, account_id, amount,
     description, reference_no, status, created_by)
  SELECT
    COALESCE(NULLIF(BTRIM(je.voucher_no), ''), 'LEG-RCPT-' || je.id::text),
    je.entry_date,
    cl.cash_account_id,
    ct.account_id,
    cl.amount,
    COALESCE(NULLIF(BTRIM(je.description), ''), 'Migrasi penerimaan lama'),
    'LEGACY:' || je.id::text,
    'POSTED',
    'MIGRASI'
  FROM cash_lines cl
  JOIN public.journal_entries je ON je.id = cl.entry_id
  JOIN contra ct ON ct.entry_id = cl.entry_id
  ON CONFLICT (receipt_no) DO NOTHING
  RETURNING id, reference_no
)
UPDATE public.journal_entries je
SET reference  = inserted.id::text,
    entry_type = 'CASH_RECEIPT',
    source_table = 'cash_receipts'
FROM inserted
WHERE inserted.reference_no = 'LEGACY:' || je.id::text;

-- Bersihkan penanda sementara
UPDATE public.cash_receipts
SET reference_no = NULL
WHERE reference_no LIKE 'LEGACY:%';

-- ------------------------------------------------------------
-- 2. PEMBAYARAN (jurnal lama entry_type = 'PAYMENT')
-- ------------------------------------------------------------
WITH cash_lines AS (
  SELECT
    je.id                          AS entry_id,
    SUM(ji.credit)                 AS amount,
    (ARRAY_AGG(ji.account_id ORDER BY ji.credit DESC, ji.id))[1] AS cash_account_id,
    COUNT(*)                       AS line_count
  FROM public.journal_entries je
  JOIN public.journal_entry_items ji ON ji.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = ji.account_id
  WHERE UPPER(COALESCE(je.entry_type, '')) = 'PAYMENT'
    AND COALESCE(je.reference, '') = ''
    AND ji.credit > 0
    AND (
      coa.is_cash_bank
      OR coa.account_name ILIKE '%kas%'
      OR coa.account_name ILIKE '%bank%'
    )
  GROUP BY je.id
  HAVING COUNT(*) = 1
),
contra AS (
  SELECT
    je.id AS entry_id,
    (ARRAY_AGG(ji.account_id ORDER BY ji.debit DESC, ji.id))[1] AS account_id
  FROM public.journal_entries je
  JOIN public.journal_entry_items ji ON ji.journal_entry_id = je.id
  JOIN public.chart_of_accounts coa ON coa.id = ji.account_id
  WHERE UPPER(COALESCE(je.entry_type, '')) = 'PAYMENT'
    AND COALESCE(je.reference, '') = ''
    AND ji.debit > 0
    AND NOT (
      coa.is_cash_bank
      OR coa.account_name ILIKE '%kas%'
      OR coa.account_name ILIKE '%bank%'
    )
  GROUP BY je.id
),
inserted AS (
  INSERT INTO public.cash_payments
    (payment_no, payment_date, cash_account_id, account_id, amount,
     description, reference_no, status, created_by)
  SELECT
    COALESCE(NULLIF(BTRIM(je.voucher_no), ''), 'LEG-PAY-' || je.id::text),
    je.entry_date,
    cl.cash_account_id,
    ct.account_id,
    cl.amount,
    COALESCE(NULLIF(BTRIM(je.description), ''), 'Migrasi pembayaran lama'),
    'LEGACY:' || je.id::text,
    'POSTED',
    'MIGRASI'
  FROM cash_lines cl
  JOIN public.journal_entries je ON je.id = cl.entry_id
  JOIN contra ct ON ct.entry_id = cl.entry_id
  ON CONFLICT (payment_no) DO NOTHING
  RETURNING id, reference_no
)
UPDATE public.journal_entries je
SET reference  = inserted.id::text,
    entry_type = 'CASH_PAYMENT',
    source_table = 'cash_payments'
FROM inserted
WHERE inserted.reference_no = 'LEGACY:' || je.id::text;

-- Bersihkan penanda sementara
UPDATE public.cash_payments
SET reference_no = NULL
WHERE reference_no LIKE 'LEGACY:%';

COMMIT;

-- ============================================================
-- VERIFIKASI (opsional, jalankan setelah COMMIT)
-- ============================================================
-- SELECT 'PENERIMAAN' AS jenis, COUNT(*) AS jumlah,
--        COALESCE(SUM(amount), 0) AS total
--   FROM public.cash_receipts
--  WHERE created_by = 'MIGRASI'
-- UNION ALL
-- SELECT 'PEMBAYARAN', COUNT(*), COALESCE(SUM(amount), 0)
--   FROM public.cash_payments
--  WHERE created_by = 'MIGRASI';
