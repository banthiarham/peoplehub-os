/**
 * The payslip as a document: everything the web view and the PDF print, built in one place
 * so the two can never disagree.
 *
 * Two inputs feed it. `PayslipDetails` is the employee and company snapshot frozen on the
 * payslip row at publication, so an issued payslip keeps the designation and company
 * address it was issued with. Draft previews (and payslips published before the snapshot
 * existed) have no snapshot, and build one from current records with `buildPayslipDetails`.
 */

/** Bumped when the snapshot shape changes; older snapshots fall back to current details. */
export const PAYSLIP_DETAILS_VERSION = 2;

/**
 * The one registration number printed under the company name. A company must print its CIN
 * on official documents (Companies Act 2013, s.12(3)(c)); an employer that is not a company
 * has none, so its GSTIN is used, and failing that its PAN.
 */
export interface PayslipRegistration {
  label: 'CIN' | 'GSTIN' | 'PAN';
  number: string;
}

export interface PayslipCompanyDetails {
  name: string;
  address: string | null;
  registration: PayslipRegistration | null;
  logoUrl: string | null;
  signatory: string | null;
}

/**
 * The company address as Setup records it. Saving the Setup company form writes the street,
 * city and state to the first legal entity and the full address with pincode to the first
 * location (each by name). See `setupCompanyAddress` for how it is read back.
 */
export interface SetupCompanyAddress {
  primaryLegalEntityId: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
}

/**
 * What the payslip prints about the employee. Tax and bank identifiers (PAN, UAN, account
 * number) are deliberately left out: the payslip does not need them, and leaving them out
 * keeps them off every copy that is downloaded, printed or forwarded.
 */
export interface PayslipEmployeeDetails {
  name: string;
  code: string;
  designation: string | null;
  department: string | null;
}

export interface PayslipDetails {
  version: number;
  company: PayslipCompanyDetails;
  employee: PayslipEmployeeDetails;
  /** Inclusive pay period as `YYYY-MM-DD`, clipped to the joining and exit dates. */
  periodStart: string;
  periodEnd: string;
}

export interface PayslipLine {
  code: string;
  name: string;
  amount: number;
}

export interface PayslipDocument {
  status: 'DRAFT' | 'PUBLISHED';
  month: number;
  year: number;
  /** e.g. "December 2025". */
  periodLabel: string;
  company: PayslipCompanyDetails;
  employee: PayslipEmployeeDetails;
  periodStart: string;
  periodEnd: string;
  /** Salary payment date; null until an administrator sets one. */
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

export interface PayslipSourceEmployee {
  firstName: string;
  lastName: string;
  employeeCode: string;
  joiningDate?: Date | null;
  exitDate?: Date | null;
  department?: { name: string } | null;
  designation?: { name: string } | null;
  legalEntity?: {
    id?: string;
    name: string;
    legalName?: string | null;
    cin?: string | null;
    gstin?: string | null;
    pan?: string | null;
    address?: string | null;
    city?: string | null;
    state?: string | null;
    payslipSignatory?: string | null;
  } | null;
}

export interface PayslipSourceTenant {
  name: string;
  legalName?: string | null;
  logoUrl?: string | null;
}

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Prisma Select for the employee fields `buildPayslipDetails` reads. */
export const PAYSLIP_EMPLOYEE_SELECT = {
  firstName: true,
  lastName: true,
  employeeCode: true,
  joiningDate: true,
  exitDate: true,
  department: { select: { name: true } },
  designation: { select: { name: true } },
  legalEntity: {
    select: {
      id: true,
      name: true,
      legalName: true,
      cin: true,
      gstin: true,
      pan: true,
      address: true,
      city: true,
      state: true,
      payslipSignatory: true,
    },
  },
} as const;

function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * Calendar day of a stored date in India. Employee dates may be stored at UTC midnight or
 * at IST midnight (18:30 UTC the day before); read in Asia/Kolkata both give the day meant.
 */
function istDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The payroll month, narrowed to the part the employee was employed for. */
export function payPeriod(
  month: number,
  year: number,
  joiningDate?: Date | null,
  exitDate?: Date | null,
): { start: string; end: string } {
  let start = isoDay(new Date(Date.UTC(year, month - 1, 1)));
  let end = isoDay(new Date(Date.UTC(year, month, 0)));
  if (joiningDate) {
    const joined = istDay(joiningDate);
    if (joined > start && joined <= end) start = joined;
  }
  if (exitDate) {
    const exited = istDay(exitDate);
    if (exited < end && exited >= start) end = exited;
  }
  return { start, end };
}

function joinAddress(parts: Array<string | null | undefined>): string | null {
  const text = parts.map(clean).filter(Boolean).join(', ');
  return text === '' ? null : text;
}

/**
 * The employee and company details printed on a payslip, from current records. Company
 * details come from the employee's legal entity, falling back to the tenant's name.
 */
type AddressRecord = { address?: string | null; city?: string | null; state?: string | null; pincode?: string | null };

/**
 * Setup's company address, taken whole from one record so street, city, state and pincode
 * always belong together: the primary legal entity when it has a street address (with the
 * primary location's pincode, which is where Setup stores it); otherwise the first location,
 * by name, that has a street address; otherwise just the city and state that are known.
 */
export function setupCompanyAddress(
  entity: ({ id: string } & AddressRecord) | null,
  locations: AddressRecord[],
): SetupCompanyAddress {
  const primaryLegalEntityId = entity?.id ?? null;
  const primaryLocation = locations[0] ?? null;
  if (entity && clean(entity.address)) {
    return {
      primaryLegalEntityId,
      address: clean(entity.address),
      city: clean(entity.city) ?? clean(primaryLocation?.city),
      state: clean(entity.state) ?? clean(primaryLocation?.state),
      pincode: clean(primaryLocation?.pincode),
    };
  }
  const withStreet = locations.find((location) => clean(location.address));
  if (withStreet) {
    return {
      primaryLegalEntityId,
      address: clean(withStreet.address),
      city: clean(withStreet.city),
      state: clean(withStreet.state),
      pincode: clean(withStreet.pincode),
    };
  }
  return {
    primaryLegalEntityId,
    address: null,
    city: clean(entity?.city) ?? clean(primaryLocation?.city),
    state: clean(entity?.state) ?? clean(primaryLocation?.state),
    pincode: clean(primaryLocation?.pincode),
  };
}

/**
 * The address printed on the payslip. A legal entity other than Setup's primary one that
 * records its own street address prints it; everyone else prints the Setup company address,
 * which is the complete one (street, city, state and pincode).
 */
function companyAddress(entity: PayslipSourceEmployee['legalEntity'], setup: SetupCompanyAddress | null): string | null {
  if (entity && clean(entity.address) && (!setup || entity.id !== setup.primaryLegalEntityId)) {
    return joinAddress([entity.address, entity.city, entity.state]);
  }
  if (setup) {
    const stateLine = [setup.state, setup.pincode].filter(Boolean).join(' ');
    const address = joinAddress([setup.address, setup.city, stateLine]);
    if (address) return address;
  }
  return entity ? joinAddress([entity.address, entity.city, entity.state]) : null;
}

function companyRegistration(entity: PayslipSourceEmployee['legalEntity']): PayslipRegistration | null {
  const cin = clean(entity?.cin);
  if (cin) return { label: 'CIN', number: cin };
  const gstin = clean(entity?.gstin);
  if (gstin) return { label: 'GSTIN', number: gstin };
  const pan = clean(entity?.pan);
  if (pan) return { label: 'PAN', number: pan };
  return null;
}

export function buildPayslipDetails(
  employee: PayslipSourceEmployee,
  tenant: PayslipSourceTenant | null,
  month: number,
  year: number,
  setup: SetupCompanyAddress | null = null,
): PayslipDetails {
  const entity = employee.legalEntity ?? null;
  const period = payPeriod(month, year, employee.joiningDate, employee.exitDate);
  return {
    version: PAYSLIP_DETAILS_VERSION,
    company: {
      name:
        clean(entity?.legalName) ??
        clean(entity?.name) ??
        clean(tenant?.legalName) ??
        clean(tenant?.name) ??
        'Company',
      address: companyAddress(entity, setup),
      registration: companyRegistration(entity),
      logoUrl: clean(tenant?.logoUrl),
      signatory: clean(entity?.payslipSignatory),
    },
    employee: {
      name: `${employee.firstName} ${employee.lastName}`.trim(),
      code: employee.employeeCode,
      designation: clean(employee.designation?.name),
      department: clean(employee.department?.name),
    },
    periodStart: period.start,
    periodEnd: period.end,
  };
}

/** Reads a stored snapshot, or null when it is missing or not one this code understands. */
export function parsePayslipDetails(value: unknown): PayslipDetails | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const details = value as Partial<PayslipDetails>;
  if (details.version !== PAYSLIP_DETAILS_VERSION) return null;
  if (!details.company || !details.employee || !details.periodStart || !details.periodEnd) return null;
  return details as PayslipDetails;
}

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function belowHundred(n: number): string {
  if (n < 20) return ONES[n];
  const tens = TENS[Math.floor(n / 10)];
  return n % 10 ? `${tens}-${ONES[n % 10]}` : tens;
}

function belowThousand(n: number): string {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  return [hundreds ? `${ONES[hundreds]} Hundred` : '', rest ? belowHundred(rest) : '']
    .filter(Boolean)
    .join(' ');
}

/** Whole number in words on the Indian system: crore, lakh, thousand, hundred. */
export function integerToIndianWords(value: number): string {
  let n = Math.floor(Math.abs(value));
  if (n === 0) return 'Zero';
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  n %= 10_000_000;
  const lakh = Math.floor(n / 100_000);
  n %= 100_000;
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  // Amounts of a hundred crore and up repeat the scale ("One Hundred Twenty Crore").
  if (crore) parts.push(`${integerToIndianWords(crore)} Crore`);
  if (lakh) parts.push(`${belowHundred(lakh)} Lakh`);
  if (thousand) parts.push(`${belowHundred(thousand)} Thousand`);
  if (n) parts.push(belowThousand(n));
  return parts.join(' ');
}

/** "Indian Rupee Twenty-Five Thousand Two Hundred Fifty-Eight Only", with paise when present. */
export function amountInWords(amount: number): string {
  const paiseTotal = Math.round(Math.abs(amount) * 100);
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;
  const sign = amount < 0 ? 'Minus ' : '';
  const paisePart = paise ? ` and ${belowHundred(paise)} Paise` : '';
  return `${sign}Indian Rupee ${integerToIndianWords(rupees)}${paisePart} Only`;
}

function lines(components: unknown, type: string): PayslipLine[] {
  if (!Array.isArray(components)) return [];
  return components
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object' && c.type === type)
    .map((c) => ({
      code: String(c.code ?? ''),
      name: String(c.name ?? c.code ?? ''),
      amount: Number(c.monthly ?? 0),
    }));
}

/**
 * Assembles the printable document. Only EARNING and DEDUCTION lines are printed: they are
 * exactly what gross and total deductions are summed from. Employer contributions (employer
 * PF, gratuity accrual) are a cost to the company, not money taken from the employee, so
 * listing them among deductions would make the columns disagree with net pay.
 */
export function buildPayslipDocument(input: {
  status: 'DRAFT' | 'PUBLISHED';
  month: number;
  year: number;
  details: PayslipDetails;
  components: unknown;
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  paidDays: number | null;
  lopDays: number | null;
  paymentDate: Date | string | null;
}): PayslipDocument {
  const paymentDate =
    input.paymentDate instanceof Date
      ? isoDay(input.paymentDate)
      : input.paymentDate
        ? String(input.paymentDate).slice(0, 10)
        : null;
  return {
    status: input.status,
    month: input.month,
    year: input.year,
    periodLabel: `${MONTH_NAMES[input.month - 1]} ${input.year}`,
    company: input.details.company,
    employee: input.details.employee,
    periodStart: input.details.periodStart,
    periodEnd: input.details.periodEnd,
    paymentDate,
    paidDays: input.paidDays,
    lopDays: input.lopDays,
    earnings: lines(input.components, 'EARNING'),
    deductions: lines(input.components, 'DEDUCTION'),
    grossPay: input.grossPay,
    totalDeductions: input.totalDeductions,
    netPay: input.netPay,
    netPayInWords: amountInWords(input.netPay),
  };
}
