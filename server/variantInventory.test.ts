import { describe, expect, it } from "vitest";
import { calculateVariantInventorySummary } from "./db";

const asOf = new Date("2026-11-29T13:00:00.000Z");

const products = [
  {
    id: 1,
    name: "Cigarettes",
    costPerUnitCentavos: 70_000,
    sellingPriceCentavos: 73_000,
    unitsPerBox: 50,
    active: true,
  },
  {
    id: 2,
    name: "Carnival Black",
    costPerUnitCentavos: 65_000,
    sellingPriceCentavos: 68_000,
    unitsPerBox: 50,
    active: true,
  },
  {
    id: 3,
    name: "Carnival Red",
    costPerUnitCentavos: 63_000,
    sellingPriceCentavos: 66_000,
    unitsPerBox: 50,
    active: true,
  },
];

describe("variant inventory summary", () => {
  it("keeps variants separate and calculates the supplied unit values", () => {
    const result = calculateVariantInventorySummary({
      products,
      excludeProductId: 1,
      asOf,
      inventory: [
        {
          productId: 2,
          transactionDate: new Date("2026-11-29T12:00:00.000Z"),
          unitsDelta: 35,
          costPerUnitCentavos: 65_000,
        },
        {
          productId: 3,
          transactionDate: new Date("2026-11-29T12:00:00.000Z"),
          unitsDelta: 50,
          costPerUnitCentavos: 63_000,
        },
      ],
    });

    expect(result).toEqual([
      expect.objectContaining({
        productId: 2,
        name: "Carnival Black",
        units: 35,
        boxes: 0.7,
        inventoryValueCentavos: 2_275_000,
      }),
      expect.objectContaining({
        productId: 3,
        name: "Carnival Red",
        units: 50,
        boxes: 1,
        inventoryValueCentavos: 3_150_000,
      }),
    ]);
  });

  it("does not include future stock in the as-of balance", () => {
    const result = calculateVariantInventorySummary({
      products,
      excludeProductId: 1,
      asOf,
      inventory: [
        {
          productId: 2,
          transactionDate: new Date("2026-11-29T12:00:00.000Z"),
          unitsDelta: 35,
          costPerUnitCentavos: 65_000,
        },
        {
          productId: 3,
          transactionDate: new Date("2026-11-30T12:00:00.000Z"),
          unitsDelta: 50,
          costPerUnitCentavos: 63_000,
        },
      ],
    });

    expect(result.find(item => item.productId === 2)?.units).toBe(35);
    expect(result.find(item => item.productId === 3)?.units).toBe(0);
  });
});
