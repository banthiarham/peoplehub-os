import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AgeCategory, CompOffExpiryTreatment, CompOffStatus, CompOffUsagePeriod, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/database/prisma.service';
import { AuthUser } from '../../common/types/auth-user';
import { buildAbsenceContributions } from '../attendance/absence-duration';
import { assertCanDecideApproval } from '../../common/authorization/approval-authorization';
import { toCsv } from '../../common/utils/csv';
import { TdsCalculationResult, TdsEngineService } from '../tax/tds-engine.service';
import {
  AssignSalaryDto,
  CreateExpenseDto,
  CreateLoanDto,
  CreatePayrollInputDto,
  CreateRunDto,
  ExpenseDecisionDto,
  ListExpensesDto,
  OverrideWarningsDto,
  PageDto,
  PreviewSalaryStructureDto,
  RespondExpenseClarificationDto,
  UpdatePayrollInputDto,
  UpsertSalaryStructureDto,
  WaiveLoanDto,
} from './dto/payroll.dto';
import { PayrollCalculatorService } from './payroll-calculator.service';
import { PayrollPolicyService } from './payroll-policy.service';
import { hashPolicySnapshot } from './payroll-policy-snapshot';
import { ResolvedDenominator, SalaryDenominatorService } from './salary-denominator.service';

const POLICY_STALE_MESSAGE = 'Payroll policy changed since this run was processed. Reprocess to apply.';

/**
 * Employee statuses that may file a claim. Same set leave self-service accepts, so a
 * person who can apply for leave can also claim an expense and nobody else can.
 */
const EXPENSE_SELF_SERVICE_STATUSES = [
  'ACTIVE',
  'ON_PROBATION',
  'CONFIRMED',
  'ON_NOTICE',
  'CONTRACTOR',
  'INTERN',
] as const;

/**
 * Roles that may read expense claims other than their own.
 *
 * `scopesForPermissions()` discards `ScopeType`, so the Employee grant
 * `payroll: [VIEW] OWN_DATA` derives the same `payroll:read` scope the tenant-wide roles
 * hold - which is why the list and export endpoints cannot tell the two apart from the
 * scope alone and used to return every claim in the tenant to anyone. Until data scope is
 * resolved server-side, the role name is the honest discriminator: everyone outside this
 * list sees only their own claims.
 */
const EXPENSE_ALL_CLAIMS_ROLES = [
  'Super Admin',
  'Tenant Owner',
  'Payroll Admin',
  'HR Admin',
  'Finance Admin',
  'Manager',
  'Auditor',
  'Read-only Leadership User',
];

/** Payroll scopes that only an administrative grant produces - `payroll:read` is not one. */
const EXPENSE_ALL_CLAIMS_SCOPES = ['payroll:write', 'payroll:approve', 'payroll:export'];

/**
 * Expense decisions that may be taken from a given status. A claim that is already
 * rejected, paid or approved-and-awaiting-payment cannot be re-decided: doing so used to
 * silently overwrite `decidedById` / `decidedAt` and erase the first decision.
 */
const EXPENSE_DECISION_TRANSITIONS: Record<string, string[]> = {
  DRAFT: [],
  SUBMITTED: ['APPROVED', 'REJECTED', 'CLARIFICATION_REQUESTED'],
  CLARIFICATION_REQUESTED: ['APPROVED', 'REJECTED'],
  APPROVED: ['PAID'],
  REJECTED: [],
  PAID: [],
};

const EXPENSE_POLICY_LIMITS: Record<string, number> = {
  TRAVEL: 50000,
  MEALS: 5000,
  INTERNET: 2500,
  SUPPLIES: 10000,
  OFFICE_SUPPLIES: 10000,
  LEARNING: 25000,
  MEDICAL: 15000,
};

/**
 * Variable-input types payroll generates for itself, which therefore cannot be created by
 * hand: `COMP_OFF_PAYOUT` by `applyUnusedCompOffPayouts` (source `COMP_OFF`) and
 * `SHIFT_ALLOWANCE` by attendance finalization (source `ATTENDANCE`). Each owner keeps its
 * rows in sync by deleting and recreating only its own `source`, so a manual row of the same
 * type survives every recalculation and silently adds a second payment. Mirrors the `type`
 * enum already documented on `CreatePayrollInputDto`, which `@IsString()` alone cannot enforce.
 */
const SYSTEM_OWNED_INPUT_TYPES = new Set(['COMP_OFF_PAYOUT', 'SHIFT_ALLOWANCE']);

const EARNING_INPUTS = new Set([
  'BONUS',
  'ARREAR',
  'INCENTIVE',
  'OVERTIME',
  'REIMBURSEMENT',
  'LEAVE_ENCASHMENT',
  'FULL_AND_FINAL',
  'COMP_OFF_PAYOUT',
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly calculator: PayrollCalculatorService,
    private readonly tdsEngine: TdsEngineService,
    private readonly denominators: SalaryDenominatorService,
    private readonly payrollPolicies: PayrollPolicyService,
  ) {}

  // ── Structures ────────────────────────────────────────────────────────────
  async listStructures(tenantId: string) {
    return this.prisma.salaryStructure.findMany({
      where: { tenantId },
      include: { components: { orderBy: { sequence: 'asc' } } },
    });
  }

  async createStructure(tenantId: string, actorId: string | undefined, dto: UpsertSalaryStructureDto) {
    const components = this.normalizeStructureComponents(dto.components);
    const created = await this.prisma.salaryStructure.create({
      data: {
        tenantId,
        name: dto.name,
        description: dto.description,
        isActive: dto.isActive ?? true,
        components: {
          create: components,
        },
      },
      include: { components: { orderBy: { sequence: 'asc' } } },
    });
    await this.audit(tenantId, actorId, 'SALARY_STRUCTURE_CREATED', 'SalaryStructure', created.id, undefined, created);
    return created;
  }

  async updateStructure(tenantId: string, id: string, actorId: string | undefined, dto: UpsertSalaryStructureDto) {
    const existing = await this.prisma.salaryStructure.findFirst({
      where: { id, tenantId },
      include: { components: true },
    });
    if (!existing) throw new NotFoundException('Salary structure not found');
    const components = dto.components ? this.normalizeStructureComponents(dto.components) : null;
    const updated = await this.prisma.$transaction(async (tx) => {
      if (components) {
        await tx.salaryComponent.deleteMany({ where: { salaryStructureId: id } });
      }
      return tx.salaryStructure.update({
        where: { id },
        data: {
          name: dto.name,
          description: dto.description,
          isActive: dto.isActive ?? true,
          ...(components && {
            components: {
              create: components,
            },
          }),
        },
        include: { components: { orderBy: { sequence: 'asc' } } },
      });
    });
    await this.audit(tenantId, actorId, 'SALARY_STRUCTURE_UPDATED', 'SalaryStructure', id, existing, updated);
    return updated;
  }

  async previewStructure(tenantId: string, id: string, dto: PreviewSalaryStructureDto) {
    const structure = await this.prisma.salaryStructure.findFirst({
      where: { id, tenantId },
      include: { components: { orderBy: { sequence: 'asc' } } },
    });
    if (!structure) throw new NotFoundException('Salary structure not found');
    const components = this.buildComponentsForStructure(dto.ctc, structure.components);
    return this.salaryPreview(dto.ctc, components);
  }

  // ── Employee salaries ─────────────────────────────────────────────────────
  async listSalaries(tenantId: string, q: PageDto) {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 20;
    const where: Prisma.EmployeeWhereInput = {
      tenantId,
      status: { notIn: ['EXITED', 'INACTIVE'] },
      ...(q.search && {
        OR: [
          { firstName: { contains: q.search, mode: 'insensitive' as const } },
          { lastName: { contains: q.search, mode: 'insensitive' as const } },
          { employeeCode: { contains: q.search, mode: 'insensitive' as const } },
        ],
      }),
    };
    const [employees, total] = await Promise.all([
      this.prisma.employee.findMany({
        where,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          department: { select: { name: true } },
          designation: { select: { name: true } },
          employeeSalaries: {
            orderBy: { effectiveFrom: 'desc' },
            take: 1,
            select: { id: true, ctc: true, effectiveFrom: true, components: true },
          },
        },
        orderBy: { firstName: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.employee.count({ where }),
    ]);
    return {
      data: employees.map((e) => ({ ...e, currentSalary: e.employeeSalaries[0] ?? null })),
      meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }

  async salaryHistory(tenantId: string, employeeId: string) {
    const employee = await this.prisma.employee.findFirst({
      where: { id: employeeId, tenantId },
      select: { id: true, firstName: true, lastName: true, employeeCode: true },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    const history = await this.prisma.employeeSalary.findMany({
      where: { employeeId },
      orderBy: { effectiveFrom: 'desc' },
      include: { salaryStructure: { select: { name: true } } },
    });
    return { employee, history };
  }

  /**
   * A revision at the same employee + effectiveFrom is treated as an edit of that revision
   * (amount/structure/effectiveTo), matching Keka-style "edit an existing salary revision"
   * behaviour, rather than silently creating a duplicate row. A different effectiveFrom still
   * creates a new revision and closes out the previously open-ended one, as before.
   */
  async assignSalary(tenantId: string, dto: AssignSalaryDto, actorId?: string) {
    const [employee, structure] = await Promise.all([
      this.prisma.employee.findFirst({ where: { id: dto.employeeId, tenantId } }),
      this.prisma.salaryStructure.findFirst({
        where: { id: dto.salaryStructureId, tenantId },
        include: { components: { orderBy: { sequence: 'asc' } } },
      }),
    ]);
    if (!employee) throw new NotFoundException('Employee not found');
    if (!structure) throw new NotFoundException('Salary structure not found');
    if (!structure.isActive) throw new BadRequestException('Salary structure is inactive');

    const effectiveFrom = new Date(dto.effectiveFrom);
    const components = this.buildComponentsForStructure(dto.ctc, structure.components) as unknown as Prisma.InputJsonValue;

    const existing = await this.prisma.employeeSalary.findFirst({
      where: { employeeId: dto.employeeId, effectiveFrom },
    });
    if (existing) {
      await this.assertSalaryPeriodEditable(tenantId, effectiveFrom);
      const effectiveTo = dto.effectiveTo !== undefined
        ? (dto.effectiveTo ? new Date(dto.effectiveTo) : null)
        : existing.effectiveTo;
      this.assertValidSalaryDateRange(effectiveFrom, effectiveTo);
      await this.assertNoOverlappingSalaryPeriod(dto.employeeId, effectiveFrom, effectiveTo, { excludeId: existing.id });
      const updated = await this.prisma.employeeSalary.update({
        where: { id: existing.id },
        data: {
          salaryStructureId: dto.salaryStructureId,
          ctc: dto.ctc,
          components,
          // effectiveTo omitted -> keep the existing revision's effectiveTo unchanged;
          // explicitly null/blank -> clear it (open-ended); a date -> set it.
          ...(dto.effectiveTo !== undefined && { effectiveTo }),
        },
      });
      await this.audit(tenantId, actorId, 'EMPLOYEE_SALARY_REVISED', 'EmployeeSalary', updated.id, existing, updated);
      return updated;
    }

    const effectiveTo = dto.effectiveTo ? new Date(dto.effectiveTo) : null;
    this.assertValidSalaryDateRange(effectiveFrom, effectiveTo);
    // The upcoming updateMany below closes any currently-open revision at effectiveFrom, so a
    // still-open revision that starts before effectiveFrom won't actually end up overlapping -
    // exempt it here and let the standard interval check catch every other case (including a
    // still-open revision that starts *after* effectiveFrom, which the close step can't fix).
    await this.assertNoOverlappingSalaryPeriod(dto.employeeId, effectiveFrom, effectiveTo, {
      exemptCurrentlyOpenStartingBefore: effectiveFrom,
    });

    await this.prisma.employeeSalary.updateMany({
      where: { employeeId: dto.employeeId, effectiveTo: null },
      data: { effectiveTo: effectiveFrom },
    });
    const created = await this.prisma.employeeSalary.create({
      data: {
        employeeId: dto.employeeId,
        salaryStructureId: dto.salaryStructureId,
        ctc: dto.ctc,
        effectiveFrom,
        effectiveTo,
        components,
      },
    });
    await this.audit(tenantId, actorId, 'EMPLOYEE_SALARY_ASSIGNED', 'EmployeeSalary', created.id, undefined, created);
    return created;
  }

  /**
   * Deletes a salary revision - part of the salary-history cleanup workflow, not an automated
   * repair: it only removes the one record picked, never adjusts adjacent revisions'
   * effectiveFrom/effectiveTo. Blocked once payroll for that revision's period is locked, same
   * as editing.
   */
  async deleteSalary(tenantId: string, id: string, actorId?: string) {
    const existing = await this.prisma.employeeSalary.findFirst({
      where: { id, employee: { tenantId } },
    });
    if (!existing) throw new NotFoundException('Salary revision not found');
    await this.assertSalaryPeriodEditable(tenantId, existing.effectiveFrom);
    await this.prisma.employeeSalary.delete({ where: { id } });
    await this.audit(tenantId, actorId, 'EMPLOYEE_SALARY_DELETED', 'EmployeeSalary', id, existing, undefined);
    return { success: true };
  }

  private assertValidSalaryDateRange(effectiveFrom: Date, effectiveTo: Date | null) {
    if (effectiveTo && effectiveFrom > effectiveTo) {
      throw new BadRequestException('effectiveFrom must be on or before effectiveTo');
    }
  }

  /**
   * Half-open interval overlap check ([effectiveFrom, effectiveTo)), treating a null
   * effectiveTo as unbounded. `excludeId` skips the revision being edited;
   * `exemptCurrentlyOpenStartingBefore` skips a still-open revision that the caller is about to
   * close at that date (see assignSalary's create path) so the everyday "assign the next
   * revision" flow isn't flagged as an overlap against itself.
   */
  private async assertNoOverlappingSalaryPeriod(
    employeeId: string,
    effectiveFrom: Date,
    effectiveTo: Date | null,
    options: { excludeId?: string; exemptCurrentlyOpenStartingBefore?: Date } = {},
  ) {
    const others = await this.prisma.employeeSalary.findMany({
      where: { employeeId, ...(options.excludeId && { id: { not: options.excludeId } }) },
      select: { id: true, effectiveFrom: true, effectiveTo: true },
    });
    const FAR_FUTURE = new Date(8640000000000000);
    const newEnd = effectiveTo ?? FAR_FUTURE;
    const overlapping = others.some((other) => {
      if (
        options.exemptCurrentlyOpenStartingBefore &&
        other.effectiveTo === null &&
        other.effectiveFrom < options.exemptCurrentlyOpenStartingBefore
      ) {
        return false;
      }
      const otherEnd = other.effectiveTo ?? FAR_FUTURE;
      return effectiveFrom < otherEnd && other.effectiveFrom < newEnd;
    });
    if (overlapping) {
      throw new BadRequestException('This effective date range overlaps an existing salary revision for this employee');
    }
  }

  /** A salary revision can be edited/deleted until payroll for its effective month has been locked (or published/closed). */
  private async assertSalaryPeriodEditable(tenantId: string, effectiveFrom: Date) {
    const lockedRun = await this.prisma.payrollRun.findFirst({
      where: {
        tenantId,
        month: effectiveFrom.getUTCMonth() + 1,
        year: effectiveFrom.getUTCFullYear(),
        status: { in: ['LOCKED', 'PUBLISHED', 'CLOSED'] },
      },
    });
    if (lockedRun) {
      throw new BadRequestException('Payroll for this period is locked; this salary revision can no longer be edited');
    }
  }

  // ── Payroll runs ──────────────────────────────────────────────────────────
  async listRuns(tenantId: string) {
    const runs = await this.prisma.payrollRun.findMany({
      where: { tenantId },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      include: { _count: { select: { entries: true } } },
    });
    const totals = await this.prisma.payrollRunEmployee.groupBy({
      by: ['payrollRunId'],
      where: { payrollRun: { tenantId } },
      _sum: { netPay: true, grossPay: true },
    });
    const totalMap = new Map(totals.map((t) => [t.payrollRunId, t._sum]));
    return Promise.all(
      runs.map(async (r) => ({
        ...r,
        employees: r._count.entries,
        totalNet: totalMap.get(r.id)?.netPay ?? 0,
        totalGross: totalMap.get(r.id)?.grossPay ?? 0,
        policyStale: await this.isPolicyStale(tenantId, r),
        policySnapshotAvailable: this.hasPolicySnapshot(r),
      })),
    );
  }

  async getRun(tenantId: string, id: string) {
    const run = await this.prisma.payrollRun.findFirst({
      where: { id, tenantId },
      include: {
        entries: {
          include: {
            employee: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                pan: true,
                uan: true,
                bankDetails: true,
                department: { select: { name: true } },
              },
            },
          },
          orderBy: { netPay: 'desc' },
        },
      },
    });
    if (!run) throw new NotFoundException('Payroll run not found');
    const totalNet = run.entries.reduce((s, e) => s + e.netPay, 0);
    const totalGross = run.entries.reduce((s, e) => s + e.grossPay, 0);
    const totalDeductions = run.entries.reduce((s, e) => s + e.totalDeductions, 0);
    const entries = run.entries.map((entry) => ({
      ...entry,
      errors: this.jsonStringArray(entry.errors),
      warnings: this.jsonStringArray(entry.warnings),
      explanation: this.explainPayrollEntry(entry),
    }));
    return {
      ...run,
      entries,
      policyStale: await this.isPolicyStale(tenantId, run),
      policySnapshotAvailable: this.hasPolicySnapshot(run),
      totals: {
        totalNet,
        totalGross,
        totalDeductions,
        errors: entries.reduce((sum, entry) => sum + entry.errors.length, 0),
        warnings: entries.reduce((sum, entry) => sum + entry.warnings.length, 0),
      },
    };
  }

  async exportRunCsv(tenantId: string, id: string): Promise<{ csv: string; period: string }> {
    const run = await this.getRun(tenantId, id);
    const csv = toCsv(
      run.entries.map((e) => ({
        employeeCode: e.employee.employeeCode,
        name: `${e.employee.firstName} ${e.employee.lastName}`,
        department: e.employee.department?.name ?? '',
        grossPay: e.grossPay,
        totalDeductions: e.totalDeductions,
        netPay: e.netPay,
      })),
    );
    return { csv, period: `${run.year}-${String(run.month).padStart(2, '0')}` };
  }

  async exportBankFileCsv(tenantId: string, id: string): Promise<{ csv: string; period: string }> {
    const run = await this.getRun(tenantId, id);
    const csv = toCsv(
      run.entries.map((entry) => {
        const bank = this.asRecord(entry.employee.bankDetails);
        const employeeName = `${entry.employee.firstName} ${entry.employee.lastName}`;
        return {
          employeeCode: entry.employee.employeeCode,
          employeeName,
          accountHolderName: bank.accountHolderName ?? bank.holderName ?? bank.beneficiaryName ?? employeeName,
          accountNumber: bank.accountNumber ?? bank.account ?? '',
          ifsc: bank.ifsc ?? bank.ifscCode ?? '',
          bankName: bank.bankName ?? '',
          amount: entry.netPay,
          narration: `Salary ${this.period(run.year, run.month)}`,
        };
      }),
    );
    return { csv, period: this.period(run.year, run.month) };
  }

  async exportPfEcr(tenantId: string, id: string): Promise<{ text: string; period: string }> {
    const run = await this.prisma.payrollRun.findFirst({
      where: { id, tenantId },
      include: {
        entries: {
          include: {
            employee: { select: { firstName: true, lastName: true, employeeCode: true, uan: true } },
          },
          orderBy: { employee: { employeeCode: 'asc' } },
        },
      },
    });
    if (!run) throw new NotFoundException('Payroll run not found');

    const rows = run.entries.map((entry) => {
      const components = this.payrollComponents(entry.components);
      const basic = this.componentAmount(components, 'BASIC');
      const epfWages = Math.min(Math.round(basic), 15000);
      const epsWages = epfWages;
      const edliWages = epfWages;
      const employeePf = Math.round(this.componentAmount(components, 'PF_EMP'));
      const epsContribution = Math.min(Math.round(epsWages * 0.0833), 1250);
      const epfEpsDifference = Math.max(0, employeePf - epsContribution);
      const grossWages = Math.round(entry.grossPay);
      const memberName = `${entry.employee.firstName} ${entry.employee.lastName}`.trim();

      return [
        entry.employee.uan ?? '',
        memberName,
        grossWages,
        epfWages,
        epsWages,
        edliWages,
        employeePf,
        epsContribution,
        epfEpsDifference,
        entry.lopDays,
        0,
      ].join('#');
    });

    return { text: rows.join('\n'), period: this.period(run.year, run.month) };
  }

  async exportForm16DataCsv(tenantId: string, id: string): Promise<{ csv: string; period: string }> {
    const run = await this.getRun(tenantId, id);
    const taxYear = await this.activeTaxYear(tenantId, new Date(Date.UTC(run.year, run.month - 1, 1)), new Date(Date.UTC(run.year, run.month, 0)));
    const snapshots = await this.prisma.taxComputationSnapshot.findMany({
      where: { tenantId, payrollRunId: id },
      orderBy: { createdAt: 'desc' },
    });
    const snapshotByEmployee = new Map(snapshots.map((s) => [s.employeeId, s]));
    const csv = toCsv(
      run.entries.map((entry) => {
        const snapshot = snapshotByEmployee.get(entry.employeeId);
        return {
          employeeCode: entry.employee.employeeCode,
          employeeName: `${entry.employee.firstName} ${entry.employee.lastName}`,
          pan: entry.employee.pan ?? '',
          uan: entry.employee.uan ?? '',
          financialYear: taxYear?.financialYear ?? '',
          assessmentYear: taxYear?.assessmentYear ?? '',
          regime: snapshot?.regime ?? '',
          grossTaxableIncome: snapshot?.grossTaxableIncome ?? entry.grossPay * 12,
          exemptIncome: snapshot?.exemptIncome ?? 0,
          deductibleAmount: snapshot?.deductibleAmount ?? 0,
          netTaxableIncome: snapshot?.netTaxableIncome ?? 0,
          taxBeforeRebate: snapshot?.taxBeforeRebate ?? 0,
          rebate: snapshot?.rebate ?? 0,
          surcharge: snapshot?.surcharge ?? 0,
          cess: snapshot?.cess ?? 0,
          totalAnnualTax: snapshot?.totalAnnualTax ?? 0,
          monthlyTdsDeducted: snapshot?.monthlyTdsDeducted ?? this.componentAmount(this.payrollComponents(entry.components), 'TDS'),
        };
      }),
    );
    return { csv, period: `${taxYear?.financialYear ?? this.period(run.year, run.month)}` };
  }

  async exportQuarterlyTdsCsv(tenantId: string, id: string): Promise<{ csv: string; period: string }> {
    const run = await this.getRun(tenantId, id);
    const taxYear = await this.activeTaxYear(tenantId, new Date(Date.UTC(run.year, run.month - 1, 1)), new Date(Date.UTC(run.year, run.month, 0)));
    const snapshots = await this.prisma.taxComputationSnapshot.findMany({
      where: { tenantId, payrollRunId: id },
      orderBy: { createdAt: 'desc' },
    });
    const snapshotByEmployee = new Map(snapshots.map((s) => [s.employeeId, s]));
    const csv = toCsv(
      run.entries.map((entry) => {
        const components = this.payrollComponents(entry.components);
        const snapshot = snapshotByEmployee.get(entry.employeeId);
        return {
          employeeCode: entry.employee.employeeCode,
          employeeName: `${entry.employee.firstName} ${entry.employee.lastName}`,
          pan: entry.employee.pan ?? '',
          uan: entry.employee.uan ?? '',
          financialYear: taxYear?.financialYear ?? '',
          quarter: this.tdsQuarter(run.month),
          grossSalaryPaid: entry.grossPay,
          taxableIncomeProjected: snapshot?.netTaxableIncome ?? 0,
          tdsDeducted: snapshot?.monthlyTdsDeducted ?? this.componentAmount(components, 'TDS'),
          totalTaxLiability: snapshot?.totalAnnualTax ?? 0,
          regime: snapshot?.regime ?? '',
        };
      }),
    );
    return { csv, period: `${taxYear?.financialYear ?? this.period(run.year, run.month)}-Q${this.tdsQuarter(run.month)}` };
  }

  async exportGlCsv(tenantId: string, id: string): Promise<{ csv: string; period: string }> {
    const run = await this.getRun(tenantId, id);
    const totals = {
      grossPay: 0,
      netPay: 0,
      pf: 0,
      esi: 0,
      pt: 0,
      tds: 0,
      loan: 0,
    };
    for (const entry of run.entries) {
      totals.grossPay += entry.grossPay;
      totals.netPay += entry.netPay;
      const components = this.payrollComponents(entry.components);
      totals.pf += this.componentAmount(components, 'PF_EMP');
      totals.esi += this.componentAmount(components, 'ESI_EMP');
      totals.pt += this.componentAmount(components, 'PT');
      totals.tds += this.componentAmount(components, 'TDS');
      totals.loan += this.componentAmount(components, 'LOAN_EMI');
    }
    const period = this.period(run.year, run.month);
    const rows = [
      { period, accountCode: '6000', accountName: 'Salary expense', debit: round2(totals.grossPay), credit: 0, memo: 'Payroll gross earnings' },
      { period, accountCode: '2100', accountName: 'Employee PF payable', debit: 0, credit: round2(totals.pf), memo: 'Employee provident fund deduction' },
      { period, accountCode: '2110', accountName: 'ESI payable', debit: 0, credit: round2(totals.esi), memo: 'Employee ESI deduction' },
      { period, accountCode: '2120', accountName: 'Professional tax payable', debit: 0, credit: round2(totals.pt), memo: 'Professional tax deduction' },
      { period, accountCode: '2130', accountName: 'TDS payable', debit: 0, credit: round2(totals.tds), memo: 'Income tax TDS deduction' },
      { period, accountCode: '2140', accountName: 'Loan recovery clearing', debit: 0, credit: round2(totals.loan), memo: 'Loan or advance recovery' },
      { period, accountCode: '2200', accountName: 'Salary bank payable', debit: 0, credit: round2(totals.netPay), memo: 'Net salary payable' },
    ].filter((row) => row.debit > 0 || row.credit > 0);
    return { csv: toCsv(rows), period };
  }

  /**
   * The runs whose employees a new MONTHLY run would also pay.
   *
   * Compared on the scope each run *declares*, not on `PayrollRunEmployee`: a DRAFT run has no
   * entries yet - `executeRun` only writes them once it has claimed the run into PROCESSING -
   * and two DRAFT runs are exactly how a duplicate is set up. Declared scope is a faithful
   * stand-in because `executeRun` selects employees by `Employee.legalEntityId` and
   * `Employee.locationId` alone, so an unset dimension means "every employee".
   *
   * A null dimension therefore intersects every value of it, equal values intersect, and two
   * different non-null values are disjoint. The two dimensions are combined with AND: a run
   * scoped to one entity at one location overlaps another only where both dimensions do.
   *
   * `payGroup` is deliberately absent. It exists only on `PayrollRun` (there is no such column
   * on `Employee`) and filters nothing in `executeRun`, so two runs differing only by pay group
   * cover identical employees and must not slip through as separate scopes.
   */
  private monthlyScopeOverlapWhere(scope: {
    legalEntityId: string | null;
    locationId: string | null;
  }): Prisma.PayrollRunWhereInput {
    const dimensions: Prisma.PayrollRunWhereInput[] = [];
    if (scope.legalEntityId) {
      dimensions.push({ OR: [{ legalEntityId: null }, { legalEntityId: scope.legalEntityId }] });
    }
    if (scope.locationId) {
      dimensions.push({ OR: [{ locationId: null }, { locationId: scope.locationId }] });
    }
    return dimensions.length > 0 ? { AND: dimensions } : {};
  }

  /**
   * The run, if any, that has already processed this employee's payroll for a month - the
   * point from which their variable inputs for that month are locked.
   *
   * A run counts when it is past DRAFT and it covers the employee: it holds an entry for them,
   * or its declared scope includes them (`executeRun` selects employees by legal entity and
   * location alone, so an unset dimension covers everyone - the same reading as
   * {@link monthlyScopeOverlapWhere}), or it is the run the input is attached to. Runs of other
   * entities or locations therefore no longer lock an employee they never pay, while a
   * tenant-wide run still locks everyone exactly as before. Checking the entries as well as
   * the scope keeps an employee locked after moving location since their run processed them.
   */
  private async processedRunForEmployee(
    tenantId: string,
    employeeId: string,
    month: number,
    year: number,
    options: {
      employee?: { legalEntityId?: string | null; locationId?: string | null } | null;
      payrollRunId?: string | null;
    } = {},
  ) {
    const employee =
      options.employee !== undefined
        ? options.employee
        : await this.prisma.employee.findFirst({
            where: { id: employeeId, tenantId },
            select: { legalEntityId: true, locationId: true },
          });
    const coversScope: Prisma.PayrollRunWhereInput = {
      AND: [
        { OR: [{ legalEntityId: null }, ...(employee?.legalEntityId ? [{ legalEntityId: employee.legalEntityId }] : [])] },
        { OR: [{ locationId: null }, ...(employee?.locationId ? [{ locationId: employee.locationId }] : [])] },
      ],
    };
    return this.prisma.payrollRun.findFirst({
      where: {
        tenantId,
        month,
        year,
        status: { not: 'DRAFT' },
        OR: [
          { entries: { some: { employeeId } } },
          coversScope,
          ...(options.payrollRunId ? [{ id: options.payrollRunId }] : []),
        ],
      },
      select: { id: true },
    });
  }

  /** How a run's own scope reads in an error message. */
  private describeRunScope(run: { legalEntityId: string | null; locationId: string | null }): string {
    const parts = [
      run.legalEntityId ? `legal entity ${run.legalEntityId}` : null,
      run.locationId ? `location ${run.locationId}` : null,
    ].filter(Boolean);
    return parts.length ? parts.join(', ') : 'tenant-wide';
  }

  async createRun(tenantId: string, dto: CreateRunDto, actorId?: string) {
    const runType = dto.runType ?? 'MONTHLY';
    const legalEntityId = dto.legalEntityId ?? null;
    const locationId = dto.locationId ?? null;

    if (runType === 'MONTHLY') {
      // Any monthly run already covering these employees, `CLOSED` ones included: a closed run
      // has already paid them, so repeating the month is the most expensive duplicate of all.
      // Identical scope is the trivial case of an overlap, so this subsumes the old exact-key
      // check for monthly runs.
      const overlapping = await this.prisma.payrollRun.findFirst({
        where: {
          tenantId,
          month: dto.month,
          year: dto.year,
          runType: 'MONTHLY',
          ...this.monthlyScopeOverlapWhere({ legalEntityId, locationId }),
        },
      });
      if (overlapping) {
        throw new BadRequestException(
          `A monthly payroll run for ${dto.year}-${String(dto.month).padStart(2, '0')} already covers ` +
            `these employees (run ${overlapping.id}, ${this.describeRunScope(overlapping)}, ` +
            `${overlapping.status.toLowerCase()}). Overlapping monthly runs would pay them twice.`,
        );
      }
    } else {
      // Off-cycle and full-and-final runs keep the behaviour they have always had: only an
      // identical, still-open scope is refused. Their employee selection and calculation are
      // unchanged, so overlap with a monthly run stays allowed.
      const existing = await this.prisma.payrollRun.findFirst({
        where: {
          tenantId,
          month: dto.month,
          year: dto.year,
          runType,
          legalEntityId,
          locationId,
          payGroup: dto.payGroup ?? null,
          status: { notIn: ['CLOSED'] },
        },
      });
      if (existing) throw new BadRequestException('A matching payroll run already exists for this period');
    }
    const created = await this.prisma.payrollRun.create({
      data: {
        tenantId,
        month: dto.month,
        year: dto.year,
        runType,
        legalEntityId: dto.legalEntityId,
        locationId: dto.locationId,
        payGroup: dto.payGroup,
        notes: dto.notes,
      },
    });
    await this.audit(tenantId, actorId, 'PAYROLL_RUN_CREATED', 'PayrollRun', created.id, undefined, created);
    return created;
  }

  async processRun(tenantId: string, id: string, actorId?: string) {
    return this.executeRun(tenantId, id, actorId, 'PROCESS');
  }

  /**
   * Recomputes a run that has already been processed, so it picks up whatever changed since -
   * a payroll policy above all. Only REVIEW and APPROVED runs qualify: LOCKED, PUBLISHED and
   * CLOSED are immutable. An APPROVED run drops back to REVIEW and must be approved again.
   *
   * It is the same computation as `processRun`, which already replaces each employee's entry
   * (upsert) and each comp-off payout it owns (delete + recreate), so repeating it never
   * accumulates amounts.
   */
  async reprocessRun(tenantId: string, id: string, actorId?: string) {
    return this.executeRun(tenantId, id, actorId, 'REPROCESS');
  }

  private async executeRun(tenantId: string, id: string, actorId: string | undefined, mode: 'PROCESS' | 'REPROCESS') {
    const run = await this.prisma.payrollRun.findFirst({ where: { id, tenantId } });
    if (!run) throw new NotFoundException('Payroll run not found');
    if (mode === 'PROCESS' && !['DRAFT', 'PROCESSING'].includes(run.status)) {
      throw new BadRequestException(`Run is ${run.status}; only DRAFT runs can be processed`);
    }
    if (mode === 'REPROCESS' && !['REVIEW', 'APPROVED'].includes(run.status)) {
      throw new BadRequestException(`Run is ${run.status}; only REVIEW or APPROVED runs can be reprocessed`);
    }

    const monthStart = new Date(Date.UTC(run.year, run.month - 1, 1));
    const monthEnd = new Date(Date.UTC(run.year, run.month, 0));
    const calendarDays = monthEnd.getUTCDate();

    // Claimed against the status read above, not just written: a run that was locked or
    // reprocessed by someone else in the meantime must not be pulled back into REVIEW by
    // this call finishing later. PROCESSING also keeps approve/lock out while it recomputes.
    const claimed = await this.prisma.payrollRun.updateMany({
      where: { id, tenantId, status: run.status },
      data: { status: 'PROCESSING' },
    });
    if (claimed.count === 0) {
      throw new ConflictException('Payroll run changed while it was being processed; reload and try again');
    }
    const employees = await this.prisma.employee.findMany({
      where: {
        tenantId,
        status: { notIn: ['EXITED', 'INACTIVE', 'CANDIDATE', 'PREBOARDING'] },
        ...(run.legalEntityId && { legalEntityId: run.legalEntityId }),
        ...(run.locationId && { locationId: run.locationId }),
      },
      select: {
        id: true,
        employeeCode: true,
        firstName: true,
        lastName: true,
        status: true,
        joiningDate: true,
        exitDate: true,
        noticePeriodDays: true,
        dateOfBirth: true,
        pan: true,
        taxRegime: true,
        uan: true,
        bankDetails: true,
        legalEntityId: true,
        locationId: true,
        // All salary records overlapping the payroll month, not just the latest: a mid-month
        // revision must be split across its effective-date segments rather than applying the
        // newest rate to the whole month.
        employeeSalaries: {
          where: {
            effectiveFrom: { lte: monthEnd },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: monthStart } }],
          },
          orderBy: { effectiveFrom: 'asc' },
          select: { ctc: true, components: true, effectiveFrom: true, effectiveTo: true },
        },
        loans: {
          where: { status: 'ACTIVE' },
          select: { id: true, emiAmount: true, outstanding: true, emiStartMonth: true, emiStartYear: true },
        },
      },
    });

    // The policy inputs this run is computed with, recorded so a later policy change can be
    // detected. Taken before anything below reads a policy: if one is edited mid-run the
    // stored snapshot is then the older one, so the run reads as stale instead of silently
    // claiming to match a policy part of it may not have used.
    const policySnapshot = await this.payrollPolicies.snapshotForLocations(
      tenantId,
      employees.map((employee) => employee.locationId),
    );

    // Salary denominator per employee, from the PayrollPolicy that applies at their location.
    // Resolved before any entry is written so a misconfigured FIXED_DAYS policy fails the run
    // outright instead of paying part of it on a denominator the policy did not ask for.
    const denominators = await this.denominators.resolveForMonth(
      tenantId,
      run.month,
      run.year,
      employees.map((employee) => ({ id: employee.id, locationId: employee.locationId })),
    );

    // Unused AVAILABLE Comp-Off is resolved into a PAY earning (or left UNPAID) before the
    // variable-input batch below is read, so a payout this call creates is picked up by that
    // same read - the existing earning-input pipeline, not a parallel one. Deletes and
    // recreates its own inputs for this run every time, so a rerun never doubles a payout.
    // Returns the grants it declined to pay because another run already has a payout for
    // them, reported per employee through this run's own warnings below.
    const compOffPayoutSkips = await this.applyUnusedCompOffPayouts(
      tenantId,
      run,
      employees,
      denominators,
      monthStart,
      monthEnd,
    );

    // Whether an already-APPROVED OVERTIME input actually pays out, per the PayrollPolicy at
    // each employee's own location - resolved once per location, not per employee.
    const overtimePaidByEmployee = await this.resolveOvertimePaidByEmployee(tenantId, employees);

    const attendanceWarnings = await this.attendanceWarningMap(tenantId, monthStart, monthEnd);
    // Attendance-absence and LWP LOP, broken down per date rather than summed per employee,
    // so a used Comp-Off's `usedOnDate` can offset the exact day it names (see processing
    // loop below) instead of being netted against the employee's total.
    const lopContributions = await this.lopContributionsByDate(tenantId, monthStart, monthEnd);
    const attendanceFinalized =
      run.runType === 'MONTHLY' ? await this.hasMonthlyAttendanceFinalization(run) : true;
    const taxYear = await this.activeTaxYear(tenantId, monthStart, monthEnd);
    const taxContext = taxYear
      ? await this.payrollTaxContext(
          tenantId,
          taxYear.id,
          employees.map((employee) => employee.id),
          run.year,
          run.month,
        )
      : null;

    const employeeIds = employees.map((employee) => employee.id);
    const [variableInputs, payrollExpenses, pendingLeave, pendingExpenses, duplicateCodes, usedCompOffGrants] =
      await Promise.all([
        this.prisma.payrollVariableInput.findMany({
          where: {
            tenantId,
            employeeId: { in: employeeIds },
            status: 'APPROVED',
            OR: [
              { payrollRunId: run.id },
              { payrollRunId: null, month: run.month, year: run.year },
            ],
          },
        }),
        // Candidates only: ownership is settled by `claimPayrollExpenses` below, which is what
        // decides whether a claim may be reimbursed by this run.
        this.prisma.expenseClaim.findMany({
          where: {
            tenantId,
            employeeId: { in: employeeIds },
            status: 'APPROVED',
            reimbursementMethod: 'PAYROLL',
          },
        }),
        this.prisma.leaveRequest.groupBy({
          by: ['employeeId'],
          where: {
            tenantId,
            employeeId: { in: employeeIds },
            status: 'PENDING',
            fromDate: { lte: monthEnd },
            toDate: { gte: monthStart },
          },
          _count: true,
        }),
        this.prisma.expenseClaim.groupBy({
          by: ['employeeId'],
          where: { tenantId, employeeId: { in: employeeIds }, status: { in: ['SUBMITTED', 'CLARIFICATION_REQUESTED'] } },
          _count: true,
        }),
        this.prisma.employee.groupBy({
          by: ['employeeCode'],
          where: { tenantId },
          _count: true,
          having: { employeeCode: { _count: { gt: 1 } } },
        }),
        // Only USED grants whose usedOnDate falls inside this payroll month can offset
        // anything here; AVAILABLE/EXPIRED/CANCELLED grants are never read for payroll, and
        // a grant used outside this month cannot reach a date this run has no record of.
        // Nothing here writes to CompOffGrant - payroll only ever reads it.
        this.prisma.compOffGrant.findMany({
          where: {
            tenantId,
            employeeId: { in: employeeIds },
            status: 'USED',
            usedOnDate: { gte: monthStart, lte: monthEnd },
          },
          // `days` is read because a grant offsets at most its own worth: a 0.5-day comp-off
          // cannot clear a full absence. `id` only so a warning can name the grant.
          select: { id: true, employeeId: true, usedOnDate: true, days: true },
        }),
      ]);
    const inputsByEmployee = this.groupByEmployee(variableInputs);
    // Reimbursement is paid only for the claims this run actually owns. `payrollExpenses` is
    // every approved payroll-method claim for these employees, including ones another run has
    // already taken, so ownership is settled here - before any amount is computed from them.
    const { ownedExpenses, skippedExpenses } = await this.claimPayrollExpenses(run.id, payrollExpenses);
    const expensesByEmployee = this.groupByEmployee(ownedExpenses);
    const skippedExpensesByEmployee = this.groupByEmployee(skippedExpenses);
    const pendingLeaveByEmployee = new Map(pendingLeave.map((row) => [row.employeeId, row._count]));
    const pendingExpenseByEmployee = new Map(pendingExpenses.map((row) => [row.employeeId, row._count]));
    const duplicateCodeSet = new Set(duplicateCodes.map((row) => row.employeeCode));
    const usedCompOffDatesByEmployee = this.groupByEmployee(usedCompOffGrants);

    let processed = 0;
    let errorCount = 0;
    let warningCount = 0;
    for (const emp of employees) {
      const salaries = emp.employeeSalaries;
      const salary = salaries[salaries.length - 1];
      const errors: string[] = [];
      const warnings: string[] = [];
      if (!salary) errors.push('Missing active salary structure or CTC for this payroll month');
      if (!attendanceFinalized) {
        errors.push(
          `Attendance for ${this.period(run.year, run.month)} is not finalized; finalize attendance before processing payroll`,
        );
      }
      if (!emp.pan) warnings.push('PAN is missing; TDS and Form 16 data should be reviewed');
      if (!emp.uan) warnings.push('UAN is missing; PF reporting should be reviewed');
      if (!emp.bankDetails) warnings.push('Bank details are missing; bank file payout may fail');
      if (duplicateCodeSet.has(emp.employeeCode)) errors.push(`Duplicate employee code ${emp.employeeCode} exists in this tenant`);
      if (pendingLeaveByEmployee.get(emp.id)) warnings.push(`${pendingLeaveByEmployee.get(emp.id)} leave request(s) are still pending`);
      if (pendingExpenseByEmployee.get(emp.id)) warnings.push(`${pendingExpenseByEmployee.get(emp.id)} reimbursement claim(s) need review`);
      if (emp.status === 'ON_NOTICE' && run.runType !== 'FULL_AND_FINAL') {
        warnings.push('Employee is on notice; confirm settlement status before regular payroll finalization');
      }
      if (run.runType === 'FULL_AND_FINAL' && !emp.exitDate) {
        warnings.push('Full-and-final run includes employee without exit date');
      }
      const unfinalized = attendanceWarnings.get(emp.id);
      if (unfinalized) warnings.push(`${unfinalized} attendance record(s) are not finalized`);

      const attendanceLop = lopContributions.attendanceTotalByEmployee.get(emp.id) ?? 0;
      if (attendanceLop > 0) warnings.push(`${attendanceLop} attendance LOP day(s) from finalized absences/half-days`);
      // Comp-Off offset is applied per date before the employee's days are totalled: a used
      // grant removes the smaller of what its own usedOnDate contributed and what the grant
      // itself is worth - so a half-day comp-off cannot clear a full absence - and never
      // carries the leftover from one date onto another. See applyCompOffOffsets.
      const usedGrants = (usedCompOffDatesByEmployee.get(emp.id) ?? [])
        .filter((grant): grant is typeof grant & { usedOnDate: Date } => grant.usedOnDate !== null)
        .map((grant) => ({ id: grant.id, usedOnDate: grant.usedOnDate, days: grant.days }));
      // Reported before the offset is applied, because the offset itself is deliberately
      // tolerant: `applyCompOffOffsets` caps a grant at what its date now contributes and
      // carries nothing over, so a correction never produces a wrong figure - it produces a
      // quietly wrong *outcome*, where a grant was spent on an absence that no longer matches
      // it. The money stays right; what needs saying is that the usage no longer fits.
      for (const warning of this.compOffCorrectionWarnings(
        usedGrants,
        lopContributions.byDate.get(emp.id) ?? new Map<string, number>(),
      )) {
        warnings.push(warning);
      }
      const { lopDays: rawLopDays, offsetDays: compOffOffsetDays } = this.applyCompOffOffsets(
        lopContributions.byDate.get(emp.id) ?? new Map<string, number>(),
        usedGrants,
      );
      if (compOffOffsetDays > 0) {
        warnings.push(`${compOffOffsetDays} day(s) of LOP offset by used comp-off`);
      }
      // A grant another run has already paid is not paid again here. Warned rather than
      // errored: the run itself is correct, and the operator needs to know why an expected
      // payout is missing - and in which run it already sits.
      for (const skipped of compOffPayoutSkips.get(emp.id) ?? []) warnings.push(skipped);
      // Same reasoning for a reimbursement another run owns. `ExpenseClaim` carries only the
      // run id (there is no relation to read its status from), so the warning names the id.
      for (const claim of skippedExpensesByEmployee.get(emp.id) ?? []) {
        warnings.push(
          `Reimbursement claim ${claim.id} is already assigned to payroll run ` +
            `${claim.reimbursedInPayrollRunId}; it is not reimbursed here`,
        );
      }
      // The configured denominator drives monthly salary -> daily salary -> LOP alike: LOP is
      // capped at it so a full month of absence zeroes pay and never turns it negative. An
      // unusable denominator still reports the LOP it found, capped at the calendar month.
      const denominator = denominators.get(emp.id);
      if (denominator?.error) errors.push(denominator.error);
      const denominatorDays = denominator?.days ?? calendarDays;
      const lopCap = denominator?.error ? calendarDays : denominatorDays;
      const lopDays = Math.min(rawLopDays, lopCap);
      // Clamped rather than merely capped: an unusable denominator is 0 while its LOP is still
      // reported against the calendar month, and payable days must never go negative even
      // though that path writes a zeroed entry anyway. Comp-Off can only ever reduce lopDays,
      // so payableDays can never exceed denominatorDays because of it.
      const payableDays = Math.max(0, denominatorDays - lopDays);
      const dueLoans = emp.loans.map((loan) => ({
        ...loan,
        due: this.loanDueForMonth(loan, run.month, run.year),
      })).filter((loan) => loan.due > 0);
      const emi = dueLoans.reduce((s, l) => s + l.due, 0);
      if (!salary || denominator?.error) {
        // This entry pays nothing at all, so any claim taken for the employee above would be
        // held by a run that cannot reimburse it. Released back to unassigned rather than
        // stranded, and only where this run is still the owner.
        await this.releasePayrollExpenses(
          run.id,
          (expensesByEmployee.get(emp.id) ?? []).map((expense) => expense.id),
        );
        await this.prisma.payrollRunEmployee.upsert({
          where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: emp.id } },
          create: {
            payrollRunId: run.id,
            employeeId: emp.id,
            grossPay: 0,
            totalDeductions: 0,
            netPay: 0,
            lopDays,
            payableDays: 0,
            components: [],
            errors,
            warnings,
          },
          update: {
            grossPay: 0,
            totalDeductions: 0,
            netPay: 0,
            lopDays,
            payableDays: 0,
            components: [],
            errors,
            warnings,
          },
        });
        errorCount += errors.length;
        warningCount += warnings.length;
        continue;
      }
      const result = this.calculateProratedMonth({
        salaries,
        payableDays,
        denominatorDays,
        monthStart,
        monthEnd,
        monthlyEmiDeduction: emi,
      });
      // An APPROVED OVERTIME input still exists and is still APPROVED either way - it is
      // filtered out of this run's own earning calculation only, never deleted or mutated,
      // so re-enabling the policy later picks it back up unchanged. DRAFT OVERTIME was never
      // in inputsByEmployee to begin with (that query is already APPROVED-only).
      const manualInputs = (inputsByEmployee.get(emp.id) ?? []).filter(
        (input) => input.type !== 'OVERTIME' || overtimePaidByEmployee.get(emp.id) !== false,
      );
      const expenseInputs = (expensesByEmployee.get(emp.id) ?? []).map((expense) => ({
        id: expense.id,
        type: 'REIMBURSEMENT',
        label: `Expense: ${expense.category}`,
        amount: expense.amount,
        taxable: false,
        source: 'EXPENSE',
      }));
      const inputComponents = this.inputComponents([...manualInputs, ...expenseInputs]);
      const componentsWithInputs = [...result.components, ...inputComponents];
      const currentGross = round2(result.grossPay + inputComponents
        .filter((component) => component.type === 'EARNING')
        .reduce((sum, component) => sum + component.monthly, 0));
      const annualTaxableSalary = this.annualTaxableSalaryFromComponents(salary.ctc, salary.components)
        + manualInputs
          .filter((input) => input.taxable && EARNING_INPUTS.has(input.type))
          .reduce((sum, input) => sum + input.amount, 0);
      const previousGross = taxContext?.previousGrossByEmployee.get(emp.id) ?? 0;
      const taxProfile = taxYear
        ? await this.ensureTaxProfile(tenantId, taxYear.id, emp)
        : null;
      const tds = taxYear && taxContext && taxProfile
        ? await this.calculatePayrollTds({
            tenantId,
            employeeId: emp.id,
            taxYearId: taxYear.id,
            payrollRunId: run.id,
            month: run.month,
            year: run.year,
            annualTaxableSalary,
            currentGross,
            previousGross,
            regime: taxProfile.regime,
            ageCategory: taxProfile.ageCategory,
            taxProfileId: taxProfile.id,
            declarations: taxContext.declarationsByEmployee.get(emp.id) ?? [],
            previousIncome: taxContext.previousIncomeByEmployee.get(emp.id) ?? [],
            tdsDeductedTillDate: taxContext.previousTdsByEmployee.get(emp.id) ?? 0,
            remainingPayrollMonths: this.remainingMonthsInTaxYear(run.year, run.month, taxYear.effectiveTo),
          }).catch((error: Error) => {
            warnings.push(`Versioned TDS rules could not be applied: ${error.message}`);
            return null;
          })
        : null;
      const finalComponents = tds
        ? this.replaceTdsComponent(componentsWithInputs, tds.result.monthlyTds)
        : componentsWithInputs;
      const finalTotalDeductions = this.totalDeductions(finalComponents);
      const finalGross = this.totalEarnings(finalComponents);
      const finalNetPay = Math.round((finalGross - finalTotalDeductions) * 100) / 100;
      if (!taxYear) warnings.push('No active tax year found; payroll used demo TDS fallback');
      if (finalNetPay < 0) errors.push('Net pay is negative after deductions');
      await this.prisma.payrollRunEmployee.upsert({
        where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: emp.id } },
        create: {
          payrollRunId: run.id,
          employeeId: emp.id,
          grossPay: finalGross,
          totalDeductions: finalTotalDeductions,
          netPay: finalNetPay,
          lopDays,
          payableDays,
          components: finalComponents as unknown as Prisma.InputJsonValue,
          errors,
          warnings,
        },
        update: {
          grossPay: finalGross,
          totalDeductions: finalTotalDeductions,
          netPay: finalNetPay,
          lopDays,
          payableDays,
          components: finalComponents as unknown as Prisma.InputJsonValue,
          errors,
          warnings,
        },
      });
      if (tds && taxYear && taxProfile) {
        await this.persistPayrollTds({
          tenantId,
          employeeId: emp.id,
          taxProfileId: tds.taxProfileId,
          taxYearId: taxYear.id,
          payrollRunId: run.id,
          month: run.month,
          year: run.year,
          annualTaxableSalary,
          grossIncomeTillDate: previousGross + finalGross,
          remainingPayrollMonths: tds.remainingPayrollMonths,
          calculation: tds.result,
          regime: taxProfile.regime,
          ageCategory: taxProfile.ageCategory,
        });
      }
      errorCount += errors.length;
      warningCount += warnings.length;
      processed++;
    }
    // A recompute replaces the run's results outright, so an employee who has dropped out of
    // scope since the last pass (exited, moved location) must not keep a stale entry behind -
    // nor the tax computation snapshot recorded for it, which is keyed to this run and feeds
    // its TDS summary. Removed together so neither outlives the other.
    // `EmployeeMonthlyTds` is deliberately left alone: it is one row per employee per tax
    // month (not per run), `payrollRunId` on it is only whichever run wrote it last, and later
    // months' TDS and the tax module's history read it independently of this run.
    await this.prisma.$transaction([
      this.prisma.payrollRunEmployee.deleteMany({
        where: { payrollRunId: run.id, employeeId: { notIn: employeeIds } },
      }),
      this.prisma.taxComputationSnapshot.deleteMany({
        where: { tenantId, payrollRunId: run.id, employeeId: { notIn: employeeIds } },
      }),
    ]);
    const policyHash = hashPolicySnapshot(policySnapshot);
    // The warning override attested to the warnings of the previous pass; this pass has its
    // own, so the override is cleared and must be given again if warnings remain.
    await this.prisma.payrollRun.update({
      where: { id },
      data: {
        status: 'REVIEW',
        policySnapshot: policySnapshot as unknown as Prisma.InputJsonValue,
        policyHash,
        warningOverrideReason: null,
        warningsOverriddenAt: null,
        warningsOverriddenById: null,
      },
    });
    if (mode === 'REPROCESS') {
      await this.audit(
        tenantId,
        actorId,
        'PAYROLL_RUN_REPROCESSED',
        'PayrollRun',
        id,
        {
          status: run.status,
          policyHash: run.policyHash,
          warningsOverridden: Boolean(run.warningsOverriddenAt),
        },
        { status: 'REVIEW', policyHash, processed, errors: errorCount, warnings: warningCount },
      );
    } else {
      await this.audit(tenantId, actorId, 'PAYROLL_RUN_PROCESSED', 'PayrollRun', id, undefined, {
        processed,
        errors: errorCount,
        warnings: warningCount,
      });
    }
    return { processed, errors: errorCount, warnings: warningCount, status: 'REVIEW' };
  }

  async approveRun(tenantId: string, id: string, userId: string) {
    const run = await this.prisma.payrollRun.findFirst({ where: { id, tenantId } });
    if (!run) throw new NotFoundException('Payroll run not found');
    if (run.status !== 'REVIEW') throw new BadRequestException('Run must be in REVIEW to approve');
    if (await this.isPolicyStale(tenantId, run)) throw new BadRequestException(POLICY_STALE_MESSAGE);
    await this.assertCompOffPayoutsCurrent(tenantId, run);
    const entries = await this.prisma.payrollRunEmployee.findMany({
      where: { payrollRunId: id },
      select: { errors: true, warnings: true },
    });
    const criticalErrors = entries.reduce((sum, entry) => sum + this.jsonStringArray(entry.errors).length, 0);
    const warnings = entries.reduce((sum, entry) => sum + this.jsonStringArray(entry.warnings).length, 0);
    if (!entries.length) throw new BadRequestException('Process the run before approving payroll');
    if (criticalErrors > 0) {
      throw new BadRequestException(
        `Payroll has ${criticalErrors} critical validation error(s). Fix them before approval.`,
      );
    }
    if (warnings > 0 && !run.warningsOverriddenAt) {
      throw new BadRequestException(
        `Payroll has ${warnings} warning(s). Override warnings with a reason before approval.`,
      );
    }
    const updated = await this.prisma.payrollRun.update({
      where: { id },
      data: { status: 'APPROVED' },
    });
    await this.audit(tenantId, userId, 'PAYROLL_RUN_APPROVED', 'PayrollRun', id, run, updated);
    return updated;
  }

  /**
   * Refuses to advance a run whose Comp-Off payouts no longer match the grants they were
   * computed from.
   *
   * `applyUnusedCompOffPayouts` pays a grant that was still `AVAILABLE` at its closure month.
   * `AttendanceService.decideCompOff` deliberately lets that grant still be marked `USED`,
   * `CANCELLED` or `EXPIRED` while the run can be reprocessed - that is how a late correction
   * ("the employee did take that day after all") is meant to reach payroll, and blocking it
   * outright would strand the grant: reprocessing re-reads a grant that is still `AVAILABLE`
   * and recreates the very same payout, so a decision-time block would have no release path.
   *
   * What was missing is the other half of that bargain. Nothing forced the reprocess, so a
   * run could be approved and locked still carrying a payout for a grant since marked `USED` -
   * paying the grant *and* offsetting the LOP of the day it was spent on, the one outcome the
   * whole design exists to prevent. Locking is the point of no return (`lockRun` records loan
   * installments and `PAYROLL_PERIOD_LOCK_STATUSES` freezes attendance from there on), so the
   * mismatch has to be caught before it, not after.
   *
   * Same shape as {@link isPolicyStale}, deliberately: nothing is recalculated here and no
   * decision is reversed - the run simply refuses to advance until it is reprocessed, which
   * drops the payout for a grant that is no longer eligible. A grant that is still `AVAILABLE`
   * is still payable and passes, so an untouched run advances exactly as before.
   */
  private async assertCompOffPayoutsCurrent(
    tenantId: string,
    run: { id: string },
  ): Promise<void> {
    const payouts = await this.prisma.payrollVariableInput.findMany({
      where: { tenantId, payrollRunId: run.id, type: 'COMP_OFF_PAYOUT', source: 'COMP_OFF' },
      select: { metadata: true },
    });
    const claimedIds = [...new Set(payouts.flatMap((payout) => this.compOffPayoutGrantIds(payout.metadata)))];
    if (!claimedIds.length) return;

    // Tenant-scoped like every other grant read here, so a payout naming an id from another
    // tenant resolves to nothing rather than to that tenant's grant.
    const grants = await this.prisma.compOffGrant.findMany({
      where: { tenantId, id: { in: claimedIds } },
      select: { id: true, status: true },
    });
    const statusById = new Map(grants.map((grant) => [grant.id, grant.status]));
    const stale = claimedIds
      // A claimed id with no grant behind it counts as stale too: whatever it was, this run
      // can no longer show that it is paying an unused grant.
      .map((id) => ({ id, status: statusById.get(id) ?? 'MISSING' }))
      .filter((grant) => grant.status !== CompOffStatus.AVAILABLE);
    if (!stale.length) return;

    const described = stale.map((grant) => `${grant.id} (${grant.status.toLowerCase()})`).join(', ');
    throw new BadRequestException(
      `This run pays unused comp-off for ${stale.length} grant(s) that changed since it was ` +
        `processed: ${described}. Reprocess the run so the payout matches, then try again.`,
    );
  }

  /**
   * Whether a run still awaiting sign-off was processed under payroll policies that have since
   * changed. Only REVIEW and APPROVED runs can be stale: earlier runs have no results to
   * outdate, and later ones are frozen. Nothing is recalculated here or on a policy save -
   * the run just reports the mismatch until it is reprocessed.
   */
  private async isPolicyStale(
    tenantId: string,
    run: { status: string; policySnapshot: Prisma.JsonValue | null; policyHash: string | null },
  ): Promise<boolean> {
    if (!['REVIEW', 'APPROVED'].includes(run.status)) return false;
    // A legacy run (processed before snapshots were recorded) has nothing to compare against
    // and is never reconstructed, so it stays non-stale until it is reprocessed.
    if (!this.hasPolicySnapshot(run)) return false;
    return this.payrollPolicies.isSnapshotStale(tenantId, run);
  }

  /** Whether a snapshot was recorded for the run; false only for legacy runs. */
  private hasPolicySnapshot(run: { policySnapshot: Prisma.JsonValue | null; policyHash: string | null }): boolean {
    return Boolean(run.policyHash && run.policySnapshot);
  }

  async overrideRunWarnings(tenantId: string, id: string, userId: string, dto: OverrideWarningsDto) {
    const run = await this.prisma.payrollRun.findFirst({ where: { id, tenantId } });
    if (!run) throw new NotFoundException('Payroll run not found');
    if (run.status !== 'REVIEW') throw new BadRequestException('Warnings can only be overridden during review');
    const updated = await this.prisma.payrollRun.update({
      where: { id },
      data: {
        warningOverrideReason: dto.reason,
        warningsOverriddenAt: new Date(),
        warningsOverriddenById: userId,
      },
    });
    await this.audit(tenantId, userId, 'PAYROLL_WARNINGS_OVERRIDDEN', 'PayrollRun', id, run, updated, dto.reason);
    return updated;
  }

  /**
   * Takes finalized ownership of every grant this run's `COMP_OFF_PAYOUT` inputs name, and
   * refuses the lock unless it gets all of them.
   *
   * This is the enforcement the surrounding checks cannot provide. {@link
   * assertCompOffPayoutsCurrent} reads the grants and then the caller writes, in separate
   * statements under Read Committed, so a `decideCompOff` committing in between left the run
   * locked while paying a grant that had just been consumed. Here the check *is* the write:
   * one conditional `updateMany` matching only grants that are still `AVAILABLE` and still
   * unclaimed, which takes a row lock on each. A concurrent `decideCompOff` - whose own update
   * is equally conditional on `paidInPayrollRunId: null` - either commits first and makes this
   * claim match fewer rows, or blocks on the lock and then matches nothing. Either way exactly
   * one of the two wins, and the loser is told so.
   *
   * All-or-nothing by row count: a short count aborts the enclosing transaction, so a run
   * never ends up owning half the grants it was going to pay. `grantIds` is de-duplicated
   * first, because the expected count is a count of distinct rows - a grant repeated inside
   * one payout's metadata (or named by two of this run's own inputs) must not inflate it.
   *
   * Scoped to the run's own tenant, so a payout naming a grant id from another tenant claims
   * nothing and is reported as missing rather than reaching across the boundary.
   */
  private async claimCompOffGrantsForRun(
    tx: Prisma.TransactionClient,
    tenantId: string,
    run: { id: string },
  ): Promise<void> {
    const payouts = await tx.payrollVariableInput.findMany({
      where: { tenantId, payrollRunId: run.id, type: 'COMP_OFF_PAYOUT', source: 'COMP_OFF' },
      select: { metadata: true },
    });
    const grantIds = [...new Set(payouts.flatMap((payout) => this.compOffPayoutGrantIds(payout.metadata)))];
    if (!grantIds.length) return;

    // Ordered, so every run claims overlapping grants in the same sequence and two runs
    // racing for the same pair cannot each hold one row while waiting for the other.
    grantIds.sort();

    const claimed = await tx.compOffGrant.updateMany({
      where: {
        id: { in: grantIds },
        tenantId,
        status: CompOffStatus.AVAILABLE,
        paidInPayrollRunId: null,
      },
      data: { paidInPayrollRunId: run.id },
    });
    if (claimed.count === grantIds.length) return;

    // Read back only to name what went wrong; the count above is what decided it.
    const blocking = await tx.compOffGrant.findMany({
      where: { tenantId, id: { in: grantIds }, paidInPayrollRunId: { not: run.id } },
      select: { id: true, status: true, paidInPayrollRunId: true },
    });
    const found = new Set(blocking.map((grant) => grant.id));
    const described = [
      ...blocking.map((grant) =>
        grant.paidInPayrollRunId
          ? `${grant.id} (already paid by run ${grant.paidInPayrollRunId})`
          : `${grant.id} (${grant.status.toLowerCase()})`,
      ),
      ...grantIds.filter((grantId) => !found.has(grantId)).map((grantId) => `${grantId} (missing)`),
    ];
    throw new ConflictException(
      `This run can no longer pay unused comp-off for ${described.length} grant(s): ` +
        `${described.join(', ')}. Reprocess the run so the payout matches, then lock it again.`,
    );
  }

  async lockRun(tenantId: string, id: string, userId: string) {
    const run = await this.prisma.payrollRun.findFirst({ where: { id, tenantId } });
    if (!run) throw new NotFoundException('Payroll run not found');
    // Ahead of the status check and of anything below that writes: a run whose policy has
    // changed since it was processed must not be frozen (or reach LOCKED at all), and locking
    // records loan installments, which cannot be undone by reprocessing afterwards.
    if (await this.isPolicyStale(tenantId, run)) throw new BadRequestException(POLICY_STALE_MESSAGE);
    if (run.status !== 'APPROVED') throw new BadRequestException('Run must be APPROVED before locking');
    // Re-checked here and not only at approval: a grant can be decided in the window between
    // the two, and locking is what makes the payout unrecoverable. Advisory - it reports the
    // mismatch in the operator's language - while the claim below is what actually enforces it.
    await this.assertCompOffPayoutsCurrent(tenantId, run);

    // One transaction for everything locking writes: the comp-off claim, the loan installments
    // and the status change. If any part fails - a grant decided a moment ago, a concurrent
    // lock - all of it rolls back and the run stays APPROVED exactly as it was. Recording the
    // installments first and outside it could deduct (and close) a loan for a lock that then
    // failed; a reprocess, which only reads ACTIVE loans, would then drop that EMI from the
    // payslip for good. The timeout leaves room for runs with many borrowers.
    const updated = await this.prisma.$transaction(async (tx) => {
      // Re-read inside the transaction rather than trusting the row fetched above: the status
      // that matters is the one holding when the claim is taken, not when the request arrived.
      const current = await tx.payrollRun.findFirst({ where: { id, tenantId }, select: { status: true } });
      if (!current) throw new NotFoundException('Payroll run not found');
      if (current.status !== 'APPROVED') {
        throw new ConflictException(
          `Payroll run is ${current.status.toLowerCase()}; reload it to see where it stands.`,
        );
      }

      await this.claimCompOffGrantsForRun(tx, tenantId, { id });
      await this.recordLoanInstallmentsForRun(tx, run);

      // Conditional on the status the claim was taken against, so two simultaneous locks
      // cannot both move the run - and the loser's claims and installments roll back with its
      // transaction.
      const moved = await tx.payrollRun.updateMany({
        where: { id, tenantId, status: 'APPROVED' },
        data: { status: 'LOCKED', lockedAt: new Date(), lockedById: userId },
      });
      if (moved.count === 0) {
        throw new ConflictException('Payroll run changed while it was being locked; reload and try again');
      }
      return tx.payrollRun.findFirstOrThrow({ where: { id } });
    }, { timeout: 30_000 });

    await this.audit(tenantId, userId, 'PAYROLL_RUN_LOCKED', 'PayrollRun', id, run, updated);
    return updated;
  }

  async publishRun(tenantId: string, id: string, userId?: string) {
    const run = await this.getRun(tenantId, id);
    if (run.status !== 'LOCKED') {
      throw new BadRequestException('Run must be LOCKED before publishing');
    }
    for (const entry of run.entries) {
      await this.prisma.payslip.upsert({
        where: {
          employeeId_month_year: { employeeId: entry.employeeId, month: run.month, year: run.year },
        },
        create: {
          tenantId,
          employeeId: entry.employeeId,
          payrollRunId: run.id,
          month: run.month,
          year: run.year,
          grossPay: entry.grossPay,
          totalDeductions: entry.totalDeductions,
          netPay: entry.netPay,
          components: entry.components as Prisma.InputJsonValue,
          publishedAt: new Date(),
        },
        update: {
          payrollRunId: run.id,
          grossPay: entry.grossPay,
          totalDeductions: entry.totalDeductions,
          netPay: entry.netPay,
          components: entry.components as Prisma.InputJsonValue,
          publishedAt: new Date(),
        },
      });
    }
    await this.prisma.payrollRun.update({
      where: { id },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
    await this.prisma.expenseClaim.updateMany({
      where: { tenantId, reimbursedInPayrollRunId: run.id, status: 'APPROVED', reimbursementMethod: 'PAYROLL' },
      data: { status: 'PAID', decidedAt: new Date() },
    });
    await this.audit(tenantId, userId, 'PAYROLL_PAYSLIPS_PUBLISHED', 'PayrollRun', id, undefined, {
      published: run.entries.length,
    });
    return { published: run.entries.length };
  }

  async closeRun(tenantId: string, id: string, userId: string) {
    const run = await this.prisma.payrollRun.findFirst({ where: { id, tenantId } });
    if (!run) throw new NotFoundException('Payroll run not found');
    if (run.status !== 'PUBLISHED') throw new BadRequestException('Run must be PUBLISHED before closing');
    const updated = await this.prisma.payrollRun.update({
      where: { id },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
    await this.audit(tenantId, userId, 'PAYROLL_RUN_CLOSED', 'PayrollRun', id, run, updated);
    return updated;
  }

  // ── Payslips ──────────────────────────────────────────────────────────────
  async myPayslips(user: AuthUser) {
    if (!user.employeeId) throw new ForbiddenException('No employee profile linked');
    return this.prisma.payslip.findMany({
      where: { employeeId: user.employeeId, publishedAt: { not: null } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 24,
    });
  }

  async getPayslip(tenantId: string, id: string) {
    const slip = await this.prisma.payslip.findFirst({
      where: { id, tenantId },
      include: {
        employee: {
          select: {
            firstName: true,
            lastName: true,
            employeeCode: true,
            pan: true,
            uan: true,
            department: { select: { name: true } },
            designation: { select: { name: true } },
          },
        },
      },
    });
    if (!slip) throw new NotFoundException('Payslip not found');
    return slip;
  }

  // ── Stats ─────────────────────────────────────────────────────────────────
  async stats(tenantId: string) {
    const lastRun = await this.prisma.payrollRun.findFirst({
      where: { tenantId, status: { in: ['APPROVED', 'LOCKED', 'PUBLISHED', 'CLOSED', 'REVIEW'] } },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      include: { entries: { select: { netPay: true, grossPay: true, components: true } } },
    });

    const runs = await this.prisma.payrollRun.findMany({
      where: { tenantId },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 6,
      include: { entries: { select: { netPay: true } } },
    });

    let statutory = { pf: 0, esi: 0, pt: 0, tds: 0 };
    if (lastRun) {
      for (const e of lastRun.entries) {
        const comps = (e.components as Array<{ code: string; monthly: number }> | null) ?? [];
        for (const c of comps) {
          if (c.code === 'PF_EMP') statutory.pf += c.monthly;
          else if (c.code === 'ESI_EMP') statutory.esi += c.monthly;
          else if (c.code === 'PT') statutory.pt += c.monthly;
          else if (c.code === 'TDS') statutory.tds += c.monthly;
        }
      }
      statutory = {
        pf: Math.round(statutory.pf),
        esi: Math.round(statutory.esi),
        pt: Math.round(statutory.pt),
        tds: Math.round(statutory.tds),
      };
    }

    return {
      lastRun: lastRun
        ? {
            id: lastRun.id,
            month: lastRun.month,
            year: lastRun.year,
            status: lastRun.status,
            totalNet: Math.round(lastRun.entries.reduce((s, e) => s + e.netPay, 0)),
            employees: lastRun.entries.length,
          }
        : null,
      monthlyCostTrend: runs
        .map((r) => ({
          month: `${r.year}-${String(r.month).padStart(2, '0')}`,
          amount: Math.round(r.entries.reduce((s, e) => s + e.netPay, 0)),
        }))
        .reverse(),
      statutory,
    };
  }

  async listPayrollInputs(tenantId: string, q: PageDto & { month?: number; year?: number }) {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 20;
    const where: Prisma.PayrollVariableInputWhereInput = {
      tenantId,
      ...(q.month && { month: q.month }),
      ...(q.year && { year: q.year }),
      ...(q.search && {
        OR: [
          { label: { contains: q.search, mode: 'insensitive' as const } },
          { type: { contains: q.search, mode: 'insensitive' as const } },
          { employee: { employeeCode: { contains: q.search, mode: 'insensitive' as const } } },
          { employee: { firstName: { contains: q.search, mode: 'insensitive' as const } } },
          { employee: { lastName: { contains: q.search, mode: 'insensitive' as const } } },
        ],
      }),
    };
    const [data, total] = await Promise.all([
      this.prisma.payrollVariableInput.findMany({
        where,
        include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.payrollVariableInput.count({ where }),
    ]);
    return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
  }

  /**
   * Creates a manual variable input. Two things are refused here rather than at the DTO,
   * because the service is the only place every caller passes through:
   *
   *  - a {@link SYSTEM_OWNED_INPUT_TYPES} type, which payroll writes for itself;
   *  - an input for a period whose payroll for this employee has already moved past `DRAFT`
   *    when no run is named (see {@link processedRunForEmployee}) — the same lock `updatePayrollInput` and `decidePayrollInput` apply, which an
   *    omitted `payrollRunId` previously slipped past while still being picked up by any
   *    later run for that month (see the `payrollRunId: null` branch in `executeRun`).
   *    With a run named, that run's own status check stands unchanged.
   */
  async createPayrollInput(tenantId: string, actorId: string | undefined, dto: CreatePayrollInputDto) {
    const type = dto.type.trim().toUpperCase();
    if (SYSTEM_OWNED_INPUT_TYPES.has(type)) {
      throw new BadRequestException(
        `${type} inputs are generated by payroll and cannot be created manually`,
      );
    }
    const employee = await this.prisma.employee.findFirst({ where: { id: dto.employeeId, tenantId } });
    if (!employee) throw new NotFoundException('Employee not found');
    if (dto.payrollRunId) {
      const run = await this.prisma.payrollRun.findFirst({ where: { id: dto.payrollRunId, tenantId } });
      if (!run) throw new NotFoundException('Payroll run not found');
      if (!['DRAFT', 'PROCESSING', 'REVIEW'].includes(run.status)) {
        throw new BadRequestException('Inputs can only be added before payroll approval');
      }
    } else if (await this.processedRunForEmployee(tenantId, dto.employeeId, dto.month, dto.year, { employee })) {
      throw new BadRequestException('Payroll for this period has already been processed; this input is locked');
    }
    const created = await this.prisma.payrollVariableInput.create({
      data: {
        tenantId,
        employeeId: dto.employeeId,
        payrollRunId: dto.payrollRunId,
        month: dto.month,
        year: dto.year,
        type,
        label: dto.label,
        amount: dto.amount,
        taxable: dto.taxable ?? true,
        status: dto.status ?? 'APPROVED',
        createdById: actorId,
      },
    });
    await this.audit(tenantId, actorId, 'PAYROLL_INPUT_CREATED', 'PayrollVariableInput', created.id, undefined, created);
    return created;
  }

  /**
   * DRAFT/SUBMITTED inputs (e.g. attendance-generated overtime) can be corrected before
   * approval. An APPROVED input (e.g. overtime already reviewed) can still be corrected too,
   * but only up to the point payroll processing for its period has actually started - once a
   * run covering the employee for that month/year has moved past DRAFT, the input is locked to keep it consistent
   * with what was already computed.
   */
  async updatePayrollInput(tenantId: string, actorId: string | undefined, id: string, dto: UpdatePayrollInputDto) {
    const input = await this.prisma.payrollVariableInput.findFirst({ where: { id, tenantId } });
    if (!input) throw new NotFoundException('Payroll input not found');
    if (!['DRAFT', 'SUBMITTED', 'APPROVED'].includes(input.status)) {
      throw new BadRequestException(`A payroll input that is ${input.status.toLowerCase()} cannot be edited`);
    }
    if (
      input.status === 'APPROVED' &&
      (await this.processedRunForEmployee(tenantId, input.employeeId, input.month, input.year, {
        payrollRunId: input.payrollRunId,
      }))
    ) {
      throw new BadRequestException('Payroll for this period has already been processed; this input is locked');
    }
    const updated = await this.prisma.payrollVariableInput.update({
      where: { id },
      data: {
        ...(dto.label !== undefined && { label: dto.label }),
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(dto.taxable !== undefined && { taxable: dto.taxable }),
      },
    });
    await this.audit(tenantId, actorId, 'PAYROLL_INPUT_UPDATED', 'PayrollVariableInput', id, input, updated);
    return updated;
  }

  /**
   * Approve/reject an input, e.g. attendance-generated overtime, before it can be picked up by
   * payroll processing. Already-decided inputs (APPROVED/REJECTED) may still have their status
   * flipped - mirrors updatePayrollInput's lock: once payroll for the input's period has moved
   * past DRAFT, the decision is frozen.
   */
  async decidePayrollInput(tenantId: string, actorId: string | undefined, id: string, status: 'APPROVED' | 'REJECTED') {
    const input = await this.prisma.payrollVariableInput.findFirst({ where: { id, tenantId } });
    if (!input) throw new NotFoundException('Payroll input not found');
    if (
      await this.processedRunForEmployee(tenantId, input.employeeId, input.month, input.year, {
        payrollRunId: input.payrollRunId,
      })
    ) {
      throw new BadRequestException('Payroll for this period has already been processed; this input is locked');
    }
    const updated = await this.prisma.payrollVariableInput.update({ where: { id }, data: { status } });
    await this.audit(tenantId, actorId, `PAYROLL_INPUT_${status}`, 'PayrollVariableInput', id, input, updated);
    return updated;
  }

  /**
   * Takes ownership of the payroll-method expense claims this run may reimburse, and reports
   * the ones it may not.
   *
   * `ExpenseClaim.reimbursedInPayrollRunId` is the ownership record. The claim is conditional -
   * it matches only rows that are unassigned or already this run's - so a claim another run
   * holds is never silently stolen, and a reprocess of this run keeps the claims it already
   * owns. The owned set is then read back rather than assumed from the update count, so only
   * claims this run genuinely holds reach the reimbursement components.
   *
   * Two runs claiming simultaneously are serialized by the row lock `updateMany` takes, so the
   * loser's read-back simply does not include the row.
   */
  private async claimPayrollExpenses<T extends { id: string; reimbursedInPayrollRunId: string | null }>(
    payrollRunId: string,
    candidates: T[],
  ): Promise<{ ownedExpenses: T[]; skippedExpenses: T[] }> {
    const skippedExpenses = candidates.filter(
      (claim) => claim.reimbursedInPayrollRunId && claim.reimbursedInPayrollRunId !== payrollRunId,
    );
    const claimable = candidates.filter((claim) => !skippedExpenses.includes(claim));
    if (!claimable.length) return { ownedExpenses: [], skippedExpenses };

    const claimableIds = claimable.map((claim) => claim.id);
    await this.prisma.expenseClaim.updateMany({
      where: {
        id: { in: claimableIds },
        OR: [{ reimbursedInPayrollRunId: null }, { reimbursedInPayrollRunId: payrollRunId }],
      },
      data: { reimbursedInPayrollRunId: payrollRunId },
    });
    const owned = await this.prisma.expenseClaim.findMany({
      where: { id: { in: claimableIds }, reimbursedInPayrollRunId: payrollRunId },
      select: { id: true },
    });
    const ownedIds = new Set(owned.map((claim) => claim.id));
    return {
      ownedExpenses: claimable.filter((claim) => ownedIds.has(claim.id)),
      skippedExpenses: [
        ...skippedExpenses,
        // Lost the race for a claim that read as unassigned a moment ago.
        ...claimable.filter((claim) => !ownedIds.has(claim.id)),
      ],
    };
  }

  /** Hands claims back, and only the ones this run still owns. */
  private async releasePayrollExpenses(payrollRunId: string, claimIds: string[]): Promise<void> {
    if (!claimIds.length) return;
    await this.prisma.expenseClaim.updateMany({
      where: { id: { in: claimIds }, reimbursedInPayrollRunId: payrollRunId },
      data: { reimbursedInPayrollRunId: null },
    });
  }

  /**
   * Whether an APPROVED `OVERTIME` variable input actually pays out for each employee, per
   * `PayrollPolicy.overtimePaymentEnabled` resolved at their own location - two employees in
   * the same run can legitimately resolve different policies, same as the salary denominator
   * and unused-Comp-Off payout already do. Resolved once per location, not per employee.
   */
  private async resolveOvertimePaidByEmployee(
    tenantId: string,
    employees: Array<{ id: string; locationId: string | null }>,
  ): Promise<Map<string, boolean>> {
    const policyCache = new Map<string, boolean>();
    const result = new Map<string, boolean>();
    for (const employee of employees) {
      const locationKey = employee.locationId ?? '';
      let overtimePaymentEnabled = policyCache.get(locationKey);
      if (overtimePaymentEnabled === undefined) {
        const policy = await this.payrollPolicies.resolve(tenantId, employee.locationId);
        overtimePaymentEnabled = policy.overtimePaymentEnabled;
        policyCache.set(locationKey, overtimePaymentEnabled);
      }
      result.set(employee.id, overtimePaymentEnabled);
    }
    return result;
  }

  private async attendanceWarningMap(tenantId: string, monthStart: Date, monthEnd: Date) {
    const grouped = await this.prisma.attendanceRecord.groupBy({
      by: ['employeeId'],
      where: {
        tenantId,
        date: { gte: monthStart, lte: monthEnd },
        isFinalized: false,
      },
      _count: true,
    });
    return new Map(grouped.map((row) => [row.employeeId, row._count]));
  }

  /**
   * A MONTHLY run may only be costed against a finalized attendance month: until
   * finalization runs, absences carry no LOP and a month with no records at all
   * looks identical to a perfectly attended one. A tenant-wide finalization
   * (locationId null) covers every location; a location-scoped run is also
   * satisfied by the finalization for its own location.
   */
  private async hasMonthlyAttendanceFinalization(run: {
    tenantId: string;
    month: number;
    year: number;
    locationId: string | null;
  }): Promise<boolean> {
    const finalization = await this.prisma.attendanceFinalization.findFirst({
      where: {
        tenantId: run.tenantId,
        month: run.month,
        year: run.year,
        status: 'FINALIZED',
        ...(run.locationId
          ? { OR: [{ locationId: null }, { locationId: run.locationId }] }
          : { locationId: null }),
      },
      select: { id: true },
    });
    return Boolean(finalization);
  }

  /**
   * Per-employee, per-date LOP contribution for the payroll month, before any Comp-Off
   * offset is applied - the day-level detail a Comp-Off `usedOnDate` is matched against
   * (see {@link applyCompOffOffsets}), keyed by the ISO day the contribution falls on.
   *
   * Attendance and LWP are independent sources that can both land on the same date; their
   * contributions are summed there rather than one replacing the other, matching how the
   * pre-existing aggregate (`attendanceLop + lwp`) totalled them.
   *
   * A leave request's `days` total is spread evenly across its own calendar span - the same
   * assumption the original `leaveDaysInPeriod` used to prorate a request across a month
   * boundary - just decomposed to one day at a time here so a specific date can be matched
   * and offset without touching any other day of a multi-day request.
   */
  private async lopContributionsByDate(
    tenantId: string,
    monthStart: Date,
    monthEnd: Date,
  ): Promise<{ byDate: Map<string, Map<string, number>>; attendanceTotalByEmployee: Map<string, number> }> {
    const [attendanceRecords, lwpRequests] = await Promise.all([
      this.prisma.attendanceRecord.findMany({
        where: {
          tenantId,
          date: { gte: monthStart, lte: monthEnd },
          isFinalized: true,
          status: { in: ['ABSENT', 'HALF_DAY'] },
        },
        select: { employeeId: true, date: true, status: true },
      }),
      this.prisma.leaveRequest.findMany({
        where: {
          tenantId,
          status: 'APPROVED',
          leaveType: { isPaid: false },
          fromDate: { lte: monthEnd },
          toDate: { gte: monthStart },
        },
        select: { employeeId: true, days: true, fromDate: true, toDate: true },
      }),
    ]);

    // The arithmetic itself lives in `absence-duration.ts`, shared with Comp-Off usage
    // validation so a usage the API accepts is scored identically here. Extracted verbatim:
    // this method still queries exactly what it always did and still returns exactly what it
    // always returned.
    return buildAbsenceContributions({
      attendanceRecords,
      unpaidLeave: lwpRequests,
      windowStart: monthStart,
      windowEnd: monthEnd,
    });
  }

  /**
   * Removes, from one employee's per-date LOP map, the LOP covered by every USED Comp-Off
   * whose `usedOnDate` falls on a date that contributed LOP.
   *
   * Each grant is worth `min(what that date contributed, the grant's own days)`:
   *
   *  - a 1-day grant on a full absence clears the whole day;
   *  - a 1-day grant on a half day clears the 0.5 that day contributed and no more, because
   *    the leftover is never carried onto another date;
   *  - a **0.5-day grant on a full absence clears only 0.5**, leaving 0.5 payable as LOP.
   *
   * That last case is why `days` is read at all. The rule used to be "zero whatever the date
   * contributed", ignoring the grant's own worth, so half a day of comp-off cancelled a whole
   * day of LOP and paid the employee for half a day nobody earned. Half-day grants have been
   * creatable by hand since the ledger offered them (`CreateCompOffDto.days` accepts 0.5),
   * and automatic earning now produces them for a HALF_DAY, so the shortfall is reachable
   * from both paths.
   *
   * A grant is consumed at most once: each row is visited a single time, and what it takes is
   * deducted from that date's running balance. So two grants sharing one `usedOnDate` draw
   * the date down together rather than each clearing it, a date already at zero yields
   * nothing to a later grant, and the total can never go negative or exceed the LOP that was
   * actually there. Nothing here writes to `CompOffGrant` - payroll only reads it - so
   * reprocessing recomputes from the same rows and reaches the same answer.
   */
  /**
   * Warnings for USED Comp-Off whose supporting absence no longer matches what it was spent on.
   *
   * Usage is accepted only against an absence worth exactly the grant's own duration
   * (`AttendanceService.validateCompOffUsage`). Attendance can still be corrected afterwards,
   * and a correction that removes that absence or changes its size leaves a grant consumed for
   * something that is no longer there. Nothing here reverses it: the approved behaviour is an
   * auditable warning, because silently restoring the grant would rewrite a decision an
   * administrator made, and refusing the correction would be worse - the correction is usually
   * the truth catching up.
   *
   * Compared per *date* against the total the grants on that date are worth, not per grant.
   * Two half-day grants legitimately share one full-day absence in data created before exact
   * matching existed; summing them means that history reads as consistent (0.5 + 0.5 = 1)
   * instead of warning twice about a shape that was once allowed.
   *
   * Reported through the payroll run's own per-employee `warnings`, which persist on
   * `PayrollRunEmployee`, survive reprocessing (they are recomputed from the same rows every
   * time, so a discrepancy cannot be made to disappear by re-running) and already block
   * approval until an operator overrides them with a reason. No separate audit store is
   * introduced; this is the mechanism the run already uses for everything an operator must see.
   *
   * Purely descriptive: it writes nothing, changes no amount, and cannot cause a second offset
   * or a duplicate payout. A grant named here is still `USED`, so it stays out of the unused
   * payout query exactly as before.
   */
  private compOffCorrectionWarnings(
    usedGrants: Array<{ id: string; usedOnDate: Date; days: number }>,
    byDate: Map<string, number>,
  ): string[] {
    const grantsByDate = new Map<string, { ids: string[]; days: number }>();
    for (const grant of usedGrants) {
      const key = this.dayKey(grant.usedOnDate);
      const entry = grantsByDate.get(key) ?? { ids: [], days: 0 };
      entry.ids.push(grant.id);
      entry.days = round2(entry.days + grant.days);
      grantsByDate.set(key, entry);
    }

    const warnings: string[] = [];
    for (const [dayKey, entry] of [...grantsByDate].sort(([a], [b]) => a.localeCompare(b))) {
      const contribution = round2(byDate.get(dayKey) ?? 0);
      if (contribution === entry.days) continue;
      const grants = `comp-off ${entry.ids.join(', ')}`;
      warnings.push(
        contribution === 0
          ? `Attendance correction: ${grants} was used on ${dayKey}, which no longer has a ` +
            `qualifying absence. The grant stays used and offsets nothing; review whether it ` +
            `should be reinstated.`
          : `Attendance correction: ${grants} was used on ${dayKey} against ${entry.days} ` +
            `day(s) of absence, but that date now carries ${contribution} day(s). Only ` +
            `${Math.min(contribution, entry.days)} day(s) is offset; review the usage.`,
      );
    }
    return warnings;
  }

  private applyCompOffOffsets(
    byDate: Map<string, number>,
    usedGrants: Array<{ usedOnDate: Date; days: number }>,
  ): { lopDays: number; offsetDays: number } {
    const working = new Map(byDate);
    let offsetDays = 0;
    for (const grant of usedGrants) {
      const key = this.dayKey(grant.usedOnDate);
      const contribution = working.get(key) ?? 0;
      // `days` is NOT NULL in the schema, but it is arithmetic reaching a payslip: a negative
      // or non-finite value must not subtract nothing-while-counting, and must never let NaN
      // escape into `lopDays`. Anything unusable makes the grant inert, which leaves the LOP
      // standing rather than silently forgiving a day nobody earned.
      const worth = Number.isFinite(grant.days) ? Math.max(0, grant.days) : 0;
      const claimable = Math.min(contribution, worth);
      if (claimable <= 0) continue;
      working.set(key, round2(contribution - claimable));
      offsetDays += claimable;
    }
    let lopDays = 0;
    for (const contribution of working.values()) lopDays += contribution;
    return { lopDays: round2(lopDays), offsetDays: round2(offsetDays) };
  }

  private dayKey(date: Date): string {
    return date.toISOString().slice(0, 10);
  }

  private inclusiveDayCount(from: Date, to: Date): number {
    return Math.floor((to.getTime() - from.getTime()) / 86_400_000) + 1;
  }

  /**
   * Resolves unused AVAILABLE Comp-Off for this run's employees into `PayrollPolicy.
   * compOffUnusedTreatment`: `PAY` becomes a `COMP_OFF_PAYOUT` variable input through the
   * existing earning-input pipeline (see `inputComponents`/`EARNING_INPUTS`); `UNPAID`
   * creates nothing. `AVAILABLE` grants are never read by LOP or read here for any purpose
   * other than this payout - they cannot offset absence (only a `USED` grant's `usedOnDate`
   * can, see `applyCompOffOffsets`) and `CompOffGrant` itself is never written.
   *
   * A grant becomes eligible for the run whose month contains the date its usage period
   * actually closes (see {@link compOffClosure}): the end of its earned month/year for
   * `MONTHLY`/`ANNUAL`, or, when `compOffCarryForwardEnabled` lets it survive that boundary,
   * the later of that period end and its own `expiresAt` (unchanged from Phase 4, never
   * invented here). Tying eligibility to that one closing month, rather than "any AVAILABLE
   * grant whose period has already ended", is what keeps a rerun of a later month from paying
   * the same grant again without needing to mutate its status.
   *
   * `expiresAt` is deliberately *not* a separate disqualifier, and nothing here reads the wall
   * clock. {@link compOffClosure} already folds `expiresAt` into the end of the usage window
   * exactly where the usage rule gives it effect, so a grant whose `expiresAt` has passed is not
   * a grant that was forfeited - it is a grant that stayed usable to the close of its window
   * (`validateCompOffUsage` never consults `expiresAt` for a usage inside the earned period) and
   * went unused, which is precisely what this payout is for. Excluding it on `expiresAt < now`
   * instead silently dropped the payout in the ordinary case, because the closure month's
   * payroll is run at or after the end of that month - by which time any `expiresAt` at or
   * before the window's close is already in the past. Under `ANNUAL` with the default 90-day
   * auto-expiry that meant no grant was ever paid out at all.
   *
   * Idempotent the same way attendance finalization keeps its own OVERTIME/SHIFT_ALLOWANCE
   * inputs in sync: every `COMP_OFF_PAYOUT` input already recorded against this run is deleted
   * and, only where still eligible, recreated - inside one transaction - rather than probed
   * with a findFirst before deciding whether to create.
   *
   * A grant another run has already generated a payout for is skipped. Overlapping runs for
   * one month are creatable (a location-scoped run beside a tenant-wide one, an off-cycle run,
   * a run re-created once the first is `CLOSED`), each reads the same `AVAILABLE` grants, and
   * each only ever deletes its own payout rows - so without this check the same grant is paid
   * by each of them. Ownership is read from the generated input's own `metadata.grantIds`, not
   * from `CompOffGrant.status`: payroll never writes the grant, which stays `AVAILABLE` after
   * being paid, so the input is the only record of what was paid. The grant ids it declines
   * are returned per employee so the run can warn about them.
   *
   * This closes the sequential case - one run processed after another. It does not make two
   * *simultaneous* runs safe: the lookup and the insert are separate statements under the
   * default Read Committed isolation, so two runs processing at the same instant can each miss
   * the other's uncommitted payout. Serializing that needs a claim the database can enforce,
   * which is a separate change.
   */
  private async applyUnusedCompOffPayouts(
    tenantId: string,
    run: { id: string; month: number; year: number },
    employees: Array<{
      id: string;
      locationId: string | null;
      employeeSalaries: Array<{ ctc: number; components: Prisma.JsonValue }>;
    }>,
    denominators: Map<string, ResolvedDenominator>,
    monthStart: Date,
    monthEnd: Date,
  ): Promise<Map<string, string[]>> {
    const skippedByEmployee = new Map<string, string[]>();
    const employeeIds = employees.map((employee) => employee.id);
    const deleteStale = this.prisma.payrollVariableInput.deleteMany({
      where: { tenantId, payrollRunId: run.id, type: 'COMP_OFF_PAYOUT', source: 'COMP_OFF' },
    });
    if (!employeeIds.length) {
      await this.prisma.$transaction([deleteStale]);
      return skippedByEmployee;
    }

    // `paidInPayrollRunId` excludes a grant some locked run already owns. That ownership is a
    // committed column rather than a value read out of another run's JSON, so unlike the
    // `metadata.grantIds` check below it cannot be raced: the claim is only ever taken at
    // lock time, and once taken it is visible to every later read. The JSON check still runs,
    // because it also covers runs that have generated a payout but not yet locked - those
    // hold no claim at all, which is what keeps a REVIEW run from stranding a grant.
    const grants = await this.prisma.compOffGrant.findMany({
      where: {
        tenantId,
        employeeId: { in: employeeIds },
        status: 'AVAILABLE',
        paidInPayrollRunId: null,
      },
      select: { id: true, employeeId: true, earnedDate: true, expiresAt: true, days: true },
    });

    // The grants the filter above just removed, fetched once for the whole run rather than
    // probed per grant. Excluding them from payout is the point; letting them disappear in
    // silence is not. The operator needs the same "this was already paid, here is where"
    // warning the `metadata.grantIds` check below produces for an unfinalized run - and needs
    // it most in exactly this case, where the money has actually gone out. Tenant-scoped, so
    // nothing here can name another tenant's grant or run.
    const ownedGrants = await this.prisma.compOffGrant.findMany({
      where: {
        tenantId,
        employeeId: { in: employeeIds },
        status: 'AVAILABLE',
        paidInPayrollRunId: { not: null },
      },
      select: { id: true, employeeId: true, earnedDate: true, expiresAt: true, paidInPayrollRunId: true },
    });

    // Payouts other runs hold for these employees. This run's own rows are excluded, so the
    // delete-and-recreate rerun path still treats them as its own to replace rather than as
    // somebody else's claim.
    const otherRunPayouts = await this.prisma.payrollVariableInput.findMany({
      where: {
        tenantId,
        employeeId: { in: employeeIds },
        type: 'COMP_OFF_PAYOUT',
        source: 'COMP_OFF',
        payrollRunId: { not: run.id },
      },
      select: { payrollRunId: true, metadata: true, payrollRun: { select: { status: true } } },
    });
    const claimedGrants = new Map<string, { runId: string | null; status: string | null }>();
    for (const payout of otherRunPayouts) {
      for (const grantId of this.compOffPayoutGrantIds(payout.metadata)) {
        claimedGrants.set(grantId, {
          runId: payout.payrollRunId,
          status: payout.payrollRun?.status ?? null,
        });
      }
    }

    const locationByEmployee = new Map(employees.map((employee) => [employee.id, employee.locationId]));
    const policyCache = new Map<string, Awaited<ReturnType<PayrollPolicyService['resolve']>>>();
    const resolvePolicy = async (employeeId: string) => {
      const locationKey = locationByEmployee.get(employeeId) ?? '';
      let policy = policyCache.get(locationKey);
      if (!policy) {
        policy = await this.payrollPolicies.resolve(tenantId, locationByEmployee.get(employeeId) ?? null);
        policyCache.set(locationKey, policy);
      }
      return policy;
    };

    const warnSkipped = (employeeId: string, grantId: string, owner: string) => {
      skippedByEmployee.set(employeeId, [
        ...(skippedByEmployee.get(employeeId) ?? []),
        `Unused comp-off ${grantId} was already paid out in ${owner}; it is not paid again here`,
      ]);
    };

    // Warned from the owning column, not from the loop below, because these grants were
    // already filtered out of `grants`. The run's status comes from the payout input that
    // caused the claim, which is normally still there - and when it is not, the run id alone
    // still tells the operator where to look.
    for (const owned of ownedGrants) {
      // Only in the month the payout falls due - the one month this run would otherwise have
      // paid it. A paid grant stays AVAILABLE, so without this every later month's run would
      // repeat the warning for every grant ever paid and block approval each time.
      const ownedPolicy = await resolvePolicy(owned.employeeId);
      const ownedClosure = this.compOffClosure(ownedPolicy, owned);
      if (ownedClosure.date < monthStart || ownedClosure.date > monthEnd) continue;
      // Forfeited at expiry: no payout was due, so there is nothing to have paid twice.
      if (ownedPolicy.compOffExpiryTreatment === CompOffExpiryTreatment.FORFEIT && ownedClosure.byExpiry) continue;
      const status = claimedGrants.get(owned.id)?.status;
      warnSkipped(
        owned.employeeId,
        owned.id,
        `payroll run ${owned.paidInPayrollRunId}${status ? ` (${status.toLowerCase()})` : ''}`,
      );
    }

    const eligibleByEmployee = new Map<string, { days: number; grantIds: string[] }>();
    for (const grant of grants) {
      const claim = claimedGrants.get(grant.id);
      if (claim) {
        const owner = claim.runId
          ? `payroll run ${claim.runId}${claim.status ? ` (${claim.status.toLowerCase()})` : ''}`
          : 'another payroll run';
        warnSkipped(grant.employeeId, grant.id, owner);
        continue;
      }
      const policy = await resolvePolicy(grant.employeeId);
      const closure = this.compOffClosure(policy, grant);
      if (closure.date < monthStart || closure.date > monthEnd) continue;
      // FORFEIT pays nothing for a grant that reached its expiry date unused: the tenant chose
      // for expiry to be the end of it. A grant whose usage period ended first never expired,
      // so it is settled exactly as before. Decided per grant rather than in the query,
      // because the treatment is resolved per employee location.
      if (policy.compOffExpiryTreatment === CompOffExpiryTreatment.FORFEIT && closure.byExpiry) continue;
      const entry = eligibleByEmployee.get(grant.employeeId) ?? { days: 0, grantIds: [] };
      entry.days = round2(entry.days + grant.days);
      entry.grantIds.push(grant.id);
      eligibleByEmployee.set(grant.employeeId, entry);
    }

    const salaryByEmployee = new Map(
      employees.map((employee) => [employee.id, employee.employeeSalaries[employee.employeeSalaries.length - 1]]),
    );
    const creates: Prisma.PayrollVariableInputCreateManyInput[] = [];
    for (const [employeeId, eligible] of eligibleByEmployee) {
      if (eligible.days <= 0) continue;
      const policy = await resolvePolicy(employeeId);
      if (policy.compOffUnusedTreatment !== 'PAY') continue;
      const salary = salaryByEmployee.get(employeeId);
      const denominator = denominators.get(employeeId);
      if (!salary || !denominator || denominator.error || denominator.days <= 0) continue;

      // Same denominator-driven daily rate LOP already uses (see `calculateConfiguredMonth`'s
      // `proration = payableDays / denominatorDays`), just evaluated at a full month
      // (proration 1) so the rate reflects the configured salary undiluted by this month's
      // own attendance - no separate Comp-Off rate formula.
      const fullMonth = this.calculateConfiguredMonth({
        ctc: salary.ctc,
        storedComponents: salary.components,
        payableDays: denominator.days,
        denominatorDays: denominator.days,
      });
      const dailyRate = fullMonth.grossPay / denominator.days;
      const amount = round2(dailyRate * eligible.days);
      if (amount <= 0) continue;

      creates.push({
        tenantId,
        employeeId,
        payrollRunId: run.id,
        month: run.month,
        year: run.year,
        type: 'COMP_OFF_PAYOUT',
        // "day" for exactly one, "days" otherwise - so a half day reads "0.5 days" and a
        // single full day "1 day". The duration is in the label because this is the only place
        // a payslip says how much comp-off was settled, and a bare amount cannot be checked
        // against the ledger. It is a payout, never a usage: the wording says "paid" so it is
        // not read as the LOP offset a *used* grant produces.
        label: `Unused Comp-Off paid (${eligible.days} day${eligible.days === 1 ? '' : 's'})`,
        amount,
        taxable: true,
        status: 'APPROVED',
        source: 'COMP_OFF',
        metadata: { grantIds: eligible.grantIds, days: eligible.days, dailyRate: round2(dailyRate) },
      });
    }

    const ops: Prisma.PrismaPromise<Prisma.BatchPayload>[] = [deleteStale];
    if (creates.length) ops.push(this.prisma.payrollVariableInput.createMany({ data: creates }));
    await this.prisma.$transaction(ops);
    return skippedByEmployee;
  }

  /**
   * The grant ids a generated `COMP_OFF_PAYOUT` input records in its own metadata. Defensive
   * about the shape because `metadata` is free-form `Json`: anything that is not an array of
   * strings claims nothing rather than throwing mid-run.
   */
  private compOffPayoutGrantIds(metadata: Prisma.JsonValue | null): string[] {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return [];
    const grantIds = (metadata as Prisma.JsonObject).grantIds;
    if (!Array.isArray(grantIds)) return [];
    return grantIds.filter((grantId): grantId is string => typeof grantId === 'string');
  }

  /**
   * The date a Comp-Off grant's usage window closes.
   *
   * `validateCompOffUsage` only ever checks `expiresAt` when a usage crosses into a *later*
   * period than `earnedDate` - within the same period, a grant stays usable through the
   * period's own end regardless of `expiresAt` (e.g. the default 90-day auto-expiry ending
   * before an `ANNUAL` period does). So the actual close of a grant's usage window is never
   * earlier than its period end: without carry-forward it's exactly the period end; with
   * carry-forward it's the later of the period end and `expiresAt` - the same ceiling
   * `validateCompOffUsage` applies once carry-forward lets usage cross that boundary - never
   * earlier, and never past an `expiresAt` it doesn't have.
   */
  /**
   * When a grant's usage window closes, and whether it closed because the grant reached an
   * enforced expiry date (`byExpiry`) rather than the end of its usage period. Only enforced
   * treatments can close by expiry; `NOT_ENFORCED` never does.
   */
  private compOffClosure(
    policy: {
      compOffUsagePeriod: CompOffUsagePeriod;
      compOffCarryForwardEnabled: boolean;
      compOffExpiryTreatment: CompOffExpiryTreatment;
    },
    grant: { earnedDate: Date; expiresAt: Date | null },
  ): { date: Date; byExpiry: boolean } {
    const periodEnd = this.compOffPeriodEnd(policy.compOffUsagePeriod, grant.earnedDate);

    // Enforced expiry: `expiresAt` is a real deadline, so the usage window closes there even
    // when that falls *before* the period end - which NOT_ENFORCED never allows. Settling the
    // grant in the month it actually stopped being usable is what keeps the payout from
    // drifting to a later month in which the employee could no longer have spent it, and
    // keeps it to exactly one run. Without an `expiresAt` there is no deadline to enforce and
    // the period end still governs.
    if (policy.compOffExpiryTreatment !== CompOffExpiryTreatment.NOT_ENFORCED) {
      if (!grant.expiresAt) return { date: periodEnd, byExpiry: false };
      if (policy.compOffCarryForwardEnabled) return { date: grant.expiresAt, byExpiry: true };
      // On the period end itself the grant is both out of period and expired; it did reach
      // its expiry date, so it counts as expired.
      return grant.expiresAt <= periodEnd
        ? { date: grant.expiresAt, byExpiry: true }
        : { date: periodEnd, byExpiry: false };
    }

    if (!policy.compOffCarryForwardEnabled) return { date: periodEnd, byExpiry: false };
    if (!grant.expiresAt || grant.expiresAt <= periodEnd) return { date: periodEnd, byExpiry: false };
    return { date: grant.expiresAt, byExpiry: false };
  }

  /** Last day of the calendar month (`MONTHLY`) or calendar year (`ANNUAL`) `earnedDate` falls in. */
  private compOffPeriodEnd(period: CompOffUsagePeriod, earnedDate: Date): Date {
    if (period === CompOffUsagePeriod.ANNUAL) {
      return new Date(Date.UTC(earnedDate.getUTCFullYear(), 11, 31));
    }
    return new Date(Date.UTC(earnedDate.getUTCFullYear(), earnedDate.getUTCMonth() + 1, 0));
  }

  private async activeTaxYear(tenantId: string, monthStart: Date, monthEnd: Date) {
    return this.prisma.taxYear.findFirst({
      where: {
        tenantId,
        country: 'IN',
        isActive: true,
        effectiveFrom: { lte: monthEnd },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: monthStart } }],
      },
      orderBy: [{ isDefault: 'desc' }, { effectiveFrom: 'desc' }],
    });
  }

  private async payrollTaxContext(
    tenantId: string,
    taxYearId: string,
    employeeIds: string[],
    year: number,
    month: number,
  ) {
    if (!employeeIds.length) {
      return {
        declarationsByEmployee: new Map<string, Array<{ section: string; approvedAmount: Prisma.Decimal | null; declaredAmount: Prisma.Decimal }>>(),
        previousIncomeByEmployee: new Map<string, Array<{ taxableAmount: Prisma.Decimal; tdsDeducted: Prisma.Decimal }>>(),
        previousTdsByEmployee: new Map<string, number>(),
        previousGrossByEmployee: new Map<string, number>(),
      };
    }

    const previousRunWhere = {
      tenantId,
      OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
    };

    const [declarations, previousIncome, previousTds, previousEntries] = await Promise.all([
      this.prisma.employeeTaxDeclaration.findMany({
        where: { tenantId, taxYearId, employeeId: { in: employeeIds }, status: { in: ['APPROVED', 'LOCKED'] } },
        select: { employeeId: true, section: true, approvedAmount: true, declaredAmount: true },
      }),
      this.prisma.employeePreviousEmployerIncome.findMany({
        where: { tenantId, taxYearId, employeeId: { in: employeeIds } },
        select: { employeeId: true, taxableAmount: true, tdsDeducted: true },
      }),
      this.prisma.employeeMonthlyTds.groupBy({
        by: ['employeeId'],
        where: {
          tenantId,
          taxYearId,
          employeeId: { in: employeeIds },
          OR: [{ year: { lt: year } }, { year, month: { lt: month } }],
        },
        _sum: { monthlyTds: true },
      }),
      this.prisma.payrollRunEmployee.findMany({
        where: { employeeId: { in: employeeIds }, payrollRun: previousRunWhere },
        select: { employeeId: true, grossPay: true },
      }),
    ]);

    return {
      declarationsByEmployee: this.groupByEmployee(declarations),
      previousIncomeByEmployee: this.groupByEmployee(previousIncome),
      previousTdsByEmployee: new Map(previousTds.map((row) => [row.employeeId, Number(row._sum.monthlyTds ?? 0)])),
      previousGrossByEmployee: this.sumByEmployee(previousEntries, 'grossPay'),
    };
  }

  private async ensureTaxProfile(
    tenantId: string,
    taxYearId: string,
    employee: {
      id: string;
      taxRegime: 'OLD' | 'NEW';
      dateOfBirth: Date | null;
      pan: string | null;
    },
  ) {
    const existing = await this.prisma.employeeTaxProfile.findUnique({ where: { employeeId: employee.id } });
    if (existing?.taxYearId === taxYearId) return existing;
    const data = {
      tenantId,
      employeeId: employee.id,
      taxYearId,
      regime: existing?.regime ?? employee.taxRegime,
      ageCategory: existing?.ageCategory ?? this.ageCategory(employee.dateOfBirth),
      panNumber: existing?.panNumber ?? employee.pan,
      dateOfBirth: existing?.dateOfBirth ?? employee.dateOfBirth,
    };
    return existing
      ? this.prisma.employeeTaxProfile.update({ where: { id: existing.id }, data })
      : this.prisma.employeeTaxProfile.create({ data });
  }

  private async calculatePayrollTds(input: {
    tenantId: string;
    employeeId: string;
    taxYearId: string;
    payrollRunId: string;
    month: number;
    year: number;
    annualTaxableSalary: number;
    currentGross: number;
    previousGross: number;
    regime: 'OLD' | 'NEW';
    ageCategory: AgeCategory;
    taxProfileId: string;
    declarations: Array<{ section: string; approvedAmount: Prisma.Decimal | null; declaredAmount: Prisma.Decimal }>;
    previousIncome: Array<{ taxableAmount: Prisma.Decimal; tdsDeducted: Prisma.Decimal }>;
    tdsDeductedTillDate: number;
    remainingPayrollMonths: number;
  }): Promise<{ result: TdsCalculationResult; taxProfileId: string; remainingPayrollMonths: number }> {
    const approvedDeductions = this.approvedDeclarationMap(input.declarations);
    const approvedExemptions = this.approvedDeclarationMap(input.declarations);
    approvedDeductions.STANDARD_DEDUCTION = Number.MAX_SAFE_INTEGER;
    approvedDeductions.PROFESSIONAL_TAX = 2500;
    const previousEmployerIncome = input.previousIncome.reduce((sum, item) => sum + Number(item.taxableAmount), 0);
    const previousEmployerTds = input.previousIncome.reduce((sum, item) => sum + Number(item.tdsDeducted), 0);
    const result = await this.tdsEngine.calculate({
      tenantId: input.tenantId,
      employeeId: input.employeeId,
      taxYearId: input.taxYearId,
      regime: input.regime,
      ageCategory: input.ageCategory,
      annualFixedSalary: input.annualTaxableSalary,
      grossPaidTillDate: input.previousGross + input.currentGross,
      projectedRemainingGross: Math.max(0, input.annualTaxableSalary - input.previousGross - input.currentGross),
      bonus: 0,
      variablePay: 0,
      arrears: 0,
      taxableReimbursements: 0,
      previousEmployerIncome,
      previousEmployerTds,
      tdsDeductedTillDate: input.tdsDeductedTillDate,
      approvedDeductions,
      approvedExemptions,
      currentMonth: input.month,
      currentYear: input.year,
      remainingPayrollMonths: input.remainingPayrollMonths,
    });
    return { result, taxProfileId: input.taxProfileId, remainingPayrollMonths: input.remainingPayrollMonths };
  }

  private async persistPayrollTds(input: {
    tenantId: string;
    employeeId: string;
    taxProfileId: string;
    taxYearId: string;
    payrollRunId: string;
    month: number;
    year: number;
    annualTaxableSalary: number;
    grossIncomeTillDate: number;
    remainingPayrollMonths: number;
    calculation: TdsCalculationResult;
    regime: 'OLD' | 'NEW';
    ageCategory: AgeCategory;
  }) {
    await this.prisma.employeeMonthlyTds.upsert({
      where: {
        tenantId_employeeId_taxYearId_month_year: {
          tenantId: input.tenantId,
          employeeId: input.employeeId,
          taxYearId: input.taxYearId,
          month: input.month,
          year: input.year,
        },
      },
      create: {
        tenantId: input.tenantId,
        employeeId: input.employeeId,
        taxProfileId: input.taxProfileId,
        taxYearId: input.taxYearId,
        payrollRunId: input.payrollRunId,
        month: input.month,
        year: input.year,
        grossIncomeTillDate: input.grossIncomeTillDate,
        projectedAnnualIncome: input.calculation.grossTaxableIncome,
        totalExemptions: input.calculation.exemptIncome,
        totalDeductions: input.calculation.deductibleAmount,
        netTaxableIncome: input.calculation.netTaxableIncome,
        taxBeforeRebate: input.calculation.taxBeforeRebate,
        rebate: input.calculation.rebate,
        surcharge: input.calculation.surcharge,
        cess: input.calculation.cess,
        totalTax: input.calculation.totalAnnualTax,
        tdsDeductedTillDate: input.calculation.tdsAlreadyDeducted,
        remainingTax: input.calculation.remainingTax,
        remainingMonths: input.remainingPayrollMonths,
        monthlyTds: input.calculation.monthlyTds,
        effectiveTaxRate: input.calculation.effectiveTaxRate,
      },
      update: {
        payrollRunId: input.payrollRunId,
        grossIncomeTillDate: input.grossIncomeTillDate,
        projectedAnnualIncome: input.calculation.grossTaxableIncome,
        totalExemptions: input.calculation.exemptIncome,
        totalDeductions: input.calculation.deductibleAmount,
        netTaxableIncome: input.calculation.netTaxableIncome,
        taxBeforeRebate: input.calculation.taxBeforeRebate,
        rebate: input.calculation.rebate,
        surcharge: input.calculation.surcharge,
        cess: input.calculation.cess,
        totalTax: input.calculation.totalAnnualTax,
        tdsDeductedTillDate: input.calculation.tdsAlreadyDeducted,
        remainingTax: input.calculation.remainingTax,
        remainingMonths: input.remainingPayrollMonths,
        monthlyTds: input.calculation.monthlyTds,
        effectiveTaxRate: input.calculation.effectiveTaxRate,
      },
    });

    await this.prisma.taxComputationSnapshot.deleteMany({
      where: { tenantId: input.tenantId, employeeId: input.employeeId, payrollRunId: input.payrollRunId },
    });
    await this.prisma.taxComputationSnapshot.create({
      data: {
        tenantId: input.tenantId,
        employeeId: input.employeeId,
        payrollRunId: input.payrollRunId,
        taxYearId: input.taxYearId,
        regime: input.regime,
        ageCategory: input.ageCategory,
        annualFixedSalary: input.annualTaxableSalary,
        grossTaxableIncome: input.calculation.grossTaxableIncome,
        exemptIncome: input.calculation.exemptIncome,
        deductibleAmount: input.calculation.deductibleAmount,
        netTaxableIncome: input.calculation.netTaxableIncome,
        taxBeforeRebate: input.calculation.taxBeforeRebate,
        rebate: input.calculation.rebate,
        surcharge: input.calculation.surcharge,
        cess: input.calculation.cess,
        totalAnnualTax: input.calculation.totalAnnualTax,
        tdsAlreadyDeducted: input.calculation.tdsAlreadyDeducted,
        remainingTax: input.calculation.remainingTax,
        monthlyTdsDeducted: input.calculation.monthlyTds,
        effectiveTaxRate: input.calculation.effectiveTaxRate,
        breakdownJson: input.calculation.breakdownSteps as unknown as Prisma.InputJsonValue,
        slabsUsed: input.calculation.slabsApplied as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private annualTaxableSalary(ctc: number): number {
    return Math.round(
      this.calculator
        .buildComponents(ctc)
        .filter((component) => component.type === 'EARNING')
        .reduce((sum, component) => sum + component.monthly, 0) * 12,
    );
  }

  private annualTaxableSalaryFromComponents(ctc: number, components: Prisma.JsonValue): number {
    const stored = this.payrollComponents(components);
    if (!stored.length) return this.annualTaxableSalary(ctc);
    return Math.round(
      stored
        .filter((component) => component.type === 'EARNING')
        .reduce((sum, component) => sum + (component.monthly ?? 0) * 12, 0),
    );
  }

  private normalizeStructureComponents(components?: UpsertSalaryStructureDto['components']) {
    const source = components?.length ? components : this.defaultSalaryComponents();
    const allowedTypes = new Set(['EARNING', 'DEDUCTION', 'EMPLOYER_CONTRIBUTION']);
    const allowedCalculationTypes = new Set(['FIXED', 'PERCENTAGE_OF_BASIC', 'PERCENTAGE_OF_GROSS']);
    const normalized = source.map((component, index) => ({
      name: component.name.trim(),
      code: component.code.trim().toUpperCase(),
      type: component.type.trim().toUpperCase(),
      calculationType: component.calculationType.trim().toUpperCase(),
      value: Number(component.value),
      isTaxable: component.isTaxable ?? true,
      isStatutory: component.isStatutory ?? false,
      statutoryType: component.statutoryType?.trim().toUpperCase() || undefined,
      sequence: component.sequence ?? index + 1,
    }));

    const codes = new Set<string>();
    for (const component of normalized) {
      if (!component.name || !component.code) throw new BadRequestException('Every salary component needs a name and code');
      if (codes.has(component.code)) throw new BadRequestException(`Duplicate salary component code: ${component.code}`);
      codes.add(component.code);
      if (!allowedTypes.has(component.type)) throw new BadRequestException(`Unsupported component type: ${component.type}`);
      if (!allowedCalculationTypes.has(component.calculationType)) {
        throw new BadRequestException(`Unsupported calculation type: ${component.calculationType}`);
      }
      if (!Number.isFinite(component.value) || component.value < 0) {
        throw new BadRequestException(`Component ${component.code} must have a non-negative value`);
      }
    }
    if (!normalized.some((component) => component.type === 'EARNING')) {
      throw new BadRequestException('At least one earning component is required');
    }
    const basic = normalized.find((component) => component.code === 'BASIC');
    if (!basic || basic.type !== 'EARNING') {
      throw new BadRequestException('A BASIC earning component is required');
    }
    return normalized;
  }

  private salaryPreview(
    ctc: number,
    components: Array<{ code: string; name: string; type: 'EARNING' | 'DEDUCTION' | 'EMPLOYER_CONTRIBUTION'; monthly: number; annual: number }>,
  ) {
    const monthlyGross = round2(components.filter((component) => component.type === 'EARNING').reduce((sum, component) => sum + component.monthly, 0));
    const monthlyDeductions = round2(components.filter((component) => component.type === 'DEDUCTION').reduce((sum, component) => sum + component.monthly, 0));
    const employerContributions = round2(components.filter((component) => component.type === 'EMPLOYER_CONTRIBUTION').reduce((sum, component) => sum + component.monthly, 0));
    return {
      ctc,
      monthlyCtc: round2(ctc / 12),
      monthlyGross,
      monthlyDeductions,
      monthlyNet: round2(monthlyGross - monthlyDeductions),
      employerContributions,
      components,
    };
  }

  private buildComponentsForStructure(
    ctc: number,
    components: Array<{
      name: string;
      code: string;
      type: string;
      calculationType: string;
      value: number;
      isTaxable: boolean;
      isStatutory: boolean;
      statutoryType: string | null;
      sequence: number;
    }>,
  ) {
    if (!components.length) return this.calculator.buildComponents(ctc);
    const monthlyCtc = ctc / 12;
    let gross = monthlyCtc;
    for (let i = 0; i < 3; i++) {
      const basic = this.configuredComponentAmount(components.find((c) => c.code === 'BASIC'), gross, gross);
      const employerContribution = components
        .filter((c) => c.type === 'EMPLOYER_CONTRIBUTION')
        .reduce((sum, component) => sum + this.configuredComponentAmount(component, gross, basic), 0);
      gross = monthlyCtc - employerContribution;
    }
    const basic = this.configuredComponentAmount(components.find((c) => c.code === 'BASIC'), gross, gross);
    const fixedZeroBalancers = components.filter((c) => c.type === 'EARNING' && c.calculationType === 'FIXED' && c.value === 0);
    const nonBalancingEarnings = components.filter((c) => c.type === 'EARNING' && !fixedZeroBalancers.includes(c));
    const nonBalancingTotal = nonBalancingEarnings.reduce(
      (sum, component) => sum + this.configuredComponentAmount(component, gross, basic),
      0,
    );
    const balancingAmount = fixedZeroBalancers.length ? Math.max(0, gross - nonBalancingTotal) / fixedZeroBalancers.length : 0;

    return components
      .filter((component) => component.code !== 'TDS')
      .map((component) => {
        const monthly = fixedZeroBalancers.includes(component)
          ? balancingAmount
          : this.configuredComponentAmount(component, gross, basic);
        return {
          code: component.code,
          name: component.name,
          type: component.type as 'EARNING' | 'DEDUCTION' | 'EMPLOYER_CONTRIBUTION',
          monthly: round2(monthly),
          annual: round2(monthly * 12),
          taxable: component.isTaxable,
          statutoryType: component.statutoryType,
        };
      })
      .filter((component) => component.monthly > 0 || component.type !== 'DEDUCTION');
  }

  private configuredComponentAmount(
    component: { calculationType: string; value: number; statutoryType?: string | null } | undefined,
    gross: number,
    basic: number,
  ): number {
    if (!component) return 0;
    if (component.statutoryType === 'PF') return Math.min(basic, 15000) * (component.value / 100);
    if (component.statutoryType === 'ESI' && gross > 21000) return 0;
    if (component.calculationType === 'PERCENTAGE_OF_BASIC') return basic * (component.value / 100);
    if (component.calculationType === 'PERCENTAGE_OF_GROSS') return gross * (component.value / 100);
    return component.value;
  }

  private calculateConfiguredMonth(input: {
    ctc: number;
    storedComponents: Prisma.JsonValue;
    payableDays: number;
    denominatorDays: number;
    monthlyEmiDeduction?: number;
  }) {
    const stored = this.payrollComponents(input.storedComponents);
    if (!stored.length) return this.calculator.calculateMonth(input);
    const proration = input.denominatorDays > 0 ? input.payableDays / input.denominatorDays : 1;
    const { earnings, employer, basic, grossPay } = this.configuredEarnings(stored, proration);
    const deductions = this.configuredDeductions(stored, grossPay, basic, proration, input.monthlyEmiDeduction);
    const totalDeductions = round2(deductions.reduce((sum, component) => sum + component.monthly, 0));
    return {
      grossPay,
      totalDeductions,
      netPay: round2(grossPay - totalDeductions),
      components: [...earnings, ...employer, ...deductions],
    };
  }

  private configuredEarnings(stored: Array<{ code?: string; monthly?: number; name?: string; type?: string }>, proration: number) {
    const earnings = stored
      .filter((component) => component.type === 'EARNING')
      .map((component) => ({
        code: component.code ?? '',
        name: component.name ?? component.code ?? '',
        type: 'EARNING' as const,
        monthly: round2((component.monthly ?? 0) * proration),
        annual: round2((component.monthly ?? 0) * 12),
      }));
    const grossPay = round2(earnings.reduce((sum, component) => sum + component.monthly, 0));
    const basic = earnings.find((component) => component.code === 'BASIC')?.monthly ?? 0;
    const employer = stored
      .filter((component) => component.type === 'EMPLOYER_CONTRIBUTION')
      .map((component) => ({
        code: component.code ?? '',
        name: component.name ?? component.code ?? '',
        type: 'EMPLOYER_CONTRIBUTION' as const,
        monthly: round2((component.monthly ?? 0) * proration),
        annual: round2((component.monthly ?? 0) * 12),
      }));
    return { earnings, employer, basic, grossPay };
  }

  private configuredDeductions(
    stored: Array<{ code?: string; monthly?: number; name?: string; type?: string }>,
    grossPay: number,
    basic: number,
    proration: number,
    monthlyEmiDeduction?: number,
  ) {
    const deductions = stored
      .filter((component) => component.type === 'DEDUCTION' && component.code !== 'TDS')
      .map((component) => {
        let monthly = component.monthly ?? 0;
        if (component.code === 'PF_EMP') monthly = Math.min(basic, 15000) * 0.12;
        else if (component.code === 'ESI_EMP') monthly = grossPay <= 21000 ? grossPay * 0.0075 : 0;
        else if (component.code === 'PT') monthly = grossPay >= 15000 ? 200 : grossPay >= 10000 ? 150 : 0;
        else if (component.code === 'LWF') monthly = grossPay > 0 ? monthly : 0;
        else monthly *= proration;
        return {
          code: component.code ?? '',
          name: component.name ?? component.code ?? '',
          type: 'DEDUCTION' as const,
          monthly: round2(monthly),
          annual: round2(monthly * 12),
        };
      })
      .filter((component) => component.monthly > 0);
    if ((monthlyEmiDeduction ?? 0) > 0) {
      deductions.push({
        code: 'LOAN_EMI',
        name: 'Loan EMI',
        type: 'DEDUCTION',
        monthly: round2(monthlyEmiDeduction ?? 0),
        annual: 0,
      });
    }
    return deductions;
  }

  /**
   * Splits a payroll month across every EmployeeSalary record overlapping it. A mid-month
   * revision (e.g. a raise effective the 11th) is prorated per effective-date segment instead
   * of applying the latest salary to the whole month: each segment's earnings/employer
   * components are computed from its own CTC/structure and its own share of payableDays, then
   * statutory deductions (PF/ESI/PT/LWF/EMI) are computed once against the combined gross using
   * the most recent segment's structure, so slab-based deductions aren't double-applied.
   */
  private calculateProratedMonth(input: {
    salaries: Array<{ ctc: number; components: Prisma.JsonValue; effectiveFrom: Date; effectiveTo: Date | null }>;
    payableDays: number;
    denominatorDays: number;
    monthStart: Date;
    monthEnd: Date;
    monthlyEmiDeduction?: number;
  }) {
    const { salaries, payableDays, denominatorDays, monthStart, monthEnd, monthlyEmiDeduction } = input;
    if (salaries.length <= 1) {
      const salary = salaries[0];
      return this.calculateConfiguredMonth({
        ctc: salary.ctc,
        storedComponents: salary.components,
        payableDays,
        denominatorDays,
        monthlyEmiDeduction,
      });
    }

    const segments = salaries
      .map((salary, index) => {
        const segmentStart = salary.effectiveFrom > monthStart ? salary.effectiveFrom : monthStart;
        const nextStart = salaries[index + 1]?.effectiveFrom;
        const cappedEnd = salary.effectiveTo && salary.effectiveTo < monthEnd ? salary.effectiveTo : monthEnd;
        const segmentEnd = nextStart && nextStart <= cappedEnd ? new Date(nextStart.getTime() - 86_400_000) : cappedEnd;
        return { salary, days: this.inclusiveDayCount(segmentStart, segmentEnd) };
      })
      .filter((segment) => segment.days > 0);
    // Calendar span of each revision segment, used only to split payableDays between them.
    // The denominator that turns those payable days into a proration stays the configured one.
    const totalSegmentDays = segments.reduce((sum, segment) => sum + segment.days, 0) || denominatorDays;

    let earnings: Array<{ code: string; name: string; type: 'EARNING'; monthly: number; annual: number }> = [];
    let employer: Array<{ code: string; name: string; type: 'EMPLOYER_CONTRIBUTION'; monthly: number; annual: number }> = [];
    for (const segment of segments) {
      const stored = this.payrollComponents(segment.salary.components);
      const segmentPayableDays = (payableDays * segment.days) / totalSegmentDays;
      const proration = denominatorDays > 0 ? segmentPayableDays / denominatorDays : 0;
      const segmentResult = stored.length
        ? this.configuredEarnings(stored, proration)
        : this.fallbackEarnings(segment.salary.ctc, proration);
      earnings = this.mergeComponentLines(earnings, segmentResult.earnings);
      employer = this.mergeComponentLines(employer, segmentResult.employer);
    }
    const grossPay = round2(earnings.reduce((sum, component) => sum + component.monthly, 0));
    const basic = earnings.find((component) => component.code === 'BASIC')?.monthly ?? 0;

    const latest = salaries[salaries.length - 1];
    const latestStored = this.payrollComponents(latest.components);
    const overallProration = denominatorDays > 0 ? payableDays / denominatorDays : 1;
    const deductions = this.configuredDeductions(
      latestStored.length ? latestStored : this.fallbackDeductionStubs(),
      grossPay,
      basic,
      overallProration,
      monthlyEmiDeduction,
    );
    const totalDeductions = round2(deductions.reduce((sum, component) => sum + component.monthly, 0));
    return {
      grossPay,
      totalDeductions,
      netPay: round2(grossPay - totalDeductions),
      components: [...earnings, ...employer, ...deductions],
    };
  }

  /** Earnings/employer split for a salary that has no configured component structure, using the same default grid as PayrollCalculatorService. */
  private fallbackEarnings(ctc: number, proration: number) {
    const components = this.calculator.buildComponents(ctc);
    const earnings = components
      .filter((component) => component.type === 'EARNING')
      .map((component) => ({
        code: component.code,
        name: component.name,
        type: 'EARNING' as const,
        monthly: round2(component.monthly * proration),
        annual: component.annual,
      }));
    const employer = components
      .filter((component) => component.type === 'EMPLOYER_CONTRIBUTION')
      .map((component) => ({
        code: component.code,
        name: component.name,
        type: 'EMPLOYER_CONTRIBUTION' as const,
        monthly: round2(component.monthly * proration),
        annual: component.annual,
      }));
    const grossPay = round2(earnings.reduce((sum, component) => sum + component.monthly, 0));
    const basic = earnings.find((component) => component.code === 'BASIC')?.monthly ?? 0;
    return { earnings, employer, basic, grossPay };
  }

  /** Deduction code stubs (PF/ESI/PT/LWF) to drive configuredDeductions when a salary has no configured components. */
  private fallbackDeductionStubs() {
    return [
      { code: 'PF_EMP', name: 'Provident Fund (Employee)', monthly: 0, type: 'DEDUCTION' },
      { code: 'ESI_EMP', name: 'ESI (Employee)', monthly: 0, type: 'DEDUCTION' },
      { code: 'PT', name: 'Professional Tax', monthly: 0, type: 'DEDUCTION' },
      { code: 'LWF', name: 'Labour Welfare Fund', monthly: 0, type: 'DEDUCTION' },
    ];
  }

  private mergeComponentLines<T extends { code: string; name: string; type: string; monthly: number; annual: number }>(
    existing: T[],
    incoming: T[],
  ): T[] {
    const merged = [...existing];
    for (const component of incoming) {
      const match = merged.find((item) => item.code === component.code);
      if (match) {
        match.monthly = round2(match.monthly + component.monthly);
        match.annual = round2(match.annual + component.annual);
      } else {
        merged.push({ ...component });
      }
    }
    return merged;
  }

  private defaultSalaryComponents() {
    return [
      { name: 'Basic', code: 'BASIC', type: 'EARNING', calculationType: 'PERCENTAGE_OF_GROSS', value: 40, isTaxable: true, sequence: 1 },
      { name: 'HRA', code: 'HRA', type: 'EARNING', calculationType: 'PERCENTAGE_OF_BASIC', value: 50, isTaxable: false, sequence: 2 },
      { name: 'Special Allowance', code: 'SA', type: 'EARNING', calculationType: 'FIXED', value: 0, isTaxable: true, sequence: 3 },
      { name: 'Provident Fund (Employee)', code: 'PF_EMP', type: 'DEDUCTION', calculationType: 'PERCENTAGE_OF_BASIC', value: 12, isTaxable: false, isStatutory: true, statutoryType: 'PF', sequence: 10 },
      { name: 'Provident Fund (Employer)', code: 'PF_EMP_R', type: 'EMPLOYER_CONTRIBUTION', calculationType: 'PERCENTAGE_OF_BASIC', value: 12, isTaxable: false, isStatutory: true, statutoryType: 'PF', sequence: 11 },
      { name: 'ESI (Employee)', code: 'ESI_EMP', type: 'DEDUCTION', calculationType: 'PERCENTAGE_OF_GROSS', value: 0.75, isTaxable: false, isStatutory: true, statutoryType: 'ESI', sequence: 12 },
      { name: 'Professional Tax', code: 'PT', type: 'DEDUCTION', calculationType: 'FIXED', value: 200, isTaxable: false, isStatutory: true, statutoryType: 'PT', sequence: 13 },
      { name: 'Labour Welfare Fund', code: 'LWF', type: 'DEDUCTION', calculationType: 'FIXED', value: 10, isTaxable: false, isStatutory: true, statutoryType: 'LWF', sequence: 14 },
      { name: 'Gratuity Accrual', code: 'GRATUITY', type: 'EMPLOYER_CONTRIBUTION', calculationType: 'PERCENTAGE_OF_BASIC', value: 4.81, isTaxable: false, isStatutory: true, statutoryType: 'GRATUITY', sequence: 15 },
      { name: 'TDS', code: 'TDS', type: 'DEDUCTION', calculationType: 'FIXED', value: 0, isTaxable: false, isStatutory: true, statutoryType: 'TDS', sequence: 16 },
    ];
  }

  private replaceTdsComponent(
    components: Array<{ code: string; name: string; type: 'EARNING' | 'DEDUCTION' | 'EMPLOYER_CONTRIBUTION'; monthly: number; annual: number }>,
    monthlyTds: number,
  ) {
    const next = components.filter((component) => component.code !== 'TDS');
    if (monthlyTds > 0) {
      next.push({
        code: 'TDS',
        name: 'TDS',
        type: 'DEDUCTION',
        monthly: Math.round(monthlyTds * 100) / 100,
        annual: Math.round(monthlyTds * 12 * 100) / 100,
      });
    }
    return next;
  }

  private totalDeductions(components: Array<{ type?: string; monthly?: number }>): number {
    return Math.round(
      components
        .filter((component) => component.type === 'DEDUCTION')
        .reduce((sum, component) => sum + (component.monthly ?? 0), 0) * 100,
    ) / 100;
  }

  private totalEarnings(components: Array<{ type?: string; monthly?: number }>): number {
    return Math.round(
      components
        .filter((component) => component.type === 'EARNING')
        .reduce((sum, component) => sum + (component.monthly ?? 0), 0) * 100,
    ) / 100;
  }

  private inputComponents(inputs: Array<{ type: string; label: string; amount: number; taxable?: boolean; source?: string }>) {
    return inputs
      .filter((input) => input.amount !== 0)
      .map((input) => {
        const type = input.type.trim().toUpperCase();
        const isEarning = EARNING_INPUTS.has(type);
        return {
          code: `INPUT_${type}`,
          name: input.label,
          type: isEarning ? 'EARNING' as const : 'DEDUCTION' as const,
          monthly: round2(Math.abs(input.amount)),
          annual: 0,
          taxable: input.taxable ?? true,
          source: input.source ?? 'MANUAL',
        };
      });
  }

  private payrollComponents(value: Prisma.JsonValue): Array<{ code?: string; monthly?: number; name?: string; type?: string }> {
    return Array.isArray(value)
      ? (value as Array<{ code?: string; monthly?: number; name?: string; type?: string }>)
      : [];
  }

  private componentAmount(
    components: Array<{ code?: string; monthly?: number }>,
    code: string,
  ): number {
    return components.find((component) => component.code === code)?.monthly ?? 0;
  }

  private asRecord(value: Prisma.JsonValue | null | undefined): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).map(([key, raw]) => [key, raw == null ? '' : String(raw)]),
    );
  }

  private loanDueForMonth(
    loan: { emiAmount: number; outstanding: number; emiStartMonth: number; emiStartYear: number },
    month: number,
    year: number,
  ): number {
    const currentIndex = year * 12 + month;
    const startIndex = loan.emiStartYear * 12 + loan.emiStartMonth;
    if (currentIndex < startIndex || loan.outstanding <= 0) return 0;
    return round2(Math.min(loan.emiAmount, loan.outstanding));
  }

  private loanSchedule(loan: {
    id: string;
    tenantId: string;
    employeeId: string;
    amount: number;
    emiAmount: number;
    emiStartMonth: number;
    emiStartYear: number;
    totalInstallments: number;
  }) {
    const rows: Prisma.LoanInstallmentCreateManyInput[] = [];
    let balance = loan.amount;
    for (let i = 0; i < loan.totalInstallments && balance > 0; i++) {
      const monthIndex = (loan.emiStartYear * 12 + loan.emiStartMonth - 1) + i;
      const year = Math.floor(monthIndex / 12);
      const month = (monthIndex % 12) + 1;
      const amount = round2(Math.min(loan.emiAmount, balance));
      const closingBalance = round2(Math.max(0, balance - amount));
      rows.push({
        tenantId: loan.tenantId,
        loanId: loan.id,
        employeeId: loan.employeeId,
        month,
        year,
        amount,
        principalAmount: amount,
        openingBalance: round2(balance),
        closingBalance,
        status: 'SCHEDULED',
      });
      balance = closingBalance;
    }
    return rows;
  }

  /**
   * Records this month's loan installments for a run being locked. Runs inside `lockRun`'s
   * transaction, so the installments commit only if the lock does.
   */
  private async recordLoanInstallmentsForRun(
    tx: Prisma.TransactionClient,
    run: { id: string; tenantId: string; month: number; year: number },
  ) {
    const entries = await tx.payrollRunEmployee.findMany({
      where: { payrollRunId: run.id },
      select: { employeeId: true, components: true },
    });
    for (const entry of entries) {
      if (this.componentAmount(this.payrollComponents(entry.components), 'LOAN_EMI') <= 0) continue;
      const loans = await tx.loan.findMany({
        where: { tenantId: run.tenantId, employeeId: entry.employeeId, status: 'ACTIVE' },
      });
      for (const loan of loans) {
        const amount = this.loanDueForMonth(loan, run.month, run.year);
        if (amount <= 0) continue;
        const openingBalance = loan.outstanding;
        const closingBalance = round2(Math.max(0, openingBalance - amount));
        const deduction = {
          payrollRunId: run.id,
          amount,
          principalAmount: amount,
          openingBalance,
          closingBalance,
          status: 'DEDUCTED',
          deductedAt: new Date(),
        };

        // The month's installment row is the claim on that month: `(loanId, month, year)` is
        // unique, so exactly one caller can move it out of SCHEDULED, and only that caller
        // advances the balance. A row already DEDUCTED keeps its own balances, run id and
        // timestamp - the record of the deduction that actually happened - and a WAIVED row is
        // left waived rather than being turned into a deduction. Claim and advance share the
        // lock's transaction, so a failure to advance rolls the claim back.
        const claimed = await tx.loanInstallment.updateMany({
          where: { loanId: loan.id, month: run.month, year: run.year, status: 'SCHEDULED' },
          data: deduction,
        });
        // No SCHEDULED row: either this month was never scheduled (a loan predating the
        // generated schedule, or a month past `totalInstallments` that is still due) and the
        // row is created here, or the row exists in a terminal state and the unique key makes
        // this insert a no-op - which is the already-deducted/waived case.
        const owns =
          claimed.count > 0 ||
          (
            await tx.loanInstallment.createMany({
              data: [
                {
                  tenantId: run.tenantId,
                  loanId: loan.id,
                  employeeId: loan.employeeId,
                  month: run.month,
                  year: run.year,
                  ...deduction,
                },
              ],
              skipDuplicates: true,
            })
          ).count > 0;
        if (!owns) continue;

        await tx.loan.update({
          where: { id: loan.id },
          data: {
            outstanding: closingBalance,
            paidInstallments: { increment: closingBalance < openingBalance ? 1 : 0 },
            ...(closingBalance <= 0 && { status: 'CLOSED' }),
          },
        });
      }
    }
  }

  private groupByEmployee<T extends { employeeId: string }>(rows: T[]): Map<string, T[]> {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
      grouped.set(row.employeeId, [...(grouped.get(row.employeeId) ?? []), row]);
    }
    return grouped;
  }

  private sumByEmployee<T extends { employeeId: string }>(rows: T[], key: keyof T): Map<string, number> {
    const sums = new Map<string, number>();
    for (const row of rows) {
      sums.set(row.employeeId, (sums.get(row.employeeId) ?? 0) + Number(row[key] ?? 0));
    }
    return sums;
  }

  private approvedDeclarationMap(
    declarations: Array<{ section: string; approvedAmount: Prisma.Decimal | null; declaredAmount: Prisma.Decimal }>,
  ): Record<string, number> {
    return declarations.reduce<Record<string, number>>((acc, declaration) => {
      acc[declaration.section] = Number(declaration.approvedAmount ?? declaration.declaredAmount);
      return acc;
    }, {});
  }

  private ageCategory(dateOfBirth: Date | null): AgeCategory {
    if (!dateOfBirth) return 'BELOW_60';
    const age = Math.floor((Date.now() - dateOfBirth.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
    if (age >= 80) return 'SUPER_SENIOR_80_PLUS';
    if (age >= 60) return 'SENIOR_60_80';
    return 'BELOW_60';
  }

  private remainingMonthsInTaxYear(year: number, month: number, effectiveTo: Date | null): number {
    const end = effectiveTo ?? new Date(Date.UTC(month >= 4 ? year + 1 : year, 2, 31));
    return Math.max(1, (end.getUTCFullYear() - year) * 12 + (end.getUTCMonth() + 1 - month) + 1);
  }

  private period(year: number, month: number): string {
    return `${year}-${String(month).padStart(2, '0')}`;
  }

  private tdsQuarter(month: number): number {
    if (month >= 4 && month <= 6) return 1;
    if (month >= 7 && month <= 9) return 2;
    if (month >= 10 && month <= 12) return 3;
    return 4;
  }

  private jsonStringArray(value: Prisma.JsonValue | null | undefined): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  }

  private async audit(
    tenantId: string,
    actorId: string | undefined,
    action: string,
    objectType: string,
    objectId?: string,
    oldValue?: unknown,
    newValue?: unknown,
    reason?: string,
  ) {
    if (!('auditLog' in this.prisma) || !this.prisma.auditLog?.create) return;
    await this.prisma.auditLog.create({
      data: {
        tenantId,
        actorId,
        action,
        objectType,
        objectId,
        oldValue: oldValue == null ? undefined : oldValue as Prisma.InputJsonValue,
        newValue: newValue == null ? undefined : newValue as Prisma.InputJsonValue,
        reason,
      },
    }).catch(() => undefined);
  }

  private explainPayrollEntry(entry: {
    grossPay: number;
    totalDeductions: number;
    netPay: number;
    lopDays: number;
    payableDays: number;
    components: Prisma.JsonValue;
  }): string[] {
    const components = Array.isArray(entry.components)
      ? (entry.components as Array<{ code?: string; name?: string; type?: string; monthly?: number }>)
      : [];
    const earnings = components.filter((c) => c.type === 'EARNING');
    const deductions = components.filter((c) => c.type === 'DEDUCTION');
    const lines = [
      `Payable days: ${entry.payableDays}${entry.lopDays ? ` after ${entry.lopDays} LOP day(s)` : ''}.`,
      `Gross pay is ${Math.round(entry.grossPay)} from ${earnings.map((c) => c.name ?? c.code).join(', ') || 'earnings'}.`,
    ];
    if (deductions.length) {
      lines.push(
        `Deductions total ${Math.round(entry.totalDeductions)} from ${deductions
          .map((c) => `${c.name ?? c.code}: ${Math.round(c.monthly ?? 0)}`)
          .join(', ')}.`,
      );
    } else {
      lines.push('No statutory or loan deductions were applied.');
    }
    lines.push(`Net pay is ${Math.round(entry.netPay)}.`);
    return lines;
  }

  // ── Expenses ──────────────────────────────────────────────────────────────

  /**
   * True when the caller may see claims other than their own.
   *
   * Machine tokens are treated as tenant-wide: an API key belongs to the workspace and
   * never carries an employee link, so narrowing one to "own claims" would return an
   * empty list to every existing integration rather than protecting anybody.
   */
  private canReadAllExpenses(user: AuthUser): boolean {
    if (user.isSuperAdmin) return true;
    if (user.authType === 'apiKey') return true;
    if ((user.roles ?? []).some((role) => EXPENSE_ALL_CLAIMS_ROLES.includes(role))) return true;
    return (user.scopes ?? []).some((scope) => EXPENSE_ALL_CLAIMS_SCOPES.includes(scope));
  }

  /**
   * Tenant filter for the expense read paths, narrowed to the caller's own claims unless
   * they hold an administrative or approver grant. A caller with neither is pinned to
   * their own `employeeId`; one with no employee link at all matches nothing.
   */
  private expenseVisibilityWhere(user: AuthUser): Prisma.ExpenseClaimWhereInput {
    if (this.canReadAllExpenses(user)) return { tenantId: user.tenantId };
    return { tenantId: user.tenantId, employeeId: user.employeeId ?? '__none__' };
  }

  async listExpenses(user: AuthUser, q: ListExpensesDto) {
    const page = q.page ?? 1;
    const pageSize = q.pageSize ?? 20;
    const where: Prisma.ExpenseClaimWhereInput = {
      ...this.expenseVisibilityWhere(user),
      ...(q.status && { status: q.status }),
    };
    const [data, total] = await Promise.all([
      this.prisma.expenseClaim.findMany({
        where,
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.expenseClaim.count({ where }),
    ]);
    return { data, meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } };
  }

  async exportExpensesCsv(user: AuthUser, q: ListExpensesDto): Promise<{ csv: string; period: string }> {
    // `@Roles` on the export route is not a restriction - `RolesGuard` combines roles and
    // scopes with OR - so the same visibility filter as the list is what keeps the CSV
    // from handing every claim in the tenant to a `payroll:read` holder.
    const where: Prisma.ExpenseClaimWhereInput = {
      ...this.expenseVisibilityWhere(user),
      ...(q.status && { status: q.status }),
    };
    const rows = await this.prisma.expenseClaim.findMany({
      where,
      include: {
        employee: { select: { employeeCode: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    const csv = toCsv(rows.map((row) => ({
      employeeCode: row.employee.employeeCode,
      employeeName: `${row.employee.firstName} ${row.employee.lastName}`,
      category: row.category,
      amount: row.amount,
      currency: row.currency,
      reimbursementMethod: row.reimbursementMethod,
      status: row.status,
      receiptKey: row.receiptKey ?? '',
      clarificationNote: row.clarificationNote ?? '',
      reimbursedInPayrollRunId: row.reimbursedInPayrollRunId ?? '',
      createdAt: row.createdAt.toISOString(),
    })));
    return { csv, period: new Date().toISOString().slice(0, 10) };
  }

  /**
   * One claim with its receipt and clarification thread. Visibility is the same predicate
   * as the list, so a claimant reads their own and an approver reads any in the tenant;
   * anything else is a 404 rather than a 403, so ids cannot be probed.
   */
  async getExpense(user: AuthUser, id: string) {
    const claim = await this.prisma.expenseClaim.findFirst({
      where: { id, ...this.expenseVisibilityWhere(user) },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
      },
    });
    if (!claim) throw new NotFoundException('Expense claim not found');
    return claim;
  }

  /** The caller's own claims. `employeeId` comes from the token, never from the request. */
  async myExpenses(user: AuthUser) {
    if (!user.employeeId) throw new ForbiddenException('No employee profile linked');
    return this.prisma.expenseClaim.findMany({
      where: { tenantId: user.tenantId, employeeId: user.employeeId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /**
   * Resolves the claimant from the token and refuses a link that is stale, cross-tenant or
   * no longer employed. The route is reachable by any employee, so the id carried in the
   * token is not on its own proof that the person may file a claim in this workspace.
   */
  private async requireActiveEmployee(user: AuthUser) {
    if (!user.employeeId) throw new ForbiddenException('No employee profile linked');
    const employee = await this.prisma.employee.findFirst({
      where: {
        id: user.employeeId,
        tenantId: user.tenantId,
        status: { in: [...EXPENSE_SELF_SERVICE_STATUSES] },
      },
      select: { id: true },
    });
    if (!employee) throw new ForbiddenException('No active employee profile linked to this user');
    return employee;
  }

  private assertWithinPolicy(category: string, amount: number) {
    const limit = EXPENSE_POLICY_LIMITS[category];
    if (limit != null && amount > limit) {
      throw new BadRequestException(
        `${category.replace(/_/g, ' ')} claims are capped at ${limit}. Split the claim or request a finance exception.`,
      );
    }
  }

  async createExpense(user: AuthUser, dto: CreateExpenseDto) {
    const { id: employeeId } = await this.requireActiveEmployee(user);
    const category = dto.category.trim().toUpperCase().replace(/\s+/g, '_');
    this.assertWithinPolicy(category, dto.amount);
    const created = await this.prisma.expenseClaim.create({
      data: {
        ...dto,
        category,
        tenantId: user.tenantId,
        employeeId,
        status: 'SUBMITTED',
        reimbursementMethod: dto.reimbursementMethod ?? 'PAYROLL',
        ocrData: dto.receiptKey ? { status: 'READY_FOR_EXTRACTION', receiptKey: dto.receiptKey } : undefined,
      },
    });
    await this.audit(user.tenantId, user.userId, 'EXPENSE_SUBMITTED', 'ExpenseClaim', created.id, undefined, created);
    return created;
  }

  /**
   * The claimant answers an approver's clarification request, optionally correcting the
   * claim, and puts it back in front of the approver: `CLARIFICATION_REQUESTED` →
   * `SUBMITTED`. `employeeId` is part of the lookup, so another employee's claim reads as
   * not found, and any other status is refused - an approved, rejected or paid claim can
   * never be edited through this route.
   */
  async respondToClarification(user: AuthUser, id: string, dto: RespondExpenseClarificationDto) {
    const { id: employeeId } = await this.requireActiveEmployee(user);
    const claim = await this.prisma.expenseClaim.findFirst({
      where: { id, tenantId: user.tenantId, employeeId },
    });
    if (!claim) throw new NotFoundException('Expense claim not found');
    if (claim.status !== 'CLARIFICATION_REQUESTED') {
      throw new BadRequestException(
        `Only a claim awaiting clarification can be resubmitted - this one is ${claim.status.toLowerCase().replace(/_/g, ' ')}`,
      );
    }
    if (dto.amount != null) this.assertWithinPolicy(claim.category, dto.amount);

    // The status is part of the `where`, not just of the check above: an approver deciding
    // between the read and the write would otherwise have their decision reverted - and the
    // amount rewritten - by a reply that was already in flight. Postgres row locks make the
    // predicate atomic, so `count` is the answer to "did we still own this transition?".
    const { count } = await this.prisma.expenseClaim.updateMany({
      where: { id, tenantId: user.tenantId, employeeId, status: 'CLARIFICATION_REQUESTED' },
      data: {
        status: 'SUBMITTED',
        clarificationResponse: dto.response,
        ...(dto.amount != null && { amount: dto.amount }),
        ...(dto.description != null && { description: dto.description }),
        ...(dto.receiptKey && {
          receiptKey: dto.receiptKey,
          ocrData: { status: 'READY_FOR_EXTRACTION', receiptKey: dto.receiptKey },
        }),
        // The claim is pending again, so the previous decision is no longer the state of
        // the record - the audit log keeps who asked for the clarification.
        decidedById: null,
        decidedAt: null,
      },
    });
    if (count === 0) {
      throw new ConflictException(
        'This claim was decided while you were answering. Reload it to see where it stands.',
      );
    }
    const updated = await this.prisma.expenseClaim.findFirstOrThrow({ where: { id } });
    await this.audit(
      user.tenantId,
      user.userId,
      'EXPENSE_CLARIFICATION_ANSWERED',
      'ExpenseClaim',
      id,
      claim,
      updated,
      dto.response,
    );
    return updated;
  }

  async decideExpense(
    user: AuthUser,
    id: string,
    status: 'APPROVED' | 'REJECTED' | 'PAID' | 'CLARIFICATION_REQUESTED',
    dto?: ExpenseDecisionDto,
  ) {
    const claim = await this.prisma.expenseClaim.findFirst({
      where: { id, tenantId: user.tenantId },
      include: { employee: { select: { managerId: true } } },
    });
    if (!claim) throw new NotFoundException('Expense claim not found');
    const allowed = EXPENSE_DECISION_TRANSITIONS[claim.status] ?? [];
    if (!allowed.includes(status)) {
      throw new BadRequestException(
        `An expense claim that is ${claim.status.toLowerCase().replace(/_/g, ' ')} cannot be ${status.toLowerCase().replace(/_/g, ' ')}`,
      );
    }
    if (status === 'PAID' && claim.reimbursementMethod === 'PAYROLL' && !claim.reimbursedInPayrollRunId) {
      throw new BadRequestException('Payroll reimbursement claims are marked paid when the linked payroll run is published');
    }
    assertCanDecideApproval(user, claim.employeeId, claim.employee.managerId);
    const actorId = user.userId;
    const updated = await this.prisma.expenseClaim.update({
      where: { id },
      data: {
        status,
        clarificationNote: dto?.note,
        // A fresh question invalidates the answer to the previous one.
        ...(status === 'CLARIFICATION_REQUESTED' && { clarificationResponse: null }),
        decidedById: actorId,
        decidedAt: new Date(),
      },
    });
    await this.audit(user.tenantId, actorId, `EXPENSE_${status}`, 'ExpenseClaim', id, claim, updated, dto?.note);
    return updated;
  }

  // ── Loans ─────────────────────────────────────────────────────────────────
  async listLoans(tenantId: string) {
    return this.prisma.loan.findMany({
      where: { tenantId },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async createLoan(tenantId: string, dto: CreateLoanDto) {
    const employee = await this.prisma.employee.findFirst({
      where: { id: dto.employeeId, tenantId },
    });
    if (!employee) throw new NotFoundException('Employee not found');
    const now = new Date();
    const created = await this.prisma.loan.create({
      data: {
        tenantId,
        employeeId: dto.employeeId,
        type: dto.type,
        amount: dto.amount,
        outstanding: dto.amount,
        emiAmount: dto.emiAmount,
        emiStartMonth: now.getMonth() + 1,
        emiStartYear: now.getFullYear(),
        totalInstallments: dto.totalInstallments,
      },
    });
    const schedule = this.loanSchedule(created);
    if (schedule.length) {
      await this.prisma.loanInstallment.createMany({
        data: schedule,
        skipDuplicates: true,
      });
    }
    await this.audit(tenantId, undefined, 'LOAN_CREATED', 'Loan', created.id, undefined, created);
    return created;
  }

  async closeLoan(tenantId: string, id: string, actorId?: string) {
    const loan = await this.prisma.loan.findFirst({ where: { id, tenantId } });
    if (!loan) throw new NotFoundException('Loan not found');
    const updated = await this.prisma.loan.update({
      where: { id },
      data: { status: 'CLOSED', outstanding: 0 },
    });
    await this.audit(tenantId, actorId, 'LOAN_CLOSED', 'Loan', id, loan, updated);
    return updated;
  }

  async waiveLoan(tenantId: string, id: string, actorId: string, dto: WaiveLoanDto) {
    const loan = await this.prisma.loan.findFirst({ where: { id, tenantId } });
    if (!loan) throw new NotFoundException('Loan not found');
    const updated = await this.prisma.loan.update({
      where: { id },
      data: { status: 'WAIVED', outstanding: 0 },
    });
    await this.prisma.loanInstallment.create({
      data: {
        tenantId,
        loanId: loan.id,
        employeeId: loan.employeeId,
        month: new Date().getMonth() + 1,
        year: new Date().getFullYear(),
        amount: loan.outstanding,
        principalAmount: loan.outstanding,
        openingBalance: loan.outstanding,
        closingBalance: 0,
        status: 'WAIVED',
      },
    }).catch(() => undefined);
    await this.audit(tenantId, actorId, 'LOAN_WAIVED', 'Loan', id, loan, updated, dto.reason);
    return updated;
  }

  async listLoanInstallments(tenantId: string, loanId: string) {
    const loan = await this.prisma.loan.findFirst({ where: { id: loanId, tenantId } });
    if (!loan) throw new NotFoundException('Loan not found');
    return this.prisma.loanInstallment.findMany({
      where: { loanId },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
    });
  }
}
