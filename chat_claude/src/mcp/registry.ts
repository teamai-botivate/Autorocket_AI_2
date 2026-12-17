/**
 * The ONLY tables the AI can ever see. Anything not listed here does not exist as far as the
 * MCP server is concerned (no discovery, no query), regardless of what Claude asks for.
 *
 * Rules enforced when the catalog is built (see schema.ts):
 *  - the table must exist and have a "tenantId" column, otherwise it is dropped (tenant isolation);
 *  - columns matching GLOBAL_COLUMN_DENY, json/array columns and per-table `exclude` are never exposed.
 *
 * Column lists are NOT hard-coded: they are read from information_schema so the registry never
 * drifts from the real schema.
 */
export type Domain = "sales" | "purchase" | "inventory" | "finance" | "hr" | "ops";

export interface TableDef {
	/** Exact Postgres table name (Prisma model name unless @@map). */
	name: string;
	domain: Domain;
	description: string;
	/** Preferred date column for period filters / trends. */
	dateColumn?: string;
	/** Column holding the soft-delete timestamp: rows where it is not null are hidden. */
	softDelete?: string;
	/** Extra columns to hide (on top of GLOBAL_COLUMN_DENY). */
	exclude?: string[];
	/**
	 * For child tables that have NO tenantId column of their own: scope them through a parent table that
	 * does (`"<column>" IN (SELECT "<parentColumn>" FROM "<parent>" WHERE "tenantId" = $1)`). Fail-closed:
	 * the table is hidden unless the parent is in the registry, exists, has tenantId, and the column exists.
	 */
	tenantVia?: { column: string; parent: string; parentColumn?: string };
}

/** Column names that are never exposed, in any table. */
export const GLOBAL_COLUMN_DENY =
	/(pass(word)?|secret|token|hash|otp|api[_-]?key|private|credential|bankaccount|accountno|accountnumber|ifsc|aadhaar|aadhar|^pan$|pancard|^raw$|url(s)?$|photo|image|signature|latitude|longitude)/i;

export const TABLES: TableDef[] = [
	// ── Sales ──
	{ name: "O2DOrder", domain: "sales", description: "Customer sales orders (order-to-dispatch): order no, PO no, customer, amount, status, delivery dates.", dateColumn: "orderDate", softDelete: "deletedAt" },
	{ name: "O2DCustomer", domain: "sales", description: "Customers (party name, address).", dateColumn: "createdAt" },
	{ name: "O2DInvoice", domain: "sales", description: "Sales invoices raised on dispatches: bill no, invoice date, vehicle, transporter.", dateColumn: "invoiceDate" },
	{ name: "O2DDispatch", domain: "sales", description: "Dispatches of orders with delivery status and expected delivery date.", dateColumn: "createdAt" },
	{ name: "L2OLead", domain: "sales", description: "Sales leads: source, type, assignee, status, next follow-up.", dateColumn: "createdAt" },
	{ name: "L2OEnquiry", domain: "sales", description: "Customer enquiries and their stage / order outcome.", dateColumn: "enquiryDate", exclude: ["mobileNumber", "contactName"] },
	{ name: "L2OQuotation", domain: "sales", description: "Quotations sent to customers with values and expiry.", dateColumn: "date", exclude: ["accountNo", "bankName", "branchName", "consignorMobile", "consigneeMobile", "consignorPhone"] },
	// ── Purchase ──
	{ name: "purchase_orders", domain: "purchase", description: "Purchase orders to vendors: PO no, vendor, amounts, status.", dateColumn: "createdAt" },
	{ name: "purchase_order_items", domain: "purchase", description: "Line items of purchase orders (product, qty, rate).", dateColumn: undefined },
	{ name: "purchase_indents", domain: "purchase", description: "Purchase indents (material requests): product, quantity, priority, status.", dateColumn: "createdAt" },
	{ name: "O2DPurchaseOrder", domain: "purchase", description: "Legacy order-to-dispatch purchase orders (vendor name, amount, status).", dateColumn: "poDate" },
	{ name: "Vendor", domain: "purchase", description: "Vendors and suppliers (name, GST no, state, type).", dateColumn: "createdAt", exclude: ["email", "mobileNumber", "pancard", "address", "tds", "percentage"] },
	// ── Inventory ──
	{ name: "products", domain: "inventory", description: "Product / item master with stock quantity, reorder level, safety stock, lead time.", dateColumn: "createdAt", softDelete: "deletedAt" },
	{ name: "InventoryTransaction", domain: "inventory", description: "Stock movements (type, quantity, product, reference).", dateColumn: "date" },
	{ name: "InventoryPhysicalStock", domain: "inventory", description: "Physical stock counts and variances versus system quantity.", dateColumn: "entryDate", softDelete: "deletedAt" },
	// ── Finance ──
	{ name: "PcExpense", domain: "finance", description: "Petty-cash expenses and receipts: amount, head, status, paid to.", dateColumn: "date" },
	{ name: "PaymentWorkflowRequest", domain: "finance", description: "Payment requests: payee, amount, approved/paid amount, status, scheduled date.", dateColumn: "createdAt" },
	{ name: "TallyVoucher", domain: "finance", description: "Tally accounting vouchers (type, party, amount, tax).", dateColumn: "date", exclude: ["billInfo", "guid", "masterId", "alterId"] },
	{ name: "TallyLedger", domain: "finance", description: "Tally ledgers with opening/closing balances.", dateColumn: "loadedAt", exclude: ["guid", "masterId", "alterId", "gstin", "email", "phone", "address"] },
	{ name: "TallyOutstandingBill", domain: "finance", description: "Outstanding receivable/payable bills with pending amount and due date.", dateColumn: "dueDate" },
	// ── HR ──
	{ name: "HrEmployee", domain: "hr", description: "Employees: name, designation, status, joining date, department.", dateColumn: "joiningDate", softDelete: "deletedAt", exclude: ["phone", "email", "dateOfBirth", "bloodGroup", "gender", "salaryHoldReason", "leavingReason", "managerName"] },
	{ name: "HrAttendance", domain: "hr", description: "Daily attendance: status, working hours, overtime, late minutes. `date` is a YYYY-MM-DD text.", dateColumn: "createdAt" },
	{ name: "HrLeave", domain: "hr", description: "Leave requests: type, from/to dates, days, status.", dateColumn: "fromDate", exclude: ["reason", "remarks", "cancelReason"] },
	// ── Operations ──
	{ name: "CTComplaint", domain: "ops", description: "Customer complaints: product, nature, priority, status, dates.", dateColumn: "complaintDate", softDelete: "deletedAt", exclude: ["beneficiaryName", "contactNumber", "village", "block", "district"] },
	{ name: "MaintenanceWorkOrder", domain: "ops", description: "Maintenance work orders: machine, status, schedule, completion, SLA breach.", dateColumn: "scheduledDate", softDelete: "deletedAt" },
	{ name: "Machine", domain: "ops", description: "Machines and assets: category, status, running hours, warranty.", dateColumn: "createdAt", softDelete: "deletedAt" },
	{ name: "CdTask", domain: "ops", description: "Checklist & delegation task DEFINITIONS (templates): title, frequency, priority, assignee, and ACTIVE/PAUSED/ARCHIVED status. For pending/completed/overdue work use CdTaskOccurrence.", dateColumn: "createdAt" },
	{ name: "CdTaskOccurrence", domain: "ops", description: "Checklist & delegation task OCCURRENCES (each scheduled instance of a task): assignee, scheduled date, status (PENDING, COMPLETED, MISSED, …), completion time, SLA breach. Link to the task definition via taskId.", dateColumn: "scheduledDate", tenantVia: { column: "taskId", parent: "CdTask" }, exclude: ["notes", "completionNote", "adminReply", "adminRejectionNote"] },
];

/** Boardroom agent → the data domains it may read. `agents` claim comes from the JWT. */
export const AGENT_DOMAINS: Record<string, Domain[]> = {
	cfo: ["finance", "sales", "purchase", "inventory"],
	accountant: ["finance"],
	coo: ["ops", "inventory", "sales", "purchase"],
	hr: ["hr"],
	sales: ["sales"],
	purchase: ["purchase", "inventory"],
	strategy: ["sales", "purchase", "finance", "ops", "inventory"],
	super: ["sales", "purchase", "inventory", "finance", "hr", "ops"],
	implementer: [],
};

export const ALL_DOMAINS: Domain[] = ["sales", "purchase", "inventory", "finance", "hr", "ops"];

/** undefined agents claim = unrestricted (SUPERADMIN / ADMIN without explicit rows). */
export function domainsForAgents(agents: string[] | undefined): Set<Domain> {
	if (agents === undefined) return new Set(ALL_DOMAINS);
	const out = new Set<Domain>();
	for (const a of agents) for (const d of AGENT_DOMAINS[a] ?? []) out.add(d);
	return out;
}
