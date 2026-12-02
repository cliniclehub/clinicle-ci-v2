// Synthetic views for the semantic layer's tests. No row here is real data.
import type { TableSpec } from "./semantic.testkit.ts";

export const MESSAGES_VIEW = "dbo.vw_Messages";
/**
 * Eight messages; message 8 appears on two rows. Status 3 is delivered, 2 sent, 1 queued, which nothing in the data says.
 * 1 January (UTC): messages 1-4, two of them delivered. 2 January: messages 5-8 on five rows, delivered on four of them
 * (three distinct messages). Message 4 was created one second before midnight, message 5 exactly at midnight.
 */
export const messagesTable = (): TableSpec => ({
  name: MESSAGES_VIEW,
  columns: [{ name: "MessageID", type: "bigint" }, { name: "Status", type: "int" }, { name: "CreatedAt", type: "datetime2" }, { name: "DeliveredAt", type: "datetime2" },
    { name: "Channel", type: "varchar", maxLength: 20 }, { name: "CostJod", type: "decimal" }, { name: "Recipient", type: "nvarchar", maxLength: 80 }, { name: "Body", type: "nvarchar", maxLength: -1 }],
  rows: [
    [1, 3, "2026-01-01 08:00:00", "2026-01-01 08:01:00", "SMS", 1.5, "Layla Haddad +962790000001", "Your appointment is confirmed"],
    [2, 3, "2026-01-01 09:00:00", "2026-01-01 09:02:00", "SMS", null, "Omar Nasser +962790000002", "Your results are ready"],
    [3, 2, "2026-01-01 10:00:00", null, "Email", 2, "Rana Saleh rana@example.test", "Invoice attached"],
    [4, 1, "2026-01-01 23:59:59", null, "SMS", null, "Sami Khoury +962790000004", "Reminder"],
    [5, 3, "2026-01-02 00:00:00", "2026-01-02 00:01:00", "Email", 3, "Layla Haddad layla@example.test", "Welcome"],
    [6, 3, "2026-01-02 12:00:00", "2026-01-02 12:01:00", "SMS", 1, "Omar Nasser +962790000002", "Reminder"],
    [7, 2, "2026-01-02 13:00:00", null, "SMS", 0.5, "Rana Saleh +962790000003", "Reminder"],
    [8, 3, "2026-01-02 14:00:00", "2026-01-02 14:03:00", "Email", 2.5, "Sami Khoury sami@example.test", "Receipt"],
    [8, 3, "2026-01-02 14:00:00", "2026-01-02 14:03:00", "Email", 2.5, "Sami Khoury sami@example.test", "Receipt"],
  ],
});

export const INVOICES_VIEW = "dbo.vw_Invoices";
/** Invoices carry the tax charged on them. Nothing here says what was remitted to the tax authority. */
export const invoicesTable = (): TableSpec => ({
  name: INVOICES_VIEW,
  columns: [{ name: "InvoiceID", type: "int" }, { name: "InvoiceDate", type: "date" }, { name: "TaxAmount", type: "decimal" }, { name: "TotalAmount", type: "decimal" }],
  rows: [[1, "2026-01-05", 16, 116], [2, "2026-01-20", 8, 58], [3, "2026-02-03", 32, 232]],
});
