import PDFDocument from 'pdfkit';
import { PayslipDocument, PayslipLine } from './payslip-document';

/**
 * Renders a payslip document as an A4 PDF.
 *
 * DejaVu Sans is embedded because PDF's built-in Helvetica has no rupee sign (U+20B9). It
 * is resolved through node_modules, so it ships with `npm ci` in every environment and
 * needs no extra asset copying in the Docker image.
 */

const FONT = {
  regular: require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'),
  bold: require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'),
  italic: require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Oblique.ttf'),
  boldItalic: require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-BoldOblique.ttf'),
};

const COLOR = {
  ink: '#111827',
  muted: '#6b7280',
  faint: '#9ca3af',
  line: '#d1d5db',
  labelBg: '#f6f7f9',
  bar: '#111111',
  tableHead: '#2f2f2f',
  totalBg: '#eef0f3',
  watermark: '#e5e7eb',
  white: '#ffffff',
};

const PAGE = { width: 595.28, height: 841.89, margin: 40 };
const CONTENT_WIDTH = PAGE.width - PAGE.margin * 2;
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatRupees(amount: number): string {
  return `₹${inr.format(amount)}`;
}

/** `2026-04-16` → `16 Apr 2026`, without passing through a time zone. */
export function formatDay(iso: string | null): string {
  if (!iso) return '—';
  const [year, month, day] = iso.split('-').map(Number);
  if (!year || !month || !day) return iso;
  return `${String(day).padStart(2, '0')} ${MONTHS_SHORT[month - 1]} ${year}`;
}

function formatDays(value: number | null): string {
  if (value === null || value === undefined) return '—';
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

type Doc = PDFKit.PDFDocument;

function fit(doc: Doc, text: string, width: number): string {
  if (doc.widthOfString(text) <= width) return text;
  let cut = text;
  while (cut.length > 1 && doc.widthOfString(`${cut}…`) > width) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/** One line of text inside a box, vertically centred, truncated rather than wrapped. */
function cellText(
  doc: Doc,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  opts: {
    font?: string;
    size?: number;
    color?: string;
    align?: 'left' | 'right' | 'center';
    pad?: number;
    /** Step the size down (to 7pt at most) before truncating a value that does not fit. */
    shrink?: boolean;
  } = {},
) {
  let size = opts.size ?? 9;
  const pad = opts.pad ?? 8;
  const inner = width - pad * 2;
  doc.font(opts.font ?? FONT.regular).fontSize(size).fillColor(opts.color ?? COLOR.ink);
  while (opts.shrink && size > 7 && doc.widthOfString(text) > inner) {
    size -= 0.5;
    doc.fontSize(size);
  }
  doc.text(fit(doc, text, inner), x + pad, y + (height - size) / 2 - 1, {
    width: inner,
    align: opts.align ?? 'left',
    lineBreak: false,
  });
}

function drawWatermark(doc: Doc) {
  doc.save();
  doc.rotate(-35, { origin: [PAGE.width / 2, PAGE.height / 2] });
  doc.font(FONT.bold).fontSize(110).fillColor(COLOR.watermark).fillOpacity(0.6);
  doc.text('DRAFT', 0, PAGE.height / 2 - 60, { width: PAGE.width, align: 'center', lineBreak: false });
  doc.restore();
  doc.fillOpacity(1);
}

function drawHeader(doc: Doc, slip: PayslipDocument): number {
  const x = PAGE.margin;
  let y = PAGE.margin;
  const leftWidth = CONTENT_WIDTH - 170;

  doc.font(FONT.bold).fontSize(14).fillColor(COLOR.ink);
  doc.text(slip.company.name.toUpperCase(), x, y, { width: leftWidth, lineGap: 1 });
  y = doc.y + 4;

  doc.font(FONT.regular).fontSize(8.5).fillColor(COLOR.muted);
  if (slip.company.address) {
    doc.text(slip.company.address, x, y, { width: leftWidth });
    y = doc.y + 2;
  }
  const ids = [
    slip.company.cin && `CIN: ${slip.company.cin}`,
    slip.company.pan && `PAN: ${slip.company.pan}`,
    slip.company.tan && `TAN: ${slip.company.tan}`,
  ].filter(Boolean) as string[];
  if (ids.length) {
    doc.text(ids.join('   ·   '), x, y, { width: leftWidth, lineBreak: false });
    y += 12;
  }

  const rightX = x + CONTENT_WIDTH - 170;
  doc.font(FONT.regular).fontSize(8.5).fillColor(COLOR.muted);
  doc.text('Payslip for the month', rightX, PAGE.margin + 2, { width: 170, align: 'right', lineBreak: false });
  doc.font(FONT.bold).fontSize(13).fillColor(COLOR.ink);
  doc.text(slip.periodLabel, rightX, PAGE.margin + 15, { width: 170, align: 'right', lineBreak: false });

  y = Math.max(y, PAGE.margin + 40) + 8;
  doc.moveTo(x, y).lineTo(x + CONTENT_WIDTH, y).lineWidth(1).strokeColor(COLOR.ink).stroke();
  y += 12;

  const barHeight = 26;
  doc.rect(x, y, CONTENT_WIDTH, barHeight).fill(COLOR.bar);
  cellText(doc, `SALARY SLIP — ${slip.periodLabel.toUpperCase()}`, x, y, CONTENT_WIDTH, barHeight, {
    font: FONT.bold,
    size: 11,
    color: COLOR.white,
    align: 'center',
  });
  return y + barHeight + 12;
}

function drawEmployeeGrid(doc: Doc, slip: PayslipDocument, top: number): number {
  const e = slip.employee;
  const rows: Array<[string, string, string, string]> = [
    ['Employee Name', e.name, 'Employee ID', e.code],
    ['Designation', e.designation ?? '—', 'Department', e.department ?? '—'],
    ['Pay Period', `${formatDay(slip.periodStart)} – ${formatDay(slip.periodEnd)}`, 'Payment Date', formatDay(slip.paymentDate)],
    ['Paid Days', formatDays(slip.paidDays), 'LOP Days', formatDays(slip.lopDays)],
  ];
  const labelWidth = 86;
  const valueWidth = CONTENT_WIDTH / 2 - labelWidth;
  const rowHeight = 21;
  const x = PAGE.margin;
  let y = top;

  for (const [l1, v1, l2, v2] of rows) {
    const cells: Array<[string, number, number, boolean]> = [
      [l1, x, labelWidth, true],
      [v1, x + labelWidth, valueWidth, false],
      [l2, x + CONTENT_WIDTH / 2, labelWidth, true],
      [v2, x + CONTENT_WIDTH / 2 + labelWidth, valueWidth, false],
    ];
    for (const [text, cx, width, isLabel] of cells) {
      if (isLabel) doc.rect(cx, y, width, rowHeight).fill(COLOR.labelBg);
      doc.rect(cx, y, width, rowHeight).lineWidth(0.6).strokeColor(COLOR.line).stroke();
      cellText(doc, text, cx, y, width, rowHeight, {
        font: isLabel ? FONT.regular : FONT.bold,
        size: isLabel ? 8.5 : 9,
        color: isLabel ? COLOR.muted : COLOR.ink,
        shrink: !isLabel,
      });
    }
    y += rowHeight;
  }
  return y + 14;
}

function drawComponentTable(doc: Doc, slip: PayslipDocument, top: number): number {
  const x = PAGE.margin;
  const half = CONTENT_WIDTH / 2;
  const amountWidth = 96;
  const nameWidth = half - amountWidth;
  const headHeight = 24;
  const rowHeight = 21;
  const bottomLimit = PAGE.height - PAGE.margin - 40;

  const drawHead = (y: number) => {
    doc.rect(x, y, CONTENT_WIDTH, headHeight).fill(COLOR.tableHead);
    cellText(doc, 'EARNINGS', x, y, nameWidth, headHeight, { font: FONT.bold, size: 8.5, color: COLOR.white });
    cellText(doc, 'AMOUNT', x + nameWidth, y, amountWidth, headHeight, { font: FONT.bold, size: 8.5, color: COLOR.white, align: 'right' });
    cellText(doc, 'DEDUCTIONS', x + half, y, nameWidth, headHeight, { font: FONT.bold, size: 8.5, color: COLOR.white });
    cellText(doc, 'AMOUNT', x + half + nameWidth, y, amountWidth, headHeight, { font: FONT.bold, size: 8.5, color: COLOR.white, align: 'right' });
    return y + headHeight;
  };

  const drawSide = (line: PayslipLine | undefined, sx: number, y: number) => {
    doc.rect(sx, y, nameWidth, rowHeight).lineWidth(0.6).strokeColor(COLOR.line).stroke();
    doc.rect(sx + nameWidth, y, amountWidth, rowHeight).lineWidth(0.6).strokeColor(COLOR.line).stroke();
    if (!line) return;
    cellText(doc, line.name, sx, y, nameWidth, rowHeight, { shrink: true });
    cellText(doc, formatRupees(line.amount), sx + nameWidth, y, amountWidth, rowHeight, { align: 'right' });
  };

  let y = drawHead(top);
  const count = Math.max(slip.earnings.length, slip.deductions.length, 1);
  for (let i = 0; i < count; i += 1) {
    if (y + rowHeight > bottomLimit) {
      doc.addPage();
      if (slip.status === 'DRAFT') drawWatermark(doc);
      y = drawHead(PAGE.margin);
    }
    drawSide(slip.earnings[i], x, y);
    drawSide(slip.deductions[i], x + half, y);
    y += rowHeight;
  }

  if (y + rowHeight > bottomLimit) {
    doc.addPage();
    if (slip.status === 'DRAFT') drawWatermark(doc);
    y = PAGE.margin;
  }
  doc.rect(x, y, CONTENT_WIDTH, rowHeight + 2).fill(COLOR.totalBg);
  doc.rect(x, y, CONTENT_WIDTH, rowHeight + 2).lineWidth(0.6).strokeColor(COLOR.line).stroke();
  const totalOpts = { font: FONT.bold, size: 9 };
  cellText(doc, 'GROSS EARNINGS', x, y, nameWidth, rowHeight + 2, totalOpts);
  cellText(doc, formatRupees(slip.grossPay), x + nameWidth, y, amountWidth, rowHeight + 2, { ...totalOpts, align: 'right' });
  cellText(doc, 'TOTAL DEDUCTIONS', x + half, y, nameWidth, rowHeight + 2, totalOpts);
  cellText(doc, formatRupees(slip.totalDeductions), x + half + nameWidth, y, amountWidth, rowHeight + 2, { ...totalOpts, align: 'right' });
  return y + rowHeight + 2 + 14;
}

function drawNetPay(doc: Doc, slip: PayslipDocument, top: number): number {
  let y = top;
  if (y + 120 > PAGE.height - PAGE.margin) {
    doc.addPage();
    if (slip.status === 'DRAFT') drawWatermark(doc);
    y = PAGE.margin;
  }
  const x = PAGE.margin;
  const barHeight = 32;
  doc.rect(x, y, CONTENT_WIDTH, barHeight).fill(COLOR.bar);
  cellText(doc, 'NET PAY (TAKE HOME)', x, y, CONTENT_WIDTH / 2, barHeight, { font: FONT.bold, size: 10.5, color: COLOR.white, pad: 12 });
  cellText(doc, formatRupees(slip.netPay), x + CONTENT_WIDTH / 2, y, CONTENT_WIDTH / 2, barHeight, {
    font: FONT.bold,
    size: 12.5,
    color: COLOR.white,
    align: 'right',
    pad: 12,
  });
  y += barHeight + 8;
  doc.font(FONT.italic).fontSize(8.5).fillColor(COLOR.muted);
  doc.text('Gross Earnings − Total Deductions', x, y, { width: CONTENT_WIDTH / 2, lineBreak: false });
  y += 13;
  doc.font(FONT.regular).fontSize(9).fillColor(COLOR.muted);
  doc.text('Amount in words: ', x, y, { continued: true });
  doc.font(FONT.italic).fillColor(COLOR.ink).text(slip.netPayInWords, { width: CONTENT_WIDTH });
  return doc.y + 24;
}

function drawFooter(doc: Doc, slip: PayslipDocument, top: number) {
  const x = PAGE.margin;
  let y = top;
  doc.moveTo(x, y).lineTo(x + CONTENT_WIDTH, y).lineWidth(0.6).strokeColor(COLOR.line).stroke();
  y += 10;
  if (slip.company.signatory) {
    doc.font(FONT.boldItalic).fontSize(13).fillColor(COLOR.ink);
    doc.text(slip.company.signatory, x, y, { width: CONTENT_WIDTH, align: 'right', lineBreak: false });
    y += 20;
  }
  doc.font(FONT.regular).fontSize(8.5).fillColor(COLOR.muted);
  doc.text(`Authorised Signatory | ${slip.company.name}`, x, y, { width: CONTENT_WIDTH, align: 'right', lineBreak: false });
  y += 22;
  doc.moveTo(x, y).lineTo(x + CONTENT_WIDTH, y).lineWidth(0.4).strokeColor(COLOR.line).stroke();
  y += 8;
  doc.font(FONT.regular).fontSize(7.5).fillColor(COLOR.faint);
  const note =
    slip.status === 'DRAFT'
      ? 'Draft preview — this payslip has not been published to the employee and may still change.'
      : 'This is a system-generated payslip and does not require a physical signature.';
  doc.text(note, x, y, { width: CONTENT_WIDTH, align: 'center', lineBreak: false });
}

export function renderPayslipPdf(slip: PayslipDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: PAGE.margin,
      info: {
        Title: `Payslip ${slip.periodLabel} - ${slip.employee.name}`,
        Author: slip.company.name,
        Subject: `Salary slip for ${slip.periodLabel}`,
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    if (slip.status === 'DRAFT') drawWatermark(doc);
    let y = drawHeader(doc, slip);
    y = drawEmployeeGrid(doc, slip, y);
    y = drawComponentTable(doc, slip, y);
    y = drawNetPay(doc, slip, y);
    drawFooter(doc, slip, y);
    doc.end();
  });
}

/** `Payslip_M112_Dec_2025.pdf`, safe for a Content-Disposition header. */
export function payslipFileName(slip: PayslipDocument): string {
  const code = slip.employee.code.replace(/[^A-Za-z0-9_-]/g, '');
  const draft = slip.status === 'DRAFT' ? '_DRAFT' : '';
  return `Payslip_${code || 'employee'}_${MONTHS_SHORT[slip.month - 1]}_${slip.year}${draft}.pdf`;
}
