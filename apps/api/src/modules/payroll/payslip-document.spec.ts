import {
  amountInWords,
  buildPayslipDetails,
  integerToIndianWords,
  parsePayslipDetails,
  payPeriod,
  setupCompanyAddress,
} from './payslip-document';
import { formatDay, formatRupees } from './payslip-pdf';

describe('payslip document', () => {
  describe('amountInWords', () => {
    it('reads the reference payslip amount', () => {
      expect(amountInWords(25258)).toBe('Indian Rupee Twenty-Five Thousand Two Hundred Fifty-Eight Only');
    });

    it('uses lakh and crore, and reads paise', () => {
      expect(amountInWords(12345678.5)).toBe(
        'Indian Rupee One Crore Twenty-Three Lakh Forty-Five Thousand Six Hundred Seventy-Eight and Fifty Paise Only',
      );
    });

    it('handles zero and round figures', () => {
      expect(amountInWords(0)).toBe('Indian Rupee Zero Only');
      expect(amountInWords(100000)).toBe('Indian Rupee One Lakh Only');
      expect(amountInWords(20000)).toBe('Indian Rupee Twenty Thousand Only');
    });

    it('rounds to the nearest paisa', () => {
      expect(amountInWords(1.005 + 0.001)).toBe('Indian Rupee One and One Paise Only');
    });

    it('reads amounts of a hundred crore and more', () => {
      expect(integerToIndianWords(1_200_000_000)).toBe('One Hundred Twenty Crore');
    });
  });

  describe('payPeriod', () => {
    it('is the whole month by default', () => {
      expect(payPeriod(2, 2028)).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    });

    it('starts on a mid-month joining date, stored at UTC or IST midnight', () => {
      expect(payPeriod(4, 2026, new Date('2026-04-16T00:00:00Z'))).toEqual({ start: '2026-04-16', end: '2026-04-30' });
      expect(payPeriod(4, 2026, new Date('2026-04-15T18:30:00Z'))).toEqual({ start: '2026-04-16', end: '2026-04-30' });
    });

    it('ends on a mid-month exit date and ignores dates outside the month', () => {
      expect(payPeriod(4, 2026, new Date('2025-01-01'), new Date('2026-04-20'))).toEqual({
        start: '2026-04-01',
        end: '2026-04-20',
      });
      expect(payPeriod(4, 2026, null, new Date('2026-06-01'))).toEqual({ start: '2026-04-01', end: '2026-04-30' });
    });
  });

  describe('buildPayslipDetails', () => {
    it('prefers the legal entity, falling back to the tenant', () => {
      const withEntity = buildPayslipDetails(
        {
          firstName: 'Asha',
          lastName: 'Rao',
          employeeCode: 'E1',
          legalEntity: { name: 'Acme', legalName: 'Acme Private Limited', address: 'Sector 5', city: 'Jaipur', state: 'Rajasthan' },
        },
        { name: 'Acme Tenant' },
        4,
        2026,
      );
      expect(withEntity.company).toEqual(
        expect.objectContaining({ name: 'Acme Private Limited', address: 'Sector 5, Jaipur, Rajasthan' }),
      );

      const tenantOnly = buildPayslipDetails({ firstName: 'Asha', lastName: 'Rao', employeeCode: 'E1' }, { name: 'Acme Tenant', legalName: 'Acme Tenant Pvt Ltd' }, 4, 2026);
      expect(tenantOnly.company).toEqual(expect.objectContaining({ name: 'Acme Tenant Pvt Ltd', address: null }));
    });

    const setup = setupCompanyAddress({ id: 'le-1', address: null, city: 'Bengaluru', state: 'India' }, [
      { address: null, city: 'Ajmer', state: 'Rajasthan', pincode: null },
      { address: 'D-825 & D-826, Sector 5, Malviya Nagar', city: 'Jaipur', state: 'Rajasthan', pincode: '302017' },
    ]);

    it('takes the Setup address whole from one record, never mixing fields', () => {
      expect(setup).toEqual({
        primaryLegalEntityId: 'le-1',
        address: 'D-825 & D-826, Sector 5, Malviya Nagar',
        city: 'Jaipur',
        state: 'Rajasthan',
        pincode: '302017',
      });
      // The primary entity's own street wins, with the primary location's pincode.
      expect(
        setupCompanyAddress({ id: 'le-1', address: 'Plot 9', city: 'Jaipur', state: 'Rajasthan' }, [
          { address: null, city: 'Jaipur', state: 'Rajasthan', pincode: '302017' },
        ]),
      ).toEqual({ primaryLegalEntityId: 'le-1', address: 'Plot 9', city: 'Jaipur', state: 'Rajasthan', pincode: '302017' });
    });

    it('prints the complete Setup address when the entity records only a state', () => {
      const details = buildPayslipDetails(
        { firstName: 'A', lastName: 'B', employeeCode: 'E1', legalEntity: { id: 'le-2', name: 'Acme', state: 'Rajasthan' } },
        null,
        4,
        2026,
        setup,
      );
      expect(details.company.address).toBe('D-825 & D-826, Sector 5, Malviya Nagar, Jaipur, Rajasthan 302017');
    });

    it('keeps the own street address of a legal entity other than the primary one', () => {
      const details = buildPayslipDetails(
        {
          firstName: 'A',
          lastName: 'B',
          employeeCode: 'E1',
          legalEntity: { id: 'le-2', name: 'Acme West', address: '12 MG Road', city: 'Pune', state: 'Maharashtra' },
        },
        null,
        4,
        2026,
        setup,
      );
      expect(details.company.address).toBe('12 MG Road, Pune, Maharashtra');
    });

    it('prints one registration number: CIN, else GSTIN, else PAN', () => {
      const registration = (legalEntity: Record<string, string>) =>
        buildPayslipDetails({ firstName: 'A', lastName: 'B', employeeCode: 'E1', legalEntity: { name: 'Acme', ...legalEntity } }, null, 4, 2026)
          .company.registration;
      expect(registration({ cin: 'U62099RJ2024PTC000001', gstin: '08AAACA1234F1Z5', pan: 'AAACA1234F' })).toEqual({
        label: 'CIN',
        number: 'U62099RJ2024PTC000001',
      });
      expect(registration({ gstin: '08AAACA1234F1Z5', pan: 'AAACA1234F' })).toEqual({ label: 'GSTIN', number: '08AAACA1234F1Z5' });
      expect(registration({ pan: 'AAACA1234F' })).toEqual({ label: 'PAN', number: 'AAACA1234F' });
      expect(registration({})).toBeNull();
    });

    it('carries no employee tax or bank identifiers', () => {
      const details = buildPayslipDetails(
        {
          firstName: 'Asha',
          lastName: 'Rao',
          employeeCode: 'E1',
          designation: { name: 'Accountant' },
          department: { name: 'Accounts' },
          ...({ pan: 'ABCDE1234F', uan: '100200300400', bankDetails: { accountNumber: '50100234564521' } } as object),
        },
        null,
        4,
        2026,
      );
      expect(details.employee).toEqual({ name: 'Asha Rao', code: 'E1', designation: 'Accountant', department: 'Accounts' });
      expect(JSON.stringify(details)).not.toMatch(/ABCDE1234F|100200300400|50100234564521/);
    });

    it('round-trips through parsePayslipDetails and rejects unknown shapes', () => {
      const details = buildPayslipDetails({ firstName: 'A', lastName: 'B', employeeCode: 'E1' }, null, 4, 2026);
      expect(parsePayslipDetails(JSON.parse(JSON.stringify(details)))).toEqual(details);
      expect(parsePayslipDetails(null)).toBeNull();
      expect(parsePayslipDetails({ version: 99 })).toBeNull();
      // Version 1 snapshots predate the single registration number and are rebuilt.
      expect(parsePayslipDetails({ ...details, version: 1 })).toBeNull();
    });
  });

  describe('formatting', () => {
    it('groups rupees the Indian way', () => {
      expect(formatRupees(1234567.5)).toBe('₹12,34,567.50');
    });

    it('formats a day without shifting it through a time zone', () => {
      expect(formatDay('2026-04-16')).toBe('16 Apr 2026');
      expect(formatDay(null)).toBe('—');
    });
  });
});
