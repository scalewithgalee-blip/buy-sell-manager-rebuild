import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  isNull,
  like,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { createHash } from "crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { drizzle } from "drizzle-orm/mysql2";
import {
  auditEvents,
  backupRecords,
  backupSettings,
  businessSettings,
  businessPeriods,
  cashReconciliations,
  capitalTransactions,
  customers,
  dailyReportSummaries,
  dailyClosings,
  expenses,
  guaranteedReturns,
  inventoryTransactions,
  integrityChecks,
  operators,
  owners,
  ownershipRules,
  payments,
  periodOwnerTranches,
  products,
  profitAllocations,
  profitLedgerEntries,
  sales,
  separateInventoryTransactions,
  type InsertUser,
  users,
  weeklyTargetSnapshots,
} from "../drizzle/schema";
import { ENV } from "./_core/env";
import { storageGetSignedUrl, storagePut } from "./storage";

let _db: ReturnType<typeof drizzle> | null = null;

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) return;
  const values: InsertUser = { openId: user.openId };
  const updateSet: Record<string, unknown> = {};
  (["name", "email", "loginMethod"] as const).forEach(field => {
    if (user[field] !== undefined) {
      values[field] = user[field] ?? null;
      updateSet[field] = user[field] ?? null;
    }
  });
  values.lastSignedIn = user.lastSignedIn ?? new Date();
  updateSet.lastSignedIn = values.lastSignedIn;
  if (user.role !== undefined) {
    values.role = user.role;
    updateSet.role = user.role;
  } else if (user.openId === ENV.ownerOpenId) {
    values.role = "admin";
    updateSet.role = "admin";
  }
  await db
    .insert(users)
    .values(values)
    .onDuplicateKeyUpdate({ set: updateSet });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(users)
    .where(eq(users.openId, openId))
    .limit(1);
  return result[0];
}

export function calculateSeparateInventoryBalances(
  rows: Array<{
    transactionType: string;
    withdrawalCategory?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
    revenueCentavos: number;
    cashCollectedCentavos: number;
  }>,
  unitsPerBox: number,
  defaultCostPerUnitCentavos = 0
) {
  const currentUnits = sum(rows.map(row => row.unitsDelta));
  const inventoryValueCentavos = sum(
    rows.map(row =>
      row.unitsDelta * (row.costPerUnitCentavos || defaultCostPerUnitCentavos)
    )
  );
  const totalPurchasedUnits = sum(
    rows
      .filter(row => row.transactionType === "purchase")
      .map(row => Math.max(0, row.unitsDelta))
  );
  const totalSoldUnits = sum(
    rows
      .filter(row => row.transactionType === "sale")
      .map(row => Math.max(0, -row.unitsDelta))
  );
  const salesRevenueCentavos = sum(
    rows
      .filter(row => row.transactionType === "sale")
      .map(row => Math.max(0, row.revenueCentavos))
  );
  const salesCogsCentavos = sum(
    rows
      .filter(row => row.transactionType === "sale")
      .map(row => Math.max(0, -row.unitsDelta) * row.costPerUnitCentavos)
  );
  const cashBalanceCentavos = sum(rows.map(row => row.cashCollectedCentavos));
  const withdrawalTotalsByCategory = Object.entries(
    rows
      .filter(row => row.transactionType === "personal_withdrawal")
      .reduce<Record<string, number>>((totals, row) => {
        const category = row.withdrawalCategory || "other";
        totals[category] = (totals[category] ?? 0) + Math.abs(row.cashCollectedCentavos);
        return totals;
      }, {})
  )
    .map(([category, amountCentavos]) => ({ category, amountCentavos }))
    .sort((a, b) => b.amountCentavos - a.amountCentavos);
  return {
    unitsPerBox,
    currentUnits,
    currentBoxes: unitsPerBox > 0 ? currentUnits / unitsPerBox : 0,
    inventoryValueCentavos,
    totalPurchasedUnits,
    totalSoldUnits,
    salesRevenueCentavos,
    salesCogsCentavos,
    grossProfitCentavos: salesRevenueCentavos - salesCogsCentavos,
    cashBalanceCentavos,
    totalWithdrawalsCentavos: sum(
      rows
        .filter(row => row.transactionType === "personal_withdrawal")
        .map(row => Math.abs(row.cashCollectedCentavos))
    ),
    withdrawalTotalsByCategory,
  };
}

export function calculateSeparateInventoryPeriodMetrics(
  rows: Array<{
    transactionDate?: Date | string;
    transactionType: string;
    unitsDelta: number;
    costPerUnitCentavos: number;
    revenueCentavos: number;
    cashCollectedCentavos: number;
  }>,
  start: Date,
  end: Date
) {
  const sales = rows.filter(row => {
    if (row.transactionType !== "sale" || !row.transactionDate) return false;
    const date = new Date(row.transactionDate);
    return date >= start && date < end;
  });
  const revenueCentavos = sum(sales.map(row => Math.max(0, row.revenueCentavos)));
  const cogsCentavos = sum(
    sales.map(row => Math.max(0, -row.unitsDelta) * row.costPerUnitCentavos)
  );
  const expensesCentavos = sum(
    rows
      .filter(row => {
        if (row.transactionType !== "personal_expense" || !row.transactionDate)
          return false;
        const date = new Date(row.transactionDate);
        return date >= start && date < end;
      })
      .map(row => Math.abs(row.cashCollectedCentavos))
  );
  const distributedCentavos = sum(
    rows
      .filter(row => {
        if (
          row.transactionType !== "personal_profit_distribution" ||
          !row.transactionDate
        )
          return false;
        const date = new Date(row.transactionDate);
        return date >= start && date < end;
      })
      .map(row => Math.abs(row.cashCollectedCentavos))
  );
  const netProfitCentavos = revenueCentavos - cogsCentavos - expensesCentavos;
  return {
    unitsSold: sum(sales.map(row => Math.max(0, -row.unitsDelta))),
    revenueCentavos,
    cogsCentavos,
    grossProfitCentavos: revenueCentavos - cogsCentavos,
    expensesCentavos,
    netProfitCentavos,
    distributedCentavos,
    availableToDistributeCentavos: Math.max(
      0,
      netProfitCentavos - distributedCentavos
    ),
  };
}

export function calculateWeeklyUnitGoalProgress(input: {
  unitsSold: number;
  targetUnits: number;
}) {
  const unitsSold = Math.max(0, input.unitsSold);
  const targetUnits = Math.max(1, input.targetUnits);
  return {
    targetUnits,
    unitsSold,
    unitsRemaining: Math.max(0, targetUnits - unitsSold),
    completionPercent: Math.round((unitsSold / targetUnits) * 10000) / 100,
    targetReached: unitsSold >= targetUnits,
  };
}

export function calculateSeparateSalesRhythm(
  rows: Array<{
    transactionDate?: Date | string;
    transactionType: string;
    unitsDelta: number;
    costPerUnitCentavos: number;
    revenueCentavos: number;
  }>,
  now: Date
) {
  const sales = rows.filter(row => row.transactionType === "sale");
  const calculateRange = (start: Date, end: Date) => {
    const rangeSales = sales.filter(row => {
      if (!row.transactionDate) return false;
      const date = new Date(row.transactionDate);
      return date >= start && date < end;
    });
    const byDay = new Map<string, number>();
    rangeSales.forEach(row => {
      const key = dayKey(new Date(row.transactionDate!));
      byDay.set(key, (byDay.get(key) ?? 0) + Math.max(0, -row.unitsDelta));
    });
    const data = Array.from(
      { length: Math.max(0, Math.ceil((end.getTime() - start.getTime()) / 86_400_000)) },
      (_, index) => {
        const date = new Date(start.getTime() + index * 86_400_000);
        return { date: dayKey(date), units: byDay.get(dayKey(date)) ?? 0 };
      }
    );
    const unitsSold = sum(data.map(item => item.units));
    const revenueCentavos = sum(
      rangeSales.map(row => Math.max(0, row.revenueCentavos))
    );
    const cogsCentavos = sum(
      rangeSales.map(
        row => Math.max(0, -row.unitsDelta) * row.costPerUnitCentavos
      )
    );
    return {
      unitsSold,
      revenueCentavos,
      grossProfitCentavos: revenueCentavos - cogsCentavos,
      bestDayUnits: data.length ? Math.max(...data.map(item => item.units)) : 0,
      data,
    };
  };

  const weekRanges = getMondayWeekRanges(now);
  const currentYear = now.getUTCFullYear();
  const monthLabels = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const monthData = Array.from({ length: 12 }, (_, monthIndex) => {
    const start = new Date(Date.UTC(currentYear, monthIndex, 1));
    const end = new Date(Date.UTC(currentYear, monthIndex + 1, 1));
    const metrics = calculateRange(start, end);
    return {
      date: dayKey(start),
      label: monthLabels[monthIndex],
      units: metrics.unitsSold,
      revenueCentavos: metrics.revenueCentavos,
      grossProfitCentavos: metrics.grossProfitCentavos,
      bestDayUnits: metrics.bestDayUnits,
    };
  });
  const weekMetrics = calculateRange(
    weekRanges.currentWeekStart,
    weekRanges.currentWeekEnd
  );
  const weekChartEnd = new Date(
    weekRanges.currentWeekStart.getTime() + 7 * 86_400_000
  );
  const week = {
    ...weekMetrics,
    data: calculateRange(weekRanges.currentWeekStart, weekChartEnd).data,
  };
  const month = {
    unitsSold: sum(monthData.map(item => item.units)),
    revenueCentavos: sum(monthData.map(item => item.revenueCentavos)),
    grossProfitCentavos: sum(monthData.map(item => item.grossProfitCentavos)),
    bestDayUnits: Math.max(...monthData.map(item => item.bestDayUnits)),
      data: monthData.map(({ bestDayUnits: _bestDayUnits, grossProfitCentavos: _grossProfitCentavos, ...item }) => item),
  };
  return { week, month };
}

export async function getSeparateInventoryData(userId: number) {
  await ensureBusinessSetup(userId);
  await ensureDailyReportingReadModel(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const now = businessNow();
  const weekRanges = getMondayWeekRanges(now);
  const [rows, settingsRows] = await Promise.all([
    db
      .select()
      .from(separateInventoryTransactions)
      .orderBy(
        desc(separateInventoryTransactions.transactionDate),
        desc(separateInventoryTransactions.id)
      ),
    db.select().from(businessSettings).limit(1),
  ]);
  const settings = settingsRows[0];
  const currentWeekMetrics = calculateSeparateInventoryPeriodMetrics(
    rows,
    weekRanges.currentWeekStart,
    weekRanges.currentWeekEnd
  );
  const previousWeekMetrics = calculateSeparateInventoryPeriodMetrics(
    rows,
    weekRanges.previousWeekStart,
    weekRanges.previousWeekEnd
  );
  const weeklyGoal = calculateWeeklyUnitGoalProgress({
    unitsSold: currentWeekMetrics.unitsSold,
    targetUnits: settings?.weeklyUnitsTarget ?? 100,
  });
  return {
    rows: rows.slice(0, 200),
    weeklyProfit: {
      current: {
        ...currentWeekMetrics,
        startDate: dayKey(weekRanges.currentWeekStart),
        endDate: dayKey(new Date(weekRanges.currentWeekEnd.getTime() - 86_400_000)),
      },
      previous: {
        ...previousWeekMetrics,
        startDate: dayKey(weekRanges.previousWeekStart),
        endDate: dayKey(new Date(weekRanges.previousWeekEnd.getTime() - 86_400_000)),
      },
    },
    weeklyGoal,
    salesRhythm: calculateSeparateSalesRhythm(rows, now),
    ...calculateSeparateInventoryBalances(
      rows,
      settings?.unitsPerBox ?? 50,
      settings?.defaultCostPerUnitCentavos ?? 0
    ),
  };
}

export type SeparateWithdrawalCategory =
  | "personal_use"
  | "transport"
  | "food"
  | "family"
  | "emergency"
  | "other";

export async function addSeparateInventoryWithdrawal(
  userId: number,
  input: {
    date: string;
    category: SeparateWithdrawalCategory;
    amountPesos: number;
    description?: string;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const amountCentavos = pesoToCentavos(input.amountPesos);
  if (amountCentavos <= 0) throw new Error("Withdrawal must be greater than zero.");
  const transactionDate = dateAtNoonUtc(input.date);
  const description = input.description?.trim() || `Personal withdrawal: ${input.category.replace("_", " ")}`;
  const inserted = await db.insert(separateInventoryTransactions).values({
    recordCode: "pending",
    transactionDate,
    transactionType: "personal_withdrawal",
    withdrawalCategory: input.category,
    unitsDelta: 0,
    cashCollectedCentavos: -amountCentavos,
    description,
    notes: input.notes?.trim() || null,
    createdBy: userId,
    updatedBy: userId,
  });
  const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  const recordCode = makeRecordCode("personal-withdrawal", transactionDate, id);
  await db
    .update(separateInventoryTransactions)
    .set({ recordCode })
    .where(eq(separateInventoryTransactions.id, id));
  await recordAudit(
    userId,
    "created",
    "separate_inventory",
    recordCode,
    `Recorded a personal withdrawal under ${input.category}.`
  );
  return { id, recordCode, amountCentavos, category: input.category };
}

export async function addSeparateInventoryProfitDistribution(
  userId: number,
  input: { date: string; amountPesos: number; notes?: string }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const amountCentavos = pesoToCentavos(input.amountPesos);
  if (amountCentavos <= 0)
    throw new Error("Profit distribution must be greater than zero.");

  const distributionDate = dateAtNoonUtc(input.date);
  const selectedWeekStart = startOfMondayUtc(distributionDate);
  const selectedWeekEnd = new Date(
    selectedWeekStart.getTime() + 7 * 86_400_000
  );
  const currentWeekStart = startOfMondayUtc(businessNow());
  if (selectedWeekStart > currentWeekStart)
    throw new Error("Personal profit distributions cannot be dated in a future week.");

  const rows = await db
    .select()
    .from(separateInventoryTransactions);
  const selectedWeekMetrics = calculateSeparateInventoryPeriodMetrics(
    rows,
    selectedWeekStart,
    selectedWeekEnd
  );
  const availableCentavos = selectedWeekMetrics.availableToDistributeCentavos;
  if (amountCentavos > availableCentavos)
    throw new Error(
      `Only ₱${(availableCentavos / 100).toLocaleString("en-PH", {
        minimumFractionDigits: 2,
      })} of the selected week's personal profit is available to distribute.`
    );

  const inserted = await db.insert(separateInventoryTransactions).values({
    recordCode: "pending",
    transactionDate: distributionDate,
    transactionType: "personal_profit_distribution",
    unitsDelta: 0,
    cashCollectedCentavos: -amountCentavos,
    description: "Personal profit distribution",
    notes:
      input.notes?.trim() ||
      `Distributed from the week of ${dayKey(selectedWeekStart)} personal net profit.`,
    createdBy: userId,
    updatedBy: userId,
  });
  const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  const recordCode = makeRecordCode("personal-profit", distributionDate, id);
  await db
    .update(separateInventoryTransactions)
    .set({ recordCode })
    .where(eq(separateInventoryTransactions.id, id));
  await recordAudit(
    userId,
    "distributed",
    "separate_inventory_profit",
    recordCode,
    "Recorded a personal profit distribution without changing inventory or shared business totals.",
    undefined,
    {
      amountCentavos,
      availableBeforeCentavos: availableCentavos,
      availableAfterCentavos: availableCentavos - amountCentavos,
    }
  );
  return {
    id,
    recordCode,
    amountCentavos,
    availableToDistributeCentavos: availableCentavos - amountCentavos,
  };
}

export async function addSeparateInventoryPurchase(
  userId: number,
  input: {
    date: string;
    boxes: number;
    extraUnits: number;
    unitsPerBox: number;
    costPerBoxPesos: number;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const units = input.boxes * input.unitsPerBox + input.extraUnits;
  if (units <= 0) throw new Error("Purchase must add at least one unit.");
  const totalCostCentavos = pesoToCentavos(
    input.boxes * input.costPerBoxPesos +
      (input.extraUnits / input.unitsPerBox) * input.costPerBoxPesos
  );
  const costPerUnitCentavos = Math.round(totalCostCentavos / units);
  const transactionDate = dateAtNoonUtc(input.date);
  const inserted = await db.insert(separateInventoryTransactions).values({
    recordCode: "pending",
    transactionDate,
    transactionType: "purchase",
    unitsDelta: units,
    costPerUnitCentavos,
    cashCollectedCentavos: -totalCostCentavos,
    description: `Personal purchase: ${input.boxes} box${input.boxes === 1 ? "" : "es"}${input.extraUnits ? ` + ${input.extraUnits} extra units` : ""}`,
    notes: input.notes?.trim() || null,
    createdBy: userId,
    updatedBy: userId,
  });
  const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  const recordCode = makeRecordCode("personal-inventory", transactionDate, id);
  await db
    .update(separateInventoryTransactions)
    .set({ recordCode })
    .where(eq(separateInventoryTransactions.id, id));
  await recordAudit(userId, "created", "separate_inventory", recordCode, "Recorded a personal inventory purchase.");
  return { id, recordCode, unitsAdded: units, totalCostCentavos };
}

export async function addSeparateInventorySale(
  userId: number,
  input: {
    date: string;
    unitsSold: number;
    costPerUnitPesos: number;
    sellingPricePerUnitPesos: number;
    cashCollectedPesos: number;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const existing = await getSeparateInventoryData(userId);
  if (input.unitsSold > existing.currentUnits)
    throw new Error(`Only ${existing.currentUnits} personal units are available.`);
  const costPerUnitCentavos = pesoToCentavos(input.costPerUnitPesos);
  const sellingPriceCentavos = pesoToCentavos(input.sellingPricePerUnitPesos);
  const revenueCentavos = pesoToCentavos(input.unitsSold * input.sellingPricePerUnitPesos);
  const cashCollectedCentavos = pesoToCentavos(input.cashCollectedPesos);
  const transactionDate = dateAtNoonUtc(input.date);
  const inserted = await db.insert(separateInventoryTransactions).values({
    recordCode: "pending",
    transactionDate,
    transactionType: "sale",
    unitsDelta: -input.unitsSold,
    costPerUnitCentavos,
    sellingPriceCentavos,
    revenueCentavos,
    cashCollectedCentavos,
    description: `Personal sale: ${input.unitsSold} units`,
    notes: input.notes?.trim() || null,
    createdBy: userId,
    updatedBy: userId,
  });
  const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  const recordCode = makeRecordCode("personal-inventory", transactionDate, id);
  await db.update(separateInventoryTransactions).set({ recordCode }).where(eq(separateInventoryTransactions.id, id));
  await recordAudit(userId, "created", "separate_inventory", recordCode, "Recorded a personal inventory sale.");
  return {
    id,
    recordCode,
    unitsSold: input.unitsSold,
    revenueCentavos,
    grossProfitCentavos: revenueCentavos - input.unitsSold * costPerUnitCentavos,
  };
}

export async function addSeparateInventoryAdjustment(
  userId: number,
  input: {
    date: string;
    type: "adjustment" | "loss" | "cash_adjustment" | "personal_expense";
    unitsDelta: number;
    cashDeltaPesos: number;
    costPerUnitPesos: number;
    description: string;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const existing = await getSeparateInventoryData(userId);
  const cashOnly =
    input.type === "cash_adjustment" || input.type === "personal_expense";
  if (!cashOnly && input.unitsDelta < 0 && Math.abs(input.unitsDelta) > existing.currentUnits)
    throw new Error(`The adjustment cannot remove more than ${existing.currentUnits} available units.`);
  const transactionDate = dateAtNoonUtc(input.date);
  const inserted = await db.insert(separateInventoryTransactions).values({
    recordCode: "pending",
    transactionDate,
    transactionType: input.type,
    unitsDelta: input.unitsDelta,
    costPerUnitCentavos: pesoToCentavos(input.costPerUnitPesos),
    cashCollectedCentavos: pesoToCentavos(input.cashDeltaPesos),
    description: input.description.trim(),
    notes: input.notes?.trim() || null,
    createdBy: userId,
    updatedBy: userId,
  });
  const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
  const recordCode = makeRecordCode("personal-inventory", transactionDate, id);
  await db.update(separateInventoryTransactions).set({ recordCode }).where(eq(separateInventoryTransactions.id, id));
  await recordAudit(userId, "created", "separate_inventory", recordCode, `Recorded a personal ${input.type.replace("_", " ")}.`);
  return { id, recordCode };
}

type DailyReportSummaryInput = typeof dailyReportSummaries.$inferInsert;

async function refreshDailyReportSummary(userId: number | null, date: Date) {
  void userId;
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const start = dayStart(date);
  const end = nextDay(start);
  const [saleRows, expenseRows, inventoryRows, profitRows, capitalRows] =
    await Promise.all([
      db
        .select()
        .from(sales)
        .where(and(gte(sales.saleDate, start), lt(sales.saleDate, end))),
      db
        .select()
        .from(expenses)
        .where(
          and(gte(expenses.expenseDate, start), lt(expenses.expenseDate, end))
        ),
      db
        .select()
        .from(inventoryTransactions)
        .where(
          and(
            gte(inventoryTransactions.transactionDate, start),
            lt(inventoryTransactions.transactionDate, end)
          )
        ),
      db
        .select()
        .from(profitLedgerEntries)
        .where(
          and(
            gte(profitLedgerEntries.entryDate, start),
            lt(profitLedgerEntries.entryDate, end)
          )
        ),
      db
        .select()
        .from(capitalTransactions)
        .where(
          and(
            gte(capitalTransactions.transactionDate, start),
            lt(capitalTransactions.transactionDate, end)
          )
        ),
    ]);
  const activeSales = saleRows.filter(row => !row.isVoided);
  const values: DailyReportSummaryInput = {
    summaryDate: start,
    unitsSold: sum(activeSales.map(row => row.unitsSold)),
    revenueCentavos: sum(activeSales.map(row => row.expectedRevenueCentavos)),
    cogsCentavos: sum(activeSales.map(row => row.cogsCentavos)),
    grossProfitCentavos: sum(activeSales.map(row => row.grossProfitCentavos)),
    cashCollectedCentavos: sum(
      activeSales.map(row => row.cashCollectedCentavos)
    ),
    cashVarianceCentavos: sum(activeSales.map(row => row.cashVarianceCentavos)),
    expensesCentavos: sum(expenseRows.map(row => row.amountCentavos)),
    inventoryUnitsDelta: sum(inventoryRows.map(row => row.unitsDelta)),
    retainedCashPurchasesCentavos: sum(
      inventoryRows
        .filter(
          row =>
            row.transactionType === "purchase" &&
            row.fundingSource === "retained_cash" &&
            row.description?.startsWith("Purchased ")
        )
        .map(row => Math.max(0, row.unitsDelta) * row.costPerUnitCentavos)
    ),
    profitDistributedCentavos: sum(
      profitRows
        .filter(row => row.entryType === "distributed")
        .map(row => Math.max(0, row.amountCentavos))
    ),
    capitalContributionsCentavos: sum(
      capitalRows
        .filter(
          row =>
            row.status === "posted" &&
            row.transactionType === "capital_contribution"
        )
        .map(row => Math.max(0, row.amountCentavos))
    ),
    capitalWithdrawalsCentavos: sum(
      capitalRows
        .filter(
          row =>
            row.status === "posted" &&
            (row.transactionType === "capital_withdrawal" ||
              row.transactionType === "expense")
        )
        .map(row => Math.max(0, row.amountCentavos))
    ),
  };
  await db
    .insert(dailyReportSummaries)
    .values(values)
    .onDuplicateKeyUpdate({ set: values });
}

async function ensureDailyReportingReadModel(userId: number | null) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [existing] = await db
    .select({ total: count() })
    .from(dailyReportSummaries);
  if (Number(existing?.total ?? 0) > 0) return;
  const [saleDates, expenseDates, inventoryDates, profitDates, capitalDates] =
    await Promise.all([
      db.select({ value: sales.saleDate }).from(sales),
      db.select({ value: expenses.expenseDate }).from(expenses),
      db
        .select({ value: inventoryTransactions.transactionDate })
        .from(inventoryTransactions),
      db
        .select({ value: profitLedgerEntries.entryDate })
        .from(profitLedgerEntries),
      db
        .select({ value: capitalTransactions.transactionDate })
        .from(capitalTransactions),
    ]);
  const dates = new Map<string, Date>();
  for (const row of [
    ...saleDates,
    ...expenseDates,
    ...inventoryDates,
    ...profitDates,
    ...capitalDates,
  ]) {
    const start = dayStart(row.value);
    dates.set(dayKey(start), start);
  }
  if (!dates.size) {
    const now = businessNow();
    dates.set(dayKey(now), dayStart(now));
  }
  for (const date of Array.from(dates.values()).sort(
    (left, right) => left.getTime() - right.getTime()
  )) {
    await refreshDailyReportSummary(userId, date);
  }
}

function summaryMetrics(
  rows: Array<typeof dailyReportSummaries.$inferSelect>,
  rangeDayCount = rows.length
) {
  const unitsSold = sum(rows.map(row => row.unitsSold));
  const revenueCentavos = sum(rows.map(row => row.revenueCentavos));
  const cogsCentavos = sum(rows.map(row => row.cogsCentavos));
  const grossProfitCentavos = sum(rows.map(row => row.grossProfitCentavos));
  const expensesCentavos = sum(rows.map(row => row.expensesCentavos));
  const dayCount = Math.max(1, rangeDayCount);
  const dailyUnits = rows.map(row => row.unitsSold).filter(value => value > 0);
  return {
    unitsSold,
    revenueCentavos,
    cogsCentavos,
    grossProfitCentavos,
    expensesCentavos,
    netProfitCentavos: grossProfitCentavos - expensesCentavos,
    cashCollectedCentavos: sum(rows.map(row => row.cashCollectedCentavos)),
    cashVarianceCentavos: sum(rows.map(row => row.cashVarianceCentavos)),
    averageUnitsPerDay: unitsSold / dayCount,
    averageRevenuePerDay: revenueCentavos / dayCount,
    averageProfitPerDay: grossProfitCentavos / dayCount,
    grossMarginPercent:
      revenueCentavos === 0 ? 0 : (grossProfitCentavos / revenueCentavos) * 100,
    bestDayUnits: dailyUnits.length ? Math.max(...dailyUnits) : 0,
    worstDayUnits: dailyUnits.length ? Math.min(...dailyUnits) : 0,
  };
}

function daysInRange(start: Date, endExclusive: Date) {
  return Math.max(
    1,
    Math.ceil((endExclusive.getTime() - start.getTime()) / 86_400_000)
  );
}

export function calculateWeeklyReportHistoryFromSummaries(input: {
  now: Date;
  summaries: Array<
    Pick<
      typeof dailyReportSummaries.$inferSelect,
      "summaryDate" | "unitsSold" | "grossProfitCentavos"
    >
  >;
  targets: WeeklyTargetSnapshot[];
  currentTargetUnits: number;
  weeks?: number;
}) {
  const currentWeekStart = startOfMondayUtc(input.now);
  const currentDataEnd = nextDay(dayStart(input.now));
  const weekCount = Math.min(52, Math.max(1, input.weeks ?? 12));
  const targetsByWeek = new Map(
    input.targets.map(target => [
      dayKey(startOfMondayUtc(target.weekStartDate)),
      target.targetUnits,
    ])
  );
  return Array.from({ length: weekCount }, (_, index) => {
    const weekStartDate = new Date(
      currentWeekStart.getTime() - index * 7 * 86_400_000
    );
    const weekEndExclusive = new Date(
      weekStartDate.getTime() + 7 * 86_400_000
    );
    const dataEndExclusive = index === 0 ? currentDataEnd : weekEndExclusive;
    const weekRows = input.summaries.filter(
      row =>
        row.summaryDate >= weekStartDate && row.summaryDate < dataEndExclusive
    );
    const unitsSold = sum(weekRows.map(row => row.unitsSold));
    const targetUnits =
      targetsByWeek.get(dayKey(weekStartDate)) ??
      (index === 0 ? input.currentTargetUnits : null);
    const completionPercent = targetUnits
      ? (unitsSold / targetUnits) * 100
      : null;
    return {
      weekStartDate: dayKey(weekStartDate),
      weekEndDate: dayKey(new Date(weekEndExclusive.getTime() - 86_400_000)),
      isCurrent: index === 0,
      targetUnits,
      unitsSold,
      unitsRemaining:
        targetUnits === null ? null : Math.max(0, targetUnits - unitsSold),
      completionPercent,
      targetReached: targetUnits === null ? null : unitsSold >= targetUnits,
      profitEarnedCentavos: sum(
        weekRows.map(row => row.grossProfitCentavos)
      ),
    };
  }).filter(
    week =>
      week.isCurrent ||
      week.targetUnits !== null ||
      week.unitsSold !== 0 ||
      week.profitEarnedCentavos !== 0
  );
}

export function calculateWeeklyCapitalPositionHistoryFromSummaries(input: {
  now: Date;
  weeks: number;
  unitsPerBox: number;
  costPerUnitCentavos: number;
  inventory?: Array<{
    transactionDate: Date;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
  summaries: Array<
    Pick<
      typeof dailyReportSummaries.$inferSelect,
      | "summaryDate"
      | "inventoryUnitsDelta"
      | "capitalContributionsCentavos"
      | "capitalWithdrawalsCentavos"
    >
  >;
}) {
  const today = dayStart(input.now);
  const currentWeekStart = startOfMondayUtc(today);
  return Array.from({ length: Math.max(1, input.weeks) }, (_, index) => {
    const weekStart = new Date(
      currentWeekStart.getTime() -
        (input.weeks - 1 - index) * 7 * 86_400_000
    );
    const weekEnd = new Date(weekStart.getTime() + 7 * 86_400_000);
    const asOf = weekEnd > input.now ? input.now : weekEnd;
    const rows = input.summaries.filter(row => row.summaryDate < asOf);
    const inventoryUnits = sum(rows.map(row => row.inventoryUnitsDelta));
    const ownerCapitalCentavos = sum(
      rows.map(
        row =>
          row.capitalContributionsCentavos - row.capitalWithdrawalsCentavos
      )
    );
    const inventoryValueCentavos = input.inventory
      ? Math.max(
          0,
          sum(
            input.inventory
              .filter(row => row.transactionDate < asOf)
              .map(
                row =>
                  row.unitsDelta *
                  (row.costPerUnitCentavos || input.costPerUnitCentavos)
              )
          )
        )
      : calculateInventoryValue(inventoryUnits, input.costPerUnitCentavos);
    const nextBoxFundCentavos = calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos,
      inventoryValueCentavos,
    });
    return {
      weekStart: dayKey(weekStart),
      weekEnd: dayKey(new Date(weekEnd.getTime() - 1)),
      label: weekStart.toLocaleDateString("en-PH", {
        month: "short",
        day: "numeric",
      }),
      inventoryUnits,
      inventoryBoxes:
        input.unitsPerBox > 0 ? inventoryUnits / input.unitsPerBox : 0,
      ownerCapitalCentavos,
      inventoryValueCentavos,
      nextBoxFundCentavos,
      reconciliationDeltaCentavos:
        inventoryValueCentavos + nextBoxFundCentavos - ownerCapitalCentavos,
    };
  });
}

const pesoToCentavos = (value: number) => Math.round(value * 100);
const dateAtNoonUtc = (value: string) => new Date(`${value}T12:00:00.000Z`);
const dayStart = (date: Date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
const nextDay = (date: Date) => new Date(dayStart(date).getTime() + 86_400_000);
const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const BUSINESS_TIMEZONE_OFFSET_MS = 8 * 60 * 60 * 1000;
/** The business operates on Philippines local calendar days (UTC+8, no DST). */
export const businessNow = (instant = new Date()) =>
  new Date(instant.getTime() + BUSINESS_TIMEZONE_OFFSET_MS);
const sum = (values: number[]) =>
  values.reduce((total, value) => total + value, 0);

const recordPrefix: Record<string, string> = {
  sale: "SALE",
  inventory: "INV",
  payment: "PAY",
  capital: "CAP",
  expense: "EXP",
  closing: "CLOSE",
  cash: "CASH",
  backup: "BKP",
  integrity: "CHECK",
  period: "PERIOD",
  guarantee: "GUAR",
  profit: "PROFIT",
};

export function makeRecordCode(
  kind: keyof typeof recordPrefix,
  date: Date,
  id: number
) {
  const compactDate = date.toISOString().slice(0, 10).replaceAll("-", "");
  return `${recordPrefix[kind]}-${compactDate}-${String(id).padStart(5, "0")}`;
}

function csvCell(value: unknown) {
  if (value === null || value === undefined) return "";
  const normalized =
    value instanceof Date
      ? value.toISOString()
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  return `"${normalized.replaceAll('"', '""')}"`;
}

export function rowsToCsv(rows: Array<Record<string, unknown>>) {
  if (!rows.length) return "";
  const columns = Array.from(new Set(rows.flatMap(row => Object.keys(row))));
  return [
    columns.join(","),
    ...rows.map(row => columns.map(column => csvCell(row[column])).join(",")),
  ].join("\n");
}

export function archiveCsvFiles(files: Record<string, string>) {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, content]) => [name, strToU8(content)])
    ),
    { level: 6 }
  );
}

export function parseCsvRows(csv: string) {
  if (!csv.trim()) return [] as Array<Record<string, string>>;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (character === '"') {
      if (quoted && csv[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
      row.push(cell);
      if (row.some(value => value.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }
  row.push(cell);
  if (row.some(value => value.length > 0)) rows.push(row);
  const headers = rows[0] ?? [];
  return rows
    .slice(1)
    .map(values =>
      Object.fromEntries(
        headers.map((header, index) => [header, values[index] ?? ""])
      )
    );
}

export function inspectBackupArchive(
  archive: Uint8Array,
  expectedChecksum?: string | null
) {
  const checksum = createHash("sha256").update(archive).digest("hex");
  const extracted = unzipSync(archive);
  const fileNames = Object.keys(extracted).sort();
  const manifestBytes = extracted["manifest.json"];
  if (!manifestBytes) throw new Error("Backup manifest.json is missing.");
  const manifest = JSON.parse(strFromU8(manifestBytes)) as {
    format?: string;
    version?: number;
    createdAt?: string;
    backupType?: string;
    brand?: string;
    tables?: Record<string, number>;
  };
  const expectedTables = manifest.tables ?? {};
  const warnings: string[] = [];
  const dateValues: number[] = [];
  const tables = Object.entries(expectedTables)
    .map(([table, expectedRows]) => {
      const fileName = `${table}.csv`;
      const bytes = extracted[fileName];
      if (!bytes) {
        warnings.push(`${fileName} is missing from the archive.`);
        return {
          table,
          fileName,
          expectedRows: Number(expectedRows),
          actualRows: 0,
          matchesManifest: false,
        };
      }
      const rows = parseCsvRows(strFromU8(bytes));
      for (const record of rows) {
        for (const [column, value] of Object.entries(record)) {
          if (!/(?:date|at)$/i.test(column) || !value) continue;
          const parsed = Date.parse(value);
          if (Number.isFinite(parsed)) dateValues.push(parsed);
        }
      }
      const actualRows = rows.length;
      const matchesManifest = actualRows === Number(expectedRows);
      if (!matchesManifest)
        warnings.push(
          `${fileName} contains ${actualRows} rows but the manifest lists ${expectedRows}.`
        );
      return {
        table,
        fileName,
        expectedRows: Number(expectedRows),
        actualRows,
        matchesManifest,
      };
    })
    .sort(
      (left, right) =>
        right.actualRows - left.actualRows ||
        left.table.localeCompare(right.table)
    );
  const checksumValid = !expectedChecksum || checksum === expectedChecksum;
  if (!checksumValid)
    warnings.unshift(
      "The archive checksum does not match the backup registry."
    );
  const manifestValid =
    manifest.format === "buy-sell-manager-logical-backup" &&
    manifest.version === 1;
  if (!manifestValid)
    warnings.unshift("The backup format or version is not supported.");
  const totalExpectedRecords = tables.reduce(
    (total, table) => total + table.expectedRows,
    0
  );
  const totalActualRecords = tables.reduce(
    (total, table) => total + table.actualRows,
    0
  );
  return {
    checksum,
    checksumValid,
    manifestValid,
    readyForImport: checksumValid && manifestValid && warnings.length === 0,
    warnings,
    manifest,
    fileNames,
    tables,
    summary: {
      tableCount: tables.length,
      fileCount: fileNames.length,
      totalExpectedRecords,
      totalActualRecords,
      earliestBusinessDate: dateValues.length
        ? new Date(Math.min(...dateValues))
        : null,
      latestBusinessDate: dateValues.length
        ? new Date(Math.max(...dateValues))
        : null,
    },
  };
}

export function buildBrandedSalesReceipt(
  salesRows: Array<Record<string, any>>,
  allocationRows: Array<Record<string, any>>,
  generatedAt = new Date()
) {
  const activeSales = salesRows.filter(sale => !sale.isVoided);
  const totalUnits = sum(activeSales.map(sale => Number(sale.unitsSold ?? 0)));
  const totalRevenue = sum(
    activeSales.map(sale => Number(sale.expectedRevenueCentavos ?? 0))
  );
  const totalProfit = sum(
    activeSales.map(sale => Number(sale.grossProfitCentavos ?? 0))
  );
  const lines = [
    "# Buy & Sell Manager",
    "",
    "![Delivery-box logo](/manus-storage/buy-sell-delivery-logo-cropped_aea9dcd1.webp)",
    "",
    "## Sales Receipt Export",
    "Immediate-payment business ledger",
    `Generated: ${generatedAt.toISOString()}`,
    "",
    `**Summary:** ${activeSales.length} sales | ${totalUnits} units | ₱${(totalRevenue / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} revenue | ₱${(totalProfit / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} gross profit`,
    "",
    "| Date | Record | Units | Revenue | Cash collected | Gross profit | Owner shares |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const sale of activeSales) {
    const shares = allocationRows
      .filter(allocation => Number(allocation.saleId) === Number(sale.id))
      .map(
        allocation =>
          `${allocation.ownerId}: ₱${(Number(allocation.allocatedProfitCentavos ?? 0) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })}`
      )
      .join("; ");
    const date =
      sale.saleDate instanceof Date
        ? sale.saleDate.toISOString().slice(0, 10)
        : String(sale.saleDate ?? "").slice(0, 10);
    lines.push(
      `| ${date} | ${sale.recordCode ?? `SALE-${sale.id}`} | ${sale.unitsSold} | ₱${(Number(sale.expectedRevenueCentavos ?? 0) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} | ₱${(Number(sale.cashCollectedCentavos ?? 0) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} | ₱${(Number(sale.grossProfitCentavos ?? 0) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} | ${shares || "none"} |`
    );
  }
  if (!activeSales.length) lines.push("No active sales recorded.");
  return lines.join("\n");
}

export function calculateIntegrityMetrics(input: {
  inventoryUnits: number;
  ledgerInventoryUnits: number;
  expectedRevenueCentavos: number;
  collectedCashCentavos: number;
  ownershipBasisPoints: number;
  capitalContributedCentavos: number;
  capitalWithdrawnCentavos: number;
  displayedCapitalCentavos: number;
}) {
  const inventoryVarianceUnits =
    input.inventoryUnits - input.ledgerInventoryUnits;
  const cashVarianceCentavos =
    input.expectedRevenueCentavos - input.collectedCashCentavos;
  const ownershipVarianceBasisPoints = input.ownershipBasisPoints - 10_000;
  const capitalVarianceCentavos =
    input.capitalContributedCentavos -
    input.capitalWithdrawnCentavos -
    input.displayedCapitalCentavos;
  const status =
    inventoryVarianceUnits === 0 &&
    cashVarianceCentavos === 0 &&
    ownershipVarianceBasisPoints === 0 &&
    capitalVarianceCentavos === 0
      ? ("passed" as const)
      : ("warning" as const);
  return {
    status,
    inventoryVarianceUnits,
    cashVarianceCentavos,
    ownershipVarianceBasisPoints,
    capitalVarianceCentavos,
  };
}

export const DAILY_PROFIT_PER_UNIT_CENTAVOS = 3_000;

export function calculateAutoSaleTotals(
  unitsSold: number,
  costPerUnitCentavos: number
) {
  const sellingPriceCentavos =
    costPerUnitCentavos + DAILY_PROFIT_PER_UNIT_CENTAVOS;
  return {
    sellingPriceCentavos,
    expectedRevenueCentavos: unitsSold * sellingPriceCentavos,
    cogsCentavos: unitsSold * costPerUnitCentavos,
    grossProfitCentavos: unitsSold * DAILY_PROFIT_PER_UNIT_CENTAVOS,
  };
}

/** Pure transaction math, retained separately so the critical business rules are testable. */
export function calculateSaleMetrics(
  unitsSold: number,
  sellingPriceCentavos: number,
  costPerUnitCentavos: number,
  cashCollectedCentavos: number
) {
  const expectedRevenueCentavos = unitsSold * sellingPriceCentavos;
  const cogsCentavos = unitsSold * costPerUnitCentavos;
  const grossProfitCentavos = expectedRevenueCentavos - cogsCentavos;
  const amountCollectedCentavos = Math.max(cashCollectedCentavos, 0);
  // Customers pay immediately. Any mismatch remains a cash variance, never an accounts-receivable balance.
  const balanceCentavos = 0;
  const paymentStatus: "paid" = "paid";
  return {
    expectedRevenueCentavos,
    cogsCentavos,
    grossProfitCentavos,
    cashVarianceCentavos: cashCollectedCentavos - expectedRevenueCentavos,
    amountCollectedCentavos,
    balanceCentavos,
    paymentStatus,
  };
}

export function calculateInventoryValue(
  units: number,
  costPerUnitCentavos: number
) {
  return Math.max(units, 0) * costPerUnitCentavos;
}

/**
 * Summarizes current stock by product while leaving the legacy aggregate
 * ledger and its historical product rows untouched. Inventory value is based
 * on the cost snapshots stored on each inventory transaction, so a future
 * price edit cannot rewrite the value of an existing stock movement.
 */
export function calculateVariantInventorySummary(input: {
  products: Array<{
    id: number;
    name: string;
    costPerUnitCentavos: number;
    sellingPriceCentavos: number;
    unitsPerBox: number;
    active: boolean;
  }>;
  inventory: Array<{
    productId: number;
    transactionDate: Date;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
  asOf: Date;
  excludeProductId?: number;
}) {
  const end = nextDay(dayStart(input.asOf));
  return input.products
    .filter(product => product.active && product.id !== input.excludeProductId)
    .map(product => {
      const rows = input.inventory.filter(
        row => row.productId === product.id && row.transactionDate < end
      );
      const units = sum(rows.map(row => row.unitsDelta));
      const inventoryValueCentavos = Math.max(
        0,
        sum(rows.map(row => row.unitsDelta * row.costPerUnitCentavos))
      );
      return {
        productId: product.id,
        name: product.name,
        units,
        unitsPerBox: product.unitsPerBox,
        boxes: product.unitsPerBox > 0 ? units / product.unitsPerBox : 0,
        purchasePricePerBoxCentavos:
          product.costPerUnitCentavos * product.unitsPerBox,
        costPerUnitCentavos: product.costPerUnitCentavos,
        sellingPriceCentavos: product.sellingPriceCentavos,
        inventoryValueCentavos,
      };
    });
}

/**
 * Uses the latest manual cash reconciliation to display the current physical
 * position without rewriting the configured cost basis or historical COGS.
 */
export function calculateCurrentPositionInventoryValue(input: {
  ownerCapitalCentavos: number;
  actualCashCentavos: number;
  fallbackInventoryValueCentavos: number;
}) {
  const reconciledValue =
    input.ownerCapitalCentavos - input.actualCashCentavos;
  return reconciledValue >= 0
    ? reconciledValue
    : input.fallbackInventoryValueCentavos;
}

export function calculateBusinessPosition(input: {
  inventoryUnits: number;
  unitsPerBox: number;
  costPerUnitCentavos: number;
  ownerCapitalCentavos: number;
  inventoryValueOverrideCentavos?: number;
}) {
  const inventoryValueCentavos =
    input.inventoryValueOverrideCentavos ??
    calculateInventoryValue(input.inventoryUnits, input.costPerUnitCentavos);
  const ownerCapitalCentavos = Math.max(input.ownerCapitalCentavos, 0);
  const capitalDeployedCentavos = Math.min(
    ownerCapitalCentavos,
    inventoryValueCentavos
  );
  return {
    inventoryUnits: input.inventoryUnits,
    inventoryBoxes:
      input.unitsPerBox > 0 ? input.inventoryUnits / input.unitsPerBox : 0,
    inventoryValueCentavos,
    ownerCapitalCentavos,
    capitalDeployedCentavos,
    capitalDeploymentPercent:
      ownerCapitalCentavos > 0
        ? (capitalDeployedCentavos / ownerCapitalCentavos) * 100
        : 0,
  };
}

/**
 * Display balance requested by the business: inventory at cost plus the
 * displayed Next Box Fund must reconcile to current posted owner capital.
 * Actual cash remains available separately for purchase validation.
 */
export function calculateCapitalBalancedNextBoxFund(input: {
  ownerCapitalCentavos: number;
  inventoryValueCentavos: number;
}) {
  return input.ownerCapitalCentavos - input.inventoryValueCentavos;
}

export function calculateWeeklyCapitalPositionHistory(input: {
  now: Date;
  weeks: number;
  unitsPerBox: number;
  costPerUnitCentavos: number;
  inventory: Array<{ transactionDate: Date; unitsDelta: number }>;
  capital: Array<{
    transactionDate: Date;
    status: string;
    transactionType: string;
    amountCentavos: number;
  }>;
}) {
  const today = new Date(
    Date.UTC(
      input.now.getUTCFullYear(),
      input.now.getUTCMonth(),
      input.now.getUTCDate()
    )
  );
  const mondayOffset = (today.getUTCDay() + 6) % 7;
  const currentWeekStart = new Date(today);
  currentWeekStart.setUTCDate(today.getUTCDate() - mondayOffset);

  return Array.from({ length: Math.max(1, input.weeks) }, (_, index) => {
    const weekStart = new Date(currentWeekStart);
    weekStart.setUTCDate(
      currentWeekStart.getUTCDate() - (input.weeks - 1 - index) * 7
    );
    const weekEnd = new Date(weekStart);
    weekEnd.setUTCDate(weekStart.getUTCDate() + 7);
    const asOf = weekEnd > input.now ? input.now : weekEnd;
    const inventoryUnits = sum(
      input.inventory
        .filter(row => row.transactionDate < asOf)
        .map(row => row.unitsDelta)
    );
    const ownerCapitalCentavos = sum(
      input.capital
        .filter(row => row.status === "posted" && row.transactionDate < asOf)
        .map(row =>
          row.transactionType === "capital_withdrawal"
            ? -Math.abs(row.amountCentavos)
            : row.transactionType === "capital_contribution"
              ? Math.abs(row.amountCentavos)
              : 0
        )
    );
    const inventoryValueCentavos = calculateInventoryValue(
      inventoryUnits,
      input.costPerUnitCentavos
    );
    const nextBoxFundCentavos = calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos,
      inventoryValueCentavos,
    });
    return {
      weekStart: dayKey(weekStart),
      weekEnd: dayKey(new Date(weekEnd.getTime() - 1)),
      label: weekStart.toLocaleDateString("en-PH", {
        month: "short",
        day: "numeric",
      }),
      inventoryUnits,
      inventoryBoxes:
        input.unitsPerBox > 0 ? inventoryUnits / input.unitsPerBox : 0,
      ownerCapitalCentavos,
      inventoryValueCentavos,
      nextBoxFundCentavos,
      reconciliationDeltaCentavos:
        inventoryValueCentavos + nextBoxFundCentavos - ownerCapitalCentavos,
    };
  });
}

export function calculateInventoryPurchase(
  boxes: number,
  unitsPerBox: number,
  costPerBoxCentavos: number
) {
  const unitsAdded = boxes * unitsPerBox;
  return {
    unitsAdded,
    totalCostCentavos: boxes * costPerBoxCentavos,
    costPerUnitCentavos: Math.round(costPerBoxCentavos / unitsPerBox),
  };
}

export function calculateRetainedCashBalance(input: {
  sales: Array<{ cashCollectedCentavos: number; isVoided: boolean }>;
  expenses: Array<{ amountCentavos: number }>;
  inventory: Array<{
    transactionType: string;
    fundingSource?: string | null;
    description?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
  capital: Array<{
    transactionType: string;
    status: string;
    amountCentavos: number;
  }>;
  profitLedger: Array<{ entryType: string; amountCentavos: number }>;
}) {
  const salesCashCentavos = sum(
    input.sales
      .filter(sale => !sale.isVoided)
      .map(sale => sale.cashCollectedCentavos)
  );
  const operatingExpensesCentavos = sum(
    input.expenses.map(expense => expense.amountCentavos)
  );
  // Only user-entered purchases are deducted. Historical opening/transition setup rows are not cash reinvestments.
  const retainedCashPurchasesCentavos = sum(
    input.inventory
      .filter(
        item =>
          item.transactionType === "purchase" &&
          item.fundingSource === "retained_cash" &&
          item.description?.startsWith("Purchased ")
      )
      .map(item => Math.abs(item.unitsDelta) * item.costPerUnitCentavos)
  );
  const postedCapital = input.capital.filter(item => item.status === "posted");
  const capitalWithdrawalsCentavos = sum(
    postedCapital
      .filter(
        item =>
          item.transactionType === "capital_withdrawal" ||
          item.transactionType === "expense"
      )
      .map(item => item.amountCentavos)
  );
  const profitDistributionsCentavos = sum(
    input.profitLedger
      .filter(entry => entry.entryType === "distributed")
      .map(entry => entry.amountCentavos)
  );
  return {
    salesCashCentavos,
    operatingExpensesCentavos,
    retainedCashPurchasesCentavos,
    capitalWithdrawalsCentavos,
    profitDistributionsCentavos,
    availableCentavos:
      salesCashCentavos -
      operatingExpensesCentavos -
      retainedCashPurchasesCentavos -
      capitalWithdrawalsCentavos -
      profitDistributionsCentavos,
  };
}

/** Canonical replacement-cycle balance: recovered COGS less replacement purchases. */
export function calculateNextBoxFundBalance(input: {
  sales: Array<{ cogsCentavos: number; isVoided: boolean }>;
  inventory: Array<{
    transactionType: string;
    fundingSource?: string | null;
    description?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
}) {
  const cogsRecoveredCentavos = sum(
    input.sales
      .filter(sale => !sale.isVoided)
      .map(sale => Math.max(0, sale.cogsCentavos))
  );
  const replacementPurchasesCentavos = sum(
    input.inventory
      .filter(
        item =>
          item.transactionType === "purchase" &&
          item.fundingSource === "retained_cash" &&
          !/opening|transition|setup/i.test(item.description ?? "")
      )
      .map(item => Math.max(0, item.unitsDelta) * item.costPerUnitCentavos)
  );
  return {
    cogsRecoveredCentavos,
    replacementPurchasesCentavos,
    availableCentavos: Math.max(
      0,
      cogsRecoveredCentavos - replacementPurchasesCentavos
    ),
  };
}

export function calculateCapitalBalancedInventoryTrace(input: {
  ownerCapitalCentavos: number;
  costPerUnitCentavos: number;
  inventory: Array<{
    id: number;
    transactionDate: Date;
    productName?: string | null;
    createdAt?: Date | string | null;
    transactionType: string;
    fundingSource?: string | null;
    description?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
}) {
  const eventTime = (
    value: Date | string | null | undefined,
    fallback: Date
  ) =>
    value instanceof Date
      ? value.getTime()
      : value
        ? Date.parse(String(value))
        : fallback.getTime();
  const events = [...input.inventory]
    .sort(
      (left, right) =>
        eventTime(left.createdAt, left.transactionDate) -
          eventTime(right.createdAt, right.transactionDate) ||
        left.id - right.id
    )
    .map(item => ({
        inventoryId: item.id,
        transactionDate: item.transactionDate,
        productName: item.productName ?? null,
        transactionType: item.transactionType,
        description: item.description ?? item.transactionType,
        unitsDelta: item.unitsDelta,
        fundImpactCentavos:
          -item.unitsDelta *
          (item.costPerUnitCentavos || input.costPerUnitCentavos),
        costPerUnitCentavos:
          item.costPerUnitCentavos || input.costPerUnitCentavos,
        reason: "Capital-balanced fund movement from inventory value",
        eventTime: eventTime(item.createdAt, item.transactionDate),
      }));
  let runningUnits = 0;
  let runningInventoryValueCentavos = 0;
  return events.map(event => {
    runningUnits += event.unitsDelta;
    runningInventoryValueCentavos +=
      event.unitsDelta * event.costPerUnitCentavos;
    const inventoryValueCentavos = Math.max(0, runningInventoryValueCentavos);
    return {
      ...event,
      runningInventoryUnits: runningUnits,
      inventoryValueCentavos,
      runningBalanceCentavos:
        input.ownerCapitalCentavos - inventoryValueCentavos,
    };
  });
}

export function groupCapitalBalancedInventoryTraceByDay(
  trace: Array<{
    transactionDate: Date;
    unitsDelta: number;
    fundImpactCentavos: number;
    runningBalanceCentavos: number;
    [key: string]: any;
  }>
) {
  const groups = new Map<
    string,
    {
      date: string;
      transactions: typeof trace;
      totalUnitsDelta: number;
      fundMovementCentavos: number;
      closingBalanceCentavos: number;
    }
  >();
  for (const entry of trace) {
    const date = dayKey(entry.transactionDate);
    const group =
      groups.get(date) ?? {
        date,
        transactions: [],
        totalUnitsDelta: 0,
        fundMovementCentavos: 0,
        closingBalanceCentavos: entry.runningBalanceCentavos,
      };
    group.transactions.push(entry);
    group.totalUnitsDelta += entry.unitsDelta;
    group.fundMovementCentavos += entry.fundImpactCentavos;
    group.closingBalanceCentavos = entry.runningBalanceCentavos;
    groups.set(date, group);
  }
  return Array.from(groups.values()).sort((left, right) =>
    right.date.localeCompare(left.date)
  );
}

/** Daily replacement balance: today’s recovered COGS less today’s post-sale replacements. */
export function calculateTodayNextBoxFundBalance(input: {
  todayCogsRecoveredCentavos: number;
  todayStart: Date;
  todayEnd: Date;
  sales: Array<{
    saleDate: Date;
    createdAt?: Date | string | null;
    isVoided: boolean;
  }>;
  inventory: Array<{
    transactionDate: Date;
    createdAt?: Date | string | null;
    transactionType: string;
    fundingSource?: string | null;
    description?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
}) {
  const eventTime = (
    value: Date | string | null | undefined,
    fallback: Date
  ) =>
    value instanceof Date
      ? value.getTime()
      : value
        ? Date.parse(String(value))
        : fallback.getTime();
  const firstSaleTime = Math.min(
    ...input.sales
      .filter(
        sale =>
          !sale.isVoided &&
          sale.saleDate >= input.todayStart &&
          sale.saleDate < input.todayEnd
      )
      .map(sale => eventTime(sale.createdAt, sale.saleDate))
  );
  const replacementPurchasesCentavos = sum(
    input.inventory
      .filter(item => {
        const purchaseTime = eventTime(item.createdAt, item.transactionDate);
        return (
          item.transactionType === "purchase" &&
          item.fundingSource === "retained_cash" &&
          item.description?.startsWith("Purchased ") &&
          item.transactionDate >= input.todayStart &&
          item.transactionDate < input.todayEnd &&
          Number.isFinite(firstSaleTime) &&
          purchaseTime > firstSaleTime
        );
      })
      .map(item => Math.max(0, item.unitsDelta) * item.costPerUnitCentavos)
  );
  return {
    cogsRecoveredCentavos: Math.max(0, input.todayCogsRecoveredCentavos),
    replacementPurchasesCentavos,
    availableCentavos: Math.max(
      0,
      Math.max(0, input.todayCogsRecoveredCentavos) -
        replacementPurchasesCentavos
    ),
  };
}

/**
 * Current replacement-cycle balance. A physical inventory reconciliation establishes
 * the opening stock for the active cycle; only sales and replacement purchases after
 * that baseline affect the carry-forward fund.
 */
export function calculateCurrentNextBoxFundBalance(input: {
  sales: Array<{
    saleDate: Date;
    createdAt?: Date | string | null;
    cogsCentavos: number;
    isVoided: boolean;
  }>;
  inventory: Array<{
    transactionDate: Date;
    createdAt?: Date | string | null;
    transactionType: string;
    fundingSource?: string | null;
    description?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
}) {
  const eventTime = (
    value: Date | string | null | undefined,
    fallback: Date
  ) =>
    value instanceof Date
      ? value.getTime()
      : value
        ? Date.parse(String(value))
        : fallback.getTime();
  const reconciliationTimes = input.inventory
    .filter(
      item =>
        item.transactionType === "adjustment" &&
        /physical inventory reconciliation/i.test(item.description ?? "")
    )
    .map(item => eventTime(item.createdAt, item.transactionDate))
    .filter(Number.isFinite);
  const cycleStartTime = reconciliationTimes.length
    ? Math.max(...reconciliationTimes)
    : -Infinity;
  return calculateNextBoxFundBalance({
    sales: input.sales
      .filter(sale => eventTime(sale.createdAt, sale.saleDate) > cycleStartTime)
      .map(({ cogsCentavos, isVoided }) => ({ cogsCentavos, isVoided })),
    inventory: input.inventory
      .filter(
        item => eventTime(item.createdAt, item.transactionDate) > cycleStartTime
      )
      .map(
        ({
          transactionType,
          fundingSource,
          description,
          unitsDelta,
          costPerUnitCentavos,
        }) => ({
          transactionType,
          fundingSource,
          description,
          unitsDelta,
          costPerUnitCentavos,
        })
      ),
  });
}

/**
 * Cash-based Next Box Fund ledger beginning at an explicit reconciliation.
 * Owner capital is intentionally excluded: it is a separate balance. A
 * retained-cash purchase decreases the fund; a sale adds collected cash;
 * profit payouts, expenses, and posted capital withdrawals consume cash.
 */
export function calculateCashBasedNextBoxFund(input: {
  openingCashCentavos: number;
  baselineCreatedAt: Date;
  sales: Array<{
    saleDate: Date;
    createdAt?: Date | string | null;
    cashCollectedCentavos: number;
    isVoided: boolean;
  }>;
  inventory: Array<{
    transactionDate: Date;
    createdAt?: Date | string | null;
    transactionType: string;
    fundingSource?: string | null;
    unitsDelta: number;
    costPerUnitCentavos: number;
  }>;
  expenses: Array<{
    expenseDate: Date;
    createdAt?: Date | string | null;
    amountCentavos: number;
  }>;
  profitLedger: Array<{
    entryDate: Date;
    createdAt?: Date | string | null;
    entryType: string;
    amountCentavos: number;
  }>;
  capital: Array<{
    transactionDate: Date;
    createdAt?: Date | string | null;
    transactionType: string;
    status: string;
    amountCentavos: number;
  }>;
}) {
  const eventTime = (
    value: Date | string | null | undefined,
    fallback: Date
  ) =>
    value instanceof Date
      ? value.getTime()
      : value
        ? Date.parse(String(value))
        : fallback.getTime();
  const baselineTime = input.baselineCreatedAt.getTime();
  const afterBaseline = (
    createdAt: Date | string | null | undefined,
    fallback: Date
  ) => eventTime(createdAt, fallback) > baselineTime;
  const salesCashCentavos = sum(
    input.sales
      .filter(
        sale => !sale.isVoided && afterBaseline(sale.createdAt, sale.saleDate)
      )
      .map(sale => Math.max(0, sale.cashCollectedCentavos))
  );
  const retainedCashPurchasesCentavos = sum(
    input.inventory
      .filter(
        item =>
          item.transactionType === "purchase" &&
          item.fundingSource === "retained_cash" &&
          afterBaseline(item.createdAt, item.transactionDate)
      )
      .map(item => Math.max(0, item.unitsDelta) * item.costPerUnitCentavos)
  );
  const operatingExpensesCentavos = sum(
    input.expenses
      .filter(expense => afterBaseline(expense.createdAt, expense.expenseDate))
      .map(expense => Math.max(0, expense.amountCentavos))
  );
  const profitDistributionsCentavos = sum(
    input.profitLedger
      .filter(
        entry =>
          entry.entryType === "distributed" &&
          afterBaseline(entry.createdAt, entry.entryDate)
      )
      .map(entry => Math.max(0, entry.amountCentavos))
  );
  const capitalWithdrawalsCentavos = sum(
    input.capital
      .filter(
        entry =>
          entry.status === "posted" &&
          entry.transactionType === "capital_withdrawal" &&
          afterBaseline(entry.createdAt, entry.transactionDate)
      )
      .map(entry => Math.max(0, entry.amountCentavos))
  );
  const availableCentavos =
    input.openingCashCentavos +
    salesCashCentavos -
    retainedCashPurchasesCentavos -
    operatingExpensesCentavos -
    profitDistributionsCentavos -
    capitalWithdrawalsCentavos;
  return {
    openingCashCentavos: input.openingCashCentavos,
    salesCashCentavos,
    retainedCashPurchasesCentavos,
    operatingExpensesCentavos,
    profitDistributionsCentavos,
    capitalWithdrawalsCentavos,
    availableCentavos,
  };
}
/** Allocates gross profit only; capital/COGS is never included in owner profit. */
export function calculateProfitSplit(
  grossProfitCentavos: number,
  rules: Array<{ ownerId: number; shareBasisPoints: number }>
) {
  const ordered = rules
    .filter(rule => rule.shareBasisPoints > 0)
    .sort((a, b) => a.ownerId - b.ownerId);
  const allocations = ordered.map(rule => ({
    ...rule,
    amountCentavos: Math.floor(
      (grossProfitCentavos * rule.shareBasisPoints) / 10_000
    ),
  }));
  const remainder =
    grossProfitCentavos - sum(allocations.map(item => item.amountCentavos));
  if (allocations.length && remainder)
    allocations[0]!.amountCentavos += remainder;
  return allocations;
}

/** Calculates the future daily-sale split from current Gale/Nikki capital only. Dad remains outside this split. */
export function calculateCapitalBasedProfitShares(
  galeCapitalCentavos: number,
  nikkiCapitalCentavos: number
) {
  const galeCapital = Math.max(0, Math.round(galeCapitalCentavos));
  const nikkiCapital = Math.max(0, Math.round(nikkiCapitalCentavos));
  const totalInvestorCapitalCentavos = galeCapital + nikkiCapital;
  if (totalInvestorCapitalCentavos <= 0)
    throw new Error(
      "Gale and Nikki must have positive current capital before a daily sale can be allocated."
    );
  const galeShareBasisPoints = Math.round(
    (galeCapital * 10_000) / totalInvestorCapitalCentavos
  );
  return {
    totalInvestorCapitalCentavos,
    galeCapitalCentavos: galeCapital,
    nikkiCapitalCentavos: nikkiCapital,
    galeShareBasisPoints,
    nikkiShareBasisPoints: 10_000 - galeShareBasisPoints,
    dadShareBasisPoints: 0,
  };
}
export function calculateBoxBasedProfitShares(
  galeBoxes: number,
  nikkiBoxes: number
) {
  const gale = Math.max(0, Number(galeBoxes) || 0);
  const nikki = Math.max(0, Number(nikkiBoxes) || 0);
  const totalBoxes = gale + nikki;
  if (totalBoxes <= 0)
    throw new Error("Gale and Nikki must have positive box ownership before calculating profit shares.");
  const galeShareBasisPoints = Math.round((gale * 10_000) / totalBoxes);
  return {
    galeBoxes: gale,
    nikkiBoxes: nikki,
    totalBoxes,
    galeShareBasisPoints,
    nikkiShareBasisPoints: 10_000 - galeShareBasisPoints,
    dadShareBasisPoints: 0,
  };
}

export function buildCapitalHistoryTimeline(
  entries: Array<{
    id: number;
    transactionDate: Date;
    ownerId: number | null;
    transactionType: string;
    amountCentavos: number;
  }>,
  galeId: number,
  nikkiId: number
) {
  let galeCapitalCentavos = 0;
  let nikkiCapitalCentavos = 0;
  let lastGaleShareBasisPoints: number | null = null;
  return [...entries]
    .sort(
      (a, b) =>
        a.transactionDate.getTime() - b.transactionDate.getTime() || a.id - b.id
    )
    .reduce<Array<Record<string, unknown>>>((timeline, entry) => {
      if (entry.ownerId !== galeId && entry.ownerId !== nikkiId)
        return timeline;
      const delta =
        entry.transactionType === "capital_contribution"
          ? entry.amountCentavos
          : entry.transactionType === "capital_withdrawal"
            ? -entry.amountCentavos
            : 0;
      if (entry.ownerId === galeId) galeCapitalCentavos += delta;
      if (entry.ownerId === nikkiId) nikkiCapitalCentavos += delta;
      const shares = calculateCapitalBasedProfitShares(
        galeCapitalCentavos,
        nikkiCapitalCentavos
      );
      if (lastGaleShareBasisPoints === shares.galeShareBasisPoints)
        return timeline;
      lastGaleShareBasisPoints = shares.galeShareBasisPoints;
      timeline.push({
        id: entry.id,
        effectiveDate: entry.transactionDate,
        changedOwnerName: entry.ownerId === galeId ? "Gale" : "Nikki",
        transactionType: entry.transactionType,
        amountCentavos: entry.amountCentavos,
        galeCurrentCapitalCentavos: galeCapitalCentavos,
        nikkiCurrentCapitalCentavos: nikkiCapitalCentavos,
        totalInvestorCapitalCentavos: shares.totalInvestorCapitalCentavos,
        galeShareBasisPoints: shares.galeShareBasisPoints,
        nikkiShareBasisPoints: shares.nikkiShareBasisPoints,
        dadShareBasisPoints: shares.dadShareBasisPoints,
      });
      return timeline;
    }, []);
}

/** Keeps the return of capital distinct from actual operating profit in a withdrawal. */
export function calculateTransitionWithdrawal(
  capitalReturnCentavos: number,
  actualGrossProfitCentavos: number
) {
  const profitDistributionCentavos = Math.max(actualGrossProfitCentavos, 0);
  return {
    capitalReturnCentavos,
    profitDistributionCentavos,
    totalCentavos: capitalReturnCentavos + profitDistributionCentavos,
  };
}

async function recordAudit(
  userId: number | null,
  action: string,
  entityType: string,
  entityId?: number | string,
  details?: string,
  previousValue?: unknown,
  newValue?: unknown
) {
  const db = await getDb();
  if (!db) return;
  await db.insert(auditEvents).values({
    userId,
    action,
    entityType,
    entityId: entityId === undefined ? null : String(entityId),
    previousValue:
      previousValue === undefined ? null : JSON.stringify(previousValue),
    newValue: newValue === undefined ? null : JSON.stringify(newValue),
    details: details ?? null,
  });
}

async function ensureDailyProfitSplit(userId: number | null = null) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  for (const name of ["Gale", "Nikki", "Nikki's Dad"]) {
    const [owner] = await db
      .select()
      .from(owners)
      .where(eq(owners.name, name))
      .limit(1);
    if (!owner) await db.insert(owners).values({ name, active: true });
  }
  // Existing ownership-rule rows remain historical snapshots. New sale snapshots are calculated from capital immediately before allocation.
}

async function ensureCapitalBasedProfitSnapshot(
  userId: number | null,
  saleDate: Date
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [ownerRows, capitalRows, ruleRows, settingsRows] = await Promise.all([
    db.select().from(owners).where(eq(owners.active, true)),
    db
      .select()
      .from(capitalTransactions)
      .where(
        and(
          eq(capitalTransactions.status, "posted"),
          lt(capitalTransactions.transactionDate, nextDay(saleDate))
        )
      ),
    db
      .select()
      .from(ownershipRules)
      .where(lt(ownershipRules.effectiveFrom, nextDay(saleDate)))
      .orderBy(desc(ownershipRules.effectiveFrom)),
    db.select().from(businessSettings).limit(1),
  ]);
  const gale = ownerRows.find(owner => owner.name === "Gale");
  const nikki = ownerRows.find(owner => owner.name === "Nikki");
  const dad = ownerRows.find(owner => owner.name === "Nikki's Dad");
  if (!gale || !nikki || !dad)
    throw new Error(
      "Gale, Nikki, and Nikki's Dad must exist before allocating daily profit."
    );
  const currentCapital = (ownerId: number) =>
    capitalRows
      .filter(entry => entry.ownerId === ownerId)
      .reduce(
        (total, entry) =>
          total +
          (entry.transactionType === "capital_contribution"
            ? entry.amountCentavos
            : entry.transactionType === "capital_withdrawal"
              ? -entry.amountCentavos
              : 0),
        0
      );
  const shares = calculateCapitalBasedProfitShares(
    currentCapital(gale.id),
    currentCapital(nikki.id)
  );
  const expected = new Map([
    [gale.id, shares.galeShareBasisPoints],
    [nikki.id, shares.nikkiShareBasisPoints],
    [dad.id, shares.dadShareBasisPoints],
  ]);
  const latestByOwner = new Map<number, (typeof ruleRows)[number]>();
  ruleRows.forEach(rule => {
    if (!latestByOwner.has(rule.ownerId)) latestByOwner.set(rule.ownerId, rule);
  });
  if (settingsRows[0]?.profitShareMode === "manual") {
    const manualShares = {
      galeShareBasisPoints: latestByOwner.get(gale.id)?.shareBasisPoints ?? 0,
      nikkiShareBasisPoints: latestByOwner.get(nikki.id)?.shareBasisPoints ?? 0,
      dadShareBasisPoints: latestByOwner.get(dad.id)?.shareBasisPoints ?? 0,
    };
    if (
      manualShares.galeShareBasisPoints +
        manualShares.nikkiShareBasisPoints +
        manualShares.dadShareBasisPoints !==
      10_000
    )
      throw new Error("Manual profit-sharing configuration must total exactly 100%.");
    return {
      gale,
      nikki,
      dad,
      shares: {
        totalInvestorCapitalCentavos:
          currentCapital(gale.id) + currentCapital(nikki.id),
        galeCapitalCentavos: currentCapital(gale.id),
        nikkiCapitalCentavos: currentCapital(nikki.id),
        ...manualShares,
      },
    };
  }
  const matches = Array.from(expected.entries()).every(
    ([ownerId, shareBasisPoints]) =>
      latestByOwner.get(ownerId)?.shareBasisPoints === shareBasisPoints
  );
  if (!matches) {
    await db.insert(ownershipRules).values(
      Array.from(expected.entries()).map(([ownerId, shareBasisPoints]) => ({
        ownerId,
        shareBasisPoints,
        effectiveFrom: new Date(),
        createdBy: userId,
      }))
    );
    await recordAudit(
      userId,
      "configured",
      "profit_sharing",
      undefined,
      `Configured future daily gross-profit split from current capital: Gale ${(shares.galeShareBasisPoints / 100).toFixed(2)}%, Nikki ${(shares.nikkiShareBasisPoints / 100).toFixed(2)}%, Nikki's Dad 0%. Historical allocations remain unchanged.`,
      undefined,
      shares
    );
  }
  return { gale, nikki, dad, shares };
}

async function getProfitRulesForSaleDate(saleDate: Date) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const rows = await db
    .select()
    .from(ownershipRules)
    .where(lt(ownershipRules.effectiveFrom, nextDay(saleDate)))
    .orderBy(desc(ownershipRules.effectiveFrom));
  const latestByOwner = new Map<number, (typeof rows)[number]>();
  rows.forEach(rule => {
    if (!latestByOwner.has(rule.ownerId)) latestByOwner.set(rule.ownerId, rule);
  });
  const rules = Array.from(latestByOwner.values());
  const total = sum(rules.map(rule => rule.shareBasisPoints));
  if (!rules.length || total !== 10_000)
    throw new Error(
      "Active profit-sharing configuration must total exactly 100%."
    );
  return rules;
}

async function writeProfitLedgerEntries(input: {
  userId: number | null;
  saleId?: number;
  periodId?: number | null;
  entryDate: Date;
  entryType: "earned" | "distributed" | "adjustment";
  allocations: Array<{
    ownerId: number;
    amountCentavos: number;
    shareBasisPoints?: number | null;
  }>;
  description: string;
  notes?: string | null;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const created = [] as Array<{
    id: number;
    ownerId: number;
    amountCentavos: number;
    recordCode: string;
  }>;
  for (const allocation of input.allocations) {
    const pendingCode = `PROFIT-PENDING-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const inserted = await db.insert(profitLedgerEntries).values({
      recordCode: pendingCode,
      ownerId: allocation.ownerId,
      saleId: input.saleId ?? null,
      periodId: input.periodId ?? null,
      entryType: input.entryType,
      amountCentavos: allocation.amountCentavos,
      shareBasisPoints: allocation.shareBasisPoints ?? null,
      entryDate: input.entryDate,
      description: input.description,
      notes: input.notes ?? null,
      createdBy: input.userId,
    });
    const id = Number(
      (inserted as any)[0]?.insertId ?? (inserted as any).insertId
    );
    const recordCode = makeRecordCode("profit", input.entryDate, id);
    await db
      .update(profitLedgerEntries)
      .set({ recordCode })
      .where(eq(profitLedgerEntries.id, id));
    created.push({
      id,
      ownerId: allocation.ownerId,
      amountCentavos: allocation.amountCentavos,
      recordCode,
    });
  }
  return created;
}

async function backfillTransactionCodes() {
  const db = await getDb();
  if (!db) return;
  const backfill = async (
    table: any,
    dateColumn: any,
    kind: keyof typeof recordPrefix
  ) => {
    const rows = await db.select().from(table).where(isNull(table.recordCode));
    for (const row of rows as Array<any>) {
      await db
        .update(table)
        .set({
          recordCode: makeRecordCode(
            kind,
            row[dateColumn.name] ?? row.createdAt ?? new Date(),
            row.id
          ),
        })
        .where(eq(table.id, row.id));
    }
  };
  await backfill(sales, sales.saleDate, "sale");
  await backfill(
    inventoryTransactions,
    inventoryTransactions.transactionDate,
    "inventory"
  );
  await backfill(payments, payments.paymentDate, "payment");
  await backfill(
    capitalTransactions,
    capitalTransactions.transactionDate,
    "capital"
  );
  await backfill(expenses, expenses.expenseDate, "expense");
  await backfill(dailyClosings, dailyClosings.closingDate, "closing");
  await backfill(businessPeriods, businessPeriods.startDate, "period");
  await backfill(guaranteedReturns, guaranteedReturns.createdAt, "guarantee");
  const [settings] = await db.select().from(backupSettings).limit(1);
  if (!settings) await db.insert(backupSettings).values({});
}

/** Seeds only immutable opening records; it never modifies existing financial history. */
let ensureBusinessSetupInFlight: Promise<void> | null = null;

export async function ensureBusinessSetup(userId: number | null = null) {
  if (ensureBusinessSetupInFlight) return ensureBusinessSetupInFlight;
  const setupPromise = initializeBusinessSetup(userId);
  ensureBusinessSetupInFlight = setupPromise;
  try {
    await setupPromise;
  } finally {
    if (ensureBusinessSetupInFlight === setupPromise)
      ensureBusinessSetupInFlight = null;
  }
}

async function initializeBusinessSetup(userId: number | null = null) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const existing = await db.select().from(businessSettings).limit(1);
  if (existing[0]) {
    await backfillTransactionCodes();
    await ensureDailyProfitSplit(userId);
    await saveCurrentWeeklyTargetSnapshot(
      userId,
      existing[0].weeklyUnitsTarget
    );
    return;
  }

  await db.insert(businessSettings).values({
    businessName: "Buy & Sell Manager",
    boxCostCentavos: 3_500_000,
    unitsPerBox: 50,
    defaultCostPerUnitCentavos: 70_000,
    defaultSellingPriceCentavos: 73_000,
    minimumInventoryUnits: 50,
    weeklyUnitsTarget: 100,
    monthlyProfitTargetCentavos: 5_000_000,
  });
  await db
    .insert(owners)
    .values([{ name: "Gale" }, { name: "Nikki" }, { name: "Nikki's Dad" }]);
  await db.insert(operators).values({ name: "Nikki's Dad" });
  await db.insert(products).values({
    name: "Cigarettes",
    supplier: null,
    costPerUnitCentavos: 70_000,
    sellingPriceCentavos: 73_000,
    unitsPerBox: 50,
    active: true,
  });

  const [gale] = await db
    .select()
    .from(owners)
    .where(eq(owners.name, "Gale"))
    .limit(1);
  const [nikki] = await db
    .select()
    .from(owners)
    .where(eq(owners.name, "Nikki"))
    .limit(1);
  const [product] = await db
    .select()
    .from(products)
    .orderBy(asc(products.id))
    .limit(1);
  if (!gale || !nikki || !product)
    throw new Error("Initial business setup could not be completed.");

  const openingDate = new Date("2026-09-22T00:00:00.000Z");
  await db.insert(ownershipRules).values([
    {
      ownerId: gale.id,
      shareBasisPoints: 2_500,
      effectiveFrom: openingDate,
      createdBy: userId,
    },
    {
      ownerId: nikki.id,
      shareBasisPoints: 2_500,
      effectiveFrom: openingDate,
      createdBy: userId,
    },
  ]);
  await db.insert(inventoryTransactions).values({
    transactionDate: openingDate,
    productId: product.id,
    transactionType: "initial",
    unitsDelta: 200,
    costPerUnitCentavos: 70_000,
    description: "Opening inventory  -  4 boxes",
    notes: "Recorded as the opening balance.",
    createdBy: userId,
  });
  await db.insert(capitalTransactions).values([
    {
      transactionDate: openingDate,
      ownerId: gale.id,
      transactionType: "capital_contribution",
      status: "posted",
      amountCentavos: 14_000_000,
      description: "Initial capital contribution  -  4 boxes",
      notes: "Historical opening contribution.",
      createdBy: userId,
    },
    {
      transactionDate: new Date("2026-09-29T00:00:00.000Z"),
      ownerId: gale.id,
      transactionType: "capital_withdrawal",
      status: "pending",
      amountCentavos: 7_000_000,
      description: "Initial capital withdrawal",
      notes: "Planned; not yet posted.",
      createdBy: userId,
    },
  ]);
  await recordAudit(
    userId,
    "seeded",
    "business_setup",
    undefined,
    "Created opening settings, 200 units, owners, and initial capital ledger."
  );
  await backfillTransactionCodes();
  await ensureDailyProfitSplit(userId);
  await saveCurrentWeeklyTargetSnapshot(userId, 100);
}

async function ensureTransitionPeriod(userId: number | null = null) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const existing = await db
    .select()
    .from(businessPeriods)
    .where(
      and(
        eq(businessPeriods.totalStartingBoxes, 6),
        eq(businessPeriods.totalStartingUnits, 300)
      )
    )
    .orderBy(asc(businessPeriods.id))
    .limit(1);
  if (existing[0]) {
    await normalizeTransitionRecords(userId, existing[0].id);
    return existing[0];
  }
  const [gale] = await db
    .select()
    .from(owners)
    .where(eq(owners.name, "Gale"))
    .limit(1);
  const [nikki] = await db
    .select()
    .from(owners)
    .where(eq(owners.name, "Nikki"))
    .limit(1);
  const [settings] = await db.select().from(businessSettings).limit(1);
  if (!gale || !nikki || !settings)
    throw new Error(
      "Owners and settings must exist before creating the transition period."
    );
  const [periodInsert] = await db.insert(businessPeriods).values({
    name: "Period 1  -  Initial 6-Box Cycle",
    status: "open",
    startDate: new Date("2026-09-22T00:00:00.000Z"),
    totalStartingBoxes: 6,
    totalStartingUnits: 300,
    totalStartingCapitalCentavos: 21_000_000,
    notes:
      "Temporary first-week tracking period. Gale has 4 boxes; Nikki has 2 boxes.",
    createdBy: userId,
  });
  const periodId = Number(
    (periodInsert as any)[0]?.insertId ?? (periodInsert as any).insertId
  );
  await db.insert(periodOwnerTranches).values([
    {
      periodId,
      ownerId: gale.id,
      label: "Gale  -  2-box performance",
      trancheType: "performance",
      startingBoxes: 2,
      startingUnits: 100,
      startingCapitalCentavos: 7_000_000,
    },
    {
      periodId,
      ownerId: nikki.id,
      label: "Nikki  -  2-box performance",
      trancheType: "performance",
      startingBoxes: 2,
      startingUnits: 100,
      startingCapitalCentavos: 7_000_000,
    },
    {
      periodId,
      ownerId: gale.id,
      label: "Gale  -  2-box guaranteed arrangement",
      trancheType: "guarantee",
      startingBoxes: 2,
      startingUnits: 100,
      startingCapitalCentavos: 7_000_000,
    },
  ]);
  const tranches = await db
    .select()
    .from(periodOwnerTranches)
    .where(eq(periodOwnerTranches.periodId, periodId))
    .orderBy(asc(periodOwnerTranches.id));
  const guaranteeTranche = tranches.find(
    tranche => tranche.trancheType === "guarantee"
  );
  if (!guaranteeTranche)
    throw new Error("Could not create Gale's guaranteed-return tranche.");
  await db.insert(guaranteedReturns).values({
    periodId,
    trancheId: guaranteeTranche.id,
    ownerId: gale.id,
    amountCentavos: 300_000,
    status: "pending",
    notes: "Separate from actual operating gross profit.",
    createdBy: userId,
  });
  const [nikkiCapital] = await db
    .select()
    .from(capitalTransactions)
    .where(
      and(
        eq(capitalTransactions.ownerId, nikki.id),
        eq(capitalTransactions.transactionType, "capital_contribution")
      )
    )
    .limit(1);
  if (!nikkiCapital) {
    await db.insert(capitalTransactions).values({
      transactionDate: new Date("2026-09-22T00:00:00.000Z"),
      ownerId: nikki.id,
      periodId,
      transactionType: "capital_contribution",
      status: "posted",
      amountCentavos: 7_000_000,
      description: "Initial 2-box capital contribution",
      notes: "Temporary Period 1 contribution.",
      createdBy: userId,
    });
  }
  const [salesCount] = await db.select({ id: sales.id }).from(sales).limit(1);
  if (!salesCount) {
    const [product] = await db
      .select()
      .from(products)
      .where(eq(products.active, true))
      .orderBy(asc(products.id))
      .limit(1);
    if (product) {
      await db.insert(inventoryTransactions).values({
        transactionDate: new Date("2026-09-22T00:00:00.000Z"),
        productId: product.id,
        transactionType: "purchase",
        unitsDelta: 100,
        costPerUnitCentavos: settings.defaultCostPerUnitCentavos,
        description: "Transition setup  -  additional 2 boxes",
        notes:
          "Brings current opening stock from 4 boxes to 6 boxes without rewriting the historical opening record.",
        createdBy: userId,
      });
    }
  }
  await recordAudit(
    userId,
    "created",
    "business_period",
    periodId,
    "Created Period 1 transition tracking with 4-box performance scope and Gale guarantee."
  );
  return {
    id: periodId,
    name: "Period 1  -  Initial 6-Box Cycle",
    status: "open" as const,
  };
}

async function normalizeTransitionRecords(
  userId: number | null,
  canonicalPeriodId: number
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const duplicatePeriods = await db
    .select()
    .from(businessPeriods)
    .where(
      and(
        eq(businessPeriods.status, "open"),
        eq(businessPeriods.totalStartingBoxes, 6),
        eq(businessPeriods.totalStartingUnits, 300)
      )
    )
    .orderBy(asc(businessPeriods.id));
  for (const duplicate of duplicatePeriods.filter(
    period => period.id !== canonicalPeriodId
  )) {
    const notes = `${duplicate.notes ?? ""}${duplicate.notes ? "\n" : ""}Superseded duplicate setup record; retained for audit history.`;
    await db
      .update(businessPeriods)
      .set({ status: "closed", endDate: new Date(), notes, updatedBy: userId })
      .where(eq(businessPeriods.id, duplicate.id));
    await recordAudit(
      userId,
      "superseded",
      "business_period",
      duplicate.id,
      "Superseded duplicate 6-box setup record without deleting historical rows."
    );
  }
  const [correction] = await db
    .select()
    .from(inventoryTransactions)
    .where(
      eq(
        inventoryTransactions.description,
        "Correction - remove duplicated transition setup stock"
      )
    )
    .limit(1);
  if (correction) return;
  const [product] = await db
    .select()
    .from(products)
    .where(eq(products.active, true))
    .orderBy(asc(products.id))
    .limit(1);
  if (!product)
    throw new Error(
      "Active product is unavailable while correcting inventory."
    );
  const correctionDate = new Date("2026-09-22T12:00:00.000Z");
  const inserted = await db.insert(inventoryTransactions).values({
    transactionDate: correctionDate,
    productId: product.id,
    transactionType: "adjustment",
    unitsDelta: -100,
    costPerUnitCentavos: product.costPerUnitCentavos,
    description: "Correction - remove duplicated transition setup stock",
    notes:
      "Retained adjustment correcting a duplicate transition setup purchase. Current stock is 6 boxes / 300 units.",
    createdBy: userId,
  });
  const id = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  await db
    .update(inventoryTransactions)
    .set({
      recordCode: makeRecordCode("inventory", correctionDate, id),
      updatedBy: userId,
    })
    .where(eq(inventoryTransactions.id, id));
  await recordAudit(
    userId,
    "corrected",
    "inventory",
    id,
    "Corrected duplicate transition stock. Current inventory is 6 boxes / 300 units; original rows were retained."
  );
}

export async function getSetupData(userId: number) {
  await ensureBusinessSetup(userId);
  await ensureTransitionPeriod(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [
    settingsRows,
    ownerRows,
    operatorRows,
    productRows,
    ruleRows,
    periodRows,
    trancheRows,
    returnRows,
  ] = await Promise.all([
    db.select().from(businessSettings).limit(1),
    db.select().from(owners).orderBy(asc(owners.id)),
    db
      .select()
      .from(operators)
      .where(eq(operators.active, true))
      .orderBy(asc(operators.name)),
    db
      .select()
      .from(products)
      .where(eq(products.active, true))
      .orderBy(asc(products.id)),
    db
      .select()
      .from(ownershipRules)
      .orderBy(desc(ownershipRules.effectiveFrom)),
    db.select().from(businessPeriods).orderBy(desc(businessPeriods.startDate)),
    db.select().from(periodOwnerTranches).orderBy(asc(periodOwnerTranches.id)),
    db
      .select()
      .from(guaranteedReturns)
      .orderBy(desc(guaranteedReturns.updatedAt)),
  ]);
  return {
    settings: settingsRows[0],
    owners: ownerRows,
    operators: operatorRows,
    products: productRows,
    ownershipRules: ruleRows,
    businessPeriods: periodRows,
    periodOwnerTranches: trancheRows,
    guaranteedReturns: returnRows,
  };
}

export function startOfMondayUtc(value: Date) {
  const today = dayStart(value);
  const day = today.getUTCDay();
  const mondayOffset = day === 0 ? -6 : 1 - day;
  return new Date(today.getTime() + mondayOffset * 86_400_000);
}

export function getMondayWeekRanges(value: Date) {
  const currentWeekStart = startOfMondayUtc(value);
  const currentWeekEnd = nextDay(dayStart(value));
  const previousWeekEnd = currentWeekStart;
  const previousWeekStart = new Date(
    previousWeekEnd.getTime() - 7 * 86_400_000
  );
  return {
    currentWeekStart,
    currentWeekEnd,
    previousWeekStart,
    previousWeekEnd,
  };
}

export function calculateWeeklyUnitComparison(
  currentUnitsSold: number,
  previousUnitsSold: number
) {
  const unitsDelta = currentUnitsSold - previousUnitsSold;
  return {
    currentUnitsSold,
    previousUnitsSold,
    unitsDelta,
    percentChange:
      previousUnitsSold === 0 ? null : (unitsDelta / previousUnitsSold) * 100,
  };
}

async function saveCurrentWeeklyTargetSnapshot(
  userId: number | null,
  targetUnits: number,
  now = businessNow()
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const weekStartDate = startOfMondayUtc(now);
  const [existing] = await db
    .select()
    .from(weeklyTargetSnapshots)
    .where(eq(weeklyTargetSnapshots.weekStartDate, weekStartDate))
    .limit(1);
  if (!existing) {
    await db.insert(weeklyTargetSnapshots).values({
      weekStartDate,
      targetUnits,
      createdBy: userId,
      updatedBy: userId,
    });
  } else if (existing.targetUnits !== targetUnits) {
    await db
      .update(weeklyTargetSnapshots)
      .set({ targetUnits, updatedBy: userId })
      .where(eq(weeklyTargetSnapshots.id, existing.id));
  }
}

type WeeklyReportSale = Pick<
  typeof sales.$inferSelect,
  "saleDate" | "unitsSold" | "grossProfitCentavos" | "isVoided"
>;
type WeeklyTargetSnapshot = Pick<
  typeof weeklyTargetSnapshots.$inferSelect,
  "weekStartDate" | "targetUnits"
>;

export function calculateWeeklyReportHistory(input: {
  now: Date;
  sales: WeeklyReportSale[];
  targets: WeeklyTargetSnapshot[];
  currentTargetUnits: number;
  weeks?: number;
}) {
  const currentWeekStart = startOfMondayUtc(input.now);
  const currentDataEnd = nextDay(dayStart(input.now));
  const weekCount = Math.min(52, Math.max(1, input.weeks ?? 12));
  const targetsByWeek = new Map(
    input.targets.map(target => [
      dayKey(startOfMondayUtc(target.weekStartDate)),
      target.targetUnits,
    ])
  );
  return Array.from({ length: weekCount }, (_, index) => {
    const weekStartDate = new Date(
      currentWeekStart.getTime() - index * 7 * 86_400_000
    );
    const weekEndExclusive = new Date(weekStartDate.getTime() + 7 * 86_400_000);
    const dataEndExclusive = index === 0 ? currentDataEnd : weekEndExclusive;
    const weekSales = input.sales.filter(
      sale =>
        !sale.isVoided &&
        sale.saleDate >= weekStartDate &&
        sale.saleDate < dataEndExclusive
    );
    const unitsSold = sum(weekSales.map(sale => sale.unitsSold));
    const targetUnits =
      targetsByWeek.get(dayKey(weekStartDate)) ??
      (index === 0 ? input.currentTargetUnits : null);
    const completionPercent = targetUnits
      ? (unitsSold / targetUnits) * 100
      : null;
    return {
      weekStartDate: dayKey(weekStartDate),
      weekEndDate: dayKey(new Date(weekEndExclusive.getTime() - 86_400_000)),
      isCurrent: index === 0,
      targetUnits,
      unitsSold,
      unitsRemaining:
        targetUnits === null ? null : Math.max(0, targetUnits - unitsSold),
      completionPercent,
      targetReached: targetUnits === null ? null : unitsSold >= targetUnits,
      profitEarnedCentavos: sum(
        weekSales.map(sale => sale.grossProfitCentavos)
      ),
    };
  }).filter(
    week =>
      week.isCurrent ||
      week.targetUnits !== null ||
      week.unitsSold !== 0 ||
      week.profitEarnedCentavos !== 0
  );
}

type BusinessAlertSale = Pick<
  typeof sales.$inferSelect,
  "saleDate" | "cashVarianceCentavos" | "isVoided"
>;

export function calculateBusinessAlerts(input: {
  now: Date;
  sales: BusinessAlertSale[];
  currentWeekUnitsSold: number;
  weeklyTargetUnits: number;
  currentMonthNetProfitCentavos?: number;
  monthlyProfitTargetCentavos?: number;
}) {
  const recentStart = new Date(dayStart(input.now).getTime() - 29 * 86_400_000);
  const recentEnd = nextDay(dayStart(input.now));
  const shortageSales = input.sales
    .filter(
      sale =>
        !sale.isVoided &&
        sale.cashVarianceCentavos < 0 &&
        sale.saleDate >= recentStart &&
        sale.saleDate < recentEnd
    )
    .sort((left, right) => right.saleDate.getTime() - left.saleDate.getTime());
  const alerts: Array<{
    id: string;
    kind: "cash_shortage" | "goal_reached";
    tone: "warning" | "success";
    title: string;
    message: string;
    date: string;
  }> = [];
  if (shortageSales.length) {
    const shortageCentavos = sum(
      shortageSales.map(sale => Math.abs(sale.cashVarianceCentavos))
    );
    const formattedShortage = (shortageCentavos / 100).toLocaleString("en-PH", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
    alerts.push({
      id: `cash-shortage-${dayKey(shortageSales[0].saleDate)}-${shortageSales.length}`,
      kind: "cash_shortage",
      tone: "warning",
      title: "Cash shortage needs review",
      message: `${shortageSales.length} active ${shortageSales.length === 1 ? "sale is" : "sales are"} short by ₱${formattedShortage} in the last 30 days.`,
      date: dayKey(shortageSales[0].saleDate),
    });
  }
  if (
    input.weeklyTargetUnits > 0 &&
    input.currentWeekUnitsSold >= input.weeklyTargetUnits
  ) {
    alerts.push({
      id: `goal-reached-${dayKey(startOfMondayUtc(input.now))}`,
      kind: "goal_reached",
      tone: "success",
      title: "Weekly goal reached",
      message: `${input.currentWeekUnitsSold.toLocaleString("en-PH")} units sold against the ${input.weeklyTargetUnits.toLocaleString("en-PH")} target.`,
      date: dayKey(input.now),
    });
  }
  if (
    (input.monthlyProfitTargetCentavos ?? 0) > 0 &&
    (input.currentMonthNetProfitCentavos ?? 0) >=
      (input.monthlyProfitTargetCentavos ?? 0)
  ) {
    alerts.push({
      id: `monthly-profit-goal-reached-${dayKey(input.now).slice(0, 7)}`,
      kind: "goal_reached",
      tone: "success",
      title: "Monthly profit goal reached",
      message:
        "Congratulations! You reached this month’s profit goal. Keep going — you can build something even bigger together.",
      date: dayKey(input.now),
    });
  }
  return alerts;
}

function rangeFor(
  period: "today" | "week" | "month" | "quarter" | "year",
  now = new Date()
) {
  const today = dayStart(now);
  if (period === "today") return { start: today, end: nextDay(today) };
  if (period === "week") {
    const start = startOfMondayUtc(today);
    return { start, end: nextDay(today) };
  }
  if (period === "month")
    return {
      start: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)),
      end: nextDay(today),
    };
  if (period === "quarter") {
    const firstMonth = Math.floor(today.getUTCMonth() / 3) * 3;
    return {
      start: new Date(Date.UTC(today.getUTCFullYear(), firstMonth, 1)),
      end: nextDay(today),
    };
  }
  return {
    start: new Date(Date.UTC(today.getUTCFullYear(), 0, 1)),
    end: nextDay(today),
  };
}

function periodMetrics(
  saleRows: Array<typeof sales.$inferSelect>,
  expenseRows: Array<typeof expenses.$inferSelect>,
  start: Date,
  end: Date
) {
  const scopedSales = saleRows.filter(
    sale => !sale.isVoided && sale.saleDate >= start && sale.saleDate < end
  );
  const scopedExpenses = expenseRows.filter(
    expense => expense.expenseDate >= start && expense.expenseDate < end
  );
  const revenueCentavos = sum(
    scopedSales.map(sale => sale.expectedRevenueCentavos)
  );
  const cogsCentavos = sum(scopedSales.map(sale => sale.cogsCentavos));
  const grossProfitCentavos = sum(
    scopedSales.map(sale => sale.grossProfitCentavos)
  );
  const unitsSold = sum(scopedSales.map(sale => sale.unitsSold));
  const expensesCentavos = sum(
    scopedExpenses.map(expense => expense.amountCentavos)
  );
  const dayCount = Math.max(
    1,
    Math.ceil((end.getTime() - start.getTime()) / 86_400_000)
  );
  const byDay = new Map<string, number>();
  scopedSales.forEach(sale =>
    byDay.set(
      dayKey(sale.saleDate),
      (byDay.get(dayKey(sale.saleDate)) ?? 0) + sale.unitsSold
    )
  );
  const dailyUnits = Array.from(byDay.values());
  return {
    unitsSold,
    revenueCentavos,
    cogsCentavos,
    grossProfitCentavos,
    expensesCentavos,
    netProfitCentavos: grossProfitCentavos - expensesCentavos,
    cashCollectedCentavos: sum(
      scopedSales.map(sale => sale.cashCollectedCentavos)
    ),
    cashVarianceCentavos: sum(
      scopedSales.map(sale => sale.cashVarianceCentavos)
    ),
    averageUnitsPerDay: unitsSold / dayCount,
    averageRevenuePerDay: revenueCentavos / dayCount,
    averageProfitPerDay: grossProfitCentavos / dayCount,
    grossMarginPercent:
      revenueCentavos === 0 ? 0 : (grossProfitCentavos / revenueCentavos) * 100,
    bestDayUnits: dailyUnits.length ? Math.max(...dailyUnits) : 0,
    worstDayUnits: dailyUnits.length ? Math.min(...dailyUnits) : 0,
  };
}

function dailyPeriodSeries(
  saleRows: Array<typeof sales.$inferSelect>,
  start: Date,
  endExclusive: Date
) {
  const days = Math.max(
    1,
    Math.ceil((endExclusive.getTime() - start.getTime()) / 86_400_000)
  );
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(start.getTime() + index * 86_400_000);
    const daySales = saleRows.filter(
      sale => !sale.isVoided && dayKey(sale.saleDate) === dayKey(date)
    );
    return {
      date: dayKey(date),
      units: sum(daySales.map(sale => sale.unitsSold)),
      revenueCentavos: sum(daySales.map(sale => sale.expectedRevenueCentavos)),
    };
  });
}

export async function getDashboardRangeData(
  userId: number,
  startDateValue: string,
  endDateValue: string
) {
  await ensureBusinessSetup(userId);
  await ensureDailyReportingReadModel(userId);
  const start = dayStart(dateAtNoonUtc(startDateValue));
  const endDate = dayStart(dateAtNoonUtc(endDateValue));
  const endExclusive = nextDay(endDate);
  const dayCount = Math.ceil(
    (endExclusive.getTime() - start.getTime()) / 86_400_000
  );
  if (start > endDate)
    throw new Error("The custom range must end on or after its start date.");
  if (dayCount > 366)
    throw new Error("Custom ranges can cover up to 366 days.");
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const summaryRows = await db
    .select()
    .from(dailyReportSummaries)
    .where(
      and(
        gte(dailyReportSummaries.summaryDate, start),
        lt(dailyReportSummaries.summaryDate, endExclusive)
      )
    )
    .orderBy(asc(dailyReportSummaries.summaryDate));
  const summaryByDay = new Map(
    summaryRows.map(row => [dayKey(row.summaryDate), row])
  );
  return {
    startDate: dayKey(start),
    endDate: dayKey(endDate),
    metrics: summaryMetrics(summaryRows, dayCount),
    salesByDay: Array.from({ length: dayCount }, (_, index) => {
      const date = new Date(start.getTime() + index * 86_400_000);
      const row = summaryByDay.get(dayKey(date));
      return {
        date: dayKey(date),
        units: row?.unitsSold ?? 0,
        revenueCentavos: row?.revenueCentavos ?? 0,
      };
    }),
  };
}

export async function getDashboardData(userId: number) {
  await ensureBusinessSetup(userId);
  await ensureTransitionPeriod(userId);
  await ensureDailyReportingReadModel(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const now = businessNow();
  const todayStart = dayStart(now);
  const currentYearStart = new Date(
    Date.UTC(now.getUTCFullYear(), 0, 1)
  );
  const reportStart = new Date(
    startOfMondayUtc(now).getTime() - 52 * 7 * 86_400_000
  );
  const [
    settingsRows,
    cashReconciliationRows,
    salesRows,
    inventoryRows,
    expenseRows,
    ownerRows,
    capitalRows,
    allocationRows,
    profitLedgerRows,
    productRows,
    closingRows,
    periodRows,
    weeklyTargetRows,
    summaryRows,
  ] = await Promise.all([
    db.select().from(businessSettings).limit(1),
    db
      .select()
      .from(cashReconciliations)
      .orderBy(
        desc(cashReconciliations.reconciliationDate),
        desc(cashReconciliations.id)
      )
      .limit(1),
    db.select().from(sales).orderBy(desc(sales.saleDate)),
    db
      .select()
      .from(inventoryTransactions)
      .orderBy(desc(inventoryTransactions.transactionDate)),
    db.select().from(expenses).orderBy(desc(expenses.expenseDate)),
    db.select().from(owners).orderBy(asc(owners.id)),
    db
      .select()
      .from(capitalTransactions)
      .orderBy(desc(capitalTransactions.transactionDate)),
    db.select().from(profitAllocations),
    db
      .select()
      .from(profitLedgerEntries)
      .orderBy(desc(profitLedgerEntries.entryDate)),
    db
      .select()
      .from(products)
      .where(eq(products.active, true))
      .orderBy(asc(products.id)),
    db
      .select()
      .from(dailyClosings)
      .orderBy(desc(dailyClosings.closingDate))
      .limit(10),
    db.select().from(businessPeriods).orderBy(asc(businessPeriods.startDate)),
    db
      .select()
      .from(weeklyTargetSnapshots)
      .orderBy(desc(weeklyTargetSnapshots.weekStartDate))
      .limit(52),
    db
      .select()
      .from(dailyReportSummaries)
      .where(
        and(
          gte(
            dailyReportSummaries.summaryDate,
            reportStart < currentYearStart ? reportStart : currentYearStart
          ),
          lt(dailyReportSummaries.summaryDate, nextDay(todayStart))
        )
      )
      .orderBy(asc(dailyReportSummaries.summaryDate)),
  ]);
  const settings = settingsRows[0];
  const product = productRows[0];
  if (!settings || !product)
    throw new Error("Business settings are incomplete.");
  const todayRange = rangeFor("today", now);
  const weekRanges = getMondayWeekRanges(now);
  const weekRange = {
    start: weekRanges.currentWeekStart,
    end: weekRanges.currentWeekEnd,
  };
  const monthRange = rangeFor("month", now);
  const quarterRange = rangeFor("quarter", now);
  const yearRange = rangeFor("year", now);
  const summariesInRange = (range: { start: Date; end: Date }) =>
    summaryRows.filter(
      row => row.summaryDate >= range.start && row.summaryDate < range.end
    );
  const currentInventoryRows = inventoryRows.filter(
    row => row.transactionDate < nextDay(dayStart(now))
  );
  const variantInventory = calculateVariantInventorySummary({
    products: productRows,
    inventory: currentInventoryRows,
    asOf: now,
    excludeProductId: product.id,
  });
  const inventoryUnits = sum(currentInventoryRows.map(row => row.unitsDelta));
  const inventoryValueCentavos = calculateInventoryValue(
    inventoryUnits,
    settings.defaultCostPerUnitCentavos
  );
  const variantInventoryValueCentavos = sum(
    variantInventory.map(item => item.inventoryValueCentavos)
  );
  const hasNamedVariantStock = variantInventory.some(item => item.units > 0);
  const retainedCash = calculateRetainedCashBalance({
    sales: salesRows,
    expenses: expenseRows,
    inventory: currentInventoryRows,
    capital: capitalRows,
    profitLedger: profitLedgerRows,
  });
  const cashReconciliation = cashReconciliationRows[0];
  const nextBoxFund = cashReconciliation
    ? calculateCashBasedNextBoxFund({
        openingCashCentavos: cashReconciliation.amountCentavos,
        baselineCreatedAt: cashReconciliation.createdAt,
        sales: salesRows,
        inventory: currentInventoryRows,
        expenses: expenseRows,
        profitLedger: profitLedgerRows,
        capital: capitalRows,
      })
    : calculateCurrentNextBoxFundBalance({
        sales: salesRows,
        inventory: currentInventoryRows,
      });
  const todayMetrics = summaryMetrics(
    summariesInRange(todayRange),
    daysInRange(todayRange.start, todayRange.end)
  );
  const nextBoxFundToday = calculateTodayNextBoxFundBalance({
    todayCogsRecoveredCentavos: todayMetrics.cogsCentavos,
    todayStart: todayRange.start,
    todayEnd: todayRange.end,
    sales: salesRows,
    inventory: currentInventoryRows,
  });
  const receivables: never[] = [];
  const outstandingReceivablesCentavos = 0;
  const weekMetrics = summaryMetrics(
    summariesInRange(weekRange),
    daysInRange(weekRange.start, weekRange.end)
  );
  const previousWeekMetrics = summaryMetrics(
    summariesInRange({
      start: weekRanges.previousWeekStart,
      end: weekRanges.previousWeekEnd,
    }),
    daysInRange(weekRanges.previousWeekStart, weekRanges.previousWeekEnd)
  );
  const weeklyComparison = calculateWeeklyUnitComparison(
    weekMetrics.unitsSold,
    previousWeekMetrics.unitsSold
  );
  const weeklyReportHistory = calculateWeeklyReportHistoryFromSummaries({
    now,
    summaries: summaryRows,
    targets: weeklyTargetRows,
    currentTargetUnits: settings.weeklyUnitsTarget,
    weeks: 12,
  });
  const monthMetrics = summaryMetrics(
    summariesInRange(monthRange),
    daysInRange(monthRange.start, monthRange.end)
  );
  const alerts = calculateBusinessAlerts({
    now,
    sales: salesRows,
    currentWeekUnitsSold: weekMetrics.unitsSold,
    weeklyTargetUnits: settings.weeklyUnitsTarget,
    currentMonthNetProfitCentavos: monthMetrics.netProfitCentavos,
    monthlyProfitTargetCentavos: settings.monthlyProfitTargetCentavos,
  });
  const recent30 = summaryMetrics(
    summariesInRange({
      start: new Date(todayRange.start.getTime() - 29 * 86_400_000),
      end: todayRange.end,
    }),
    daysInRange(
      new Date(todayRange.start.getTime() - 29 * 86_400_000),
      todayRange.end
    )
  );
  const salesByWeek = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(weekRange.start.getTime() + index * 86_400_000);
    const daySummary = summaryRows.find(
      row => dayKey(row.summaryDate) === dayKey(date)
    );
    return {
      date: dayKey(date),
      units: daySummary?.unitsSold ?? 0,
      revenueCentavos: daySummary?.revenueCentavos ?? 0,
    };
  });
  const monthLabels = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const salesByMonth = Array.from({ length: 12 }, (_, monthIndex) => {
    const start = new Date(Date.UTC(now.getUTCFullYear(), monthIndex, 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), monthIndex + 1, 1));
    const monthSummaries = summaryRows.filter(
      row => row.summaryDate >= start && row.summaryDate < end
    );
    return {
      date: dayKey(start),
      label: monthLabels[monthIndex],
      units: sum(monthSummaries.map(row => row.unitsSold)),
      revenueCentavos: sum(monthSummaries.map(row => row.revenueCentavos)),
    };
  });
  const ownerSummaries = ownerRows.map(owner => {
    const ownerCapital = capitalRows.filter(
      item => item.ownerId === owner.id && item.status === "posted"
    );
    const contributions = sum(
      ownerCapital
        .filter(item => item.transactionType === "capital_contribution")
        .map(item => item.amountCentavos)
    );
    const withdrawals = sum(
      ownerCapital
        .filter(item => item.transactionType === "capital_withdrawal")
        .map(item => item.amountCentavos)
    );
    const ledgerEntries = profitLedgerRows.filter(
      item => item.ownerId === owner.id
    );
    const earnedProfit = sum(
      ledgerEntries
        .filter(
          item => item.entryType === "earned" || item.entryType === "adjustment"
        )
        .map(item => item.amountCentavos)
    );
    const distributedProfit = sum(
      ledgerEntries
        .filter(item => item.entryType === "distributed")
        .map(item => item.amountCentavos)
    );
    const legacyAllocatedProfit = sum(
      allocationRows
        .filter(item => item.ownerId === owner.id)
        .map(item => item.allocatedProfitCentavos)
    );
    const allocatedProfit = earnedProfit || legacyAllocatedProfit;
    const distributions = distributedProfit;
    return {
      ...owner,
      capitalContributedCentavos: contributions,
      capitalWithdrawnCentavos: withdrawals,
      currentCapitalCentavos: contributions - withdrawals,
      allocatedProfitCentavos: allocatedProfit,
      profitDistributedCentavos: distributions,
      undistributedProfitCentavos: allocatedProfit - distributions,
      totalReceivedCentavos: withdrawals + distributions,
      economicInterestCentavos:
        contributions - withdrawals + allocatedProfit - distributions,
    };
  });
  const totalOwnerCapitalCentavos = sum(
    ownerSummaries.map(owner => owner.currentCapitalCentavos)
  );
  const currentPositionUsesCashReconciliation =
    Boolean(cashReconciliation) && !hasNamedVariantStock;
  const currentPositionInventoryValueCentavos =
    hasNamedVariantStock
      ? variantInventoryValueCentavos
      : currentPositionUsesCashReconciliation
      ? calculateCurrentPositionInventoryValue({
          ownerCapitalCentavos: totalOwnerCapitalCentavos,
          actualCashCentavos: nextBoxFund.availableCentavos,
          fallbackInventoryValueCentavos: inventoryValueCentavos,
        })
      : inventoryValueCentavos;
  const businessPosition = calculateBusinessPosition({
    inventoryUnits,
    unitsPerBox: settings.unitsPerBox,
    costPerUnitCentavos: settings.defaultCostPerUnitCentavos,
    ownerCapitalCentavos: totalOwnerCapitalCentavos,
    inventoryValueOverrideCentavos: currentPositionInventoryValueCentavos,
  });
  const capitalBalancedNextBoxFundCentavos =
    calculateCapitalBalancedNextBoxFund({
      ownerCapitalCentavos: totalOwnerCapitalCentavos,
      inventoryValueCentavos: currentPositionInventoryValueCentavos,
    });
  const capitalBalancedInventoryTrace = calculateCapitalBalancedInventoryTrace({
    ownerCapitalCentavos: totalOwnerCapitalCentavos,
    costPerUnitCentavos: settings.defaultCostPerUnitCentavos,
    inventory: currentInventoryRows.map(row => ({
      ...row,
      productName:
        productRows.find(productRow => productRow.id === row.productId)?.name ??
        null,
    })),
  });
  const capitalReconciliationDeltaCentavos =
    currentPositionInventoryValueCentavos +
    capitalBalancedNextBoxFundCentavos -
    totalOwnerCapitalCentavos;
  const weeklyCapitalPositionHistory = calculateWeeklyCapitalPositionHistoryFromSummaries({
    now,
    weeks: 8,
    unitsPerBox: settings.unitsPerBox,
    costPerUnitCentavos: settings.defaultCostPerUnitCentavos,
    inventory: currentInventoryRows,
    summaries: summaryRows,
  });
  const totalProfitEarnedCentavos = sum(
    ownerSummaries.map(owner => owner.allocatedProfitCentavos)
  );
  const totalProfitDistributedCentavos = sum(
    ownerSummaries.map(owner => owner.profitDistributedCentavos)
  );
  const totalProfitOwedCentavos =
    totalProfitEarnedCentavos - totalProfitDistributedCentavos;
  const profitDistributedThisWeekCentavos = sum(
    profitLedgerRows
      .filter(
        entry =>
          entry.entryType === "distributed" &&
          entry.entryDate >= weekRange.start &&
          entry.entryDate < weekRange.end
      )
      .map(entry => entry.amountCentavos)
  );
  const salesVelocity = recent30.unitsSold / 30;
  const estimatedDaysUntilStockout =
    salesVelocity > 0 ? inventoryUnits / salesVelocity : null;
  const insights: Array<{ tone: "good" | "watch" | "neutral"; text: string }> =
    [];
  if (inventoryUnits <= settings.minimumInventoryUnits)
    insights.push({
      tone: "watch",
      text: `RESTOCK NEEDED  -  ${inventoryUnits} units remain, at or below your ${settings.minimumInventoryUnits}-unit minimum.`,
    });
  if (estimatedDaysUntilStockout !== null)
    insights.push({
      tone: estimatedDaysUntilStockout < 7 ? "watch" : "neutral",
      text: `At the recent pace of ${salesVelocity.toFixed(1)} units/day, inventory may last about ${estimatedDaysUntilStockout.toFixed(1)} days.`,
    });
  if (monthMetrics.cashVarianceCentavos !== 0)
    insights.push({
      tone: "watch",
      text: `This month’s cash collected differs from expected sales by ${monthMetrics.cashVarianceCentavos < 0 ? "−" : "+"}₱${(Math.abs(monthMetrics.cashVarianceCentavos) / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })}. Review the cash variance note.`,
    });
  if (!insights.length)
    insights.push({
      tone: "good",
      text: "Your opening inventory and ledgers are reconciled. Record the next daily sale to begin tracking performance.",
    });

  return {
    settings,
    product,
    variantInventory,
    inventoryUnits,
    inventoryBoxes: inventoryUnits / settings.unitsPerBox,
    inventoryValueCentavos: currentPositionInventoryValueCentavos,
    variantInventoryValueCentavos,
    inventoryValueUsesCurrentPosition: currentPositionUsesCashReconciliation,
    retainedCash,
    operatingCash: retainedCash,
    nextBoxFund,
    nextBoxFundCentavos: capitalBalancedNextBoxFundCentavos,
    capitalBalancedNextBoxFundCentavos,
    actualCashNextBoxFundCentavos: nextBoxFund.availableCentavos,
    nextBoxFundCashVarianceCentavos:
      nextBoxFund.availableCentavos - capitalBalancedNextBoxFundCentavos,
    capitalReconciliationDeltaCentavos,
    capitalReconciled: Math.abs(capitalReconciliationDeltaCentavos) <= 1,
    weeklyCapitalPositionHistory,
    // The primary fund carries forward across days; retain the daily diagnostic separately.
    nextBoxFundTodayCentavos: nextBoxFundToday.availableCentavos,
    nextBoxFundToday,
    capitalBalancedInventoryTrace,
    inventoryHistoryByDay: groupCapitalBalancedInventoryTraceByDay(
      capitalBalancedInventoryTrace
    ),
    cashReconciliation: cashReconciliation
      ? {
          recordCode: cashReconciliation.recordCode,
          reconciliationDate: cashReconciliation.reconciliationDate,
          amountCentavos: cashReconciliation.amountCentavos,
        }
      : null,
    businessPosition,
    totalOwnerCapitalCentavos,
    capitalDeployedCentavos: businessPosition.capitalDeployedCentavos,
    capitalDeploymentPercent: businessPosition.capitalDeploymentPercent,
    totalProfitEarnedCentavos,
    totalProfitDistributedCentavos,
    totalProfitOwedCentavos,
    profitDistributedThisWeekCentavos,
    outstandingReceivablesCentavos,
    salesVelocity,
    estimatedDaysUntilStockout,
    periods: {
      today: todayMetrics,
      week: weekMetrics,
      previousWeek: previousWeekMetrics,
      month: monthMetrics,
      quarter: summaryMetrics(
        summariesInRange(quarterRange),
        daysInRange(quarterRange.start, quarterRange.end)
      ),
      year: summaryMetrics(
        summariesInRange(yearRange),
        daysInRange(yearRange.start, yearRange.end)
      ),
    },
    weeklyComparison: {
      ...weeklyComparison,
      currentWeekStartDate: dayKey(weekRanges.currentWeekStart),
      currentWeekEndDate: dayKey(
        new Date(weekRanges.currentWeekEnd.getTime() - 86_400_000)
      ),
      previousWeekStartDate: dayKey(weekRanges.previousWeekStart),
      previousWeekEndDate: dayKey(
        new Date(weekRanges.previousWeekEnd.getTime() - 86_400_000)
      ),
    },
    weeklyReportHistory,
    alerts,
    ownerSummaries,
    salesByDay: salesByWeek,
    salesByWeek,
    salesByMonth,
    insights,
    recentSales: salesRows.slice(0, 12).map(row => ({
      ...row,
      productName:
        productRows.find(productRow => productRow.id === row.productId)?.name ??
        "Unknown variant",
    })),
    recentInventory: currentInventoryRows.slice(0, 12),
    receivables,
    capitalTransactions: capitalRows.slice(0, 12),
    recentProfitEntries: profitLedgerRows.slice(0, 18),
    expenses: expenseRows.slice(0, 12),
    recentClosings: closingRows,
  };
}

export async function getTransitionReport(userId: number) {
  await ensureBusinessSetup(userId);
  const period = await ensureTransitionPeriod(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [
    periodRows,
    trancheRows,
    ownerRows,
    saleRows,
    capitalRows,
    returnRows,
    inventoryRows,
  ] = await Promise.all([
    db
      .select()
      .from(businessPeriods)
      .where(eq(businessPeriods.id, period.id))
      .limit(1),
    db
      .select()
      .from(periodOwnerTranches)
      .where(eq(periodOwnerTranches.periodId, period.id))
      .orderBy(asc(periodOwnerTranches.id)),
    db.select().from(owners).orderBy(asc(owners.id)),
    db
      .select()
      .from(sales)
      .where(eq(sales.periodId, period.id))
      .orderBy(asc(sales.saleDate)),
    db
      .select()
      .from(capitalTransactions)
      .where(eq(capitalTransactions.periodId, period.id))
      .orderBy(asc(capitalTransactions.transactionDate)),
    db
      .select()
      .from(guaranteedReturns)
      .where(eq(guaranteedReturns.periodId, period.id))
      .orderBy(desc(guaranteedReturns.updatedAt)),
    db
      .select()
      .from(inventoryTransactions)
      .orderBy(asc(inventoryTransactions.transactionDate)),
  ]);
  const currentPeriod = periodRows[0];
  if (!currentPeriod) throw new Error("Transition period is unavailable.");
  const performanceTranches = trancheRows.filter(
    tranche => tranche.trancheType === "performance"
  );
  const summarize = (trancheIds: number[], ownerId?: number) => {
    const scopedSales = saleRows.filter(
      sale => !sale.isVoided && trancheIds.includes(sale.periodTrancheId ?? -1)
    );
    const scopedCapital = capitalRows.filter(
      item => ownerId === undefined || item.ownerId === ownerId
    );
    const startingBoxes = sum(
      trancheRows
        .filter(tranche => trancheIds.includes(tranche.id))
        .map(tranche => tranche.startingBoxes)
    );
    const startingUnits = sum(
      trancheRows
        .filter(tranche => trancheIds.includes(tranche.id))
        .map(tranche => tranche.startingUnits)
    );
    const startingCapitalCentavos = sum(
      trancheRows
        .filter(tranche => trancheIds.includes(tranche.id))
        .map(tranche => tranche.startingCapitalCentavos)
    );
    const capitalWithdrawnCentavos = sum(
      scopedCapital
        .filter(
          item =>
            item.transactionType === "capital_withdrawal" &&
            item.status === "posted"
        )
        .map(item => item.amountCentavos)
    );
    const profitDistributedCentavos = sum(
      scopedCapital
        .filter(
          item =>
            item.transactionType === "profit_distribution" &&
            item.status === "posted"
        )
        .map(item => item.amountCentavos)
    );
    const unitsSold = sum(scopedSales.map(sale => sale.unitsSold));
    return {
      startingBoxes,
      startingCapitalCentavos,
      startingUnits,
      unitsSold,
      revenueCentavos: sum(
        scopedSales.map(sale => sale.expectedRevenueCentavos)
      ),
      cogsCentavos: sum(scopedSales.map(sale => sale.cogsCentavos)),
      grossProfitCentavos: sum(
        scopedSales.map(sale => sale.grossProfitCentavos)
      ),
      cashCollectedCentavos: sum(
        scopedSales.map(sale => sale.cashCollectedCentavos)
      ),
      outstandingReceivablesCentavos: 0,
      capitalWithdrawnCentavos,
      profitDistributedCentavos,
      remainingInventoryUnits: Math.max(startingUnits - unitsSold, 0),
    };
  };
  const galeTranche = performanceTranches.find(
    tranche =>
      ownerRows.find(owner => owner.id === tranche.ownerId)?.name === "Gale"
  );
  const nikkiTranche = performanceTranches.find(
    tranche =>
      ownerRows.find(owner => owner.id === tranche.ownerId)?.name === "Nikki"
  );
  const gale = galeTranche
    ? summarize([galeTranche.id], galeTranche.ownerId)
    : summarize([]);
  const nikki = nikkiTranche
    ? summarize([nikkiTranche.id], nikkiTranche.ownerId)
    : summarize([]);
  const combined = summarize(performanceTranches.map(tranche => tranche.id));
  const guarantee = returnRows[0]
    ? {
        ...returnRows[0],
        ownerName:
          ownerRows.find(owner => owner.id === returnRows[0].ownerId)?.name ??
          "",
      }
    : null;
  const actualApplicableProfitCentavos = gale.grossProfitCentavos;
  const withdrawal = calculateTransitionWithdrawal(
    gale.startingCapitalCentavos,
    actualApplicableProfitCentavos
  );
  const now = businessNow();
  const currentInventoryUnits = sum(
    inventoryRows
      .filter(row => row.transactionDate < nextDay(dayStart(now)))
      .map(row => row.unitsDelta)
  );
  return {
    period: currentPeriod,
    tranches: trancheRows,
    guarantee,
    rows: { gale, nikki, combined },
    currentInventoryUnits,
    withdrawalPreview: {
      ...withdrawal,
      actualApplicableProfitCentavos,
    },
  };
}

export async function closeInitialPeriodAndStartOngoing(
  userId: number,
  dateValue: string
) {
  void userId;
  void dateValue;
  throw new Error(
    "The legacy automatic four-box transition is deactivated. Record any future inventory or capital change explicitly through the normal ledgers."
  );
}

export async function recordGaleTransitionWithdrawal(
  userId: number,
  dateValue: string
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const transition = await getTransitionReport(userId);
  const [gale] = await db
    .select()
    .from(owners)
    .where(eq(owners.name, "Gale"))
    .limit(1);
  const galeTranche = transition.tranches.find(
    tranche =>
      tranche.trancheType === "performance" && tranche.ownerId === gale?.id
  );
  if (!gale || !galeTranche)
    throw new Error("Gale's initial performance tranche is unavailable.");
  const alreadyPosted = await db
    .select()
    .from(capitalTransactions)
    .where(
      and(
        eq(capitalTransactions.periodId, transition.period.id),
        eq(capitalTransactions.periodTrancheId, galeTranche.id),
        eq(capitalTransactions.status, "posted")
      )
    );
  if (alreadyPosted.some(item => item.transactionType === "capital_withdrawal"))
    throw new Error(
      "Gale's capital withdrawal has already been posted for this period."
    );
  const withdrawalDate = dateAtNoonUtc(dateValue);
  const capitalReturnCentavos =
    transition.withdrawalPreview.capitalReturnCentavos;
  const profitDistributionCentavos =
    transition.withdrawalPreview.profitDistributionCentavos;
  await db.insert(capitalTransactions).values({
    transactionDate: withdrawalDate,
    ownerId: gale.id,
    periodId: transition.period.id,
    periodTrancheId: galeTranche.id,
    transactionType: "capital_withdrawal",
    status: "posted",
    amountCentavos: capitalReturnCentavos,
    description: "Gale  -  return of initial 2-box capital",
    notes: "Separate from profit distribution.",
    createdBy: userId,
  });
  if (profitDistributionCentavos > 0) {
    await writeProfitLedgerEntries({
      userId,
      periodId: transition.period.id,
      entryDate: withdrawalDate,
      entryType: "distributed",
      allocations: [
        { ownerId: gale.id, amountCentavos: profitDistributionCentavos },
      ],
      description: "Gale  -  actual profit distribution from 2-box performance",
      notes:
        "Recorded separately from capital withdrawal and guaranteed return.",
    });
  }
  await recordAudit(
    userId,
    "posted",
    "gale_transition_withdrawal",
    transition.period.id,
    JSON.stringify({ capitalReturnCentavos, profitDistributionCentavos })
  );
  return {
    capitalReturnCentavos,
    profitDistributionCentavos,
    totalCentavos: capitalReturnCentavos + profitDistributionCentavos,
  };
}

export async function updateGuaranteedReturnStatus(
  userId: number,
  input: {
    guaranteedReturnId: number;
    status: "pending" | "earned" | "paid" | "cancelled";
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [record] = await db
    .select()
    .from(guaranteedReturns)
    .where(eq(guaranteedReturns.id, input.guaranteedReturnId))
    .limit(1);
  if (!record) throw new Error("Guaranteed return record was not found.");
  await db
    .update(guaranteedReturns)
    .set({ status: input.status })
    .where(eq(guaranteedReturns.id, record.id));
  await recordAudit(
    userId,
    "updated",
    "guaranteed_return",
    record.id,
    JSON.stringify({ status: input.status })
  );
  return { id: record.id, status: input.status };
}

export async function addSaleRecord(
  userId: number,
  input: {
    date: string;
    operatorId: number;
    productId?: number;
    unitsSold: number;
    cashCollectedPesos: number;
    autoCalculateCash?: boolean;
    periodId?: number;
    periodTrancheId?: number;
    notes?: string;
    confirmDuplicate?: boolean;
  }
) {
  await ensureBusinessSetup(userId);
  await ensureTransitionPeriod(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [product] = await db
    .select()
    .from(products)
    .where(
      input.productId
        ? and(eq(products.id, input.productId), eq(products.active, true))
        : eq(products.active, true)
    )
    .orderBy(asc(products.id))
    .limit(1);
  const [settings] = await db.select().from(businessSettings).limit(1);
  if (!product || !settings)
    throw new Error("Set up an active product before recording sales.");
  const inventoryRows = await db
    .select()
    .from(inventoryTransactions)
    .where(eq(inventoryTransactions.productId, product.id));
  const saleDate = dateAtNoonUtc(input.date);
  const availableUnits = sum(
    inventoryRows
      .filter(row => row.transactionDate < nextDay(dayStart(saleDate)))
      .map(row => row.unitsDelta)
  );
  if (input.unitsSold > availableUnits)
    throw new Error(`Only ${availableUnits} units are available in inventory.`);
  const autoTotals = input.autoCalculateCash
    ? calculateAutoSaleTotals(input.unitsSold, product.costPerUnitCentavos)
    : null;
  const sellingPriceCentavos =
    autoTotals?.sellingPriceCentavos ?? product.sellingPriceCentavos;
  const cashCollectedCentavos =
    autoTotals?.expectedRevenueCentavos ??
    pesoToCentavos(input.cashCollectedPesos);
  const metrics = calculateSaleMetrics(
    input.unitsSold,
    sellingPriceCentavos,
    product.costPerUnitCentavos,
    cashCollectedCentavos
  );
  const inserted = await db.insert(sales).values({
    saleDate,
    operatorId: input.operatorId,
    productId: product.id,
    periodId: input.periodId ?? null,
    periodTrancheId: input.periodTrancheId ?? null,
    customerId: null,
    unitsSold: input.unitsSold,
    sellingPriceCentavos,
    costPerUnitCentavos: product.costPerUnitCentavos,
    expectedRevenueCentavos: metrics.expectedRevenueCentavos,
    cogsCentavos: metrics.cogsCentavos,
    grossProfitCentavos: metrics.grossProfitCentavos,
    cashCollectedCentavos,
    cashVarianceCentavos: metrics.cashVarianceCentavos,
    paymentStatus: metrics.paymentStatus,
    amountDueCentavos: metrics.expectedRevenueCentavos,
    amountCollectedCentavos: metrics.amountCollectedCentavos,
    balanceCentavos: metrics.balanceCentavos,
    dueDate: null,
    notes: input.notes?.trim() || null,
    createdBy: userId,
  });
  const saleId = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const saleCode = makeRecordCode("sale", saleDate, saleId);
  await db
    .update(sales)
    .set({ recordCode: saleCode, updatedBy: userId })
    .where(eq(sales.id, saleId));
  const inventoryInsert = await db.insert(inventoryTransactions).values({
    transactionDate: saleDate,
    productId: product.id,
    transactionType: "sale",
    unitsDelta: -input.unitsSold,
    costPerUnitCentavos: product.costPerUnitCentavos,
    saleId,
    description: `Sale of ${input.unitsSold} units`,
    notes: input.notes?.trim() || null,
    createdBy: userId,
  });
  const inventoryId = Number(
    (inventoryInsert as any)[0]?.insertId ?? (inventoryInsert as any).insertId
  );
  await db
    .update(inventoryTransactions)
    .set({
      recordCode: makeRecordCode("inventory", saleDate, inventoryId),
      updatedBy: userId,
    })
    .where(eq(inventoryTransactions.id, inventoryId));
  if (metrics.amountCollectedCentavos > 0) {
    const paymentInsert = await db.insert(payments).values({
      saleId,
      paymentDate: saleDate,
      amountCentavos: metrics.amountCollectedCentavos,
      note: "Immediate payment",
      createdBy: userId,
    });
    const paymentId = Number(
      (paymentInsert as any)[0]?.insertId ?? (paymentInsert as any).insertId
    );
    await db
      .update(payments)
      .set({
        recordCode: makeRecordCode("payment", saleDate, paymentId),
        updatedBy: userId,
      })
      .where(eq(payments.id, paymentId));
  }
  await ensureCapitalBasedProfitSnapshot(userId, saleDate);
  const activeRules = await getProfitRulesForSaleDate(saleDate);
  const profitSplit = calculateProfitSplit(
    metrics.grossProfitCentavos,
    activeRules
  );
  await db.insert(profitAllocations).values(
    profitSplit.map(rule => ({
      saleId,
      ownerId: rule.ownerId,
      shareBasisPoints: rule.shareBasisPoints,
      allocatedProfitCentavos: rule.amountCentavos,
    }))
  );
  const profitEntries = await writeProfitLedgerEntries({
    userId,
    saleId,
    periodId: input.periodId ?? null,
    entryDate: saleDate,
    entryType: "earned",
    allocations: profitSplit,
    description: `Earned gross-profit share from ${saleCode}`,
    notes:
      "Calculated automatically from sale gross profit only; COGS/capital is excluded.",
  });
  const ownerRows = await db.select().from(owners);
  const profitDistribution = profitSplit.map(split => ({
    ownerId: split.ownerId,
    ownerName:
      ownerRows.find(owner => owner.id === split.ownerId)?.name ?? "Owner",
    shareBasisPoints: split.shareBasisPoints,
    amountCentavos: split.amountCentavos,
    recordCode: profitEntries.find(entry => entry.ownerId === split.ownerId)
      ?.recordCode,
  }));
  await recordAudit(
    userId,
    "created",
    "sale",
    saleCode,
    "Created paid sale, inventory/payment records, and automatic gross-profit ledger entries.",
    undefined,
    {
      unitsSold: input.unitsSold,
      expectedRevenueCentavos: metrics.expectedRevenueCentavos,
      cogsCentavos: metrics.cogsCentavos,
      grossProfitCentavos: metrics.grossProfitCentavos,
      cashCollectedCentavos,
      profitDistribution,
    }
  );
  await refreshDailyReportSummary(userId, saleDate);
  return {
    saleId,
    saleCode,
    productId: product.id,
    productName: product.name,
    unitsSold: input.unitsSold,
    ...metrics,
    profitDistribution,
  };
}

export async function recordCustomerPayment(
  userId: number,
  input: {
    saleId: number;
    amountPesos: number;
    paymentDate: string;
    note?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [sale] = await db
    .select()
    .from(sales)
    .where(eq(sales.id, input.saleId))
    .limit(1);
  if (!sale || sale.isVoided)
    throw new Error("This sale is unavailable for payment.");
  const amountCentavos = pesoToCentavos(input.amountPesos);
  if (amountCentavos <= 0 || amountCentavos > sale.balanceCentavos)
    throw new Error(
      "Payment must be greater than zero and no more than the outstanding balance."
    );
  const amountCollectedCentavos = sale.amountCollectedCentavos + amountCentavos;
  const balanceCentavos = sale.amountDueCentavos - amountCollectedCentavos;
  await db.insert(payments).values({
    saleId: sale.id,
    paymentDate: dateAtNoonUtc(input.paymentDate),
    amountCentavos,
    note: input.note?.trim() || null,
    createdBy: userId,
  });
  await db
    .update(sales)
    .set({
      amountCollectedCentavos,
      balanceCentavos,
      paymentStatus: balanceCentavos === 0 ? "paid" : "partially_paid",
    })
    .where(eq(sales.id, sale.id));
  await refreshDailyReportSummary(userId, sale.saleDate);
  await recordAudit(
    userId,
    "created",
    "payment",
    sale.id,
    JSON.stringify({ amountCentavos })
  );
  return { saleId: sale.id, balanceCentavos };
}

export async function addExpenseRecord(
  userId: number,
  input: {
    date: string;
    category:
      | "transportation"
      | "delivery"
      | "packaging"
      | "communication"
      | "operating"
      | "other";
    amountPesos: number;
    paidBy?: string;
    description: string;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const inserted = await db.insert(expenses).values({
    expenseDate: dateAtNoonUtc(input.date),
    category: input.category,
    amountCentavos: pesoToCentavos(input.amountPesos),
    paidBy: input.paidBy?.trim() || null,
    description: input.description.trim(),
    notes: input.notes?.trim() || null,
    createdBy: userId,
  });
  const id = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const recordCode = makeRecordCode("expense", dateAtNoonUtc(input.date), id);
  await db
    .update(expenses)
    .set({ recordCode, updatedBy: userId })
    .where(eq(expenses.id, id));
  await recordAudit(
    userId,
    "created",
    "expense",
    recordCode,
    "Created immutable expense entry.",
    undefined,
    { amountPesos: input.amountPesos, description: input.description.trim() }
  );
  await refreshDailyReportSummary(userId, dateAtNoonUtc(input.date));
  return { id, recordCode };
}

export async function addCapitalTransaction(
  userId: number,
  input: {
    date: string;
    ownerId?: number;
    periodId?: number;
    periodTrancheId?: number;
    transactionType:
      | "capital_contribution"
      | "capital_withdrawal"
      | "profit_distribution"
      | "expense"
      | "adjustment";
    status: "pending" | "posted";
    amountPesos: number;
    description: string;
    notes?: string;
  }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  if (input.transactionType === "profit_distribution")
    throw new Error(
      "Use the separate profit distribution ledger; profit settlements do not change capital."
    );
  const inserted = await db.insert(capitalTransactions).values({
    transactionDate: dateAtNoonUtc(input.date),
    ownerId: input.ownerId ?? null,
    periodId: input.periodId ?? null,
    periodTrancheId: input.periodTrancheId ?? null,
    transactionType: input.transactionType,
    status: input.status,
    amountCentavos: pesoToCentavos(input.amountPesos),
    description: input.description.trim(),
    notes: input.notes?.trim() || null,
    createdBy: userId,
  });
  const id = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const recordCode = makeRecordCode("capital", dateAtNoonUtc(input.date), id);
  await db
    .update(capitalTransactions)
    .set({ recordCode, updatedBy: userId })
    .where(eq(capitalTransactions.id, id));
  await recordAudit(
    userId,
    "created",
    "capital_transaction",
    recordCode,
    "Created immutable capital ledger entry.",
    undefined,
    { transactionType: input.transactionType, amountPesos: input.amountPesos }
  );
  await refreshDailyReportSummary(userId, dateAtNoonUtc(input.date));
  return { id, recordCode };
}

export async function addInventoryPurchase(
  userId: number,
  input: {
    date: string;
    productId?: number;
    boxes: number;
    unitsPerBox: number;
    costPerBoxPesos: number;
    fundingSource: "retained_cash" | "new_capital" | "other";
    ownerId?: number;
    notes?: string;
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [product] = await db
    .select()
    .from(products)
    .where(
      input.productId
        ? and(eq(products.id, input.productId), eq(products.active, true))
        : eq(products.active, true)
    )
    .orderBy(asc(products.id))
    .limit(1);
  if (!product)
    throw new Error(
      "Set up an active product before recording inventory purchases."
    );
  const purchase = calculateInventoryPurchase(
    input.boxes,
    input.unitsPerBox,
    pesoToCentavos(input.costPerBoxPesos)
  );
  if (input.fundingSource === "new_capital" && !input.ownerId) {
    throw new Error("Select the owner providing the new capital.");
  }
  if (input.fundingSource === "new_capital") {
    const [capitalOwner] = await db
      .select({ id: owners.id, name: owners.name })
      .from(owners)
      .where(eq(owners.id, input.ownerId!))
      .limit(1);
    if (!capitalOwner) {
      throw new Error("The selected capital provider does not exist.");
    }
  }
  if (input.fundingSource === "retained_cash") {
    const [
      saleRows,
      inventoryRows,
      expenseRows,
      profitLedgerRows,
      capitalRows,
      cashReconciliationRows,
    ] = await Promise.all([
      db.select().from(sales),
      db.select().from(inventoryTransactions),
      db.select().from(expenses),
      db.select().from(profitLedgerEntries),
      db.select().from(capitalTransactions),
      db
        .select()
        .from(cashReconciliations)
        .orderBy(
          desc(cashReconciliations.reconciliationDate),
          desc(cashReconciliations.id)
        )
        .limit(1),
    ]);
    const cashReconciliation = cashReconciliationRows[0];
    const nextBoxFund = cashReconciliation
      ? calculateCashBasedNextBoxFund({
          openingCashCentavos: cashReconciliation.amountCentavos,
          baselineCreatedAt: cashReconciliation.createdAt,
          sales: saleRows,
          inventory: inventoryRows,
          expenses: expenseRows,
          profitLedger: profitLedgerRows,
          capital: capitalRows,
        })
      : calculateCurrentNextBoxFundBalance({
          sales: saleRows,
          inventory: inventoryRows,
        });
    if (purchase.totalCostCentavos > nextBoxFund.availableCentavos) {
      throw new Error(
        `Next Box Fund has only ₱${(nextBoxFund.availableCentavos / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} available for this purchase.`
      );
    }
  }
  const transactionDate = dateAtNoonUtc(input.date);
  const inserted = await db.insert(inventoryTransactions).values({
    transactionDate,
    productId: product.id,
    transactionType: "purchase",
    fundingSource: input.fundingSource,
    unitsDelta: purchase.unitsAdded,
    costPerUnitCentavos: purchase.costPerUnitCentavos,
    description: `Purchased ${input.boxes} ${input.boxes === 1 ? "box" : "boxes"}`,
    notes:
      input.notes?.trim() ||
      `Added ${purchase.unitsAdded} units to inventory at ₱${input.costPerBoxPesos.toLocaleString("en-PH")} per box.`,
    createdBy: userId,
  });
  const id = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const recordCode = makeRecordCode("inventory", transactionDate, id);
  await db
    .update(inventoryTransactions)
    .set({ recordCode, updatedBy: userId })
    .where(eq(inventoryTransactions.id, id));
  if (input.fundingSource === "new_capital") {
    const capitalInsert = await db.insert(capitalTransactions).values({
      transactionDate,
      ownerId: input.ownerId!,
      transactionType: "capital_contribution",
      status: "posted",
      amountCentavos: purchase.totalCostCentavos,
      description: `Capital contribution used for ${input.boxes} ${input.boxes === 1 ? "box" : "boxes"}`,
      notes:
        input.notes?.trim() || "Linked automatically to inventory purchase.",
      createdBy: userId,
    });
    const capitalId = Number(
      (capitalInsert as any)[0]?.insertId ?? (capitalInsert as any).insertId
    );
    await db
      .update(capitalTransactions)
      .set({
        recordCode: makeRecordCode("capital", transactionDate, capitalId),
        updatedBy: userId,
      })
      .where(eq(capitalTransactions.id, capitalId));
  }
  await recordAudit(
    userId,
    "created",
    "inventory_purchase",
    recordCode,
    input.fundingSource === "retained_cash"
      ? "Reinvested retained business cash from prior sales into additional inventory; no new owner capital was added."
      : "Added purchased boxes to the inventory ledger.",
    undefined,
    {
      boxes: input.boxes,
      unitsAdded: purchase.unitsAdded,
      totalCostCentavos: purchase.totalCostCentavos,
      fundingSource: input.fundingSource,
    }
  );
  await refreshDailyReportSummary(userId, transactionDate);
  return {
    id,
    recordCode,
    boxes: input.boxes,
    unitsAdded: purchase.unitsAdded,
    totalCostCentavos: purchase.totalCostCentavos,
  };
}

/** Records a physical stock count and cash-on-hand baseline without rewriting prior ledger rows. */
export async function reconcileSharedPosition(
  userId: number,
  input: {
    date: string;
    inventoryUnits: number;
    cashLeftPesos: number;
    notes?: string;
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [product, settings, inventoryRows] = await Promise.all([
    db
      .select()
      .from(products)
      .where(eq(products.active, true))
      .orderBy(asc(products.id))
      .limit(1),
    db.select().from(businessSettings).limit(1),
    db.select().from(inventoryTransactions),
  ]);
  if (!product[0] || !settings[0])
    throw new Error("Set up an active product before recording reconciliation.");
  if (!Number.isInteger(input.inventoryUnits) || input.inventoryUnits < 0)
    throw new Error("Inventory count must be a whole number of units.");
  if (!Number.isFinite(input.cashLeftPesos) || input.cashLeftPesos < 0)
    throw new Error("Cash left must be zero or greater.");

  const reconciliationDate = dateAtNoonUtc(input.date);
  const dayEnd = nextDay(reconciliationDate);
  const currentUnits = sum(
    inventoryRows
      .filter(
        row =>
          row.productId === product[0].id && row.transactionDate < dayEnd
      )
      .map(row => row.unitsDelta)
  );
  const unitsDelta = input.inventoryUnits - currentUnits;
  const cashLeftCentavos = pesoToCentavos(input.cashLeftPesos);
  const note =
    input.notes?.trim() ||
    `Manual reconciliation confirmed ${input.inventoryUnits} inventory units and ₱${input.cashLeftPesos.toLocaleString("en-PH")} cash left.`;
  const [existingCash] = await db
    .select()
    .from(cashReconciliations)
    .where(
      and(
        eq(cashReconciliations.reconciliationDate, reconciliationDate),
        eq(cashReconciliations.amountCentavos, cashLeftCentavos),
        eq(cashReconciliations.notes, note)
      )
    )
    .orderBy(desc(cashReconciliations.id))
    .limit(1);
  if (existingCash && unitsDelta === 0) {
    return {
      inventoryId: null,
      inventoryRecordCode: null,
      cashId: existingCash.id,
      cashRecordCode: existingCash.recordCode,
      date: input.date,
      previousInventoryUnits: currentUnits,
      inventoryUnits: input.inventoryUnits,
      inventoryUnitsDelta: 0,
      cashLeftCentavos,
      note,
      duplicate: true,
    };
  }

  const result = await db.transaction(async tx => {
    let inventoryId: number | null = null;
    let inventoryRecordCode: string | null = null;
    if (unitsDelta !== 0) {
      const inventoryInsert = await tx.insert(inventoryTransactions).values({
        transactionDate: reconciliationDate,
        productId: product[0].id,
        transactionType: "adjustment",
        fundingSource: "other",
        unitsDelta,
        costPerUnitCentavos: settings[0].defaultCostPerUnitCentavos,
        description: `Physical inventory reconciliation - ${input.inventoryUnits} units`,
        notes: note,
        createdBy: userId,
      });
      inventoryId = Number(
        (inventoryInsert as any)[0]?.insertId ?? (inventoryInsert as any).insertId
      );
      inventoryRecordCode = makeRecordCode(
        "inventory",
        reconciliationDate,
        inventoryId
      );
      await tx
        .update(inventoryTransactions)
        .set({ recordCode: inventoryRecordCode, updatedBy: userId })
        .where(eq(inventoryTransactions.id, inventoryId));
    }

    const cashPendingCode = `CASH-PENDING-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const cashInsert = await tx.insert(cashReconciliations).values({
      recordCode: cashPendingCode,
      reconciliationDate,
      amountCentavos: cashLeftCentavos,
      notes: note,
      createdBy: userId,
    });
    const cashId = Number(
      (cashInsert as any)[0]?.insertId ?? (cashInsert as any).insertId
    );
    const cashRecordCode = makeRecordCode("cash", reconciliationDate, cashId);
    await tx
      .update(cashReconciliations)
      .set({ recordCode: cashRecordCode })
      .where(eq(cashReconciliations.id, cashId));

    return {
      inventoryId,
      inventoryRecordCode,
      cashId,
      cashRecordCode,
    };
  });

  await recordAudit(
    userId,
    "reconciled",
    "shared_position",
    input.date,
    "Recorded a dated physical inventory and cash-on-hand reconciliation without rewriting prior ledger history.",
    undefined,
    {
      date: input.date,
      previousInventoryUnits: currentUnits,
      inventoryUnits: input.inventoryUnits,
      inventoryUnitsDelta: unitsDelta,
      cashLeftCentavos,
      inventoryRecordCode: result.inventoryRecordCode,
      cashRecordCode: result.cashRecordCode,
      notes: note,
    }
  );
  await refreshDailyReportSummary(userId, reconciliationDate);
  return {
    ...result,
    date: input.date,
    previousInventoryUnits: currentUnits,
    inventoryUnits: input.inventoryUnits,
    inventoryUnitsDelta: unitsDelta,
    cashLeftCentavos,
    note,
    duplicate: false,
  };
}

export async function closeBusinessDay(
  userId: number,
  dateValue: string,
  notes?: string
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const date = dateAtNoonUtc(dateValue);
  const start = dayStart(date);
  const end = nextDay(start);
  const [inventoryRows, saleRows, expenseRows, settingsRows] =
    await Promise.all([
      db.select().from(inventoryTransactions),
      db.select().from(sales),
      db.select().from(expenses),
      db.select().from(businessSettings).limit(1),
    ]);
  const beforeRows = inventoryRows.filter(row => row.transactionDate < start);
  const dayRows = inventoryRows.filter(
    row => row.transactionDate >= start && row.transactionDate < end
  );
  const daySales = saleRows.filter(
    sale => !sale.isVoided && sale.saleDate >= start && sale.saleDate < end
  );
  const beginningInventoryUnits = sum(beforeRows.map(row => row.unitsDelta));
  const receivedUnits = sum(
    dayRows
      .filter(
        row =>
          row.transactionType === "purchase" ||
          row.transactionType === "initial"
      )
      .map(row => row.unitsDelta)
  );
  const soldUnits = Math.abs(
    sum(
      dayRows
        .filter(row => row.transactionType === "sale")
        .map(row => row.unitsDelta)
    )
  );
  const lossUnits = Math.abs(
    sum(
      dayRows
        .filter(row => row.transactionType === "loss")
        .map(row => row.unitsDelta)
    )
  );
  const expectedEndingInventoryUnits =
    beginningInventoryUnits + receivedUnits - soldUnits - lossUnits;
  const expectedRevenueCentavos = sum(
    daySales.map(sale => sale.expectedRevenueCentavos)
  );
  const cogsCentavos = sum(daySales.map(sale => sale.cogsCentavos));
  const grossProfitCentavos = sum(
    daySales.map(sale => sale.grossProfitCentavos)
  );
  const expensesCentavos = sum(
    expenseRows
      .filter(
        expense => expense.expenseDate >= start && expense.expenseDate < end
      )
      .map(expense => expense.amountCentavos)
  );
  const cashCollectedCentavos = sum(
    daySales.map(sale => sale.cashCollectedCentavos)
  );
  const creditOutstandingCentavos = 0;
  const reconciliationGapCentavos =
    expectedRevenueCentavos - cashCollectedCentavos;
  const status =
    reconciliationGapCentavos === 0
      ? ("reconciled" as const)
      : ("needs_review" as const);
  const inventoryValueCentavos = calculateInventoryValue(
    expectedEndingInventoryUnits,
    settingsRows[0]?.defaultCostPerUnitCentavos ?? 0
  );
  const [existingClosing] = await db
    .select()
    .from(dailyClosings)
    .where(eq(dailyClosings.closingDate, start))
    .limit(1);
  if (existingClosing && existingClosing.status !== "reopened") {
    throw new Error(
      "This day is already closed. Reopen it before replacing the reconciliation snapshot."
    );
  }
  await db
    .insert(dailyClosings)
    .values({
      closingDate: start,
      beginningInventoryUnits,
      receivedUnits,
      soldUnits,
      lossUnits,
      expectedEndingInventoryUnits,
      expectedRevenueCentavos,
      cogsCentavos,
      grossProfitCentavos,
      expensesCentavos,
      cashCollectedCentavos,
      creditOutstandingCentavos,
      reconciliationGapCentavos,
      inventoryValueCentavos,
      status,
      notes: notes?.trim() || null,
      closedBy: userId,
      updatedBy: userId,
    })
    .onDuplicateKeyUpdate({
      set: {
        beginningInventoryUnits,
        receivedUnits,
        soldUnits,
        lossUnits,
        expectedEndingInventoryUnits,
        expectedRevenueCentavos,
        cogsCentavos,
        grossProfitCentavos,
        expensesCentavos,
        cashCollectedCentavos,
        creditOutstandingCentavos,
        reconciliationGapCentavos,
        inventoryValueCentavos,
        status,
        notes: notes?.trim() || null,
        closedBy: userId,
        updatedBy: userId,
      },
    });
  const [closing] = await db
    .select()
    .from(dailyClosings)
    .where(eq(dailyClosings.closingDate, start))
    .limit(1);
  if (closing && !closing.recordCode)
    await db
      .update(dailyClosings)
      .set({
        recordCode: makeRecordCode("closing", start, closing.id),
        updatedBy: userId,
      })
      .where(eq(dailyClosings.id, closing.id));
  await recordAudit(
    userId,
    "closed",
    "daily_closing",
    closing?.recordCode ?? dateValue,
    "Saved daily close snapshot. Any later reopen action is retained in the audit history.",
    undefined,
    {
      status,
      reconciliationGapCentavos,
      cogsCentavos,
      grossProfitCentavos,
      expensesCentavos,
      inventoryValueCentavos,
    }
  );
  return {
    beginningInventoryUnits,
    receivedUnits,
    soldUnits,
    lossUnits,
    expectedEndingInventoryUnits,
    expectedRevenueCentavos,
    cogsCentavos,
    grossProfitCentavos,
    expensesCentavos,
    cashCollectedCentavos,
    creditOutstandingCentavos,
    reconciliationGapCentavos,
    inventoryValueCentavos,
    status,
  };
}

/** Reopens only the latest closing. Sales and other ledgers are never deleted or rewritten. */
export async function reopenBusinessDay(
  userId: number,
  dateValue: string,
  reason?: string
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const closingDate = dayStart(dateAtNoonUtc(dateValue));
  const [closing, latestClosing] = await Promise.all([
    db
      .select()
      .from(dailyClosings)
      .where(eq(dailyClosings.closingDate, closingDate))
      .limit(1),
    db
      .select()
      .from(dailyClosings)
      .orderBy(desc(dailyClosings.closingDate), desc(dailyClosings.id))
      .limit(1),
  ]);
  const record = closing[0];
  const latest = latestClosing[0];
  if (!record) throw new Error("No daily close was found for this date.");
  if (record.status === "reopened")
    throw new Error("This day is already open for corrections.");
  if (!latest || latest.id !== record.id)
    throw new Error(
      "Only the latest closed day can be reopened. Reopen newer days first to preserve the audit sequence."
    );
  const reopenNote = `REOPENED: ${reason?.trim() || "Correction requested"}`;
  const updatedNotes = `${record.notes ?? ""}${record.notes ? "\n" : ""}${reopenNote}`;
  await db
    .update(dailyClosings)
    .set({ status: "reopened", notes: updatedNotes, updatedBy: userId })
    .where(eq(dailyClosings.id, record.id));
  await recordAudit(
    userId,
    "reopened",
    "daily_closing",
    record.recordCode ?? record.id,
    "Reopened daily close for correction. Original snapshot and all transaction records were retained.",
    { ...record },
    { status: "reopened", reason: reason?.trim() || null }
  );
  return {
    id: record.id,
    recordCode: record.recordCode,
    closingDate: record.closingDate,
    status: "reopened" as const,
  };
}

export async function updateOwnershipRules(
  userId: number,
  input: {
    mode: "automatic" | "manual";
    shares?: { ownerId: number; sharePercent: number }[];
    capitalTargets?: {
      ownerId: number;
      boxes: number;
      capitalPesos: number;
    }[];
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [settings] = await db.select().from(businessSettings).limit(1);
  const ownerRows = await db
    .select()
    .from(owners)
    .where(eq(owners.active, true));
  const gale = ownerRows.find(owner => owner.name === "Gale");
  const nikki = ownerRows.find(owner => owner.name === "Nikki");
  const dad = ownerRows.find(owner => owner.name === "Nikki's Dad");
  if (!settings || !gale || !nikki || !dad)
    throw new Error("Gale, Nikki, and Nikki's Dad must exist before updating profit shares.");

  const targetOwners = new Map(
    [gale, nikki].map(owner => [owner.id, owner] as const)
  );
  for (const target of input.capitalTargets ?? []) {
    if (!targetOwners.has(target.ownerId))
      throw new Error("Capital settings may only be changed for Gale or Nikki.");
    if (!Number.isFinite(target.boxes) || target.boxes < 0)
      throw new Error("Owner box equivalents must be zero or greater.");
    if (!Number.isFinite(target.capitalPesos) || target.capitalPesos < 0)
      throw new Error("Owner capital must be zero or greater.");
    const expectedCapitalPesos =
      (target.boxes * settings.boxCostCentavos) / 100;
    if (Math.abs(expectedCapitalPesos - target.capitalPesos) > 0.01)
      throw new Error(
        `Capital for ${targetOwners.get(target.ownerId)?.name ?? "owner"} must equal boxes multiplied by the configured box cost.`
      );
  }

  const capitalRows = await db
    .select()
    .from(capitalTransactions)
    .where(eq(capitalTransactions.status, "posted"));
  const capitalForOwner = (ownerId: number) =>
    capitalRows
      .filter(entry => entry.ownerId === ownerId)
      .reduce(
        (total, entry) =>
          total +
          (entry.transactionType === "capital_contribution"
            ? entry.amountCentavos
            : entry.transactionType === "capital_withdrawal"
              ? -entry.amountCentavos
              : 0),
        0
      );
  const targetCapitalByOwner = new Map(
    (input.capitalTargets ?? []).map(target => [
      target.ownerId,
      Math.round(target.capitalPesos * 100),
    ])
  );
  const effectiveCapitalForOwner = (ownerId: number) =>
    targetCapitalByOwner.get(ownerId) ?? capitalForOwner(ownerId);
  const capitalSnapshot = calculateCapitalBasedProfitShares(
    effectiveCapitalForOwner(gale.id),
    effectiveCapitalForOwner(nikki.id)
  );
  const boxShares = calculateBoxBasedProfitShares(
    effectiveCapitalForOwner(gale.id) / Math.max(1, settings.boxCostCentavos),
    effectiveCapitalForOwner(nikki.id) / Math.max(1, settings.boxCostCentavos)
  );
  const automaticShares = {
    ...capitalSnapshot,
    galeShareBasisPoints: boxShares.galeShareBasisPoints,
    nikkiShareBasisPoints: boxShares.nikkiShareBasisPoints,
    dadShareBasisPoints: boxShares.dadShareBasisPoints,
  };
  const capitalDate = new Date().toISOString().slice(0, 10);
  for (const target of input.capitalTargets ?? []) {
    const currentCapitalCentavos = capitalForOwner(target.ownerId);
    const targetCapitalCentavos = Math.round(target.capitalPesos * 100);
    const deltaCentavos = targetCapitalCentavos - currentCapitalCentavos;
    if (deltaCentavos === 0) continue;
    const ownerName = targetOwners.get(target.ownerId)?.name ?? "Owner";
    await addCapitalTransaction(userId, {
      date: capitalDate,
      ownerId: target.ownerId,
      transactionType:
        deltaCentavos > 0 ? "capital_contribution" : "capital_withdrawal",
      status: "posted",
      amountPesos: Math.abs(deltaCentavos) / 100,
      description: `${ownerName} current capital position adjustment`,
      notes: `Set through profit-share settings to ${target.boxes} boxes / ₱${target.capitalPesos.toFixed(2)} current capital. Historical capital transactions and profit allocations were not changed.`,
    });
  }
  const shareBasisPoints =
    input.mode === "automatic"
      ? new Map<number, number>([
          [gale.id, automaticShares.galeShareBasisPoints],
          [nikki.id, automaticShares.nikkiShareBasisPoints],
          [dad.id, 0],
        ])
      : new Map<number, number>(
          (input.shares ?? []).map(share => [
            share.ownerId,
            Math.round(share.sharePercent * 100),
          ])
        );
  if (input.mode === "manual") {
    if (!input.shares?.length) throw new Error("Enter at least one manual owner share.");
    const configuredOwners = new Set(input.shares.map(share => share.ownerId));
    if (!configuredOwners.has(gale.id) || !configuredOwners.has(nikki.id))
      throw new Error("Manual sharing must include Gale and Nikki.");
    shareBasisPoints.set(dad.id, shareBasisPoints.get(dad.id) ?? 0);
  }
  const totalBasisPoints = Array.from(shareBasisPoints.values()).reduce(
    (total, value) => total + value,
    0
  );
  if (totalBasisPoints !== 10_000)
    throw new Error("Profit shares must total exactly 100%.");
  const effectiveFrom = new Date();
  await db
    .update(businessSettings)
    .set({ profitShareMode: input.mode })
    .where(eq(businessSettings.id, settings.id));
  await db.insert(ownershipRules).values(
    Array.from(shareBasisPoints.entries()).map(([ownerId, basisPoints]) => ({
      ownerId,
      shareBasisPoints: basisPoints,
      effectiveFrom,
      createdBy: userId,
    }))
  );
  const result = {
    ...automaticShares,
    galeShareBasisPoints: shareBasisPoints.get(gale.id) ?? 0,
    nikkiShareBasisPoints: shareBasisPoints.get(nikki.id) ?? 0,
    dadShareBasisPoints: shareBasisPoints.get(dad.id) ?? 0,
  };
  await recordAudit(
    userId,
    "configured",
    "profit_sharing",
    undefined,
    input.mode === "automatic"
      ? "Enabled automatic profit sharing based on current capital box equivalents."
      : "Saved a manual future profit-sharing configuration.",
    undefined,
    { mode: input.mode, shareBasisPoints: result }
  );
  return { success: true, mode: input.mode, ...result };
}

export async function updateBusinessSettings(
  userId: number,
  input: {
    minimumInventoryUnits: number;
    costPerUnitPesos: number;
    sellingPricePesos: number;
    unitsPerBox: number;
    boxCostPesos: number;
    weeklyUnitsTarget: number;
    monthlyProfitTargetPesos: number;
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [setting] = await db.select().from(businessSettings).limit(1);
  const [product] = await db
    .select()
    .from(products)
    .where(eq(products.active, true))
    .orderBy(asc(products.id))
    .limit(1);
  if (!setting || !product)
    throw new Error("Business settings are incomplete.");
  const update = {
    minimumInventoryUnits: input.minimumInventoryUnits,
    defaultCostPerUnitCentavos: pesoToCentavos(input.costPerUnitPesos),
    defaultSellingPriceCentavos: pesoToCentavos(input.sellingPricePesos),
    unitsPerBox: input.unitsPerBox,
    boxCostCentavos: pesoToCentavos(input.boxCostPesos),
    weeklyUnitsTarget: input.weeklyUnitsTarget,
    monthlyProfitTargetCentavos: pesoToCentavos(input.monthlyProfitTargetPesos),
  };
  await db
    .update(businessSettings)
    .set(update)
    .where(eq(businessSettings.id, setting.id));
  await db
    .update(products)
    .set({
      costPerUnitCentavos: update.defaultCostPerUnitCentavos,
      sellingPriceCentavos: update.defaultSellingPriceCentavos,
      unitsPerBox: input.unitsPerBox,
    })
    .where(eq(products.id, product.id));
  await saveCurrentWeeklyTargetSnapshot(userId, input.weeklyUnitsTarget);
  await recordAudit(
    userId,
    "updated",
    "settings",
    setting.id,
    "Updated defaults for future transactions only.",
    setting,
    update
  );
  return { success: true };
}

/**
 * Creates or updates a named product variant without rewriting historical
 * transaction snapshots. Stock changes are posted as new inventory movements.
 */
export async function upsertProductVariant(
  userId: number,
  input: {
    productId?: number;
    name: string;
    units: number;
    unitsPerBox: number;
    costPerBoxPesos: number;
    sellingPricePerUnitPesos: number;
    fundingSource?: "retained_cash" | "new_capital" | "other";
    notes?: string;
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const name = input.name.trim();
  if (!name) throw new Error("Variant name is required.");
  if (name.toLowerCase() === "cigarettes")
    throw new Error("The legacy aggregate product cannot be edited as a named variant.");
  if (input.units < 0 || input.unitsPerBox <= 0)
    throw new Error("Units and units per box must be valid positive values.");

  const costPerUnitCentavos = Math.round(
    pesoToCentavos(input.costPerBoxPesos) / input.unitsPerBox
  );
  const sellingPriceCentavos = pesoToCentavos(input.sellingPricePerUnitPesos);
  if (costPerUnitCentavos <= 0 || sellingPriceCentavos <= 0)
    throw new Error("Variant prices must be greater than zero.");

  const duplicate = await db
    .select()
    .from(products)
    .where(eq(products.name, name));
  const duplicateOther = duplicate.find(row => row.id !== input.productId);
  if (duplicateOther)
    throw new Error(`A product variant named “${name}” already exists.`);

  let product = input.productId
    ? (
        await db
          .select()
          .from(products)
          .where(and(eq(products.id, input.productId), eq(products.active, true)))
          .limit(1)
      )[0]
    : undefined;

  const previousProduct = product;
  if (!product) {
    const inserted = await db.insert(products).values({
      name,
      supplier: null,
      costPerUnitCentavos,
      sellingPriceCentavos,
      unitsPerBox: input.unitsPerBox,
      active: true,
    });
    const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
    product = (await db.select().from(products).where(eq(products.id, id)).limit(1))[0];
  } else {
    await db
      .update(products)
      .set({ name, costPerUnitCentavos, sellingPriceCentavos, unitsPerBox: input.unitsPerBox })
      .where(eq(products.id, product.id));
    product = { ...product, name, costPerUnitCentavos, sellingPriceCentavos, unitsPerBox: input.unitsPerBox };
  }
  if (!product) throw new Error("Variant could not be saved.");

  const inventoryRows = await db
    .select({ unitsDelta: inventoryTransactions.unitsDelta })
    .from(inventoryTransactions)
    .where(eq(inventoryTransactions.productId, product.id));
  const currentUnits = sum(inventoryRows.map(row => row.unitsDelta));
  const unitsDelta = input.units - currentUnits;
  if (unitsDelta !== 0) {
    const transactionType = unitsDelta > 0 ? "purchase" : "adjustment";
    const transactionDate = dateAtNoonUtc(dayKey(businessNow()));
    const description =
      transactionType === "purchase"
        ? `Purchased ${name} - catalog stock update`
        : `Adjusted ${name} - catalog stock update`;
    const inserted = await db.insert(inventoryTransactions).values({
      recordCode: "pending",
      transactionDate,
      productId: product.id,
      transactionType,
      fundingSource: input.fundingSource ?? "retained_cash",
      unitsDelta,
      costPerUnitCentavos:
        unitsDelta > 0
          ? costPerUnitCentavos
          : previousProduct?.costPerUnitCentavos ?? costPerUnitCentavos,
      description,
      notes:
        input.notes?.trim() ||
        `Catalog update for ${name}; historical transaction snapshots were preserved.`,
      createdBy: userId,
      updatedBy: userId,
    });
    const id = Number((inserted as any)[0]?.insertId ?? (inserted as any).insertId);
    await db
      .update(inventoryTransactions)
      .set({ recordCode: makeRecordCode("inventory", transactionDate, id), updatedBy: userId })
      .where(eq(inventoryTransactions.id, id));
  }
  await recordAudit(
    userId,
    input.productId ? "updated" : "created",
    "product_variant",
    product.id,
    `${input.productId ? "Updated" : "Created"} named variant ${name}; future transactions use the new catalog values.`,
    previousProduct,
    { ...product, requestedUnits: input.units, currentUnitsBeforeUpdate: currentUnits }
  );
  return {
    success: true,
    productId: product.id,
    name: product.name,
    units: input.units,
    unitsDelta,
    costPerUnitCentavos,
    sellingPriceCentavos,
  };
}

export async function getSalesHistory(
  userId: number,
  input: {
    page?: number;
    pageSize?: number;
    search?: string;
    status?: "all" | "active" | "voided";
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const page = Math.max(1, input.page ?? 1);
  const pageSize = Math.min(100, Math.max(10, input.pageSize ?? 25));
  const filters: any[] = [];
  if (input.status === "active") filters.push(eq(sales.isVoided, false));
  if (input.status === "voided") filters.push(eq(sales.isVoided, true));
  if (input.search?.trim()) {
    const pattern = `%${input.search.trim()}%`;
    filters.push(
      or(like(sales.recordCode, pattern), like(sales.notes, pattern))
    );
  }
  const where = filters.length ? and(...filters) : undefined;
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(sales)
      .where(where)
      .orderBy(desc(sales.saleDate), desc(sales.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ total: count() }).from(sales).where(where),
  ]);
  const productRows = await db
    .select({ id: products.id, name: products.name })
    .from(products);
  const productNames = new Map(productRows.map(product => [product.id, product.name]));
  return {
    rows: rows.map(row => ({
      ...row,
      productName: productNames.get(row.productId) ?? "Unknown variant",
    })),
    page,
    pageSize,
    total: Number(totals[0]?.total ?? 0),
    totalPages: Math.max(
      1,
      Math.ceil(Number(totals[0]?.total ?? 0) / pageSize)
    ),
  };
}

export async function voidSaleRecord(
  userId: number,
  input: { saleId: number; reason: string }
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [sale] = await db
    .select()
    .from(sales)
    .where(eq(sales.id, input.saleId))
    .limit(1);
  if (!sale) throw new Error("Sale was not found.");
  if (sale.isVoided)
    throw new Error("This sale is already voided and cannot be deleted.");
  const [product] = await db
    .select()
    .from(products)
    .where(eq(products.id, sale.productId))
    .limit(1);
  if (!product) throw new Error("Sale product was not found.");
  const voidedAt = new Date();
  await db
    .update(sales)
    .set({
      isVoided: true,
      voidedAt,
      updatedBy: userId,
      notes: `${sale.notes ?? ""}${sale.notes ? "\n" : ""}VOID REASON: ${input.reason.trim()}`,
    })
    .where(eq(sales.id, sale.id));
  const reversal = await db.insert(inventoryTransactions).values({
    transactionDate: voidedAt,
    productId: sale.productId,
    transactionType: "reversal",
    unitsDelta: sale.unitsSold,
    costPerUnitCentavos: sale.costPerUnitCentavos,
    saleId: sale.id,
    description: `Reversal of ${sale.recordCode ?? `sale #${sale.id}`}`,
    notes: input.reason.trim(),
    createdBy: userId,
    updatedBy: userId,
  });
  const reversalId = Number(
    (reversal as any)[0]?.insertId ?? (reversal as any).insertId
  );
  await db
    .update(inventoryTransactions)
    .set({ recordCode: makeRecordCode("inventory", voidedAt, reversalId) })
    .where(eq(inventoryTransactions.id, reversalId));
  await refreshDailyReportSummary(userId, sale.saleDate);
  const originalProfitEntries = await db
    .select()
    .from(profitLedgerEntries)
    .where(
      and(
        eq(profitLedgerEntries.saleId, sale.id),
        eq(profitLedgerEntries.entryType, "earned")
      )
    );
  const profitAdjustments = originalProfitEntries.length
    ? await writeProfitLedgerEntries({
        userId,
        saleId: sale.id,
        periodId: sale.periodId,
        entryDate: voidedAt,
        entryType: "adjustment",
        allocations: originalProfitEntries.map(entry => ({
          ownerId: entry.ownerId,
          amountCentavos: -entry.amountCentavos,
          shareBasisPoints: entry.shareBasisPoints,
        })),
        description: `Profit reversal for voided ${sale.recordCode ?? `sale #${sale.id}`}`,
        notes: input.reason.trim(),
      })
    : [];
  await refreshDailyReportSummary(userId, voidedAt);
  await recordAudit(
    userId,
    "voided",
    "sale",
    sale.recordCode ?? sale.id,
    "Voided sale, inventory, and profit allocation through retained reversal entries.",
    sale,
    {
      reason: input.reason.trim(),
      reversalInventoryId: reversalId,
      profitAdjustmentCodes: profitAdjustments.map(entry => entry.recordCode),
    }
  );
  return {
    saleId: sale.id,
    recordCode: sale.recordCode,
    reversalInventoryCode: makeRecordCode("inventory", voidedAt, reversalId),
  };
}

function addUtcDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 86_400_000);
}
function backupRetentionDate(
  type: "daily" | "weekly" | "monthly" | "manual",
  createdAt: Date
) {
  if (type === "daily") return addUtcDays(createdAt, 30);
  if (type === "weekly") return addUtcDays(createdAt, 84);
  if (type === "monthly") return addUtcDays(createdAt, 366);
  return addUtcDays(createdAt, 366);
}

async function collectBusinessData() {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [
    userRows,
    ownerRows,
    operatorRows,
    productRows,
    settingRows,
    cashReconciliationRows,
    targetRows,
    periodRows,
    trancheRows,
    guaranteeRows,
    customerRows,
    saleRows,
    allocationRows,
    profitLedgerRows,
    ruleRows,
    inventoryRows,
    separateInventoryRows,
    paymentRows,
    capitalRows,
    expenseRows,
    closingRows,
    auditRows,
    backupRows,
    integrityRows,
  ] = await Promise.all([
    db.select().from(users),
    db.select().from(owners),
    db.select().from(operators),
    db.select().from(products),
    db.select().from(businessSettings),
    db.select().from(cashReconciliations),
    db.select().from(weeklyTargetSnapshots),
    db.select().from(businessPeriods),
    db.select().from(periodOwnerTranches),
    db.select().from(guaranteedReturns),
    db.select().from(customers),
    db.select().from(sales),
    db.select().from(profitAllocations),
    db.select().from(profitLedgerEntries),
    db.select().from(ownershipRules),
    db.select().from(inventoryTransactions),
    db.select().from(separateInventoryTransactions),
    db.select().from(payments),
    db.select().from(capitalTransactions),
    db.select().from(expenses),
    db.select().from(dailyClosings),
    db.select().from(auditEvents),
    db.select().from(backupRecords),
    db.select().from(integrityChecks),
  ]);
  return {
    users: userRows,
    owners: ownerRows,
    operators: operatorRows,
    products: productRows,
    business_settings: settingRows,
    cash_reconciliations: cashReconciliationRows,
    weekly_target_snapshots: targetRows,
    business_periods: periodRows,
    period_owner_tranches: trancheRows,
    guaranteed_returns: guaranteeRows,
    customers: customerRows,
    sales: saleRows,
    profit_allocations: allocationRows,
    profit_ledger_entries: profitLedgerRows,
    ownership_rules: ruleRows,
    inventory_transactions: inventoryRows,
    separate_inventory_transactions: separateInventoryRows,
    payments: paymentRows,
    capital_transactions: capitalRows,
    expenses: expenseRows,
    daily_closings: closingRows,
    audit_events: auditRows,
    backup_records: backupRows,
    integrity_checks: integrityRows,
  };
}

export async function createBusinessBackup(
  userId: number | null,
  type: "daily" | "weekly" | "monthly" | "manual" = "manual"
) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  await ensureBusinessSetup(userId);
  const now = new Date();
  const start = dayStart(now);
  const end = nextDay(start);
  const [existing] = await db
    .select()
    .from(backupRecords)
    .where(
      and(
        eq(backupRecords.backupType, type),
        gte(backupRecords.createdAt, start),
        lt(backupRecords.createdAt, end),
        eq(backupRecords.status, "successful")
      )
    )
    .limit(1);
  if (existing) return { ...existing, reused: true };
  const pendingCode = `BKP-PENDING-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`;
  const inserted = await db.insert(backupRecords).values({
    recordCode: pendingCode,
    backupType: type,
    status: "started",
    retentionUntil: backupRetentionDate(type, now),
    createdBy: userId,
  });
  const backupId = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const recordCode = makeRecordCode("backup", now, backupId);
  await db
    .update(backupRecords)
    .set({ recordCode })
    .where(eq(backupRecords.id, backupId));
  try {
    const dataset = await collectBusinessData();
    const manifest = {
      format: "buy-sell-manager-logical-backup",
      version: 1,
      createdAt: now.toISOString(),
      backupType: type,
      brand: "Buy & Sell Manager",
      logo: "/manus-storage/buy-sell-delivery-logo-cropped_aea9dcd1.webp",
      files: ["branded-sales-receipt.md"],
      tables: Object.fromEntries(
        Object.entries(dataset).map(([name, rows]) => [name, rows.length])
      ),
      restore:
        "Import each CSV into the matching table in a separate test database before restoring production.",
    };
    const files: Record<string, string> = {
      "manifest.json": JSON.stringify(manifest, null, 2),
      "branded-sales-receipt.md": buildBrandedSalesReceipt(
        dataset.sales as Array<Record<string, any>>,
        dataset.profit_allocations as Array<Record<string, any>>,
        now
      ),
    };
    for (const [name, rows] of Object.entries(dataset))
      files[`${name}.csv`] = rowsToCsv(rows as Array<Record<string, unknown>>);
    const archive = archiveCsvFiles(files);
    const checksum = createHash("sha256").update(archive).digest("hex");
    const stored = await storagePut(
      `business-backups/${type}/${recordCode}.zip`,
      archive,
      "application/zip"
    );
    const recordCount = Object.values(dataset).reduce(
      (total, rows) => total + rows.length,
      0
    );
    await db
      .update(backupRecords)
      .set({
        status: "successful",
        storageKey: stored.key,
        downloadUrl: stored.url,
        checksum,
        sizeBytes: archive.byteLength,
        recordCount,
      })
      .where(eq(backupRecords.id, backupId));
    const [setting] = await db.select().from(backupSettings).limit(1);
    if (setting)
      await db
        .update(backupSettings)
        .set({ lastSuccessfulBackupAt: now, updatedBy: userId })
        .where(eq(backupSettings.id, setting.id));
    await recordAudit(
      userId,
      "created",
      "backup",
      recordCode,
      `Created offsite ${type} logical backup bundle.`,
      undefined,
      { recordCount, checksum, sizeBytes: archive.byteLength }
    );
    return {
      id: backupId,
      recordCode,
      backupType: type,
      status: "successful" as const,
      url: stored.url,
      storageKey: stored.key,
      checksum,
      sizeBytes: archive.byteLength,
      recordCount,
      retentionUntil: backupRetentionDate(type, now),
      reused: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db
      .update(backupRecords)
      .set({ status: "failed", errorMessage: message })
      .where(eq(backupRecords.id, backupId));
    await recordAudit(userId, "failed", "backup", recordCode, message);
    throw error;
  }
}

export async function runAutomaticBackupCycle() {
  const now = new Date();
  const businessDate = businessNow(now);
  const created: unknown[] = [await createBusinessBackup(null, "daily")];
  if (businessDate.getUTCDay() === 0)
    created.push(await createBusinessBackup(null, "weekly"));
  if (businessDate.getUTCDate() === 1)
    created.push(await createBusinessBackup(null, "monthly"));
  return created;
}

export async function runIntegrityCheck(userId: number | null) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [inventoryRows, saleRows, ruleRows, capitalRows, closingRows] =
    await Promise.all([
      db.select().from(inventoryTransactions),
      db.select().from(sales),
      db.select().from(ownershipRules),
      db.select().from(capitalTransactions),
      db
        .select()
        .from(dailyClosings)
        .orderBy(desc(dailyClosings.closingDate))
        .limit(1),
    ]);
  const latestClose = closingRows[0];
  const activeSales = saleRows.filter(sale => !sale.isVoided);
  const now = businessNow();
  const ledgerInventoryUnits = sum(
    inventoryRows
      .filter(row => row.transactionDate < nextDay(dayStart(now)))
      .map(row => row.unitsDelta)
  );
  const inventoryUnitsAtLatestClose = latestClose
    ? sum(
        inventoryRows
          .filter(row => row.transactionDate < nextDay(latestClose.closingDate))
          .map(row => row.unitsDelta)
      )
    : ledgerInventoryUnits;
  const newestRuleByOwner = new Map<number, (typeof ruleRows)[number]>();
  ruleRows
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())
    .forEach(rule => {
      if (!newestRuleByOwner.has(rule.ownerId))
        newestRuleByOwner.set(rule.ownerId, rule);
    });
  const capitalContributedCentavos = sum(
    capitalRows
      .filter(
        row =>
          row.status === "posted" &&
          row.transactionType === "capital_contribution"
      )
      .map(row => row.amountCentavos)
  );
  const capitalWithdrawnCentavos = sum(
    capitalRows
      .filter(
        row =>
          row.status === "posted" &&
          (row.transactionType === "capital_withdrawal" ||
            row.transactionType === "profit_distribution")
      )
      .map(row => row.amountCentavos)
  );
  const displayedCapitalCentavos =
    capitalContributedCentavos - capitalWithdrawnCentavos;
  const metrics = calculateIntegrityMetrics({
    inventoryUnits:
      latestClose?.expectedEndingInventoryUnits ?? ledgerInventoryUnits,
    ledgerInventoryUnits: inventoryUnitsAtLatestClose,
    expectedRevenueCentavos: sum(
      activeSales.map(row => row.expectedRevenueCentavos)
    ),
    collectedCashCentavos: sum(
      activeSales.map(row => row.cashCollectedCentavos)
    ),
    ownershipBasisPoints: sum(
      Array.from(newestRuleByOwner.values()).map(row => row.shareBasisPoints)
    ),
    capitalContributedCentavos,
    capitalWithdrawnCentavos,
    displayedCapitalCentavos,
  });
  const pendingCode = `CHECK-PENDING-${now.getTime()}`;
  const details = {
    policy:
      "Inventory and capital are compared against stored ledgers; cash variance is flagged for review rather than silently corrected.",
    latestClosingCode: latestClose?.recordCode ?? null,
    checkedSales: activeSales.length,
  };
  const inserted = await db.insert(integrityChecks).values({
    recordCode: pendingCode,
    ...metrics,
    details: JSON.stringify(details),
    checkedBy: userId,
  });
  const id = Number(
    (inserted as any)[0]?.insertId ?? (inserted as any).insertId
  );
  const recordCode = makeRecordCode("integrity", now, id);
  await db
    .update(integrityChecks)
    .set({ recordCode })
    .where(eq(integrityChecks.id, id));
  await recordAudit(
    userId,
    "checked",
    "integrity",
    recordCode,
    "Ran non-destructive integrity check.",
    undefined,
    { ...metrics, details }
  );
  return { id, recordCode, ...metrics, details };
}

export async function getDataResilienceOverview(userId: number) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [
    backupRows,
    backupSettingRows,
    integrityRows,
    auditRows,
    saleCountRows,
    inventoryCountRows,
    capitalCountRows,
    expenseCountRows,
    closeCountRows,
    separateInventoryCountRows,
  ] = await Promise.all([
    db
      .select()
      .from(backupRecords)
      .orderBy(desc(backupRecords.createdAt))
      .limit(20),
    db.select().from(backupSettings).limit(1),
    db
      .select()
      .from(integrityChecks)
      .orderBy(desc(integrityChecks.checkedAt))
      .limit(10),
    db.select().from(auditEvents).orderBy(desc(auditEvents.eventAt)).limit(20),
    db.select({ total: count() }).from(sales),
    db.select({ total: count() }).from(inventoryTransactions),
    db.select({ total: count() }).from(capitalTransactions),
    db.select({ total: count() }).from(expenses),
    db.select({ total: count() }).from(dailyClosings),
    db.select({ total: count() }).from(separateInventoryTransactions),
  ]);
  const lastSuccessful =
    backupRows.find(
      row => row.status === "successful" || row.status === "verified"
    ) ?? null;
  const latestManual =
    backupRows.find(
      row =>
        row.backupType === "manual" &&
        (row.status === "successful" || row.status === "verified")
    ) ?? null;
  const totalTransactions = [
    saleCountRows,
    inventoryCountRows,
    capitalCountRows,
    expenseCountRows,
    separateInventoryCountRows,
  ].reduce((total, rows) => total + Number(rows[0]?.total ?? 0), 0);
  return {
    lastSuccessfulBackupAt:
      backupSettingRows[0]?.lastSuccessfulBackupAt ??
      lastSuccessful?.createdAt ??
      null,
    backupStatus: lastSuccessful?.status ?? "not_created",
    latestExportAt: latestManual?.createdAt ?? null,
    records: backupRows,
    integrityChecks: integrityRows,
    auditEvents: auditRows,
    totalSales: Number(saleCountRows[0]?.total ?? 0),
    totalTransactions,
    tableCounts: {
      sales: Number(saleCountRows[0]?.total ?? 0),
      inventory: Number(inventoryCountRows[0]?.total ?? 0),
      capital: Number(capitalCountRows[0]?.total ?? 0),
      expenses: Number(expenseCountRows[0]?.total ?? 0),
      separateInventory: Number(separateInventoryCountRows[0]?.total ?? 0),
      closings: Number(closeCountRows[0]?.total ?? 0),
    },
    retention: {
      daily: "30 days",
      weekly: "12 weeks",
      monthly: "12 months",
      manual: "12 months",
    },
    backupScheduleTaskUid: backupSettingRows[0]?.scheduleCronTaskUid ?? null,
  };
}

export async function getBackupDownloadRecord(backupId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [record] = await db
    .select()
    .from(backupRecords)
    .where(eq(backupRecords.id, backupId))
    .limit(1);
  if (
    !record ||
    (record.status !== "successful" && record.status !== "verified") ||
    !record.storageKey
  )
    return null;
  return record;
}

export async function previewBusinessBackup(backupId: number) {
  const record = await getBackupDownloadRecord(backupId);
  if (!record)
    throw new Error("A successful backup with that identifier was not found.");
  const signedUrl = await storageGetSignedUrl(record.storageKey!);
  const response = await fetch(signedUrl);
  if (!response.ok)
    throw new Error(`Backup storage returned ${response.status}.`);
  const statedSize = Number(
    response.headers.get("content-length") ?? record.sizeBytes ?? 0
  );
  if (statedSize > 50 * 1024 * 1024)
    throw new Error(
      "This backup is too large for an in-app preview. Download it for offline inspection."
    );
  const archive = new Uint8Array(await response.arrayBuffer());
  if (archive.byteLength > 50 * 1024 * 1024)
    throw new Error(
      "This backup is too large for an in-app preview. Download it for offline inspection."
    );
  const inspection = inspectBackupArchive(archive, record.checksum);
  const currentDataset = await collectBusinessData();
  const currentCounts = Object.fromEntries(
    Object.entries(currentDataset).map(([table, rows]) => [table, rows.length])
  );
  return {
    backup: {
      id: record.id,
      recordCode: record.recordCode,
      backupType: record.backupType,
      createdAt: record.createdAt,
      sizeBytes: record.sizeBytes,
      recordCount: record.recordCount,
      retentionUntil: record.retentionUntil,
      status: record.status,
    },
    ...inspection,
    tables: inspection.tables.map(table => ({
      ...table,
      currentRows: Number(currentCounts[table.table] ?? 0),
      rowDifference: table.actualRows - Number(currentCounts[table.table] ?? 0),
    })),
    summary: {
      ...inspection.summary,
      currentRegistryRecords: Object.values(currentCounts).reduce(
        (total, count) => total + Number(count),
        0
      ),
    },
    importPerformed: false as const,
  };
}

export async function saveBackupSchedule(userId: number, taskUid: string) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  await ensureBusinessSetup(userId);
  const [settings] = await db.select().from(backupSettings).limit(1);
  if (!settings) {
    await db
      .insert(backupSettings)
      .values({ scheduleCronTaskUid: taskUid, updatedBy: userId });
  } else {
    await db
      .update(backupSettings)
      .set({ scheduleCronTaskUid: taskUid, updatedBy: userId })
      .where(eq(backupSettings.id, settings.id));
  }
  await recordAudit(
    userId,
    "scheduled",
    "backup",
    taskUid,
    "Configured daily automatic backups; weekly and monthly backups are produced by the same idempotent run."
  );
  return { taskUid };
}

export async function runScheduledBackupForTask(taskUid: string) {
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [settings] = await db
    .select()
    .from(backupSettings)
    .where(eq(backupSettings.scheduleCronTaskUid, taskUid))
    .limit(1);
  if (!settings)
    return { ok: true, skipped: "orphaned_backup_schedule" as const };
  const backups = await runAutomaticBackupCycle();
  return { ok: true, backups };
}

export async function recordProfitDistribution(
  userId: number,
  input: {
    ownerId: number;
    amountPesos: number;
    date: string;
    notes?: string;
    profitWeekStart?: string;
    profitWeekEnd?: string;
  }
) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [owner] = await db
    .select()
    .from(owners)
    .where(eq(owners.id, input.ownerId))
    .limit(1);
  if (!owner) throw new Error("Owner was not found.");
  const entries = await db
    .select()
    .from(profitLedgerEntries)
    .where(eq(profitLedgerEntries.ownerId, owner.id));
  const earnedCentavos = sum(
    entries
      .filter(
        entry =>
          entry.entryType === "earned" || entry.entryType === "adjustment"
      )
      .map(entry => entry.amountCentavos)
  );
  const distributedCentavos = sum(
    entries
      .filter(entry => entry.entryType === "distributed")
      .map(entry => entry.amountCentavos)
  );
  const amountCentavos = pesoToCentavos(input.amountPesos);
  const owedCentavos = earnedCentavos - distributedCentavos;
  if (amountCentavos <= 0)
    throw new Error("Profit distribution must be greater than zero.");
  if (amountCentavos > owedCentavos)
    throw new Error(
      `${owner.name} has only ₱${(owedCentavos / 100).toLocaleString("en-PH", { minimumFractionDigits: 2 })} profit owed.`
    );
  const distributionDate = dateAtNoonUtc(input.date);
  const selectedWeekMarker =
    input.profitWeekStart && input.profitWeekEnd
      ? `Settlement week: ${input.profitWeekStart} to ${input.profitWeekEnd}`
      : "";
  const [entry] = await writeProfitLedgerEntries({
    userId,
    entryDate: distributionDate,
    entryType: "distributed",
    allocations: [{ ownerId: owner.id, amountCentavos }],
    description: `Profit distribution to ${owner.name}`,
    notes:
      [selectedWeekMarker, input.notes?.trim()]
        .filter(Boolean)
        .join(" — ") || "Recorded separately from capital.",
  });
  await recordAudit(
    userId,
    "distributed",
    "owner_profit",
    entry.recordCode,
    "Recorded profit distribution without changing capital balance.",
    undefined,
    {
      ownerId: owner.id,
      ownerName: owner.name,
      amountCentavos,
      owedBeforeCentavos: owedCentavos,
      owedAfterCentavos: owedCentavos - amountCentavos,
    }
  );
  await refreshDailyReportSummary(userId, distributionDate);
  return {
    ...entry,
    ownerName: owner.name,
    profitOwedCentavos: owedCentavos - amountCentavos,
  };
}

export async function getProfitLedgerData(userId: number) {
  await ensureBusinessSetup(userId);
  const db = await getDb();
  if (!db) throw new Error("Database is unavailable.");
  const [ownerRows, entryRows, capitalRows, ruleRows, settingsRows] = await Promise.all([
    db
      .select()
      .from(owners)
      .where(eq(owners.active, true))
      .orderBy(asc(owners.id)),
    db
      .select()
      .from(profitLedgerEntries)
      .orderBy(
        desc(profitLedgerEntries.entryDate),
        desc(profitLedgerEntries.id)
      ),
    db
      .select()
      .from(capitalTransactions)
      .where(eq(capitalTransactions.status, "posted"))
      .orderBy(desc(capitalTransactions.transactionDate)),
    db
      .select()
      .from(ownershipRules)
      .orderBy(desc(ownershipRules.effectiveFrom)),
    db.select().from(businessSettings).limit(1),
  ]);
  const latestByOwner = new Map<number, (typeof ruleRows)[number]>();
  ruleRows.forEach(rule => {
    if (!latestByOwner.has(rule.ownerId)) latestByOwner.set(rule.ownerId, rule);
  });
  const gale = ownerRows.find(owner => owner.name === "Gale");
  const nikki = ownerRows.find(owner => owner.name === "Nikki");
  if (!gale || !nikki)
    throw new Error(
      "Gale and Nikki must exist before calculating current profit shares."
    );
  const capitalForOwner = (ownerId: number) =>
    capitalRows
      .filter(entry => entry.ownerId === ownerId)
      .reduce(
        (total, entry) =>
          total +
          (entry.transactionType === "capital_contribution"
            ? entry.amountCentavos
            : entry.transactionType === "capital_withdrawal"
              ? -entry.amountCentavos
              : 0),
        0
      );
  const galeCapitalCentavos = capitalForOwner(gale.id);
  const nikkiCapitalCentavos = capitalForOwner(nikki.id);
  const automaticShares = calculateCapitalBasedProfitShares(
    galeCapitalCentavos,
    nikkiCapitalCentavos
  );
  const currentShares =
    settingsRows[0]?.profitShareMode === "manual"
      ? {
          ...automaticShares,
          galeShareBasisPoints: latestByOwner.get(gale.id)?.shareBasisPoints ?? 0,
          nikkiShareBasisPoints: latestByOwner.get(nikki.id)?.shareBasisPoints ?? 0,
          dadShareBasisPoints: latestByOwner.get(ownerRows.find(owner => owner.name === "Nikki's Dad")?.id ?? -1)?.shareBasisPoints ?? 0,
        }
      : automaticShares;
  const currentShareByOwner = new Map([
    [gale.id, currentShares.galeShareBasisPoints],
    [nikki.id, currentShares.nikkiShareBasisPoints],
  ]);
  const todayStart = dayStart(businessNow());
  const todayEnd = nextDay(todayStart);
  const weekRanges = getMondayWeekRanges(businessNow());
  const settlementForWeek = (start: Date, end: Date) =>
    ownerRows
      .filter(owner => owner.name === "Gale" || owner.name === "Nikki")
      .map(owner => {
        const ownerEntries = entryRows.filter(entry => entry.ownerId === owner.id);
        const earnedCentavos = sum(
          ownerEntries
            .filter(
              entry =>
                (entry.entryType === "earned" || entry.entryType === "adjustment") &&
                entry.entryDate >= start &&
                entry.entryDate < end
            )
            .map(entry => entry.amountCentavos)
        );
        const weekStartDate = dayKey(start);
        const weekEndDate = dayKey(new Date(end.getTime() - 86_400_000));
        const settlementWeekMarker = `Settlement week: ${weekStartDate} to ${weekEndDate}`;
        const legacyWeekMarker = `Profit distribution for ${weekStartDate} to ${weekEndDate}`;
        const distributedCentavos = sum(
          ownerEntries
            .filter(
              entry =>
                entry.entryType === "distributed" &&
                (entry.notes?.includes(settlementWeekMarker) ||
                  entry.notes?.includes(legacyWeekMarker))
            )
            .map(entry => entry.amountCentavos)
        );
        return {
          ownerId: owner.id,
          ownerName: owner.name,
          earnedCentavos,
          distributedCentavos,
          availableToDistributeCentavos: Math.max(
            0,
            earnedCentavos - distributedCentavos
          ),
        };
      });
  const currentWeekSettlement = settlementForWeek(
    weekRanges.currentWeekStart,
    weekRanges.currentWeekEnd
  );
  const previousWeekSettlement = settlementForWeek(
    weekRanges.previousWeekStart,
    weekRanges.previousWeekEnd
  );
  const dailyGrossProfitCentavos = sum(
    entryRows
      .filter(
        entry =>
          entry.entryType === "earned" &&
          entry.entryDate >= todayStart &&
          entry.entryDate < todayEnd
      )
      .map(entry => entry.amountCentavos)
  );
  const capitalHistoryTimeline = buildCapitalHistoryTimeline(
    capitalRows,
    gale.id,
    nikki.id
  );
  const ownerSummaries = ownerRows.map(owner => {
    const entries = entryRows.filter(entry => entry.ownerId === owner.id);
    const earnedCentavos = sum(
      entries
        .filter(
          entry =>
            entry.entryType === "earned" || entry.entryType === "adjustment"
        )
        .map(entry => entry.amountCentavos)
    );
    const distributedCentavos = sum(
      entries
        .filter(entry => entry.entryType === "distributed")
        .map(entry => entry.amountCentavos)
    );
    const ownerCapital = capitalRows.filter(
      entry => entry.ownerId === owner.id
    );
    const contributedCentavos = sum(
      ownerCapital
        .filter(entry => entry.transactionType === "capital_contribution")
        .map(entry => entry.amountCentavos)
    );
    const withdrawnCentavos = sum(
      ownerCapital
        .filter(entry => entry.transactionType === "capital_withdrawal")
        .map(entry => entry.amountCentavos)
    );
    return {
      ...owner,
      shareBasisPoints: currentShareByOwner.get(owner.id) ?? 0,
      currentProfitShareBasisPoints: currentShareByOwner.get(owner.id) ?? 0,
      latestRecordedShareBasisPoints:
        latestByOwner.get(owner.id)?.shareBasisPoints ?? 0,
      profitEarnedCentavos: earnedCentavos,
      profitDistributedCentavos: distributedCentavos,
      profitOwedCentavos: earnedCentavos - distributedCentavos,
      capitalContributedCentavos: contributedCentavos,
      capitalWithdrawnCentavos: withdrawnCentavos,
      currentCapitalCentavos: contributedCentavos - withdrawnCentavos,
      currentBoxes:
        (contributedCentavos - withdrawnCentavos) /
        Math.max(1, settingsRows[0]?.boxCostCentavos ?? 3_500_000),
    };
  });
  return {
    ownerSummaries,
    entries: entryRows.slice(0, 100),
    totalInvestorCapitalCentavos: currentShares.totalInvestorCapitalCentavos,
    profitShareMode: settingsRows[0]?.profitShareMode ?? "automatic",
    dailyGrossProfitCentavos,
    currentWeekSettlement: {
      startDate: dayKey(weekRanges.currentWeekStart),
      endDate: dayKey(
        new Date(weekRanges.currentWeekEnd.getTime() - 86_400_000)
      ),
      owners: currentWeekSettlement,
    },
    previousWeekSettlement: {
      startDate: dayKey(weekRanges.previousWeekStart),
      endDate: dayKey(
        new Date(weekRanges.previousWeekEnd.getTime() - 86_400_000)
      ),
      owners: previousWeekSettlement,
    },
    capitalHistoryTimeline,
  };
}
