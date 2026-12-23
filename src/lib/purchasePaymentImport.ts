import { supabase } from '@/lib/supabase';

// ============================================================
// Import Pelunasan Hutang (purchase_payments) dari Excel
// Struktur DB:
//   purchase_payments  : invoice_id, payment_date, amount, transfer_fee,
//                        fee_account_id, payment_method, payment_account_id, notes
//   purchase_invoices  : paid_amount, status (UNPAID/PARTIAL/PAID)
//   journal_entries    : entry_date, voucher_no, description, entry_type='PAYMENT',
//                        total_amount, reference=payment_id, source_table='purchase_payments'
//   journal_entry_items: debit Hutang Usaha (AP), debit biaya admin (opsional),
//                        kredit akun kas/bank
// ============================================================

export type PurchasePaymentImportRawRow = {
  rowNumber: number;
  date: unknown;
  invoiceNo: string;
  poNo: string;
  supplierName: string;
  amountRaw: unknown;
  cashAccountRaw: string;
  methodRaw: string;
  feeRaw: unknown;
  feeAccountRaw: string;
  notes: string;
};

export type PurchasePaymentImportAccount = {
  id: string;
  account_code: string | null;
  account_name: string | null;
  category?: string | null;
  sub_category?: string | null;
};

export type PurchasePaymentImportInvoice = {
  id: string;
  invoice_number: string | null;
  total_amount: number | string | null;
  paid_amount: number | string | null;
  status: string | null;
  supplier_id?: string | null;
  suppliers?: { name?: string | null } | null;
  purchase_orders?: { po_number?: string | null; status?: string | null } | null;
};

export type PurchasePaymentImportContext = {
  invoices: PurchasePaymentImportInvoice[];
  accounts: PurchasePaymentImportAccount[];
  apAccount: { id: string; account_code?: string | null; account_name?: string | null } | null;
};

export type PurchasePaymentImportPlanRow = {
  rowNumber: number;
  raw: PurchasePaymentImportRawRow;
  valid: boolean;
  errors: string[];
  date: string;
  invoiceId: string;
  invoiceNumber: string;
  poNumber: string;
  supplierName: string;
  amount: number;
  method: string;
  cashAccountId: string;
  cashAccountLabel: string;
  transferFee: number;
  feeAccountId: string | null;
  feeAccountLabel: string;
  notes: string;
  remainingBefore: number;
  remainingAfter: number;
  nextPaidAmount: number;
  nextStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  execStatus: 'PENDING' | 'SUCCESS' | 'FAILED';
  execError: string | null;
  paymentId?: string;
};

export type PurchasePaymentImportExecutionResult = {
  rows: PurchasePaymentImportPlanRow[];
  total: number;
  success: number;
  failed: number;
};

function normalizeText(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeKey(value: unknown): string {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function compactKey(value: unknown): string {
  return normalizeKey(value).replace(/[^A-Z0-9]/g, '');
}

function formatRupiah(value: number): string {
  return `Rp ${Math.round(Number(value || 0)).toLocaleString('id-ID')}`;
}

export function excelSerialToDateInput(n: number): string {
  if (!Number.isFinite(n)) return '';
  const ms = Math.round((n - 25569) * 86400 * 1000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return false;
  if (y < 1900 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function ymd(y: number, m: number, d: number): string {
  if (!isValidYmd(y, m, d)) return '';
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseImportDate(value: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    return ymd(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return excelSerialToDateInput(value);
  }
  const s = String(value).trim();
  if (!s) return '';

  // YYYY-MM-DD / YYYY/MM/DD (boleh ada jam)
  const iso = s.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?:[T\s].*)?$/);
  if (iso) return ymd(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  // DD/MM/YYYY atau DD-MM-YYYY (format Indonesia)
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (dmy) {
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    return ymd(year, Number(dmy[2]), Number(dmy[1]));
  }

  // Serial Excel yang tersimpan sebagai string
  if (/^\d{5}(\.\d+)?$/.test(s)) return excelSerialToDateInput(Number(s));

  return '';
}

export function parseImportNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string') return 0;
  let s = value.trim();
  if (!s) return 0;
  s = s.replace(/rp\.?/gi, '').replace(/\s+/g, '');
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-');
  s = s.replace(/[()\-+]/g, '');
  if (!s) return 0;

  const hasDot = s.includes('.');
  const hasComma = s.includes(',');

  if (hasDot && hasComma) {
    if (s.lastIndexOf('.') < s.lastIndexOf(',')) {
      s = s.replace(/\./g, '').replace(/,/g, '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (hasDot) {
    const parts = s.split('.');
    if (parts.length > 2) {
      s = parts.join('');
    } else if (parts.length === 2 && parts[1].length === 3) {
      // Format Indonesia: 1.000 = 1000
      s = parts.join('');
    }
  } else if (hasComma) {
    const parts = s.split(',');
    if (parts.length > 2) {
      s = parts.join('');
    } else if (parts.length === 2 && parts[1].length === 3) {
      s = parts.join('');
    } else if (parts.length === 2) {
      s = `${parts[0]}.${parts[1]}`;
    }
  }

  const parsed = parseFloat(s);
  if (!Number.isFinite(parsed)) return 0;
  return negative ? -parsed : parsed;
}

export function normalizePaymentMethod(value: unknown): string {
  const s = String(value ?? '').trim().toUpperCase();
  if (!s) return 'TRANSFER';
  if (s === 'TUNAI' || s === 'KAS' || s === 'CASH') return 'CASH';
  if (s === 'BANK' || s === 'TRANSFER BANK' || s === 'TRANSFER') return 'TRANSFER';
  return s.slice(0, 50);
}

function isCashBankAccount(account: PurchasePaymentImportAccount): boolean {
  const category = String(account.category || '').toUpperCase();
  const subCategory = String(account.sub_category || '').toUpperCase();
  const name = String(account.account_name || '').toLowerCase();
  if (category !== 'AKTIVA') return false;
  return subCategory === 'AKTIVA_LANCAR' || name.includes('kas') || name.includes('bank');
}

function isExpenseAccount(account: PurchasePaymentImportAccount): boolean {
  const category = String(account.category || '').toUpperCase();
  const code = String(account.account_code || '').trim();
  const name = String(account.account_name || '').toLowerCase();
  return (
    code.startsWith('5') ||
    code.startsWith('6') ||
    category.includes('HPP') ||
    category.includes('BEBAN') ||
    category.includes('BIAYA') ||
    name.includes('hpp') ||
    name.includes('beban') ||
    name.includes('biaya') ||
    name.includes('admin') ||
    name.includes('transfer') ||
    name.includes('ongkir') ||
    name.includes('kirim')
  );
}

function matchAccount(
  accounts: PurchasePaymentImportAccount[],
  raw: string,
): PurchasePaymentImportAccount | null {
  const q = String(raw ?? '').trim();
  if (!q) return null;
  const qNorm = normalizeText(q);
  const qCompact = compactKey(q);
  const firstToken = q.split(/\s*[-–—]\s*/)[0].trim();
  const tokenNorm = normalizeText(firstToken);
  const tokenCompact = compactKey(firstToken);

  const byCode = accounts.find((a) => {
    const code = String(a.account_code ?? '').trim();
    const codeNorm = normalizeText(code);
    const codeCompact = compactKey(code);
    return (
      (codeNorm && (codeNorm === qNorm || codeNorm === tokenNorm)) ||
      (codeCompact && (codeCompact === qCompact || codeCompact === tokenCompact))
    );
  });
  if (byCode) return byCode;

  return (
    accounts.find((a) => {
      const name = String(a.account_name ?? '').trim();
      const nameNorm = normalizeText(name);
      if (!nameNorm) return false;
      return nameNorm === qNorm || normalizeText(`${a.account_code ?? ''} ${name}`) === qNorm;
    }) || null
  );
}

const HEADER_ALIASES: Record<string, string[]> = {
  date: [
    'Tanggal Bayar',
    'Tanggal',
    'Tgl Bayar',
    'Tgl. Bayar',
    'Payment Date',
    'PaymentDate',
    'Date',
  ],
  invoiceNo: [
    'No. Tagihan',
    'No Tagihan',
    'Nomor Tagihan',
    'No. Invoice',
    'No Invoice',
    'Invoice',
    'Invoice Number',
    'InvoiceNumber',
    'Invoice_Number',
  ],
  poNo: ['No. PO', 'No PO', 'Nomor PO', 'PO', 'PO Number', 'PONumber', 'PO_Number'],
  supplierName: ['Supplier', 'Nama Supplier', 'Vendor', 'Nama Vendor'],
  amountRaw: ['Jumlah', 'Jumlah Bayar', 'Nominal', 'Pembayaran', 'Amount', 'Jumlah Pembayaran'],
  cashAccountRaw: [
    'Kode Akun Kas/Bank',
    'Kode Akun Kas Bank',
    'Kode Akun Kas',
    'Akun Kas/Bank',
    'Akun Pembayar',
    'Kode Akun Pembayar',
    'Payment Account',
    'Cash Bank Account',
  ],
  methodRaw: ['Metode', 'Metode Pembayaran', 'Payment Method', 'PaymentMethod', 'Method'],
  feeRaw: ['Biaya Admin', 'Biaya Transfer', 'Admin Fee', 'Transfer Fee', 'TransferFee'],
  feeAccountRaw: [
    'Kode Akun Biaya',
    'Kode Akun Biaya Admin',
    'Akun Biaya',
    'Akun Biaya Admin',
    'Fee Account',
    'Expense Account',
  ],
  notes: ['Catatan', 'Keterangan', 'Notes', 'Memo', 'Description', 'Uraian'],
};

const HEADER_LOOKUP: Record<string, keyof PurchasePaymentImportRawRow> = (() => {
  const map: Record<string, keyof PurchasePaymentImportRawRow> = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) {
      map[normalizeText(alias)] = field as keyof PurchasePaymentImportRawRow;
    }
  }
  return map;
})();

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

export function parsePurchasePaymentSheet(matrix: unknown[][]): PurchasePaymentImportRawRow[] {
  if (!Array.isArray(matrix) || matrix.length === 0) return [];

  let headerIndex = -1;
  let headerFields: Array<keyof PurchasePaymentImportRawRow | null> = [];
  const scanLimit = Math.min(matrix.length, 12);
  for (let i = 0; i < scanLimit; i++) {
    const row = Array.isArray(matrix[i]) ? matrix[i] : [];
    const fields = row.map((cell) => HEADER_LOOKUP[normalizeText(cell)] || null);
    const matched = new Set(fields.filter(Boolean)).size;
    if (matched >= 2) {
      headerIndex = i;
      headerFields = fields;
      break;
    }
  }
  if (headerIndex < 0) return [];

  const rows: PurchasePaymentImportRawRow[] = [];
  for (let i = headerIndex + 1; i < matrix.length; i++) {
    const matrixRow = Array.isArray(matrix[i]) ? matrix[i] : [];
    if (matrixRow.every((cell) => cellText(cell) === '')) continue;
    const raw: PurchasePaymentImportRawRow = {
      rowNumber: i + 1,
      date: '',
      invoiceNo: '',
      poNo: '',
      supplierName: '',
      amountRaw: '',
      cashAccountRaw: '',
      methodRaw: '',
      feeRaw: '',
      feeAccountRaw: '',
      notes: '',
    };
    headerFields.forEach((field, colIdx) => {
      if (!field || field === 'rowNumber') return;
      const value = matrixRow[colIdx];
      if (field === 'date') raw.date = value;
      else if (field === 'amountRaw') raw.amountRaw = value;
      else if (field === 'feeRaw') raw.feeRaw = value;
      else if (field === 'invoiceNo') raw.invoiceNo = cellText(value);
      else if (field === 'poNo') raw.poNo = cellText(value);
      else if (field === 'supplierName') raw.supplierName = cellText(value);
      else if (field === 'cashAccountRaw') raw.cashAccountRaw = cellText(value);
      else if (field === 'methodRaw') raw.methodRaw = cellText(value);
      else if (field === 'feeAccountRaw') raw.feeAccountRaw = cellText(value);
      else if (field === 'notes') raw.notes = cellText(value);
    });
    const hasMeaningfulValue =
      cellText(raw.date) !== '' ||
      raw.invoiceNo !== '' ||
      raw.poNo !== '' ||
      cellText(raw.amountRaw) !== '' ||
      raw.cashAccountRaw !== '';
    if (hasMeaningfulValue) rows.push(raw);
  }
  return rows;
}

export async function fetchPurchasePaymentImportContext(): Promise<PurchasePaymentImportContext> {
  const [invoiceRes, accountRes] = await Promise.all([
    supabase
      .from('purchase_invoices')
      .select(`
        id,
        invoice_number,
        total_amount,
        paid_amount,
        status,
        supplier_id,
        suppliers (name),
        purchase_orders (po_number, status)
      `)
      .order('created_at', { ascending: false }),
    supabase
      .from('chart_of_accounts')
      .select('id, account_code, account_name, category, sub_category')
      .eq('account_type', 'DETAIL')
      .order('account_code'),
  ]);

  if (invoiceRes.error) throw invoiceRes.error;
  if (accountRes.error) throw accountRes.error;

  const accounts = ((accountRes.data || []) as PurchasePaymentImportAccount[]);
  const apAccount =
    accounts.find((a) => /hutang usaha|hutang dagang/i.test(String(a.account_name || ''))) ||
    accounts.find((a) => String(a.sub_category || '').toUpperCase() === 'HUTANG') ||
    null;

  return {
    invoices: (invoiceRes.data || []) as unknown as PurchasePaymentImportInvoice[],
    accounts,
    apAccount: apAccount
      ? {
          id: apAccount.id,
          account_code: apAccount.account_code,
          account_name: apAccount.account_name,
        }
      : null,
  };
}

export function buildPurchasePaymentImportPlan(
  rows: PurchasePaymentImportRawRow[],
  context: PurchasePaymentImportContext,
): PurchasePaymentImportPlanRow[] {
  const cashAccounts = context.accounts.filter(isCashBankAccount);
  const expenseAccounts = context.accounts.filter(isExpenseAccount);

  const invoiceByNumber = new Map<string, PurchasePaymentImportInvoice>();
  const invoiceByNumberCompact = new Map<string, PurchasePaymentImportInvoice>();
  const invoiceByPo = new Map<string, PurchasePaymentImportInvoice>();
  const invoiceByPoCompact = new Map<string, PurchasePaymentImportInvoice>();

  const addInvoiceMap = (map: Map<string, PurchasePaymentImportInvoice>, key: string, inv: PurchasePaymentImportInvoice) => {
    if (key && !map.has(key)) map.set(key, inv);
  };

  for (const inv of context.invoices || []) {
    const invoiceNo = normalizeKey(inv.invoice_number);
    const invoiceCompact = compactKey(inv.invoice_number);
    addInvoiceMap(invoiceByNumber, invoiceNo, inv);
    addInvoiceMap(invoiceByNumberCompact, invoiceCompact, inv);

    const poNo = normalizeKey(inv.purchase_orders?.po_number);
    const poCompact = compactKey(inv.purchase_orders?.po_number);
    addInvoiceMap(invoiceByPo, poNo, inv);
    addInvoiceMap(invoiceByPoCompact, poCompact, inv);

    // Fallback format standar hasil sinkronisasi: INV-<No. PO>
    if (poNo) {
      const generated = normalizeKey(`INV-${inv.purchase_orders?.po_number}`);
      const generatedCompact = compactKey(`INV-${inv.purchase_orders?.po_number}`);
      addInvoiceMap(invoiceByNumber, generated, inv);
      addInvoiceMap(invoiceByNumberCompact, generatedCompact, inv);
    }
  }

  const findInvoice = (invoiceInput: string, poInput: string): PurchasePaymentImportInvoice | null => {
    const candidates = [
      { value: invoiceInput, preferInvoice: true },
      { value: poInput, preferInvoice: false },
    ];
    for (const candidate of candidates) {
      const key = normalizeKey(candidate.value);
      const compact = compactKey(candidate.value);
      if (!key) continue;
      const maps = candidate.preferInvoice
        ? [invoiceByNumber, invoiceByNumberCompact, invoiceByPo, invoiceByPoCompact]
        : [invoiceByPo, invoiceByPoCompact, invoiceByNumber, invoiceByNumberCompact];
      for (const map of maps) {
        const found = map.get(key) || map.get(compact);
        if (found) return found;
      }
    }
    return null;
  };

  const paidTracker = new Map<string, number>();

  return rows.map((raw) => {
    const errors: string[] = [];

    const date = parseImportDate(raw.date);
    if (!date) {
      errors.push('Tanggal bayar wajib diisi / format tidak dikenali (contoh: 2026-12-23 atau 23/12/2026)');
    }

    const invoiceInput = String(raw.invoiceNo || '').trim();
    const poInput = String(raw.poNo || '').trim();
    if (!invoiceInput && !poInput) {
      errors.push('No. Tagihan atau No. PO wajib diisi');
    }

    const cashAccount = matchAccount(cashAccounts, raw.cashAccountRaw);
    if (!raw.cashAccountRaw.trim()) {
      errors.push('Kode Akun Kas/Bank wajib diisi');
    } else if (!cashAccount) {
      errors.push(`Akun Kas/Bank '${raw.cashAccountRaw}' tidak ditemukan`);
    }

    const amountProvided = cellText(raw.amountRaw) !== '';
    const parsedAmount = amountProvided ? parseImportNumber(raw.amountRaw) : 0;
    if (amountProvided && !(parsedAmount > 0)) {
      errors.push('Jumlah harus lebih dari 0');
    }

    const transferFeeRaw = parseImportNumber(raw.feeRaw);
    const transferFee = transferFeeRaw > 0 ? transferFeeRaw : 0;

    let feeAccount: PurchasePaymentImportAccount | null = null;
    if (transferFee > 0) {
      if (!raw.feeAccountRaw.trim()) {
        errors.push('Kode Akun Biaya wajib diisi jika Biaya Admin > 0');
      } else {
        feeAccount = matchAccount(expenseAccounts, raw.feeAccountRaw);
        if (!feeAccount) {
          errors.push(`Akun Biaya '${raw.feeAccountRaw}' tidak ditemukan`);
        }
      }
    }

    const invoice = findInvoice(invoiceInput, poInput);
    let amount = parsedAmount;
    let remainingBefore = 0;
    let remainingAfter = 0;
    let nextPaidAmount = 0;
    let nextStatus: 'UNPAID' | 'PARTIAL' | 'PAID' = 'UNPAID';

    if (!invoice && (invoiceInput || poInput)) {
      errors.push(
        `Tagihan tidak ditemukan untuk ${invoiceInput ? `No. Tagihan '${invoiceInput}'` : `No. PO '${poInput}'`}`,
      );
    }

    if (invoice) {
      const poStatus = String(invoice.purchase_orders?.status || '').toUpperCase();
      if (poStatus.startsWith('RETURNED')) {
        errors.push('PO terkait sudah diretur, tidak dapat dilunasi');
      }

      const total = Number(invoice.total_amount || 0);
      const currentPaid = paidTracker.has(String(invoice.id))
        ? Number(paidTracker.get(String(invoice.id)) || 0)
        : Number(invoice.paid_amount || 0);
      remainingBefore = Math.max(0, total - currentPaid);

      if (remainingBefore <= 0.5) {
        errors.push('Tagihan sudah lunas / tidak ada sisa');
        amount = 0;
      } else if (!amountProvided) {
        amount = remainingBefore;
      } else if (amount > remainingBefore + 0.5) {
        errors.push(
          `Jumlah ${formatRupiah(amount)} melebihi sisa tagihan ${formatRupiah(remainingBefore)}`,
        );
      }

      if (amount > 0 && amount <= remainingBefore + 0.5) {
        nextPaidAmount = currentPaid + amount;
        remainingAfter = Math.max(0, total - nextPaidAmount);
        nextStatus = nextPaidAmount >= total - 0.5 ? 'PAID' : 'PARTIAL';
      }
    }

    const valid = errors.length === 0 && Boolean(invoice) && Boolean(cashAccount) && amount > 0;
    if (valid && invoice) {
      paidTracker.set(String(invoice.id), nextPaidAmount);
    }

    return {
      rowNumber: raw.rowNumber,
      raw,
      valid,
      errors,
      date,
      invoiceId: invoice ? String(invoice.id) : '',
      invoiceNumber: invoice ? String(invoice.invoice_number || '') : '',
      poNumber: invoice ? String(invoice.purchase_orders?.po_number || '') : '',
      supplierName: invoice ? String(invoice.suppliers?.name || raw.supplierName || '') : raw.supplierName || '',
      amount,
      method: normalizePaymentMethod(raw.methodRaw),
      cashAccountId: cashAccount ? String(cashAccount.id) : '',
      cashAccountLabel: cashAccount
        ? `${cashAccount.account_code || ''} - ${cashAccount.account_name || ''}`.trim()
        : '',
      transferFee,
      feeAccountId: feeAccount ? String(feeAccount.id) : null,
      feeAccountLabel: feeAccount
        ? `${feeAccount.account_code || ''} - ${feeAccount.account_name || ''}`.trim()
        : '',
      notes: String(raw.notes || '').trim(),
      remainingBefore,
      remainingAfter,
      nextPaidAmount,
      nextStatus,
      execStatus: valid ? 'PENDING' : 'FAILED',
      execError: valid ? null : errors.join('; '),
    };
  });
}

export async function executePurchasePaymentImport(
  plan: PurchasePaymentImportPlanRow[],
  context: PurchasePaymentImportContext,
  onProgress?: (done: number, total: number) => void,
): Promise<PurchasePaymentImportExecutionResult> {
  const rows = plan.map((row) => ({ ...row, errors: [...row.errors] }));
  const validTotal = rows.filter((r) => r.valid).length;

  if (!context.apAccount?.id) {
    throw new Error('Akun Hutang Usaha (AP) belum diset. Mohon set COA Hutang Usaha.');
  }
  const apAccountId = context.apAccount.id;

  const createJournal = async (row: PurchasePaymentImportPlanRow, paymentId: string) => {
    const cashOut = row.amount + row.transferFee;
    const supplierPart = row.supplierName ? ` (${row.supplierName})` : '';
    const notesPart = row.notes ? ` - ${row.notes}` : '';
    const description = `Pembayaran Hutang ${row.invoiceNumber}${supplierPart}${notesPart}`.trim();
    const voucherNo = `PAY-${row.invoiceNumber || 'INV'}-${Date.now().toString().slice(-6)}`;

    const { data: entry, error: entryError } = await supabase
      .from('journal_entries')
      .insert([
        {
          entry_date: row.date,
          voucher_no: voucherNo,
          description,
          entry_type: 'PAYMENT',
          total_amount: cashOut,
          reference: paymentId,
          source_table: 'purchase_payments',
        },
      ])
      .select()
      .single();
    if (entryError) throw entryError;
    if (!entry?.id) throw new Error('Gagal membuat jurnal pembayaran (header).');

    const itemsPayload: Array<{
      journal_entry_id: string;
      account_id: string;
      debit: number;
      credit: number;
      description: string;
    }> = [
      {
        journal_entry_id: entry.id,
        account_id: apAccountId,
        debit: row.amount,
        credit: 0,
        description: 'Pelunasan Hutang',
      },
    ];

    if (row.transferFee > 0 && row.feeAccountId) {
      itemsPayload.push({
        journal_entry_id: entry.id,
        account_id: row.feeAccountId,
        debit: row.transferFee,
        credit: 0,
        description: 'Biaya Admin/Transfer',
      });
    }

    itemsPayload.push({
      journal_entry_id: entry.id,
      account_id: row.cashAccountId,
      debit: 0,
      credit: cashOut,
      description: 'Pengeluaran Kas/Bank',
    });

    try {
      const { error: itemsErr } = await supabase.from('journal_entry_items').insert(itemsPayload);
      if (itemsErr) throw itemsErr;
    } catch (e) {
      await supabase.from('journal_entries').delete().eq('id', entry.id);
      throw e;
    }
    return String(entry.id);
  };

  let doneCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.valid) continue;
    doneCount += 1;
    onProgress?.(doneCount, validTotal);
    try {
      if (!row.invoiceId) throw new Error('Tagihan tidak ditemukan');
      if (!row.cashAccountId) throw new Error('Akun kas/bank belum dipilih');

      // Ambil ulang kondisi tagihan agar saldo bayar selalu akurat.
      const { data: inv, error: invErr } = await supabase
        .from('purchase_invoices')
        .select('id, invoice_number, total_amount, paid_amount, status, purchase_orders (status)')
        .eq('id', row.invoiceId)
        .single();
      if (invErr) throw invErr;
      if (!inv) throw new Error('Tagihan tidak ditemukan');

      const invRow = inv as unknown as {
        purchase_orders?: { status?: string | null } | null;
        total_amount?: number | string | null;
        paid_amount?: number | string | null;
      };
      const poStatus = String(invRow.purchase_orders?.status || '').toUpperCase();
      if (poStatus.startsWith('RETURNED')) {
        throw new Error('PO terkait sudah diretur, tidak dapat dilunasi');
      }

      const total = Number(invRow.total_amount || 0);
      const currentPaid = Number(invRow.paid_amount || 0);
      const remaining = Math.max(0, total - currentPaid);

      if (remaining <= 0.5) throw new Error('Tagihan sudah lunas');
      if (row.amount > remaining + 0.5) {
        throw new Error(`Jumlah melebihi sisa tagihan (sisa ${formatRupiah(remaining)})`);
      }

      const { data: newPay, error: payError } = await supabase
        .from('purchase_payments')
        .insert([
          {
            invoice_id: row.invoiceId,
            payment_date: row.date,
            amount: row.amount,
            transfer_fee: row.transferFee,
            fee_account_id: row.transferFee > 0 ? row.feeAccountId : null,
            payment_method: row.method,
            payment_account_id: row.cashAccountId,
            notes: row.notes || null,
          },
        ])
        .select()
        .single();
      if (payError) throw payError;
      if (!newPay?.id) throw new Error('Gagal menyimpan data pembayaran');

      const paymentId = String(newPay.id);

      let journalId = '';
      try {
        journalId = await createJournal(row, paymentId);
      } catch (e) {
        await supabase.from('purchase_payments').delete().eq('id', paymentId);
        throw e;
      }

      const newPaidAmount = currentPaid + row.amount;
      const newStatus = newPaidAmount >= total - 0.5 ? 'PAID' : 'PARTIAL';
      const { error: updateInvErr } = await supabase
        .from('purchase_invoices')
        .update({ paid_amount: newPaidAmount, status: newStatus })
        .eq('id', row.invoiceId);

      if (updateInvErr) {
        if (journalId) await supabase.from('journal_entries').delete().eq('id', journalId);
        await supabase.from('purchase_payments').delete().eq('id', paymentId);
        throw updateInvErr;
      }

      row.execStatus = 'SUCCESS';
      row.execError = null;
      row.paymentId = paymentId;
    } catch (e: unknown) {
      row.execStatus = 'FAILED';
      row.execError = e instanceof Error ? e.message : String(e);
    }
  }

  const success = rows.filter((r) => r.execStatus === 'SUCCESS').length;
  return {
    rows,
    total: rows.length,
    success,
    failed: rows.length - success,
  };
}
