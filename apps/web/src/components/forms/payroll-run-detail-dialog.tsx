'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Download, Send, Undo2 } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { useState } from 'react';
import { api } from '@/lib/api';
import { allows, viewerFromSession } from '@/lib/authz';
import { downloadFile } from '@/lib/download';
import type { PayslipDocument } from '@/lib/payslip';
import { formatDate, formatINR } from '@/lib/utils';
import { Badge, statusVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { useToast } from '@/components/ui/toaster';
import { PayrollPayslipView } from './payroll-payslip-view';
import { payrollApiError, POLICY_STALE_MESSAGE } from './payroll-run-action-button';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

interface RunEntry {
  id: string;
  employeeId: string;
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  /** When this employee's payslip from this run was published; null while unpublished. */
  payslipPublishedAt?: string | null;
  /** Payment date on the published payslip; null until one is added. */
  payslipPaymentDate?: string | null;
  errors?: string[];
  warnings?: string[];
  explanation?: string[];
  employee: {
    id: string;
    firstName: string;
    lastName: string;
    employeeCode: string;
    department: { name: string } | null;
  };
}

interface RunDetail {
  id: string;
  month: number;
  year: number;
  status: string;
  /** Salary payment date of the run, stamped on payslips as they are published. */
  paymentDate?: string | null;
  policyStale?: boolean;
  entries: RunEntry[];
  publishedPayslips?: number;
  totals: {
    totalNet: number;
    totalGross: number;
    totalDeductions: number;
    errors?: number;
    warnings?: number;
  };
}

interface PayrollRunDetailDialogProps {
  runId: string | null;
  onClose: () => void;
}

/** Payslips exist (published or as drafts to preview) once a run is locked. */
const PAYSLIP_STATUSES = ['LOCKED', 'PUBLISHED', 'CLOSED'];

/** Dialog showing a payroll run's per-employee entries; click an entry to view its payslip. */
export function PayrollRunDetailDialog({ runId, onClose }: PayrollRunDetailDialogProps) {
  const [entryId, setEntryId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The payment date being edited; null shows the run's saved date.
  const [dateDraft, setDateDraft] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: session } = useSession();
  const canPublish = allows(viewerFromSession(session), 'payrollPublish');

  const { data: run, isLoading } = useQuery<RunDetail>({
    queryKey: ['payroll', 'runs', runId],
    queryFn: () => api.get(`/payroll/runs/${runId}`).then((r) => r.data),
    enabled: !!runId,
  });

  const period = run ? `${MONTH_NAMES[run.month - 1]} ${run.year}` : '';
  // Looked up from the live query so a publish or withdraw shows up without reopening.
  const entry = run?.entries.find((e) => e.id === entryId) ?? null;
  const showPayslips = !!run && PAYSLIP_STATUSES.includes(run.status);
  const selectable = !!run && run.status === 'LOCKED' && canPublish;
  const unpublished = run?.entries.filter((e) => !e.payslipPublishedAt) ?? [];
  const missingPaymentDate =
    run?.entries.filter((e) => e.payslipPublishedAt && !e.payslipPaymentDate) ?? [];
  const savedPaymentDate = run?.paymentDate?.slice(0, 10) ?? '';
  const paymentDateValue = dateDraft ?? savedPaymentDate;

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['payroll'] });

  const publishSelected = useMutation({
    mutationFn: (employeeIds: string[]) =>
      api
        .post(`/payroll/runs/${runId}/payslips/publish`, { employeeIds })
        .then((r) => r.data as { published: number; runStatus: string }),
    onSuccess: (result) => {
      setSelected(new Set());
      refresh();
      toast(
        result.runStatus === 'PUBLISHED'
          ? `Published ${result.published} payslip(s) — every payslip in this run is now published`
          : `Published ${result.published} payslip(s)`,
        'success',
      );
    },
    onError: (err) => toast(payrollApiError(err), 'error'),
  });

  const saveRunDate = useMutation({
    mutationFn: (paymentDate: string | null) =>
      api
        .post(`/payroll/runs/${runId}/payment-date`, { paymentDate })
        .then((r) => r.data as { paymentDate: string | null; payslipsFilled: number }),
    onSuccess: (result) => {
      setDateDraft(null);
      refresh();
      toast(
        !result.paymentDate
          ? 'Payment date cleared'
          : result.payslipsFilled
            ? `Payment date saved and added to ${result.payslipsFilled} published payslip(s)`
            : 'Payment date saved — payslips published from this run will show it',
        'success',
      );
    },
    onError: (err) => toast(payrollApiError(err), 'error'),
  });

  const toggle = (employeeId: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(employeeId)) next.delete(employeeId);
      else next.add(employeeId);
      return next;
    });
  const allUnpublishedSelected =
    unpublished.length > 0 && unpublished.every((e) => selected.has(e.employeeId));

  return (
    <Dialog
      open={!!runId}
      onOpenChange={(open) => {
        if (!open) {
          setEntryId(null);
          setSelected(new Set());
          setDateDraft(null);
          onClose();
        }
      }}
    >
      <DialogContent
        className={`max-h-[85vh] overflow-y-auto ${entry ? 'max-w-3xl' : 'max-w-2xl'}`}
      >
        {entry && run ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Button
                  size="icon"
                  variant="outline"
                  className="h-7 w-7"
                  onClick={() => setEntryId(null)}
                  aria-label="Back to run"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                </Button>
                Payslip · {entry.employee.firstName} {entry.employee.lastName}
                {showPayslips && (
                  <Badge variant={entry.payslipPublishedAt ? 'success' : 'outline'}>
                    {entry.payslipPublishedAt ? 'Published' : 'Not published'}
                  </Badge>
                )}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              <EntryPayslip
                runId={run.id}
                runStatus={run.status}
                entry={entry}
                canPublish={canPublish}
                runPaymentDate={savedPaymentDate}
                onChanged={refresh}
              />
              {!!entry.errors?.length && (
                <IssueList title="Critical issues" variant="destructive" items={entry.errors} />
              )}
              {!!entry.warnings?.length && (
                <IssueList title="Warnings" variant="warning" items={entry.warnings} />
              )}
              {!!entry.explanation?.length && (
                <IssueList
                  title="Calculation explanation"
                  variant="outline"
                  items={entry.explanation}
                />
              )}
            </div>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                Payroll run · {period}
                {run && <Badge variant={statusVariant(run.status)}>{run.status}</Badge>}
              </DialogTitle>
              <DialogDescription>
                {run
                  ? `${run.entries.length} employees · Gross ${formatINR(run.totals.totalGross, true)} · Net ${formatINR(run.totals.totalNet, true)}${
                      showPayslips
                        ? ` · ${run.publishedPayslips ?? 0} of ${run.entries.length} payslips published`
                        : ''
                    }`
                  : 'Loading run details…'}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              {run?.policyStale && (
                <div
                  role="alert"
                  className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm font-medium text-amber-700"
                >
                  {POLICY_STALE_MESSAGE}
                </div>
              )}
              {run && ((run.totals.errors ?? 0) > 0 || (run.totals.warnings ?? 0) > 0) && (
                <div className="rounded-lg border border-line bg-canvas p-3 text-sm">
                  {(run.totals.errors ?? 0) > 0 && (
                    <p className="font-medium text-danger">
                      {run.totals.errors} critical issue(s) block payroll approval.
                    </p>
                  )}
                  {(run.totals.warnings ?? 0) > 0 && (
                    <p className="text-ink-muted">
                      {run.totals.warnings} warning(s) need payroll review before publishing.
                    </p>
                  )}
                </div>
              )}
              {run && run.entries.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/export`, 'payroll-register.csv')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> Register
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/bank-file`, 'bank-file.csv')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> Bank file
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/statutory/pf-ecr`, 'pf-ecr.txt')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> PF ECR
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/statutory/form-16`, 'form-16-data.csv')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> Form 16
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/statutory/24q`, '24q-tds-data.csv')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> 24Q
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="w-fit"
                    onClick={() =>
                      downloadFile(`/payroll/runs/${run.id}/accounting/gl`, 'payroll-gl.csv')
                    }
                  >
                    <Download className="h-3.5 w-3.5" /> GL
                  </Button>
                </div>
              )}
              {canPublish && run && run.entries.length > 0 && (
                <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-canvas p-3">
                  <label className="text-xs text-ink-muted">
                    <span className="mb-1 block font-medium">Salary payment date</span>
                    <Input
                      type="date"
                      value={paymentDateValue}
                      onChange={(e) => setDateDraft(e.target.value)}
                      className="h-9 w-40"
                    />
                  </label>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      !paymentDateValue ||
                      saveRunDate.isPending ||
                      (paymentDateValue === savedPaymentDate && !missingPaymentDate.length)
                    }
                    onClick={() => saveRunDate.mutate(paymentDateValue)}
                  >
                    {saveRunDate.isPending ? 'Saving…' : 'Save date'}
                  </Button>
                  {savedPaymentDate && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saveRunDate.isPending}
                      onClick={() => saveRunDate.mutate(null)}
                    >
                      Clear
                    </Button>
                  )}
                  <p className="w-full text-xs text-ink-muted">
                    {savedPaymentDate
                      ? `Payslips published from this run show ${formatDate(savedPaymentDate)} as the payment date.`
                      : 'Set the date salary is paid before publishing, and every payslip shows it. Without one, payslips show “—” until it is added.'}
                  </p>
                  {missingPaymentDate.length > 0 && (
                    <p className="w-full text-xs font-medium text-amber-700">
                      {missingPaymentDate.length} published payslip(s) have no payment date — saving
                      a date adds it to them.
                    </p>
                  )}
                </div>
              )}
              {selectable && unpublished.length > 0 && (
                <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-canvas p-3">
                  <Button
                    size="sm"
                    disabled={!selected.size || publishSelected.isPending}
                    onClick={() => publishSelected.mutate([...selected])}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {publishSelected.isPending
                      ? 'Publishing…'
                      : `Publish selected (${selected.size})`}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={publishSelected.isPending}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Publish ${unpublished.length} remaining payslip(s) to employees?`,
                        )
                      ) {
                        publishSelected.mutate(unpublished.map((e) => e.employeeId));
                      }
                    }}
                  >
                    Publish all remaining ({unpublished.length})
                  </Button>
                  <p className="text-xs text-ink-muted">
                    Select employees below to publish only their payslips. The run is marked
                    published once every payslip is.
                  </p>
                </div>
              )}
              {isLoading || !run ? (
                <div className="space-y-2">
                  {[...Array(6)].map((_, i) => (
                    <Skeleton key={i} className="h-10" />
                  ))}
                </div>
              ) : run.entries.length ? (
                <Table>
                  <THead>
                    <TR>
                      {selectable && (
                        <TH className="w-8">
                          <input
                            type="checkbox"
                            aria-label="Select all unpublished payslips"
                            checked={allUnpublishedSelected}
                            disabled={!unpublished.length}
                            onChange={() =>
                              setSelected(
                                allUnpublishedSelected
                                  ? new Set()
                                  : new Set(unpublished.map((e) => e.employeeId)),
                              )
                            }
                          />
                        </TH>
                      )}
                      <TH>Employee</TH>
                      <TH>Checks</TH>
                      {showPayslips && <TH>Payslip</TH>}
                      <TH className="text-right">Gross</TH>
                      <TH className="text-right">Deductions</TH>
                      <TH className="text-right">Net</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {run.entries.map((e) => (
                      <TR
                        key={e.id}
                        className="cursor-pointer hover:bg-primary-50/40"
                        onClick={() => setEntryId(e.id)}
                      >
                        {selectable && (
                          <TD onClick={(event) => event.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`Select ${e.employee.firstName} ${e.employee.lastName}`}
                              checked={selected.has(e.employeeId)}
                              disabled={!!e.payslipPublishedAt}
                              onChange={() => toggle(e.employeeId)}
                            />
                          </TD>
                        )}
                        <TD>
                          <span className="block font-medium">
                            {e.employee.firstName} {e.employee.lastName}
                          </span>
                          <span className="block text-xs text-ink-muted">
                            {e.employee.employeeCode} · {e.employee.department?.name ?? '—'}
                          </span>
                        </TD>
                        <TD>
                          <div className="flex gap-1">
                            {!!e.errors?.length && (
                              <Badge variant="destructive">{e.errors.length} errors</Badge>
                            )}
                            {!!e.warnings?.length && (
                              <Badge variant="warning">{e.warnings.length} warnings</Badge>
                            )}
                            {!e.errors?.length && !e.warnings?.length && (
                              <Badge variant="success">Clear</Badge>
                            )}
                          </div>
                        </TD>
                        {showPayslips && (
                          <TD>
                            <Badge variant={e.payslipPublishedAt ? 'success' : 'outline'}>
                              {e.payslipPublishedAt ? 'Published' : 'Draft'}
                            </Badge>
                          </TD>
                        )}
                        <TD className="text-right tabular-nums text-ink-muted">
                          {formatINR(e.grossPay)}
                        </TD>
                        <TD className="text-right tabular-nums text-ink-muted">
                          −{formatINR(e.totalDeductions)}
                        </TD>
                        <TD className="text-right font-medium tabular-nums">
                          {formatINR(e.netPay)}
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              ) : (
                <p className="py-6 text-center text-sm text-ink-muted">
                  No entries yet — process the run to compute payslips.
                </p>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * One employee's payslip inside the run dialog: the document (DRAFT until published), its
 * PDF, and publishing or withdrawing just this employee's payslip.
 */
function EntryPayslip({
  runId,
  runStatus,
  entry,
  canPublish,
  runPaymentDate,
  onChanged,
}: {
  runId: string;
  runStatus: string;
  entry: RunEntry;
  canPublish: boolean;
  /** The run's payment date (YYYY-MM-DD), stamped on the payslip when it is published. */
  runPaymentDate: string;
  onChanged: () => void;
}) {
  const toast = useToast();
  const base = `/payroll/runs/${runId}/payslips/${entry.employeeId}`;
  const published = !!entry.payslipPublishedAt;
  const {
    data: document,
    isLoading,
    error,
  } = useQuery<PayslipDocument>({
    queryKey: ['payroll', 'runs', runId, 'payslip', entry.employeeId, published],
    queryFn: () => api.get(base).then((r) => r.data),
  });

  const publish = useMutation({
    mutationFn: () =>
      api.post(`/payroll/runs/${runId}/payslips/publish`, { employeeIds: [entry.employeeId] }),
    onSuccess: () => {
      onChanged();
      toast(`Payslip published to ${entry.employee.firstName}`, 'success');
    },
    onError: (err) => toast(payrollApiError(err), 'error'),
  });
  const [dateToAdd, setDateToAdd] = useState('');
  const addDate = useMutation({
    mutationFn: () =>
      api.post(`/payroll/runs/${runId}/payslips/payment-date`, {
        paymentDate: dateToAdd,
        employeeIds: [entry.employeeId],
      }),
    onSuccess: () => {
      setDateToAdd('');
      onChanged();
      toast('Payment date added', 'success');
    },
    onError: (err) => toast(payrollApiError(err), 'error'),
  });
  const withdraw = useMutation({
    mutationFn: () => api.post(`${base}/unpublish`),
    onSuccess: () => {
      onChanged();
      toast('Payslip withdrawn — the employee no longer sees it', 'success');
    },
    onError: (err) => toast(payrollApiError(err), 'error'),
  });

  const canPublishThis = canPublish && runStatus === 'LOCKED' && !published;
  const canWithdrawThis =
    canPublish && published && (runStatus === 'LOCKED' || runStatus === 'PUBLISHED');
  const canAddDate = canPublish && published && !entry.payslipPaymentDate;

  return (
    <div className="space-y-3">
      {(canPublishThis || canWithdrawThis) && (
        <div className="flex flex-wrap items-center gap-2">
          {canPublishThis && (
            <Button size="sm" onClick={() => publish.mutate()} disabled={publish.isPending}>
              <Send className="h-3.5 w-3.5" />{' '}
              {publish.isPending ? 'Publishing…' : 'Publish to employee'}
            </Button>
          )}
          {canWithdrawThis && (
            <Button
              size="sm"
              variant="outline"
              disabled={withdraw.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Withdraw ${entry.employee.firstName}'s payslip? They will stop seeing it until it is published again.`,
                  )
                ) {
                  withdraw.mutate();
                }
              }}
            >
              <Undo2 className="h-3.5 w-3.5" /> {withdraw.isPending ? 'Withdrawing…' : 'Withdraw'}
            </Button>
          )}
          {canPublishThis && (
            <span className="text-xs text-ink-muted">
              {runPaymentDate
                ? `Payment date ${formatDate(runPaymentDate)}`
                : 'No payment date set — go back to the run to set one before publishing'}
            </span>
          )}
        </div>
      )}
      {canAddDate && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5">
          <span className="text-sm text-amber-800">No payment date on this payslip.</span>
          <Input
            type="date"
            aria-label="Payment date"
            value={dateToAdd}
            onChange={(e) => setDateToAdd(e.target.value)}
            className="h-9 w-40"
          />
          <Button
            size="sm"
            disabled={!dateToAdd || addDate.isPending}
            onClick={() => addDate.mutate()}
          >
            {addDate.isPending ? 'Saving…' : 'Add payment date'}
          </Button>
        </div>
      )}
      {document && document.company.addressComplete === false && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          The company address on this payslip is incomplete. Add the street address and pincode of
          the employee&apos;s legal entity in Settings → Legal entities.
        </p>
      )}
      {isLoading ? (
        <Skeleton className="h-96" />
      ) : error || !document ? (
        <p className="py-6 text-center text-sm text-danger">{payrollApiError(error)}</p>
      ) : (
        <PayrollPayslipView document={document} pdfPath={`${base}/pdf`} />
      )}
    </div>
  );
}

function IssueList({
  title,
  variant,
  items,
}: {
  title: string;
  variant: 'destructive' | 'warning' | 'outline';
  items: string[];
}) {
  return (
    <div className="rounded-lg border border-line p-3">
      <div className="mb-2 flex items-center gap-2">
        <Badge variant={variant}>{title}</Badge>
      </div>
      <ul className="space-y-1 text-sm text-ink-muted">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}
