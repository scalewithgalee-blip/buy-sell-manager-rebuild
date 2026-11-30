import { describe, expect, it } from "vitest";
import {
  calculateCapitalBalancedNextBoxFund,
  calculateCashBasedNextBoxFund,
  calculateCurrentPositionInventoryValue,
  calculateWeeklyCapitalPositionHistory,
} from "./db";

const baseline = new Date("2026-10-03T10:00:00.000Z");
const after = (minutes: number) =>
  new Date(baseline.getTime() + minutes * 60_000);

const empty = {
  sales: [],
  inventory: [],
  expenses: [],
  profitLedger: [],
  capital: [],
};

describe("cash-based Next Box Fund", () => {
  it("uses the reconciled current position without changing the configured cost basis", () => {
    const currentInventoryValue = calculateCurrentPositionInventoryValue({
      ownerCapitalCentavos: 21_000_000,
      actualCashCentavos: 4_140_000,
      fallbackInventoryValueCentavos: 281 * 70_000,
    });

    expect(currentInventoryValue).toBe(16_860_000);
    expect(
      calculateCapitalBalancedNextBoxFund({
        ownerCapitalCentavos: 21_000_000,
        inventoryValueCentavos: currentInventoryValue,
      })
    ).toBe(4_140_000);
  });

  it("balances the displayed fund to current owner capital after inventory changes", () => {
    const result = calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos: 21_000_000,
      inventoryValueCentavos: 257 * 70_000,
    });

    expect(result).toBe(3_010_000);
    expect(result + 257 * 70_000).toBe(21_000_000);
  });

  it("uses the named-variant cost basis for the current 280,000 capital position", () => {
    const inventoryValueCentavos = 19_429_000;
    const nextBoxFundCentavos = calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos: 28_000_000,
      inventoryValueCentavos,
    });

    expect(nextBoxFundCentavos).toBe(8_571_000);
    expect(nextBoxFundCentavos + inventoryValueCentavos).toBe(28_000_000);
  });

  it("keeps the capital-balanced fund distinct from actual spendable cash", () => {
    const inventoryValueCentavos = 22_849_000;
    const capitalBalancedFundCentavos = calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos: 28_000_000,
      inventoryValueCentavos,
    });
    const cashFund = calculateCashBasedNextBoxFund({
      openingCashCentavos: 4_913_000,
      baselineCreatedAt: baseline,
      ...empty,
      sales: [
        {
          saleDate: after(10),
          createdAt: after(10),
          cashCollectedCentavos: 11_590_000,
          isVoided: false,
        },
      ],
    });

    expect(capitalBalancedFundCentavos).toBe(5_151_000);
    expect(capitalBalancedFundCentavos + inventoryValueCentavos).toBe(
      28_000_000
    );
    expect(cashFund.availableCentavos).toBe(16_503_000);
    expect(cashFund.availableCentavos).not.toBe(capitalBalancedFundCentavos);
  });

  it("reconstructs weekly capital position and reconciliation delta", () => {
    const history = calculateWeeklyCapitalPositionHistory({
      now: new Date("2026-10-16T12:00:00.000Z"),
      weeks: 2,
      unitsPerBox: 50,
      costPerUnitCentavos: 70_000,
      inventory: [
        {
          transactionDate: new Date("2026-10-11T10:00:00.000Z"),
          unitsDelta: 268,
        },
        {
          transactionDate: new Date("2026-10-14T10:00:00.000Z"),
          unitsDelta: -11,
        },
      ],
      capital: [
        {
          transactionDate: new Date("2026-10-11T09:00:00.000Z"),
          status: "posted",
          transactionType: "capital_contribution",
          amountCentavos: 21_000_000,
        },
      ],
    });

    expect(history).toHaveLength(2);
    expect(history[0]?.inventoryUnits).toBe(268);
    expect(history[1]?.inventoryUnits).toBe(257);
    expect(history[1]?.nextBoxFundCentavos).toBe(3_010_000);
    expect(history[1]?.reconciliationDeltaCentavos).toBe(0);
  });

  it("starts from reconciled cash instead of owner capital", () => {
    const result = calculateCashBasedNextBoxFund({
      openingCashCentavos: 3_600_000,
      baselineCreatedAt: baseline,
      ...empty,
    });

    expect(result.availableCentavos).toBe(3_600_000);
  });

  it("carries cash through a purchase, sale, and profit payout", () => {
    const result = calculateCashBasedNextBoxFund({
      openingCashCentavos: 3_600_000,
      baselineCreatedAt: baseline,
      sales: [
        {
          saleDate: new Date("2026-10-03T12:00:00.000Z"),
          createdAt: after(30),
          cashCollectedCentavos: 3_650_000,
          isVoided: false,
        },
      ],
      inventory: [
        {
          transactionDate: new Date("2026-10-03T11:00:00.000Z"),
          createdAt: after(10),
          transactionType: "purchase",
          fundingSource: "retained_cash",
          unitsDelta: 50,
          costPerUnitCentavos: 70_000,
        },
      ],
      expenses: [],
      profitLedger: [
        {
          entryDate: new Date("2026-10-03T13:00:00.000Z"),
          createdAt: after(40),
          entryType: "distributed",
          amountCentavos: 150_000,
        },
      ],
      capital: [],
    });

    expect(result.openingCashCentavos).toBe(3_600_000);
    expect(result.retainedCashPurchasesCentavos).toBe(3_500_000);
    expect(result.salesCashCentavos).toBe(3_650_000);
    expect(result.profitDistributionsCentavos).toBe(150_000);
    expect(result.availableCentavos).toBe(3_600_000);
  });

  it("does not count pre-reconciliation history twice", () => {
    const result = calculateCashBasedNextBoxFund({
      openingCashCentavos: 3_600_000,
      baselineCreatedAt: baseline,
      sales: [
        {
          saleDate: new Date("2026-10-02T12:00:00.000Z"),
          createdAt: new Date("2026-10-02T12:00:00.000Z"),
          cashCollectedCentavos: 99_999_999,
          isVoided: false,
        },
      ],
      ...empty,
    });

    expect(result.salesCashCentavos).toBe(0);
    expect(result.availableCentavos).toBe(3_600_000);
  });
});
