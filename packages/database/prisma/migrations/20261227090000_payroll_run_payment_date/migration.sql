-- Salary payment date of a payroll run, printed on the payslips it publishes.
ALTER TABLE "payroll_runs" ADD COLUMN "paymentDate" DATE;
