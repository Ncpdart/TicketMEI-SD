// Checks that the Inventory, Order and Payment databases agree after k6/saga-test.js.
// Run in the project folder, with the containers up: node k6/check-saga-db.js
const { execFileSync } = require("child_process");

// evt-105 is reset by every k6 run, so only the orders of the last run count there
const EVENTS = [
  { id: "evt-105", lastRunOnly: true },
  { id: "evt-104", lastRunOnly: false },
];

// Reads one database inside its container
function query(service, file, sql) {
  const js =
    `const D=require('better-sqlite3');const d=new D('database/${file}');` +
    `console.log(JSON.stringify(d.prepare(${JSON.stringify(sql)}).all()))`;
  const out = execFileSync("docker", ["compose", "exec", "-T", service, "node", "-e", js], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  return JSON.parse(out[out.length - 1]);
}

let failed = false;
function check(name, ok, extra = "") {
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  (" + extra + ")" : ""}`);
}

for (const { id: event, lastRunOnly } of EVENTS) {
  console.log(`\nEvent ${event}`);

  const stock = query("inventory", "inventory.db", `SELECT * FROM inventory WHERE event_id = '${event}'`)[0];
  if (!stock) {
    check("Inventory has the event", false);
    continue;
  }

  let orders = query("order", "order.db", `SELECT id, customer_id, status, quantity, created_at FROM orders WHERE event_id = '${event}'`);
  if (lastRunOnly) {
    // customer_id is K6-<runId>-<vu>
    const runs = orders.map((o) => (o.customer_id.match(/^K6-(\d+)-/) || [])[1]).filter(Boolean);
    const last = runs.sort().pop();
    orders = orders.filter((o) => o.customer_id.startsWith(`K6-${last}-`));
  }
  const confirmed = orders.filter((o) => o.status === "CONFIRMED");
  const others = orders.filter((o) => o.status !== "CONFIRMED");
  const sold = confirmed.reduce((sum, o) => sum + o.quantity, 0);
  console.log(
    `  Order: ${confirmed.length} CONFIRMED, ${orders.filter((o) => o.status === "FAILED").length} FAILED, ` +
      `${orders.filter((o) => o.status === "PENDING").length} PENDING | ` +
      `Inventory: ${stock.available_tickets}/${stock.total_tickets} available`
  );

  check("Inventory: stock is never negative", stock.available_tickets >= 0);
  check("Inventory: tickets taken = tickets of CONFIRMED orders", stock.total_tickets - stock.available_tickets === sold, `${stock.total_tickets - stock.available_tickets} vs ${sold}`);
  check("Order: no order left PENDING", orders.every((o) => o.status !== "PENDING"));

  // payment.db may keep old rows with the same order ids (the order database is reset
  // between runs), so only payments made after the first of these orders count
  const since = orders.map((o) => o.created_at).sort()[0] || "9999";

  const list = (rows) => rows.map((o) => o.id).join(",") || "0";
  const paidConfirmed = query("payment", "payment.db", `SELECT DISTINCT order_id FROM payments WHERE status = 'SUCCESS' AND processed_at >= '${since}' AND order_id IN (${list(confirmed)})`);
  const paidOthers = query("payment", "payment.db", `SELECT DISTINCT order_id FROM payments WHERE status = 'SUCCESS' AND processed_at >= '${since}' AND order_id IN (${list(others)})`);
  check("Payment: every CONFIRMED order has a SUCCESS payment", paidConfirmed.length === confirmed.length, `${paidConfirmed.length} vs ${confirmed.length}`);
  check("Payment: no SUCCESS payment for an order that was not confirmed", paidOthers.length === 0, `${paidOthers.length}`);
}

console.log(failed ? "\nINCONSISTENT" : "\nALL CONSISTENT");
process.exit(failed ? 1 : 0);
