'use client';

import { Download } from 'lucide-react';
import { useState } from 'react';
import { downloadFile } from '@/lib/download';
import {
  formatPayslipAmount,
  formatPayslipDay,
  formatPayslipDays,
  type PayslipDocument,
  type PayslipLine,
} from '@/lib/payslip';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toaster';
import { payrollApiError } from './payroll-run-action-button';

interface PayrollPayslipViewProps {
  document: PayslipDocument;
  /** API path of the PDF; shows a Download PDF button when set. */
  pdfPath?: string;
}

function DetailCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] border-b border-line">
      <dt className="bg-canvas px-3 py-2 text-xs text-ink-muted">{label}</dt>
      <dd className="truncate px-3 py-2 text-sm font-semibold" title={value}>
        {value}
      </dd>
    </div>
  );
}

function LinesTable({
  heading,
  lines,
  totalLabel,
  total,
}: {
  heading: string;
  lines: PayslipLine[];
  totalLabel: string;
  total: number;
}) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="bg-neutral-800 text-[11px] font-semibold uppercase tracking-[0.06em] text-white">
          <th className="px-3 py-2 text-left">{heading}</th>
          <th className="px-3 py-2 text-right">Amount</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-line">
        {lines.length ? (
          lines.map((line, i) => (
            <tr key={`${line.code}-${i}`}>
              <td className="px-3 py-2">{line.name}</td>
              <td className="px-3 py-2 text-right tabular-nums">{formatPayslipAmount(line.amount)}</td>
            </tr>
          ))
        ) : (
          <tr>
            <td className="px-3 py-2 text-ink-muted" colSpan={2}>
              None
            </td>
          </tr>
        )}
      </tbody>
      <tfoot>
        <tr className="border-t border-line bg-neutral-100 font-semibold">
          <td className="px-3 py-2 uppercase">{totalLabel}</td>
          <td className="px-3 py-2 text-right tabular-nums">{formatPayslipAmount(total)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

/**
 * The payslip document: company header, employee details, earnings and deductions side by
 * side, net pay and the amount in words. Mirrors the PDF the API renders from the same data.
 */
export function PayrollPayslipView({ document: slip, pdfPath }: PayrollPayslipViewProps) {
  const toast = useToast();
  const [downloading, setDownloading] = useState(false);
  const e = slip.employee;

  const download = async () => {
    if (!pdfPath) return;
    setDownloading(true);
    try {
      await downloadFile(pdfPath, `Payslip_${e.code}_${slip.periodLabel.replace(' ', '_')}.pdf`);
    } catch (err) {
      toast(payrollApiError(err), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-3">
      {pdfPath && (
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={download} disabled={downloading}>
            <Download className="h-4 w-4" /> {downloading ? 'Preparing…' : 'Download PDF'}
          </Button>
        </div>
      )}

      <article className="relative overflow-hidden rounded-xl border border-line bg-white text-ink">
        {slip.status === 'DRAFT' && (
          <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs font-medium text-amber-800">
            Draft preview — not published to the employee yet. Figures may still change.
          </div>
        )}

        <header className="flex items-start justify-between gap-4 px-5 pb-3 pt-5">
          <div className="flex min-w-0 items-start gap-3">
            {slip.company.logoUrl && (
              <img src={slip.company.logoUrl} alt="" className="h-11 w-11 shrink-0 object-contain" />
            )}
            <div className="min-w-0">
              <p className="text-base font-bold uppercase leading-tight tracking-tight">{slip.company.name}</p>
              {slip.company.address && <p className="mt-1 text-xs text-ink-muted">{slip.company.address}</p>}
              {slip.company.registration && (
                <p className="text-xs text-ink-muted">
                  {slip.company.registration.label}: {slip.company.registration.number}
                </p>
              )}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-xs text-ink-muted">Payslip for the month</p>
            <p className="text-base font-bold">{slip.periodLabel}</p>
          </div>
        </header>

        <div className="mx-5 border-t border-ink" />

        <div className="px-5 py-4">
          <h2 className="bg-neutral-900 py-2 text-center text-sm font-bold uppercase tracking-wide text-white">
            Salary slip — {slip.periodLabel}
          </h2>

          <dl className="mt-4 grid overflow-hidden rounded-md border-x border-t border-line sm:grid-cols-2 sm:[&>div:nth-child(odd)]:border-r">
            <DetailCell label="Employee Name" value={e.name} />
            <DetailCell label="Employee ID" value={e.code} />
            <DetailCell label="Designation" value={e.designation ?? '—'} />
            <DetailCell label="Department" value={e.department ?? '—'} />
            <DetailCell
              label="Pay Period"
              value={`${formatPayslipDay(slip.periodStart)} – ${formatPayslipDay(slip.periodEnd)}`}
            />
            <DetailCell label="Payment Date" value={formatPayslipDay(slip.paymentDate)} />
            <DetailCell label="Paid Days" value={formatPayslipDays(slip.paidDays)} />
            <DetailCell label="LOP Days" value={formatPayslipDays(slip.lopDays)} />
          </dl>

          <div className="mt-4 grid overflow-hidden rounded-md border border-line sm:grid-cols-2 sm:divide-x sm:divide-line">
            <LinesTable heading="Earnings" lines={slip.earnings} totalLabel="Gross earnings" total={slip.grossPay} />
            <LinesTable
              heading="Deductions"
              lines={slip.deductions}
              totalLabel="Total deductions"
              total={slip.totalDeductions}
            />
          </div>

          <div className="mt-4 flex items-center justify-between bg-neutral-900 px-4 py-3 text-white">
            <span className="text-sm font-bold uppercase tracking-wide">Net pay (take home)</span>
            <span className="text-lg font-bold tabular-nums">{formatPayslipAmount(slip.netPay)}</span>
          </div>
          <p className="mt-2 text-xs italic text-ink-muted">Gross Earnings − Total Deductions</p>
          <p className="mt-1 text-sm text-ink-muted">
            Amount in words: <span className="italic text-ink">{slip.netPayInWords}</span>
          </p>
        </div>

        <footer className="mx-5 border-t border-line pb-5 pt-4 text-right">
          {slip.company.signatory && <p className="text-base font-bold italic">{slip.company.signatory}</p>}
          <p className="text-xs text-ink-muted">Authorised Signatory | {slip.company.name}</p>
          <p className="mt-4 border-t border-line pt-3 text-center text-[11px] text-ink-faint">
            This is a system-generated payslip and does not require a physical signature.
          </p>
        </footer>
      </article>
    </div>
  );
}
