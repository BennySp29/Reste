// Reste — Generic Budget Calculation Engine & Category Defaults

export const DEFAULT_EXPENSE_CATEGORIES = [
  'Car',
  'Childcare',
  'Clothes',
  'Clubs and Activities',
  'Council Tax',
  'Debt Repayment',
  'Groceries',
  'Health',
  'Insurance',
  'Investments',
  'Lifestyle',
  'Misc',
  'Others/Irregular',
  'Phone Bill',
  'Rent or Mortgage',
  'Repairs & Maintenance',
  'Savings',
  'School Meals',
  'School Trips',
  'Service Charge/Ground Rent',
  'Subscriptions',
  'Takeaways/Eating Out',
  'Transport',
  'Utilities',
];

export const DEFAULT_INCOME_CATEGORIES = [
  'Aid',
  'Business Profits',
  'Dividends',
  'Employment',
  'Grant',
  'Income Support',
  'Interest',
  'Leftover Balance',
  'Loan',
  'Main Income',
  'Other',
  'Pension',
  'Rental Income',
  'Side Hustle',
];

export const FREQUENCY_OPTIONS = [
  { value: 'monthly', label: 'Monthly', divisor: 1 },
  { value: 'bi_monthly', label: 'Bi-Monthly', divisor: 2 },
  { value: 'quarterly', label: 'Quarterly', divisor: 3 },
  { value: 'six_monthly', label: 'Every 6 Months', divisor: 6 },
  { value: 'annually', label: 'Annually', divisor: 12 },
  { value: 'four_weekly', label: '4-Weekly', divisor: 12 / 13 },
  { value: 'weekly', label: 'Weekly', divisor: 12 / 52 },
];

export function daysInMonth(year, month1Based) {
  return new Date(year, month1Based, 0).getDate();
}

export function clampPayday(paydayDay) {
  const n = parseInt(paydayDay, 10);
  if (Number.isNaN(n) || n < 1) return 1;
  return Math.min(31, n);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function addMonthsYM(year, month1Based, delta) {
  const idx = year * 12 + (month1Based - 1) + delta;
  const ny = Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return [ny, nm];
}

export function getCycleKeyForDate(dateISO, paydayDay = 1) {
  const pDay = clampPayday(paydayDay);
  const m = String(dateISO || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(dateISO || '').slice(0, 7);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (pDay <= 1) return `${y}-${pad2(mo)}`;
  const startDay = Math.min(pDay, daysInMonth(y, mo));
  if (d >= startDay) return `${y}-${pad2(mo)}`;
  const [py, pm] = addMonthsYM(y, mo, -1);
  return `${py}-${pad2(pm)}`;
}

export function getCurrentCycleKey(paydayDay = 1, now = new Date()) {
  const localISO = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  return getCycleKeyForDate(localISO, paydayDay);
}

export function resolveActiveCycleKey(household, now = new Date()) {
  const raw = household?.active_month;
  if (!raw || raw === 'current' || !/^\d{4}-\d{2}$/.test(raw)) {
    return getCurrentCycleKey(household?.payday_day, now);
  }
  return raw;
}

export function getCycleRange(cycleKey, paydayDay = 1) {
  const pDay = clampPayday(paydayDay);
  const m = String(cycleKey || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) {
    return {
      cycleKey: cycleKey || '',
      startISO: '',
      endISO: '',
      shortLabel: cycleKey || 'Current Cycle',
      fullLabel: cycleKey || 'Current Cycle',
    };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  if (pDay <= 1) {
    const lastD = daysInMonth(y, mo);
    const startISO = `${y}-${pad2(mo)}-01`;
    const endISO = `${y}-${pad2(mo)}-${pad2(lastD)}`;
    const mName = monthsShort[mo - 1];
    return {
      cycleKey,
      startISO,
      endISO,
      shortLabel: `${mName} ${y}`,
      fullLabel: `1 ${mName} – ${lastD} ${mName} ${y}`,
    };
  }

  const startD = Math.min(pDay, daysInMonth(y, mo));
  const [ny, nm] = addMonthsYM(y, mo, 1);
  const nextPayD = Math.min(pDay, daysInMonth(ny, nm));
  const endDate = new Date(ny, nm - 1, nextPayD - 1);
  const ey = endDate.getFullYear();
  const em = endDate.getMonth() + 1;
  const ed = endDate.getDate();

  const startISO = `${y}-${pad2(mo)}-${pad2(startD)}`;
  const endISO = `${ey}-${pad2(em)}-${pad2(ed)}`;
  const smName = monthsShort[mo - 1];
  const emName = monthsShort[em - 1];
  const shortLabel = `${startD} ${smName} – ${ed} ${emName}`;
  const fullLabel = y === ey ? `${startD} ${smName} – ${ed} ${emName} ${ey}` : `${startD} ${smName} ${y} – ${ed} ${emName} ${ey}`;
  return { cycleKey, startISO, endISO, shortLabel, fullLabel };
}

export function getNextCycleKey(cycleKey) {
  const m = String(cycleKey || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return '';
  const [ny, nm] = addMonthsYM(Number(m[1]), Number(m[2]), 1);
  return `${ny}-${pad2(nm)}`;
}

export function getCyclePace(cycleRange, now = new Date()) {
  const parseLocal = (iso) => {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };
  const start = parseLocal(cycleRange?.startISO);
  const end = parseLocal(cycleRange?.endISO);
  if (!start || !end) {
    return { totalDays: 30, elapsedDays: 1, daysLeft: 29, pacePct: 0 };
  }
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const totalDays = Math.max(1, Math.round((end - start) / 86400000) + 1);
  const elapsedDays = Math.min(totalDays, Math.max(0, Math.round((today - start) / 86400000) + 1));
  const daysLeft = Math.max(0, totalDays - elapsedDays);
  const pacePct = Math.min(100, Math.max(0, (elapsedDays / totalDays) * 100));
  return { totalDays, elapsedDays, daysLeft, pacePct };
}

export function roundUpToNearest(amount, step = 50) {
  const clean = Number(Number(amount || 0).toFixed(6));
  if (clean <= 0) return 0;
  if (!step || step <= 0) return clean;
  return Math.ceil(clean / step) * step;
}

export function computeMonthlyAmount(rawCost, frequency) {
  const cost = Number(rawCost) || 0;
  switch (frequency) {
    case 'bi_monthly':
      return cost / 2;
    case 'quarterly':
      return cost / 3;
    case 'six_monthly':
      return cost / 6;
    case 'annually':
      return cost / 12;
    case 'four_weekly':
      return (cost * 13) / 12;
    case 'weekly':
      return (cost * 52) / 12;
    case 'monthly':
    default:
      return cost;
  }
}

export function computePrepaymentTarget(item, now = new Date()) {
  const m = String(item?.due_date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const due = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysUntil = Math.round((due - today) / 86400000);
  const periodMap = {
    monthly: 1,
    bi_monthly: 2,
    quarterly: 3,
    six_monthly: 6,
    annually: 12,
    four_weekly: 12 / 13,
    weekly: 12 / 52,
  };
  const periodMonths = periodMap[item?.frequency || 'monthly'] || 1;
  const rawCost =
    item?.raw_cost !== null && item?.raw_cost !== undefined ? Number(item.raw_cost) : Number(item?.amount || 0);
  const monthsLeft = Math.max(0, daysUntil / 30.4375);
  const progress = daysUntil <= 0 ? 1 : Math.min(1, Math.max(0, 1 - monthsLeft / periodMonths));
  const targetSaved = Number((rawCost * progress).toFixed(2));
  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dueLabel = `${Number(m[3])} ${monthsShort[Number(m[2]) - 1]} ${m[1]}`;
  let countdownLabel;
  if (daysUntil < 0) countdownLabel = 'Overdue';
  else if (daysUntil === 0) countdownLabel = 'Due today';
  else if (daysUntil < 45) countdownLabel = `${daysUntil}d`;
  else countdownLabel = `${Math.max(1, Math.round(daysUntil / 30.4375))}m`;
  return {
    dueISO: item.due_date,
    dueLabel,
    daysUntil,
    isOverdue: daysUntil < 0,
    rawCost,
    targetSaved,
    progressPct: Math.round(progress * 100),
    countdownLabel,
  };
}

export function getEffectiveSplitA(household, items) {
  const incomes = items.filter((i) => i.scope === 'joint' && i.section === 'income');
  const partnerAIncome = incomes.reduce((s, i) => s + Number(i.partner_a_amount || 0), 0);
  const partnerBIncome = incomes.reduce((s, i) => s + Number(i.partner_b_amount || 0), 0);
  const combinedPersonal = partnerAIncome + partnerBIncome;
  const suggestedA = combinedPersonal > 0 ? partnerAIncome / combinedPersonal : 0.5;

  const isFixed = household?.split_mode === 'fixed';
  let activeA = Number(household?.partner_a_split ?? 0.5);
  if (isFixed) {
    const fixedA = Number(household?.partner_a_joint_transfer || 0);
    const fixedB = Number(household?.partner_b_joint_transfer || 0);
    const fixedTotal = fixedA + fixedB;
    activeA = fixedTotal > 0 ? fixedA / fixedTotal : 0.5;
  } else if (household?.split_mode === 'equal') {
    activeA = 0.5;
  } else if (household?.split_mode === 'suggested') {
    activeA = suggestedA;
  }
  activeA = Math.min(1, Math.max(0, activeA));

  return {
    activeA,
    activeB: 1 - activeA,
    suggestedA,
    suggestedB: 1 - suggestedA,
    partnerAIncome,
    partnerBIncome,
    isFixed,
  };
}

function computeBudgetSnapshot(h, list) {
  const split = getEffectiveSplitA(h, list);
  const { activeA, activeB, suggestedA, suggestedB, partnerAIncome, partnerBIncome } = split;

  // Income
  const incomeItems = list.filter((i) => i.scope === 'joint' && i.section === 'income');
  const jointDirectIncome = incomeItems.reduce((s, i) => s + Number(i.amount || 0), 0);
  const totalHouseholdIncome = jointDirectIncome + partnerAIncome + partnerBIncome;

  // Joint Expense Sections
  const regularExpenses = list.filter((i) => i.scope === 'joint' && i.section === 'regular_expense');
  const budgetedExpenses = list.filter((i) => i.scope === 'joint' && i.section === 'budgeted_expense');
  const prepayments = list.filter((i) => i.scope === 'joint' && i.section === 'prepayment');

  const getItemMonthly = (item) => {
    if (item.section === 'prepayment') {
      const raw = item.raw_cost !== null && item.raw_cost !== undefined ? Number(item.raw_cost) : Number(item.amount || 0);
      return computeMonthlyAmount(raw, item.frequency || 'monthly');
    }
    return Number(item.amount || 0);
  };

  const getItemSplitA = (item) => {
    if (item.custom_split_a !== null && item.custom_split_a !== undefined && item.custom_split_a !== '') {
      const v = Number(item.custom_split_a);
      if (!Number.isNaN(v)) return Math.min(1, Math.max(0, v));
    }
    return activeA;
  };

  let regularTotal = 0;
  let budgetedTotal = 0;
  let prepaymentTotal = 0;
  let jointBillsA = 0;
  let jointBillsB = 0;

  const categoryTotals = {};
  const addCat = (cat, amt) => {
    const c = cat || 'Others/Irregular';
    categoryTotals[c] = (categoryTotals[c] || 0) + amt;
  };

  regularExpenses.forEach((item) => {
    const amt = getItemMonthly(item);
    const sA = getItemSplitA(item);
    regularTotal += amt;
    jointBillsA += amt * sA;
    jointBillsB += amt * (1 - sA);
    addCat(item.category, amt);
  });

  budgetedExpenses.forEach((item) => {
    const amt = getItemMonthly(item);
    const sA = getItemSplitA(item);
    budgetedTotal += amt;
    jointBillsA += amt * sA;
    jointBillsB += amt * (1 - sA);
    addCat(item.category, amt);
  });

  prepayments.forEach((item) => {
    const amt = getItemMonthly(item);
    const sA = getItemSplitA(item);
    prepaymentTotal += amt;
    jointBillsA += amt * sA;
    jointBillsB += amt * (1 - sA);
    addCat(item.category, amt);
  });

  const jointExpenseSubtotal = regularTotal + budgetedTotal + prepaymentTotal;

  // Auto-calculated Joint Account Transfers (bills rounded up to nearest £50 + optional) or Fixed £ transfers
  const isFixedTransfer = h.split_mode === 'fixed';
  const roundStep = Number(h.transfer_round_to ?? 50);
  const roundedBaseA = isFixedTransfer ? Number(h.partner_a_joint_transfer || 0) : roundUpToNearest(jointBillsA, roundStep);
  const roundedBaseB = isFixedTransfer ? Number(h.partner_b_joint_transfer || 0) : roundUpToNearest(jointBillsB, roundStep);
  const jointExtraA = isFixedTransfer ? 0 : roundedBaseA - jointBillsA;
  const jointExtraB = isFixedTransfer ? 0 : roundedBaseB - jointBillsB;
  const jointOptionalA = isFixedTransfer ? 0 : Number(h.partner_a_joint_optional || 0);
  const jointOptionalB = isFixedTransfer ? 0 : Number(h.partner_b_joint_optional || 0);
  const transferA = roundedBaseA + jointOptionalA;
  const transferB = roundedBaseB + jointOptionalB;
  const jointAccountInflow = transferA + transferB + jointDirectIncome;
  const jointDisposable = jointAccountInflow - jointExpenseSubtotal;

  const computePartner = (scope, income, transfer, roundedBase, billsShare, jointExtra, jointOptional) => {
    const debts = list.filter((i) => i.scope === scope && i.section === 'debt');
    const bills = list.filter((i) => i.scope === scope && i.section === 'personal_bill');
    const savings = list.filter((i) => i.scope === scope && i.section === 'savings');
    const budgeted = list.filter((i) => i.scope === scope && i.section === 'personal_budgeted');

    const debtExpected = debts.reduce((s, i) => s + Number(i.amount || 0), 0);
    const debtActual = debts.reduce((s, i) => s + Number(i.actual_amount || 0), 0);
    const billsSubtotal = bills.reduce((s, i) => s + Number(i.amount || 0), 0);
    const savingsSubtotal = savings.reduce((s, i) => s + Number(i.amount || 0), 0);
    const budgetedExpected = budgeted.reduce((s, i) => s + Number(i.amount || 0), 0);
    const budgetedActual = budgeted.reduce((s, i) => s + Number(i.actual_amount || 0), 0);

    const nonJointOutgoings = debtExpected + billsSubtotal + savingsSubtotal + budgetedExpected;
    const totalExpenditure = transfer + nonJointOutgoings;
    const disposable = income - totalExpenditure;

    return {
      income,
      transfer,
      roundedBase,
      billsShare,
      jointExtra,
      jointOptional,
      debts,
      bills,
      savings,
      budgeted,
      debtExpected,
      debtActual,
      billsSubtotal,
      savingsSubtotal,
      budgetedExpected,
      budgetedActual,
      nonJointOutgoings,
      totalExpenditure,
      disposable,
    };
  };

  const partnerA = computePartner('partner_a', partnerAIncome, transferA, roundedBaseA, jointBillsA, jointExtraA, jointOptionalA);
  const partnerB = computePartner('partner_b', partnerBIncome, transferB, roundedBaseB, jointBillsB, jointExtraB, jointOptionalB);

  const totalHouseholdExpenditure = jointExpenseSubtotal + partnerA.nonJointOutgoings + partnerB.nonJointOutgoings;
  const totalHouseholdDisposable = totalHouseholdIncome - totalHouseholdExpenditure;

  const jointDebtItems = regularExpenses.filter((i) => i.category === 'Debt Repayment');
  const jointDebtExpected = jointDebtItems.reduce((s, i) => s + Number(i.amount || 0), 0);
  const jointDebtActual = jointDebtItems.reduce((s, i) => s + Number(i.actual_amount || 0), 0);

  const categoriesSorted = Object.entries(categoryTotals)
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => b.total - a.total);

  return {
    isFixedTransfer,
    split: { activeA, activeB, suggestedA, suggestedB, isFixed: isFixedTransfer },
    incomeItems,
    jointDirectIncome,
    partnerAIncome,
    partnerBIncome,
    totalHouseholdIncome,
    regularExpenses,
    budgetedExpenses,
    prepayments,
    regularTotal,
    budgetedTotal,
    prepaymentTotal,
    jointExpenseSubtotal,
    jointBillsA,
    jointBillsB,
    transferA,
    transferB,
    jointAccountInflow,
    jointDisposable,
    partnerA,
    partnerB,
    totalHouseholdExpenditure,
    totalHouseholdDisposable,
    jointDebtItems,
    jointDebtExpected,
    jointDebtActual,
    categoriesSorted,
  };
}

const hasOverrideVal = (val) => val !== null && val !== undefined && val !== '';

function buildNextMonthHousehold(h) {
  const src = h || {};
  return {
    ...src,
    split_mode: hasOverrideVal(src.next_split_mode) ? src.next_split_mode : src.split_mode,
    partner_a_split: hasOverrideVal(src.next_partner_a_split)
      ? Number(src.next_partner_a_split)
      : src.partner_a_split,
    partner_a_joint_transfer: hasOverrideVal(src.next_partner_a_joint_transfer)
      ? Number(src.next_partner_a_joint_transfer)
      : src.partner_a_joint_transfer,
    partner_b_joint_transfer: hasOverrideVal(src.next_partner_b_joint_transfer)
      ? Number(src.next_partner_b_joint_transfer)
      : src.partner_b_joint_transfer,
    partner_a_joint_optional: hasOverrideVal(src.next_partner_a_joint_optional)
      ? Number(src.next_partner_a_joint_optional)
      : src.partner_a_joint_optional,
    partner_b_joint_optional: hasOverrideVal(src.next_partner_b_joint_optional)
      ? Number(src.next_partner_b_joint_optional)
      : src.partner_b_joint_optional,
  };
}

export function hasNextSplitOverride(h) {
  const src = h || {};
  const curMode = src.split_mode || 'custom';
  const nextMode = hasOverrideVal(src.next_split_mode) ? src.next_split_mode : curMode;
  const splitDiffers =
    nextMode !== curMode ||
    (nextMode === 'custom' &&
      hasOverrideVal(src.next_partner_a_split) &&
      Math.abs(Number(src.next_partner_a_split) - Number(src.partner_a_split ?? 0.5)) > 0.0004);
  const optADiffers =
    hasOverrideVal(src.next_partner_a_joint_optional) &&
    Math.abs(Number(src.next_partner_a_joint_optional) - Number(src.partner_a_joint_optional || 0)) > 0.004;
  const optBDiffers =
    hasOverrideVal(src.next_partner_b_joint_optional) &&
    Math.abs(Number(src.next_partner_b_joint_optional) - Number(src.partner_b_joint_optional || 0)) > 0.004;
  const fixedADiffers =
    hasOverrideVal(src.next_partner_a_joint_transfer) &&
    Math.abs(Number(src.next_partner_a_joint_transfer) - Number(src.partner_a_joint_transfer || 0)) > 0.004;
  const fixedBDiffers =
    hasOverrideVal(src.next_partner_b_joint_transfer) &&
    Math.abs(Number(src.next_partner_b_joint_transfer) - Number(src.partner_b_joint_transfer || 0)) > 0.004;
  return Boolean(
    splitDiffers ||
      (nextMode !== 'fixed' && (optADiffers || optBDiffers)) ||
      (nextMode === 'fixed' && (fixedADiffers || fixedBDiffers))
  );
}

const isEndedBeforeCycle = (item, cycleKey) =>
  Boolean(item.end_cycle && cycleKey && item.end_cycle < cycleKey);
const isEndingAfterCycle = (item, cycleKey) =>
  Boolean(item.end_cycle && cycleKey && item.end_cycle <= cycleKey);

function isItemChangedForNext(item) {
  if (item.section === 'income') {
    return (
      (hasOverrideVal(item.next_amount) && Math.abs(Number(item.next_amount) - Number(item.amount || 0)) > 0.004) ||
      (hasOverrideVal(item.next_partner_a_amount) &&
        Math.abs(Number(item.next_partner_a_amount) - Number(item.partner_a_amount || 0)) > 0.004) ||
      (hasOverrideVal(item.next_partner_b_amount) &&
        Math.abs(Number(item.next_partner_b_amount) - Number(item.partner_b_amount || 0)) > 0.004)
    );
  }
  if (!hasOverrideVal(item.next_amount)) return false;
  const baseVal =
    item.section === 'prepayment'
      ? Number(item.raw_cost !== null && item.raw_cost !== undefined ? item.raw_cost : item.amount || 0)
      : Number(item.amount || 0);
  return Math.abs(Number(item.next_amount) - baseVal) > 0.004;
}

function applyNextMonthOverride(item, annotate = false) {
  if (item.section === 'income') {
    const curJ = Number(item.amount || 0);
    const curA = Number(item.partner_a_amount || 0);
    const curB = Number(item.partner_b_amount || 0);
    const nextJ = hasOverrideVal(item.next_amount) ? Number(item.next_amount) : curJ;
    const nextA = hasOverrideVal(item.next_partner_a_amount) ? Number(item.next_partner_a_amount) : curA;
    const nextB = hasOverrideVal(item.next_partner_b_amount) ? Number(item.next_partner_b_amount) : curB;
    const changed =
      Math.abs(nextJ - curJ) > 0.004 || Math.abs(nextA - curA) > 0.004 || Math.abs(nextB - curB) > 0.004;
    if (!annotate) {
      return { ...item, amount: nextJ, partner_a_amount: nextA, partner_b_amount: nextB };
    }
    return {
      ...item,
      amount: nextJ,
      partner_a_amount: nextA,
      partner_b_amount: nextB,
      _isNextOverride: changed,
      _currentAmount: curJ,
      _currentPartnerAAmount: curA,
      _currentPartnerBAmount: curB,
      _currentRowTotal: curJ + curA + curB,
    };
  }
  if (!hasOverrideVal(item.next_amount)) {
    return { ...item };
  }
  if (item.section === 'prepayment') {
    const curRaw = Number(
      item.raw_cost !== null && item.raw_cost !== undefined ? item.raw_cost : item.amount || 0
    );
    const curMonthly = Number(computeMonthlyAmount(curRaw, item.frequency || 'monthly').toFixed(2));
    const nextRaw = Number(item.next_amount);
    const nextMonthly = Number(computeMonthlyAmount(nextRaw, item.frequency || 'monthly').toFixed(2));
    const changed = Math.abs(nextRaw - curRaw) > 0.004;
    if (!annotate) {
      return { ...item, raw_cost: nextRaw, amount: nextMonthly };
    }
    return {
      ...item,
      raw_cost: nextRaw,
      amount: nextMonthly,
      _isNextOverride: changed,
      _currentRawCost: curRaw,
      _currentAmount: curMonthly,
    };
  }
  const curAmt = Number(item.amount || 0);
  const nextAmt = Number(item.next_amount);
  const changed = Math.abs(nextAmt - curAmt) > 0.004;
  if (!annotate) {
    return { ...item, amount: nextAmt };
  }
  return {
    ...item,
    amount: nextAmt,
    _isNextOverride: changed,
    _currentAmount: curAmt,
  };
}

export function computeBudgetModel(household, items, spendLogs, activeMonth) {
  const h = household || {};
  const list = Array.isArray(items) ? items : [];
  const logs = Array.isArray(spendLogs) ? spendLogs : [];

  const paydayDay = clampPayday(h.payday_day ?? 1);
  const activeCycleKey = !activeMonth || activeMonth === 'current' ? resolveActiveCycleKey(h) : activeMonth;
  const cycleRange = getCycleRange(activeCycleKey, paydayDay);
  const cyclePace = getCyclePace(cycleRange);
  const nextCycleKey = getNextCycleKey(activeCycleKey);
  const nextCycleRange = getCycleRange(nextCycleKey, paydayDay);

  const liveItems = list.filter((i) => !i.archived_cycle);
  const activeItems = activeCycleKey
    ? liveItems.filter((i) => (!i.start_cycle || i.start_cycle <= activeCycleKey) && !isEndedBeforeCycle(i, activeCycleKey))
    : liveItems;
  const upcomingItems = activeCycleKey
    ? liveItems.filter((i) => i.start_cycle && i.start_cycle > activeCycleKey)
    : [];

  const monthLogs = activeCycleKey
    ? logs.filter((l) => {
      const key = l.spend_date ? getCycleKeyForDate(l.spend_date, paydayDay) : l.month_key;
      return key === activeCycleKey;
    })
    : logs;

  const snap = computeBudgetSnapshot(h, activeItems);
  const personalCardCreditA = monthLogs
    .filter((l) => l.paid_by === 'partner_a')
    .reduce((s, l) => s + Number(l.amount || 0), 0);
  const personalCardCreditB = monthLogs
    .filter((l) => l.paid_by === 'partner_b')
    .reduce((s, l) => s + Number(l.amount || 0), 0);

  snap.personalCardCreditA = personalCardCreditA;
  snap.personalCardCreditB = personalCardCreditB;
  snap.netTransferA = snap.transferA - personalCardCreditA;
  snap.netTransferB = snap.transferB - personalCardCreditB;
  snap.partnerA.personalCardCredit = personalCardCreditA;
  snap.partnerB.personalCardCredit = personalCardCreditB;
  snap.partnerA.netTransfer = snap.netTransferA;
  snap.partnerB.netTransfer = snap.netTransferB;

  const upcomingJointItems = upcomingItems.filter((i) => i.scope === 'joint');
  snap.partnerA.upcomingItems = upcomingItems.filter((i) => i.scope === 'partner_a');
  snap.partnerB.upcomingItems = upcomingItems.filter((i) => i.scope === 'partner_b');

  const isEndingThisCycle = (i) =>
    i.section === 'personal_budgeted' || isEndingAfterCycle(i, activeCycleKey);
  const endingOneOffItems = activeItems.filter(isEndingThisCycle);
  let nextMonthPreview = null;
  if (nextCycleKey) {
    const nextList = [];
    liveItems.forEach((i) => {
      const isFuture = Boolean(i.start_cycle && activeCycleKey && i.start_cycle > activeCycleKey);
      if (isFuture) {
        if (i.start_cycle <= nextCycleKey && !isEndedBeforeCycle(i, nextCycleKey)) nextList.push(i);
        return;
      }
      if (isEndingThisCycle(i)) return;
      nextList.push(applyNextMonthOverride(i, false));
    });
    const nextSnap = computeBudgetSnapshot(buildNextMonthHousehold(h), nextList);
    nextMonthPreview = {
      cycleKey: nextCycleKey,
      cycleRange: nextCycleRange,
      splitChangedNext: hasNextSplitOverride(h),
      totalHouseholdIncome: nextSnap.totalHouseholdIncome,
      jointExpenseSubtotal: nextSnap.jointExpenseSubtotal,
      jointAccountInflow: nextSnap.jointAccountInflow,
      transferA: nextSnap.transferA,
      transferB: nextSnap.transferB,
      jointDisposable: nextSnap.jointDisposable,
      partnerADisposable: nextSnap.partnerA.disposable,
      partnerBDisposable: nextSnap.partnerB.disposable,
      partnerA: {
        income: nextSnap.partnerA.income,
        transfer: nextSnap.partnerA.transfer,
        recurringOutgoings:
          nextSnap.partnerA.debtExpected + nextSnap.partnerA.billsSubtotal + nextSnap.partnerA.savingsSubtotal,
        budgetedExpected: nextSnap.partnerA.budgetedExpected,
        totalExpenditure: nextSnap.partnerA.totalExpenditure,
        disposable: nextSnap.partnerA.disposable,
      },
      partnerB: {
        income: nextSnap.partnerB.income,
        transfer: nextSnap.partnerB.transfer,
        recurringOutgoings:
          nextSnap.partnerB.debtExpected + nextSnap.partnerB.billsSubtotal + nextSnap.partnerB.savingsSubtotal,
        budgetedExpected: nextSnap.partnerB.budgetedExpected,
        totalExpenditure: nextSnap.partnerB.totalExpenditure,
        disposable: nextSnap.partnerB.disposable,
      },
      startingJoint: upcomingJointItems.filter((i) => i.start_cycle <= nextCycleKey),
      startingPersonalA: snap.partnerA.upcomingItems.filter((i) => i.start_cycle <= nextCycleKey),
      startingPersonalB: snap.partnerB.upcomingItems.filter((i) => i.start_cycle <= nextCycleKey),
      changedJoint: activeItems.filter((i) => i.scope === 'joint' && !isEndingThisCycle(i) && isItemChangedForNext(i)),
      changedPersonalA: activeItems.filter((i) => i.scope === 'partner_a' && !isEndingThisCycle(i) && isItemChangedForNext(i)),
      changedPersonalB: activeItems.filter((i) => i.scope === 'partner_b' && !isEndingThisCycle(i) && isItemChangedForNext(i)),
      endingJoint: activeItems.filter((i) => i.scope === 'joint' && i.section !== 'personal_budgeted' && isEndingAfterCycle(i, activeCycleKey)),
      endingPersonalA: activeItems.filter((i) => i.scope === 'partner_a' && i.section !== 'personal_budgeted' && isEndingAfterCycle(i, activeCycleKey)),
      endingPersonalB: activeItems.filter((i) => i.scope === 'partner_b' && i.section !== 'personal_budgeted' && isEndingAfterCycle(i, activeCycleKey)),
      clearingPersonalA: activeItems.filter((i) => i.scope === 'partner_a' && i.section === 'personal_budgeted'),
      clearingPersonalB: activeItems.filter((i) => i.scope === 'partner_b' && i.section === 'personal_budgeted'),
      endingOneOffCount: endingOneOffItems.length,
    };
  }
  const potActuals = {};
  monthLogs.forEach((l) => {
    const key = l.pot_name || 'Other';
    potActuals[key] = (potActuals[key] || 0) + Number(l.amount || 0);
  });

  const potTrackers = snap.budgetedExpenses.map((pot) => {
    const budget = Number(pot.amount || 0);
    const actual = Number(potActuals[pot.name] || 0);
    const remaining = budget - actual;
    const pct = budget > 0 ? Math.min(100, Math.max(0, (actual / budget) * 100)) : 0;
    return {
      id: pot.id,
      name: pot.name,
      category: pot.category,
      budget,
      actual,
      remaining,
      pct,
      over: actual > budget,
    };
  });

  return {
    ...snap,
    paydayDay,
    activeCycleKey,
    cycleRange,
    cyclePace,
    nextCycleKey,
    nextCycleRange,
    upcomingJointItems,
    nextMonthPreview,
    monthLogs,
    potTrackers,
  };
}

export function computeNextMonthModel(household, items, currentCycleKey) {
  const h = household || {};
  const list = Array.isArray(items) ? items : [];
  const paydayDay = clampPayday(h.payday_day ?? 1);
  const curKey = !currentCycleKey || currentCycleKey === 'current' ? resolveActiveCycleKey(h) : currentCycleKey;
  const nextCycleKey = getNextCycleKey(curKey);
  const nextCycleRange = getCycleRange(nextCycleKey, paydayDay);

  const liveItems = list.filter((i) => !i.archived_cycle);
  const nextItems = [];
  const endedNextItems = [];

  liveItems.forEach((i) => {
    const isFuture = Boolean(i.start_cycle && curKey && i.start_cycle > curKey);
    if (isFuture) {
      if (nextCycleKey && i.start_cycle <= nextCycleKey && !isEndedBeforeCycle(i, nextCycleKey)) {
        nextItems.push({ ...i, _isFutureNew: true });
      }
      return;
    }
    if (i.section === 'personal_budgeted') return;
    if (isEndingAfterCycle(i, curKey)) {
      endedNextItems.push({ ...i });
      return;
    }
    nextItems.push(applyNextMonthOverride(i, true));
  });

  const snap = computeBudgetSnapshot(buildNextMonthHousehold(h), nextItems);
  snap.personalCardCreditA = 0;
  snap.personalCardCreditB = 0;
  snap.netTransferA = snap.transferA;
  snap.netTransferB = snap.transferB;
  snap.partnerA.personalCardCredit = 0;
  snap.partnerB.personalCardCredit = 0;
  snap.partnerA.netTransfer = snap.transferA;
  snap.partnerB.netTransfer = snap.transferB;

  const potTrackers = snap.budgetedExpenses.map((pot) => {
    const budget = Number(pot.amount || 0);
    return {
      id: pot.id,
      name: pot.name,
      category: pot.category,
      budget,
      actual: 0,
      remaining: budget,
      pct: 0,
      over: false,
    };
  });

  return {
    ...snap,
    isNextMonth: true,
    hasNextSplitOverride: hasNextSplitOverride(h),
    paydayDay,
    currentCycleKey: curKey,
    activeCycleKey: nextCycleKey,
    cycleRange: nextCycleRange,
    cyclePace: { totalDays: 30, elapsedDays: 0, daysLeft: 30, pacePct: 0 },
    nextCycleKey,
    nextCycleRange,
    monthLogs: [],
    potTrackers,
    endedNextItems,
  };
}

export function buildArchiveAndInsights(household, items, spendLogs, snapshots, currentCycleKey) {
  const h = household || {};
  const list = Array.isArray(items) ? items : [];
  const logs = Array.isArray(spendLogs) ? spendLogs : [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  const paydayDay = clampPayday(h.payday_day ?? 1);
  const pots = list.filter((i) => !i.archived_cycle && i.scope === 'joint' && i.section === 'budgeted_expense');

  const snapByKey = {};
  snaps.forEach((s) => {
    if (s?.month_key) snapByKey[s.month_key] = s;
  });

  const logsByKey = {};
  logs.forEach((l) => {
    const ck = l.spend_date ? getCycleKeyForDate(l.spend_date, paydayDay) : l.month_key;
    if (!ck) return;
    if (!logsByKey[ck]) logsByKey[ck] = [];
    logsByKey[ck].push(l);
  });

  const cycleKeys = new Set();
  Object.keys(snapByKey).forEach((k) => {
    if (!currentCycleKey || k < currentCycleKey) cycleKeys.add(k);
  });
  Object.keys(logsByKey).forEach((k) => {
    if (!currentCycleKey || k < currentCycleKey) cycleKeys.add(k);
  });

  const sortedNewestFirst = [...cycleKeys].sort().reverse();
  const potNamesSet = new Set(pots.map((p) => p.name));
  snaps.forEach((s) => {
    Object.keys(s?.pot_totals || {}).forEach((pn) => potNamesSet.add(pn));
  });
  logs.forEach((l) => {
    if (l?.pot_name) potNamesSet.add(l.pot_name);
  });
  const potNames = [...potNamesSet];

  const cycles = sortedNewestFirst.map((cycleKey) => {
    const snap = snapByKey[cycleKey] || null;
    const receipts = [...(logsByKey[cycleKey] || [])].sort((a, b) =>
      String(b.spend_date || '').localeCompare(String(a.spend_date || ''))
    );
    const range = getCycleRange(cycleKey, paydayDay);
    const potTotals = {};

    if (snap?.pot_totals && Object.keys(snap.pot_totals).length) {
      Object.entries(snap.pot_totals).forEach(([k, v]) => {
        potTotals[k] = Number(v || 0);
      });
    } else {
      receipts.forEach((l) => {
        const pn = l.pot_name || 'Other';
        potTotals[pn] = (potTotals[pn] || 0) + Number(l.amount || 0);
      });
    }

    const totalSpent = Object.values(potTotals).reduce((s, v) => s + Number(v || 0), 0);
    const potBudgets = snap?.summary_json?.pot_budgets || {};

    return {
      cycleKey,
      label: snap?.label || range.shortLabel,
      fullLabel: range.fullLabel,
      potTotals,
      potBudgets,
      totalSpent,
      receipts,
      fromSnapshot: Boolean(snap),
    };
  });

  const chronological = [...cycles].reverse();
  const count = cycles.length;
  const avgTotalSpent = count > 0 ? cycles.reduce((s, c) => s + c.totalSpent, 0) / count : 0;
  const latestCycle = cycles[0] || null;
  const prevCycle = cycles[1] || null;

  let highestCycle = null;
  let lowestCycle = null;
  cycles.forEach((c) => {
    if (!highestCycle || c.totalSpent > highestCycle.totalSpent) highestCycle = c;
    if (!lowestCycle || c.totalSpent < lowestCycle.totalSpent) lowestCycle = c;
  });

  const totalCurrentPotBudget = pots.reduce((s, p) => s + Number(p.amount || 0), 0);
  const overallDelta =
    latestCycle && prevCycle
      ? latestCycle.totalSpent - prevCycle.totalSpent
      : latestCycle
        ? latestCycle.totalSpent - avgTotalSpent
        : 0;
  const overallDeltaBase = prevCycle ? prevCycle.totalSpent : avgTotalSpent;
  const overallDeltaPct = overallDeltaBase > 0 ? (overallDelta / overallDeltaBase) * 100 : 0;

  const perPotInsights = potNames
    .map((name) => {
      const potObj = pots.find((p) => p.name === name);
      const currentBudget = Number(potObj?.amount || 0);
      const avgSpent =
        count > 0 ? cycles.reduce((s, c) => s + Number(c.potTotals[name] || 0), 0) / count : 0;
      const latestArchivedSpent = latestCycle ? Number(latestCycle.potTotals[name] || 0) : 0;
      const prevArchivedSpent = prevCycle ? Number(prevCycle.potTotals[name] || 0) : null;
      const momDelta =
        prevArchivedSpent !== null
          ? latestArchivedSpent - prevArchivedSpent
          : latestCycle
            ? latestArchivedSpent - currentBudget
            : 0;
      const base = prevArchivedSpent !== null ? prevArchivedSpent : currentBudget;
      const momPct = base > 0 ? (momDelta / base) * 100 : 0;
      return {
        name,
        currentBudget,
        avgSpent,
        latestArchivedSpent,
        prevArchivedSpent,
        momDelta,
        momPct,
      };
    })
    .filter((p) => p.currentBudget > 0 || p.avgSpent > 0 || p.latestArchivedSpent > 0);

  return {
    cycles,
    chronological,
    count,
    avgTotalSpent,
    totalCurrentPotBudget,
    latestCycle,
    prevCycle,
    highestCycle,
    lowestCycle,
    overallDelta,
    overallDeltaPct,
    perPotInsights,
  };
}

export function buildPotSpendSeries(
  household,
  items,
  spendLogs,
  snapshots,
  currentCycleKey,
  selectedPot = 'ALL',
  maxMonths = 6
) {
  const h = household || {};
  const list = Array.isArray(items) ? items : [];
  const logs = Array.isArray(spendLogs) ? spendLogs : [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  const paydayDay = clampPayday(h.payday_day ?? 1);
  const curKey = !currentCycleKey || currentCycleKey === 'current' ? resolveActiveCycleKey(h) : currentCycleKey;
  const archive = buildArchiveAndInsights(h, list, logs, snaps, curKey);
  const activePots = list.filter(
    (i) =>
      !i.archived_cycle &&
      i.scope === 'joint' &&
      i.section === 'budgeted_expense' &&
      (!i.start_cycle || i.start_cycle <= curKey) &&
      (!i.end_cycle || i.end_cycle >= curKey)
  );

  const curPotTotals = {};
  logs.forEach((l) => {
    const ck = l.spend_date ? getCycleKeyForDate(l.spend_date, paydayDay) : l.month_key;
    if (ck !== curKey) return;
    const pn = l.pot_name || 'Other';
    curPotTotals[pn] = (curPotTotals[pn] || 0) + Number(l.amount || 0);
  });

  const curPotBudgets = {};
  activePots.forEach((p) => {
    curPotBudgets[p.name] = Number(p.amount || 0);
  });

  const curRange = getCycleRange(curKey, paydayDay);
  const allEntries = [
    ...archive.chronological.map((c) => ({ ...c, isCurrent: false })),
    {
      cycleKey: curKey,
      label: curRange.shortLabel,
      fullLabel: curRange.fullLabel,
      potTotals: curPotTotals,
      potBudgets: curPotBudgets,
      totalSpent: Object.values(curPotTotals).reduce((s, v) => s + Number(v || 0), 0),
      isCurrent: true,
    },
  ].slice(-Math.max(1, maxMonths));

  const potNameSet = new Set(activePots.map((p) => p.name));
  allEntries.forEach((e) => {
    Object.keys(e.potTotals || {}).forEach((pn) => potNameSet.add(pn));
    Object.keys(e.potBudgets || {}).forEach((pn) => potNameSet.add(pn));
  });
  const potNames = [...potNameSet].sort((a, b) => a.localeCompare(b));

  const monthsShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const getAxisLabel = (entry) => {
    if (entry.isCurrent && allEntries.length > 1) return 'Now';
    const match = String(entry.cycleKey || '').match(/^(\d{4})-(\d{2})$/);
    if (match) return monthsShort[Number(match[2]) - 1] || entry.label;
    return String(entry.label || '').slice(0, 6);
  };

  const isAll = !selectedPot || selectedPot === 'ALL';
  const currentBudget = isAll
    ? Object.values(curPotBudgets).reduce((s, v) => s + Number(v || 0), 0)
    : Number(curPotBudgets[selectedPot] || 0);

  const points = allEntries.map((entry) => {
    const spent = isAll
      ? Object.values(entry.potTotals || {}).reduce((s, v) => s + Number(v || 0), 0)
      : Number(entry.potTotals?.[selectedPot] || 0);
    const hasBudgets = Object.keys(entry.potBudgets || {}).length > 0;
    const budget = hasBudgets
      ? isAll
        ? Object.values(entry.potBudgets || {}).reduce((s, v) => s + Number(v || 0), 0)
        : Number(entry.potBudgets?.[selectedPot] ?? currentBudget)
      : currentBudget;
    return {
      cycleKey: entry.cycleKey,
      shortLabel: entry.label,
      axisLabel: getAxisLabel(entry),
      fullLabel: entry.fullLabel,
      isCurrent: entry.isCurrent,
      spent: Number(spent.toFixed(2)),
      budget: Number(budget.toFixed(2)),
      over: budget > 0 && spent > budget + 0.004,
    };
  });

  const maxVal = Math.max(1, ...points.map((pt) => Math.max(pt.spent, pt.budget)));
  const avgSpent =
    points.length > 0 ? points.reduce((s, pt) => s + pt.spent, 0) / points.length : 0;

  return {
    selectedPot: isAll ? 'ALL' : selectedPot,
    potNames,
    points,
    maxVal,
    avgSpent,
    currentBudget,
  };
}
