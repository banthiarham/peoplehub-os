/**
 * The printable payslip, as the API builds it (apps/api/src/modules/payroll/payslip-document.ts).
 * The web view and the PDF both render this one shape, so they always agree.
 */
export interface PayslipLine {
  code: string;
  name: string;
  amount: number;
}

export interface PayslipDocument {
  status: 'DRAFT' | 'PUBLISHED';
  month: number;
  year: number;
  periodLabel: string;
  company: {
    name: string;
    address: string | null;
    /** False when the legal entity's street address or pincode is missing. */
    addressComplete?: boolean;
    /** The one registration number printed: CIN, else GSTIN, else PAN. */
    registration: { label: 'CIN' | 'GSTIN' | 'PAN'; number: string } | null;
    logoUrl: string | null;
    signatory: string | null;
  };
  employee: {
    name: string;
    code: string;
    designation: string | null;
    department: string | null;
  };
  periodStart: string;
  periodEnd: string;
  /** Null until an administrator sets the salary payment date. */
  paymentDate: string | null;
  paidDays: number | null;
  lopDays: number | null;
  earnings: PayslipLine[];
  deductions: PayslipLine[];
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  netPayInWords: string;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const rupees = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** `₹12,34,567.50` - payslips always show paise, unlike the rounded `formatINR`. */
export function formatPayslipAmount(amount: number): string {
  return `₹${rupees.format(amount)}`;
}

/** `2026-04-16` → `16 Apr 2026`, read as a calendar day with no time zone shift. */
export function formatPayslipDay(iso: string | null): string {
  if (!iso) return '—';
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return iso;
  return `${String(day).padStart(2, '0')} ${MONTHS_SHORT[month - 1]} ${year}`;
}

export function formatPayslipDays(value: number | null): string {
  if (value === null || value === undefined) return '—';
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
}
