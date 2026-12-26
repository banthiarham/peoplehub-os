import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { CompOffExpiryTreatment, CompOffUnusedTreatment, CompOffUsagePeriod, SalaryBasis } from '@prisma/client';
import { PrismaService } from '../../common/database/prisma.service';
import {
  MAX_COMP_OFF_EXPIRY_DAYS,
  MIN_COMP_OFF_EXPIRY_DAYS,
  UpsertPayrollPolicyDto,
} from './dto/payroll-policy.dto';
import {
  buildPolicySnapshot,
  hashPolicySnapshot,
  pickPolicyInputs,
  snapshotLocationKeys,
  PayrollPolicyInputs,
  PayrollPolicySnapshot,
} from './payroll-policy-snapshot';

/** Upper bound for `fixedDays`: a payable-day count is a day count within one month. */
export const MAX_FIXED_DAYS = 31;

/** The validity window grant creation has always stamped, kept for a policy that sets none. */
export const DEFAULT_COMP_OFF_EXPIRY_DAYS = 90;

/**
 * In-code fallback applied when a tenant has configured no payroll policy at all.
 * Kept in sync with the Prisma model's `@default` values so an unconfigured tenant
 * resolves to exactly what a freshly created default row would hold.
 */
const FALLBACK_POLICY = {
  salaryBasis: SalaryBasis.CALENDAR_DAYS,
  fixedDays: null as number | null,
  overtimePaymentEnabled: false,
  compOffEnabled: false,
  compOffUnusedTreatment: CompOffUnusedTreatment.UNPAID,
  compOffUsagePeriod: CompOffUsagePeriod.MONTHLY,
  compOffCarryForwardEnabled: false,
  compOffExpiryDays: null as number | null,
  compOffExpiryTreatment: CompOffExpiryTreatment.NOT_ENFORCED,
  isDefault: true,
};

/** The settable configuration of a policy, with its scope (`locationId`) resolved separately. */
type PolicySettings = {
  salaryBasis?: SalaryBasis;
  fixedDays?: number | null;
  overtimePaymentEnabled?: boolean;
  compOffEnabled?: boolean;
  compOffUnusedTreatment?: CompOffUnusedTreatment;
  compOffUsagePeriod?: CompOffUsagePeriod;
  compOffCarryForwardEnabled?: boolean;
  compOffExpiryDays?: number | null;
  compOffExpiryTreatment?: CompOffExpiryTreatment;
};

@Injectable()
export class PayrollPolicyService {
  constructor(private readonly prisma: PrismaService) {}

  /** Tenant-wide default first, then location policies - mirrors `listRules` ordering. */
  async list(tenantId: string) {
    return this.prisma.payrollPolicy.findMany({
      where: { tenantId },
      orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
    });
  }

  async get(tenantId: string, id: string) {
    const policy = await this.prisma.payrollPolicy.findFirst({ where: { id, tenantId } });
    if (!policy) throw new NotFoundException('Payroll policy not found');
    return policy;
  }

  async create(tenantId: string, dto: UpsertPayrollPolicyDto) {
    const locationId = dto.locationId ?? null;

    if (locationId) {
      const location = await this.prisma.location.findFirst({ where: { id: locationId, tenantId } });
      if (!location) throw new NotFoundException('Location not found');
    }

    const existing = await this.prisma.payrollPolicy.findFirst({ where: { tenantId, locationId } });
    if (existing) {
      throw new BadRequestException(
        locationId
          ? 'A payroll policy already exists for this location'
          : 'A tenant-wide default payroll policy already exists',
      );
    }

    return this.prisma.payrollPolicy.create({
      data: { tenantId, locationId, ...this.buildData(dto, locationId) },
    });
  }

  async update(tenantId: string, id: string, dto: UpsertPayrollPolicyDto) {
    const policy = await this.prisma.payrollPolicy.findFirst({ where: { id, tenantId } });
    if (!policy) throw new NotFoundException('Payroll policy not found');

    // A policy's scope is its identity under the tenant/location unique constraint. Moving
    // one is a delete plus a create, not an edit, so reject it rather than silently ignore it.
    if (dto.locationId !== undefined && dto.locationId !== policy.locationId) {
      throw new BadRequestException('A payroll policy cannot be moved to a different location');
    }

    const salaryBasis = dto.salaryBasis ?? policy.salaryBasis;
    const merged: PolicySettings = {
      salaryBasis,
      // Carry the stored day count over only while the basis is unchanged: switching away
      // from FIXED_DAYS must clear it, not fail validation against the stale value.
      fixedDays: dto.fixedDays ?? (salaryBasis === policy.salaryBasis ? policy.fixedDays : null),
      overtimePaymentEnabled: dto.overtimePaymentEnabled ?? policy.overtimePaymentEnabled,
      compOffEnabled: dto.compOffEnabled ?? policy.compOffEnabled,
      compOffUnusedTreatment: dto.compOffUnusedTreatment ?? policy.compOffUnusedTreatment,
      compOffUsagePeriod: dto.compOffUsagePeriod ?? policy.compOffUsagePeriod,
      compOffCarryForwardEnabled: dto.compOffCarryForwardEnabled ?? policy.compOffCarryForwardEnabled,
      // An explicit null resets the window to the 90-day default; only an omitted field keeps
      // the stored value. `??` would treat both the same and make the reset impossible.
      compOffExpiryDays: dto.compOffExpiryDays !== undefined ? dto.compOffExpiryDays : policy.compOffExpiryDays,
      compOffExpiryTreatment: dto.compOffExpiryTreatment ?? policy.compOffExpiryTreatment,
    };

    return this.prisma.payrollPolicy.update({
      where: { id },
      data: this.buildData(merged, policy.locationId),
    });
  }

  async delete(tenantId: string, id: string) {
    const policy = await this.prisma.payrollPolicy.findFirst({ where: { id, tenantId } });
    if (!policy) throw new NotFoundException('Payroll policy not found');
    await this.prisma.payrollPolicy.delete({ where: { id } });
    return { success: true };
  }

  /**
   * Resolves the effective payroll policy for a tenant, optionally scoped to a location.
   *
   * Precedence, most specific first:
   *   1. the policy configured for `locationId`
   *   2. the tenant-wide default policy (the row with `locationId: null`)
   *   3. the in-code fallback, for a tenant that has configured nothing
   *
   * `inherited` says the returned configuration was not set for the requested scope.
   * Every lookup is tenant-scoped, so a policy never resolves across tenants.
   */
  async resolve(tenantId: string, locationId?: string | null) {
    if (locationId) {
      const scoped = await this.prisma.payrollPolicy.findFirst({ where: { tenantId, locationId } });
      if (scoped) return { ...scoped, inherited: false };
    }

    const tenantDefault = await this.prisma.payrollPolicy.findFirst({
      where: { tenantId, locationId: null },
    });
    if (tenantDefault) return { ...tenantDefault, inherited: Boolean(locationId) };

    return {
      id: `default:${tenantId}`,
      tenantId,
      locationId: locationId ?? null,
      ...FALLBACK_POLICY,
      createdAt: null,
      updatedAt: null,
      inherited: true,
    };
  }

  /**
   * Resolves the effective policy inputs for each distinct location in `locationIds` (null =
   * no location) into a snapshot, using the same `resolve` precedence payroll itself uses.
   */
  async snapshotForLocations(
    tenantId: string,
    locationIds: Array<string | null>,
  ): Promise<PayrollPolicySnapshot> {
    const keys = Array.from(new Set(locationIds.map((locationId) => locationId ?? '')));
    const locations: Record<string, PayrollPolicyInputs> = {};
    for (const key of keys) {
      locations[key] = pickPolicyInputs(await this.resolve(tenantId, key || null));
    }
    return buildPolicySnapshot(locations);
  }

  /**
   * Whether the policies now resolve differently from the snapshot a run was processed with.
   * Compared over the same locations the run used. A run with no recorded snapshot (processed
   * before snapshots existed) cannot be shown to be stale, so it is reported as current.
   */
  async isSnapshotStale(
    tenantId: string,
    stored: { policySnapshot: unknown; policyHash: string | null },
  ): Promise<boolean> {
    const keys = snapshotLocationKeys(stored.policySnapshot);
    if (!stored.policyHash || !keys) return false;
    const current = await this.snapshotForLocations(
      tenantId,
      keys.map((key) => key || null),
    );
    return hashPolicySnapshot(current) !== stored.policyHash;
  }

  /**
   * Validates a policy's settings and returns the persistable row data.
   *
   * `isDefault` is derived from the scope rather than taken from the client: the tenant-wide
   * row (`locationId: null`) is the default that `resolve` falls back to, and a location row
   * never is, so the stored flag cannot contradict resolution.
   */
  private buildData(settings: PolicySettings, locationId: string | null) {
    const salaryBasis = settings.salaryBasis ?? SalaryBasis.CALENDAR_DAYS;
    const fixedDays = settings.fixedDays;

    if (salaryBasis === SalaryBasis.FIXED_DAYS) {
      if (!Number.isInteger(fixedDays) || (fixedDays as number) < 1 || (fixedDays as number) > MAX_FIXED_DAYS) {
        throw new BadRequestException(
          `fixedDays is required when salaryBasis is FIXED_DAYS and must be an integer between 1 and ${MAX_FIXED_DAYS}`,
        );
      }
    } else if (fixedDays !== undefined && fixedDays !== null) {
      throw new BadRequestException('fixedDays may only be set when salaryBasis is FIXED_DAYS');
    }

    // Re-checked here and not only at the DTO, because `update` merges a stored value in and
    // the service is the one path every caller shares.
    const expiryDays = settings.compOffExpiryDays;
    if (expiryDays !== undefined && expiryDays !== null) {
      if (
        !Number.isInteger(expiryDays) ||
        expiryDays < MIN_COMP_OFF_EXPIRY_DAYS ||
        expiryDays > MAX_COMP_OFF_EXPIRY_DAYS
      ) {
        throw new BadRequestException(
          `compOffExpiryDays must be an integer between ${MIN_COMP_OFF_EXPIRY_DAYS} and ${MAX_COMP_OFF_EXPIRY_DAYS}`,
        );
      }
    }

    // PAY_OUT settles an expired grant through the same unused-comp-off payout as the end of a
    // usage period, which pays only under compOffUnusedTreatment PAY. With UNPAID it would pay
    // nothing while promising a payout, so the combination is refused rather than silently
    // behaving like FORFEIT. Only while comp-off is enabled: a disabled policy pays nothing
    // either way, and its comp-off fields cannot be edited in the form to clear a conflict.
    if (
      settings.compOffEnabled &&
      settings.compOffExpiryTreatment === CompOffExpiryTreatment.PAY_OUT &&
      (settings.compOffUnusedTreatment ?? CompOffUnusedTreatment.UNPAID) !== CompOffUnusedTreatment.PAY
    ) {
      throw new BadRequestException(
        'compOffExpiryTreatment PAY_OUT pays expired Comp-Off through payroll, which needs ' +
          'compOffUnusedTreatment PAY. Set unused Comp-Off to be paid out, or choose FORFEIT.',
      );
    }

    return {
      salaryBasis,
      fixedDays: salaryBasis === SalaryBasis.FIXED_DAYS ? (fixedDays as number) : null,
      overtimePaymentEnabled: settings.overtimePaymentEnabled ?? false,
      compOffEnabled: settings.compOffEnabled ?? false,
      compOffUnusedTreatment: settings.compOffUnusedTreatment ?? CompOffUnusedTreatment.UNPAID,
      compOffUsagePeriod: settings.compOffUsagePeriod ?? CompOffUsagePeriod.MONTHLY,
      compOffCarryForwardEnabled: settings.compOffCarryForwardEnabled ?? false,
      compOffExpiryDays: settings.compOffExpiryDays ?? null,
      compOffExpiryTreatment: settings.compOffExpiryTreatment ?? CompOffExpiryTreatment.NOT_ENFORCED,
      isDefault: locationId === null,
    };
  }
}
