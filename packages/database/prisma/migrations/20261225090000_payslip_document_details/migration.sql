-- Payslip document details: day counts, payment date and a frozen snapshot of employee and
-- company details taken at publication. All nullable: payslips published before this
-- migration fall back to current employee and company details when rendered.
ALTER TABLE "payslips" ADD COLUMN "lopDays" DOUBLE PRECISION,
ADD COLUMN "payableDays" DOUBLE PRECISION,
ADD COLUMN "paymentDate" DATE,
ADD COLUMN "details" JSONB;

-- Company identifiers printed in the payslip header and footer.
ALTER TABLE "legal_entities" ADD COLUMN "cin" TEXT,
ADD COLUMN "payslipSignatory" TEXT;
