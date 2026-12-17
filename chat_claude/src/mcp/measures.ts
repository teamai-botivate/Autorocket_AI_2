/**
 * Business measures for the `query_metrics` tool.
 *
 * A measure gives a business name ("sales.order_value") ONE fixed definition: table + aggregate
 * (+ column) + built-in filters. Claude picks measures from an enum instead of guessing which
 * table/column means "revenue", so the same question always uses the same formula.
 *
 * Measures are only a naming layer over the schema catalog: columns, types, enum values, tenant
 * scoping and soft-delete rules still come from the catalog / query builders (query.ts).
 *
 * ⚠ REVIEW STATUS: every definition below is a PROPOSAL derived from the Prisma schema and has not
 * been signed off by the business. Check each one (especially which statuses count) and edit the
 * entry; nothing else needs to change. Measures without a status filter include every status —
 * Claude is told to say so, and can narrow with `filters` when the user asks for e.g. "confirmed".
 */
import type { Filter, Metric } from "./query.js";
import type { Domain } from "./registry.js";

export interface MeasureDef {
	/** `<area>.<name>`; this is what Claude sees and what is shown in the interpretation. */
	name: string;
	/** One line, business language. Claude reads this to pick the measure. */
	description: string;
	domain: Domain;
	table: string;
	metric: Metric;
	/** Numeric column for sum/avg/min/max. */
	column?: string;
	/** Always applied. A function gets today's date so rules like "overdue" stay correct. */
	filters?: Filter[] | ((now: Date) => Filter[]);
	/** Columns that make sense for `dimension` (group by). Any other column of the table is rejected. */
	dimensions: string[];
	/** Date column used for date ranges (defaults to the table's main date column in the registry). */
	dateColumn?: string;
	/** A current snapshot (stock, pending balance): date ranges do not apply. */
	snapshot?: boolean;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export const MEASURES: MeasureDef[] = [
	// ── Sales ──
	{ name: "sales.order_count", description: "Number of customer sales orders (all statuses, including cancelled unless filtered).", domain: "sales", table: "O2DOrder", metric: "count", dimensions: ["status", "orderDate", "salesPersonName", "customerId"] },
	{ name: "sales.order_value", description: "Total value (totalAmount) of customer sales orders, all statuses including cancelled unless filtered.", domain: "sales", table: "O2DOrder", metric: "sum", column: "totalAmount", dimensions: ["status", "orderDate", "salesPersonName", "customerId"] },
	{ name: "sales.avg_order_value", description: "Average value (totalAmount) of a customer sales order, all statuses unless filtered.", domain: "sales", table: "O2DOrder", metric: "avg", column: "totalAmount", dimensions: ["status", "orderDate", "salesPersonName"] },
	{ name: "sales.invoice_count", description: "Number of sales invoices raised (by invoice date).", domain: "sales", table: "O2DInvoice", metric: "count", dimensions: ["invoiceDate", "transporterName"] },
	{ name: "sales.lead_count", description: "Number of new sales leads (by created date).", domain: "sales", table: "L2OLead", metric: "count", dimensions: ["createdAt", "status"] },
	{ name: "sales.enquiry_count", description: "Number of customer enquiries (by enquiry date).", domain: "sales", table: "L2OEnquiry", metric: "count", dimensions: ["enquiryDate"] },
	// ── Purchase ──
	{ name: "purchase.po_count", description: "Number of purchase orders raised to vendors (by created date, all statuses).", domain: "purchase", table: "purchase_orders", metric: "count", dimensions: ["status", "createdAt", "vendorId"] },
	{ name: "purchase.po_value", description: "Total value (totalAmount) of purchase orders to vendors, all statuses unless filtered.", domain: "purchase", table: "purchase_orders", metric: "sum", column: "totalAmount", dimensions: ["status", "createdAt", "vendorId"] },
	{ name: "purchase.indent_count", description: "Number of purchase indents (material requests) raised.", domain: "purchase", table: "purchase_indents", metric: "count", dimensions: ["status", "createdAt", "priority"] },
	// ── Inventory ──
	{ name: "inventory.item_count", description: "Number of active items in the product master.", domain: "inventory", table: "products", metric: "count", dimensions: ["itemType", "groupHead", "unit"], snapshot: true },
	{ name: "inventory.stock_quantity", description: "Total current stock quantity across items (units are mixed; best used per item group).", domain: "inventory", table: "products", metric: "sum", column: "quantity", dimensions: ["itemType", "groupHead", "unit"], snapshot: true },
	{ name: "inventory.stock_in_quantity", description: "Total quantity received into stock (inventory transactions of type IN).", domain: "inventory", table: "InventoryTransaction", metric: "sum", column: "quantity", filters: [{ column: "type", op: "eq", value: "IN" }], dimensions: ["date", "productId"] },
	{ name: "inventory.stock_out_quantity", description: "Total quantity issued from stock (inventory transactions of type OUT).", domain: "inventory", table: "InventoryTransaction", metric: "sum", column: "quantity", filters: [{ column: "type", op: "eq", value: "OUT" }], dimensions: ["date", "productId"] },
	// ── Finance / receivables ──
	{ name: "finance.receivable_pending", description: "Total amount still to be received from customers (Tally outstanding receivable bills, pending amount).", domain: "finance", table: "TallyOutstandingBill", metric: "sum", column: "pending", filters: [{ column: "kind", op: "eq", value: "RECEIVABLE" }], dimensions: ["dueDate", "ledgerId"], snapshot: true },
	{ name: "finance.payable_pending", description: "Total amount still to be paid to vendors (Tally outstanding payable bills, pending amount).", domain: "finance", table: "TallyOutstandingBill", metric: "sum", column: "pending", filters: [{ column: "kind", op: "eq", value: "PAYABLE" }], dimensions: ["dueDate", "ledgerId"], snapshot: true },
	{ name: "finance.receivable_overdue", description: "Receivable pending amount on bills whose due date is before today.", domain: "finance", table: "TallyOutstandingBill", metric: "sum", column: "pending", filters: (now) => [{ column: "kind", op: "eq", value: "RECEIVABLE" }, { column: "dueDate", op: "lt", value: isoDay(now) }], dimensions: ["dueDate", "ledgerId"], snapshot: true },
	{ name: "finance.payable_overdue", description: "Payable pending amount on bills whose due date is before today.", domain: "finance", table: "TallyOutstandingBill", metric: "sum", column: "pending", filters: (now) => [{ column: "kind", op: "eq", value: "PAYABLE" }, { column: "dueDate", op: "lt", value: isoDay(now) }], dimensions: ["dueDate", "ledgerId"], snapshot: true },
	{ name: "finance.petty_cash_amount", description: "Total amount of petty-cash entries (all flows and statuses unless filtered).", domain: "finance", table: "PcExpense", metric: "sum", column: "amount", dimensions: ["flow", "status", "expenseHead", "groupHead", "department", "date"] },
	// ── HR ──
	{ name: "hr.employee_count", description: "Number of employees in the HR master (all statuses unless filtered by status).", domain: "hr", table: "HrEmployee", metric: "count", dimensions: ["status", "departmentId", "designation"], snapshot: true },
	// ── Module: Checklist & Delegation (task occurrences; "scheduledDate" is the date range column) ──
	{ name: "checklist.task_count", description: "Number of checklist & delegation task occurrences scheduled (every status).", domain: "ops", table: "CdTaskOccurrence", metric: "count", dimensions: ["status", "assignedToId", "departmentId", "scheduledDate"] },
	{ name: "checklist.pending_tasks", description: "Checklist & delegation tasks still PENDING (not started or done). Does not include IN_PROGRESS or ESCALATED.", domain: "ops", table: "CdTaskOccurrence", metric: "count", filters: [{ column: "status", op: "eq", value: "PENDING" }], dimensions: ["assignedToId", "departmentId", "scheduledDate"] },
	{ name: "checklist.overdue_tasks", description: "Checklist & delegation tasks still PENDING whose scheduled date is before today.", domain: "ops", table: "CdTaskOccurrence", metric: "count", filters: (now) => [{ column: "status", op: "eq", value: "PENDING" }, { column: "scheduledDate", op: "lt", value: isoDay(now) }], dimensions: ["assignedToId", "departmentId", "scheduledDate"] },
	{ name: "checklist.completed_tasks", description: "Checklist & delegation tasks completed (COMPLETED or COMPLETED_LATE).", domain: "ops", table: "CdTaskOccurrence", metric: "count", filters: [{ column: "status", op: "in", value: ["COMPLETED", "COMPLETED_LATE"] }], dimensions: ["status", "assignedToId", "departmentId", "scheduledDate"] },
	{ name: "checklist.missed_tasks", description: "Checklist & delegation tasks marked MISSED.", domain: "ops", table: "CdTaskOccurrence", metric: "count", filters: [{ column: "status", op: "eq", value: "MISSED" }], dimensions: ["assignedToId", "departmentId", "scheduledDate"] },
	// ── Module: Payment workflow / Petty cash ──
	{ name: "payments.pending_approval_count", description: "Payment requests waiting for approval (status REQUESTED).", domain: "finance", table: "PaymentWorkflowRequest", metric: "count", filters: [{ column: "status", op: "eq", value: "REQUESTED" }], dimensions: ["createdAt"], snapshot: true },
	{ name: "payments.pending_approval_amount", description: "Total requested amount of payment requests waiting for approval (status REQUESTED).", domain: "finance", table: "PaymentWorkflowRequest", metric: "sum", column: "amount", filters: [{ column: "status", op: "eq", value: "REQUESTED" }], dimensions: ["createdAt"], snapshot: true },
	{ name: "payments.paid_amount", description: "Total amount paid on payment requests (paidAmount), by payment date.", domain: "finance", table: "PaymentWorkflowRequest", metric: "sum", column: "paidAmount", dateColumn: "paidAt", dimensions: ["status", "paidAt"] },
	{ name: "pettycash.pending_approval_count", description: "Petty-cash entries waiting for approval (status PENDING).", domain: "finance", table: "PcExpense", metric: "count", filters: [{ column: "status", op: "eq", value: "PENDING" }], dimensions: ["flow", "expenseHead", "department", "date"], snapshot: true },
	// ── Module: Maintenance / Assets / Complaints / Leads / Orders ──
	{ name: "ops.machine_count", description: "Number of machines/assets (current), by status or category.", domain: "ops", table: "Machine", metric: "count", dimensions: ["status", "category", "departmentId"], snapshot: true },
	{ name: "ops.machines_in_breakdown", description: "Machines currently in BREAKDOWN status.", domain: "ops", table: "Machine", metric: "count", filters: [{ column: "status", op: "eq", value: "BREAKDOWN" }], dimensions: ["category", "departmentId"], snapshot: true },
	{ name: "ops.work_orders_overdue", description: "Maintenance work orders marked OVERDUE.", domain: "ops", table: "MaintenanceWorkOrder", metric: "count", filters: [{ column: "status", op: "eq", value: "OVERDUE" }], dimensions: ["scheduledDate"], snapshot: true },
	{ name: "ops.complaint_open_count", description: "Customer complaints not yet CLOSED (open, assigned, in progress or pending verification).", domain: "ops", table: "CTComplaint", metric: "count", filters: [{ column: "status", op: "neq", value: "CLOSED" }], dimensions: ["status", "priority"], snapshot: true },
	{ name: "sales.lead_won_count", description: "Sales leads with status WON (by created date).", domain: "sales", table: "L2OLead", metric: "count", filters: [{ column: "status", op: "eq", value: "WON" }], dimensions: ["createdAt"] },
	{ name: "sales.orders_pending", description: "Customer sales orders with status PENDING.", domain: "sales", table: "O2DOrder", metric: "count", filters: [{ column: "status", op: "eq", value: "PENDING" }], dimensions: ["salesPersonName", "orderDate"], snapshot: true },
	// ── Operations ──
	{ name: "ops.complaint_count", description: "Number of customer complaints (by complaint date).", domain: "ops", table: "CTComplaint", metric: "count", dimensions: ["status", "priority", "complaintDate"] },
	{ name: "ops.work_order_count", description: "Number of maintenance work orders (by scheduled date).", domain: "ops", table: "MaintenanceWorkOrder", metric: "count", dimensions: ["status", "scheduledDate"] },
];

export const measuresFor = (domains: Set<Domain>): MeasureDef[] => MEASURES.filter((m) => domains.has(m.domain));

export const resolveFilters = (m: MeasureDef, now: Date): Filter[] => (typeof m.filters === "function" ? m.filters(now) : (m.filters ?? []));

/** Human-readable definition shown to the user in the interpretation. */
export function describeDefinition(m: MeasureDef, now: Date): string {
	const agg = m.metric === "count" ? `COUNT(${m.table})` : `${m.metric.toUpperCase()}(${m.table}.${m.column})`;
	const f = resolveFilters(m, now).map((x) => `${x.column} ${x.op} ${String(x.value)}`);
	return f.length ? `${agg} where ${f.join(" and ")}` : agg;
}

/** Closest measure names for "did you mean" errors. */
export function suggestMeasures(input: string, names: string[]): string[] {
	const q = input.toLowerCase();
	const tail = q.split(".").pop() ?? q;
	const scored = names.map((n) => {
		const l = n.toLowerCase();
		let s = 0;
		if (l === q) s += 100;
		if (l.includes(tail) || tail.includes(l.split(".").pop() ?? "")) s += 10;
		for (const w of tail.split(/[_\s-]+/)) if (w.length > 2 && l.includes(w)) s += 3;
		return { n, s };
	});
	return scored.filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 3).map((x) => x.n);
}

/** Date arithmetic for compare_to (UTC, inclusive ranges). */
export function previousRange(from: string, to: string, mode: "previous_period" | "previous_year"): { from: string; to: string } {
	const f = new Date(`${from.slice(0, 10)}T00:00:00Z`);
	const t = new Date(`${to.slice(0, 10)}T00:00:00Z`);
	if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || t < f) throw new Error("Invalid date range");
	if (mode === "previous_year") {
		const a = new Date(f);
		const b = new Date(t);
		a.setUTCFullYear(a.getUTCFullYear() - 1);
		b.setUTCFullYear(b.getUTCFullYear() - 1);
		return { from: isoDay(a), to: isoDay(b) };
	}
	const days = Math.round((t.getTime() - f.getTime()) / 86_400_000) + 1;
	const pTo = new Date(f.getTime() - 86_400_000);
	const pFrom = new Date(pTo.getTime() - (days - 1) * 86_400_000);
	return { from: isoDay(pFrom), to: isoDay(pTo) };
}
