'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, Select } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { useToast } from '@/components/ui/toaster';
import { payrollApiError } from './payroll-run-action-button';

interface LocationOption {
  id: string;
  name: string;
  city: string | null;
}

type SalaryBasis = 'CALENDAR_DAYS' | 'FIXED_DAYS' | 'WORKING_DAYS';
type CompOffUnusedTreatment = 'PAY' | 'UNPAID';
type CompOffUsagePeriod = 'MONTHLY' | 'ANNUAL';
type CompOffExpiryTreatment = 'NOT_ENFORCED' | 'FORFEIT' | 'PAY_OUT';

interface PayrollPolicyRow {
  id: string;
  locationId: string | null;
  salaryBasis: SalaryBasis;
  fixedDays: number | null;
  overtimePaymentEnabled: boolean;
  compOffEnabled: boolean;
  compOffUnusedTreatment: CompOffUnusedTreatment;
  compOffUsagePeriod: CompOffUsagePeriod;
  compOffCarryForwardEnabled: boolean;
  compOffExpiryDays: number | null;
  compOffExpiryTreatment: CompOffExpiryTreatment;
  isDefault: boolean;
  updatedAt: string;
}

type PolicyFormState = {
  salaryBasis: SalaryBasis;
  fixedDays: number | null;
  overtimePaymentEnabled: boolean;
  compOffEnabled: boolean;
  compOffUnusedTreatment: CompOffUnusedTreatment;
  compOffUsagePeriod: CompOffUsagePeriod;
  compOffCarryForwardEnabled: boolean;
  compOffExpiryDays: number | null;
  compOffExpiryTreatment: CompOffExpiryTreatment;
};

/** Mirrors PayrollPolicyService's in-code fallback - what an unconfigured scope resolves to. */
const FALLBACK_POLICY: PolicyFormState = {
  salaryBasis: 'CALENDAR_DAYS',
  fixedDays: null,
  overtimePaymentEnabled: false,
  compOffEnabled: false,
  compOffUnusedTreatment: 'UNPAID',
  compOffUsagePeriod: 'MONTHLY',
  compOffCarryForwardEnabled: false,
  compOffExpiryDays: null,
  compOffExpiryTreatment: 'NOT_ENFORCED',
};

function toFormState(policy: PayrollPolicyRow | null): PolicyFormState {
  if (!policy) return FALLBACK_POLICY;
  return {
    salaryBasis: policy.salaryBasis,
    fixedDays: policy.fixedDays,
    overtimePaymentEnabled: policy.overtimePaymentEnabled,
    compOffEnabled: policy.compOffEnabled,
    compOffUnusedTreatment: policy.compOffUnusedTreatment,
    compOffUsagePeriod: policy.compOffUsagePeriod,
    compOffCarryForwardEnabled: policy.compOffCarryForwardEnabled,
    compOffExpiryDays: policy.compOffExpiryDays,
    compOffExpiryTreatment: policy.compOffExpiryTreatment,
  };
}

export function PayrollPoliciesTab() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [scope, setScope] = useState('tenant');
  const locationId = scope === 'tenant' ? null : scope;

  const { data: locations } = useQuery({
    queryKey: ['locations'],
    queryFn: () => api.get('/locations').then((r) => r.data as LocationOption[]),
  });
  const { data: policies, isLoading } = useQuery({
    queryKey: ['payroll', 'policies'],
    queryFn: () => api.get('/payroll/policies').then((r) => r.data as PayrollPolicyRow[]),
  });

  const tenantDefault = policies?.find((p) => p.locationId === null) ?? null;
  const scopedPolicy = locationId ? (policies?.find((p) => p.locationId === locationId) ?? null) : tenantDefault;
  // A location scope with no row of its own is inheriting the tenant default (or the
  // built-in fallback, if the tenant hasn't configured anything either) - the same
  // precedence PayrollPolicyService.resolve() applies server-side.
  const inherited = locationId !== null && !scopedPolicy;
  const effective = toFormState(scopedPolicy ?? tenantDefault);

  const [form, setForm] = useState<PolicyFormState>(effective);

  // Reloads the form whenever the selected scope changes, or the underlying data for it
  // changes (e.g. after a save) - never while the admin is mid-edit of the same scope.
  useEffect(() => {
    setForm(toFormState(scopedPolicy ?? tenantDefault));
  }, [scope, policies]);

  const fixedDaysNumber = Number(form.fixedDays);
  const fixedDaysValid =
    form.salaryBasis !== 'FIXED_DAYS' ||
    (Number.isInteger(fixedDaysNumber) && fixedDaysNumber >= 1 && fixedDaysNumber <= 31);

  // Pay out on expiry pays through the unused Comp-Off payout, so it needs that set to pay;
  // the API refuses the combination too.
  const payOutNeedsPaidUnused =
    form.compOffEnabled && form.compOffExpiryTreatment === 'PAY_OUT' && form.compOffUnusedTreatment !== 'PAY';

  // Warned only when the *saved* policy is not already enforcing, so an admin editing an
  // enforced policy is not re-warned about a decision they made long ago.
  const expiryEnforcementWarning =
    form.compOffEnabled &&
    form.compOffExpiryTreatment !== 'NOT_ENFORCED' &&
    (scopedPolicy?.compOffExpiryTreatment ?? 'NOT_ENFORCED') === 'NOT_ENFORCED';

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        ...(locationId ? { locationId } : {}),
        salaryBasis: form.salaryBasis,
        // Omitted (not null) when the basis isn't FIXED_DAYS, so the existing backend
        // contract's own clearing rule applies rather than a value invented here - sending
        // a stale number here would be rejected by the API once the basis has changed away.
        fixedDays: form.salaryBasis === 'FIXED_DAYS' ? fixedDaysNumber : undefined,
        overtimePaymentEnabled: form.overtimePaymentEnabled,
        compOffEnabled: form.compOffEnabled,
        compOffUnusedTreatment: form.compOffUnusedTreatment,
        compOffUsagePeriod: form.compOffUsagePeriod,
        compOffCarryForwardEnabled: form.compOffCarryForwardEnabled,
        // Omitted rather than sent as null, so a blank field keeps the API's own default.
        ...(form.compOffExpiryDays !== null && { compOffExpiryDays: form.compOffExpiryDays }),
        compOffExpiryTreatment: form.compOffExpiryTreatment,
      };
      return scopedPolicy
        ? api.patch(`/payroll/policies/${scopedPolicy.id}`, payload)
        : api.post('/payroll/policies', payload);
    },
    onSuccess: () => {
      toast(scopedPolicy ? 'Payroll policy updated' : 'Payroll policy saved', 'success');
      queryClient.invalidateQueries({ queryKey: ['payroll', 'policies'] });
    },
    onError: (err: unknown) => toast(payrollApiError(err), 'error'),
  });

  const scopeLabel = (row: PayrollPolicyRow) =>
    row.locationId === null ? 'Tenant default' : (locations?.find((l) => l.id === row.locationId)?.name ?? 'Location');

  const formRef = useRef<HTMLDivElement>(null);
  const editRow = (row: PayrollPolicyRow) => {
    setScope(row.locationId ?? 'tenant');
    // Below the two-column breakpoint the form sits above this list, so Edit would otherwise
    // change something the admin cannot see.
    if (window.matchMedia('(max-width: 1279px)').matches) {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="grid items-start gap-4 xl:grid-cols-[420px_minmax(0,1fr)]">
      <div ref={formRef} className="scroll-mt-4">
        <Card className="p-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">Payroll policy</h2>
            {inherited ? (
              <Badge variant="info">Inherited</Badge>
            ) : scopedPolicy ? (
              <Badge variant="success">Configured</Badge>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-ink-muted">
            Controls the salary denominator, overtime payment, and Comp-Off rules payroll processing uses.
            A location without its own policy inherits the tenant default.
          </p>

          <label className="mt-3 block space-y-1.5 text-xs font-medium text-ink-muted">
            Scope
            <Select className="w-full" value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="tenant">Tenant default</option>
              {locations?.map((location) => (
                <option key={location.id} value={location.id}>
                  {location.name}
                  {location.city ? ` · ${location.city}` : ''}
                </option>
              ))}
            </Select>
          </label>

          {isLoading ? (
            <div className="mt-3 space-y-2">
              {[...Array(4)].map((_, i) => (
                <Skeleton key={i} className="h-10" />
              ))}
            </div>
          ) : (
            <form
              className="mt-3 space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (fixedDaysValid) save.mutate();
              }}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <label
                  className={`block space-y-1.5 text-xs font-medium text-ink-muted ${
                    form.salaryBasis === 'FIXED_DAYS' ? '' : 'sm:col-span-2'
                  }`}
                >
                  Salary basis
                  <Select
                    className="w-full"
                    value={form.salaryBasis}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, salaryBasis: e.target.value as SalaryBasis }))
                    }
                  >
                    <option value="CALENDAR_DAYS">Calendar days</option>
                    <option value="FIXED_DAYS">Fixed days</option>
                    <option value="WORKING_DAYS">Working days</option>
                  </Select>
                </label>

                {form.salaryBasis === 'FIXED_DAYS' && (
                  <label className="block space-y-1.5 text-xs font-medium text-ink-muted">
                    Fixed days per month
                    <Input
                      type="number"
                      min={1}
                      max={31}
                      value={form.fixedDays ?? ''}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, fixedDays: e.target.value === '' ? null : Number(e.target.value) }))
                      }
                      required
                    />
                    {!fixedDaysValid && (
                      <span className="block text-[11px] font-normal text-danger">
                        Enter a whole number of days between 1 and 31.
                      </span>
                    )}
                  </label>
                )}
              </div>

              <div className="flex flex-wrap gap-x-5 gap-y-2">
                <label className="flex items-center gap-2 text-sm text-ink-muted">
                  <input
                    type="checkbox"
                    checked={form.overtimePaymentEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, overtimePaymentEnabled: e.target.checked }))}
                  />
                  Pay approved overtime
                </label>

                <label className="flex items-center gap-2 text-sm text-ink-muted">
                  <input
                    type="checkbox"
                    checked={form.compOffEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, compOffEnabled: e.target.checked }))}
                  />
                  Enable Comp-Off
                </label>
              </div>

              {/* These only apply while Comp-Off is on. Their values are kept and still saved either
                  way; they just cannot be edited while it is off. */}
              <fieldset
                disabled={!form.compOffEnabled}
                title={form.compOffEnabled ? undefined : 'Applies only while Comp-Off is enabled'}
                className="m-0 min-w-0 space-y-3 border-0 p-0 disabled:opacity-60"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-xs font-medium text-ink-muted">
                    Unused Comp-Off treatment
                    <Select
                      className="w-full"
                      value={form.compOffUnusedTreatment}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, compOffUnusedTreatment: e.target.value as CompOffUnusedTreatment }))
                      }
                    >
                      <option value="UNPAID">Unpaid (forfeited)</option>
                      <option value="PAY">Paid out at payroll</option>
                    </Select>
                  </label>

                  <label className="block space-y-1.5 text-xs font-medium text-ink-muted">
                    Comp-Off usage period
                    <Select
                      className="w-full"
                      value={form.compOffUsagePeriod}
                      onChange={(e) =>
                        setForm((f) => ({ ...f, compOffUsagePeriod: e.target.value as CompOffUsagePeriod }))
                      }
                    >
                      <option value="MONTHLY">Monthly</option>
                      <option value="ANNUAL">Annual</option>
                    </Select>
                  </label>
                </div>

                <label className="flex items-center gap-2 text-sm text-ink-muted">
                  <input
                    type="checkbox"
                    checked={form.compOffCarryForwardEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, compOffCarryForwardEnabled: e.target.checked }))}
                  />
                  Allow Comp-Off to carry forward past its usage period
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-xs font-medium text-ink-muted">
                    Validity window (days)
                    <Input
                      type="number"
                      min={1}
                      max={1095}
                      placeholder="90"
                      value={form.compOffExpiryDays ?? ''}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          compOffExpiryDays: e.target.value === '' ? null : Number(e.target.value),
                        }))
                      }
                    />
                    <span className="block font-normal text-ink-faint">
                      How long a newly credited Comp-Off stays valid. Blank keeps the 90-day
                      default. Applies only to Comp-Offs credited from now on.
                    </span>
                  </label>

                  <label className="block space-y-1.5 text-xs font-medium text-ink-muted">
                    When a Comp-Off expires unused
                    <Select
                      className="w-full"
                      value={form.compOffExpiryTreatment}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          compOffExpiryTreatment: e.target.value as CompOffExpiryTreatment,
                        }))
                      }
                    >
                      <option value="NOT_ENFORCED">Not enforced (current behaviour)</option>
                      <option value="FORFEIT">Forfeit - cannot be used or paid</option>
                      <option value="PAY_OUT" disabled={form.compOffUnusedTreatment !== 'PAY'}>
                        Pay out - cannot be used, still paid
                      </option>
                    </Select>
                    <span className="block font-normal text-ink-faint">
                      Not enforced means the expiry date is informational: a Comp-Off stays
                      usable until the end of its usage period whatever the date says.
                    </span>
                  </label>
                </div>

                {payOutNeedsPaidUnused && (
                  <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-2 text-xs text-ink">
                    Pay out on expiry needs unused Comp-Off to be paid out at payroll. Set
                    &ldquo;Unused Comp-Off treatment&rdquo; to Paid out at payroll, or choose Forfeit.
                  </p>
                )}

                {expiryEnforcementWarning && (
                  <p
                    role="alert"
                    className="rounded-md border border-amber-400/40 bg-amber-400/10 p-2 text-xs text-ink"
                  >
                    Enforcing expiry also applies to Comp-Offs that already exist. Every grant
                    credited before now carries a 90-day expiry date, so any whose date has
                    already passed becomes unusable as soon as you save
                    {form.compOffExpiryTreatment === 'FORFEIT'
                      ? ' - and under Forfeit it will not be paid out either.'
                      : ' - under Pay out it will still be settled through payroll.'}{' '}
                    Review the Comp-Off ledger before saving.
                  </p>
                )}
              </fieldset>

              <Button
                type="submit"
                disabled={!fixedDaysValid || payOutNeedsPaidUnused || save.isPending}
                className="w-full"
              >
                {save.isPending ? 'Saving...' : 'Save policy'}
              </Button>
            </form>
          )}
        </Card>
      </div>

      <Card className="min-w-0 overflow-hidden">
        <div className="border-b border-line px-4 py-3">
          <h2 className="text-sm font-semibold">Configured policies</h2>
          <p className="mt-1 text-xs text-ink-muted">Tenant default plus any location-specific overrides.</p>
        </div>
        {isLoading ? (
          <div className="space-y-2 p-4">
            {[...Array(3)].map((_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : policies?.length ? (
          <Table>
            <THead>
              <TR>
                <TH>Scope</TH>
                <TH>Salary basis</TH>
                <TH>Overtime</TH>
                <TH>Comp-Off</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {policies.map((row) => {
                const editing = (row.locationId ?? 'tenant') === scope;
                return (
                  <TR key={row.id}>
                    <TD>
                      <span className="block font-medium">{scopeLabel(row)}</span>
                      {row.isDefault && <Badge variant="outline">Default</Badge>}
                    </TD>
                    <TD className="whitespace-nowrap">
                      {row.salaryBasis === 'FIXED_DAYS'
                        ? `Fixed (${row.fixedDays} days)`
                        : row.salaryBasis === 'WORKING_DAYS'
                          ? 'Working days'
                          : 'Calendar days'}
                    </TD>
                    <TD>
                      <Badge variant={row.overtimePaymentEnabled ? 'success' : 'outline'}>
                        {row.overtimePaymentEnabled ? 'Paid' : 'Unpaid'}
                      </Badge>
                    </TD>
                    <TD>
                      {row.compOffEnabled ? (
                        <Badge variant="success">
                          {row.compOffUnusedTreatment === 'PAY' ? 'Enabled · pays out' : 'Enabled · unpaid'}
                        </Badge>
                      ) : (
                        <Badge variant="outline">Disabled</Badge>
                      )}
                    </TD>
                    <TD className="text-right">
                      <Button size="sm" variant="outline" disabled={editing} onClick={() => editRow(row)}>
                        {editing ? 'Editing' : 'Edit'}
                      </Button>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        ) : (
          <EmptyState
            icon={Settings2}
            title="No payroll policy configured yet"
            description="Every location currently uses the built-in default: calendar-days salary, overtime unpaid, Comp-Off disabled. Save the tenant default to configure it."
          />
        )}
      </Card>
    </div>
  );
}
