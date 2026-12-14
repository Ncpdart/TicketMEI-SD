import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

// Service URLs (k6 runs in Docker, so the host is host.docker.internal)
const ORDER_URL = __ENV.ORDER_URL || "http://host.docker.internal:8002";
const INVENTORY_URL = __ENV.INVENTORY_URL || "http://host.docker.internal:8005";
const PAYMENT_URL = __ENV.PAYMENT_URL || "http://host.docker.internal:8004";

// Part 1: event with 20 tickets (catalog) and 1000 buyers at once
const EVENT_ID = __ENV.EVENT_ID || "evt-105";
const TICKETS = 20;
const ORDERS = 1000;

// Part 2: Payment fails, so every saga reserves a ticket and then compensates
const COMP_EVENT_ID = __ENV.COMP_EVENT_ID || "evt-104";
const COMP_ORDERS = 50;

const JSON_HEADERS = { headers: { "Content-Type": "application/json" } };

// 201 (confirmed), 409 (no tickets left) and 502/503 (compensated) are expected answers
http.setResponseCallback(http.expectedStatuses(200, 201, 409, 502, 503));

const confirmed = new Counter("saga_orders_confirmed");
const rejected = new Counter("saga_orders_rejected");
const compensated = new Counter("saga_orders_compensated");
const unexpected = new Counter("saga_orders_unexpected");
const confirmedDuration = new Trend("saga_confirmed_duration", true);
const rejectedDuration = new Trend("saga_rejected_duration", true);
const compensatedDuration = new Trend("saga_compensated_duration", true);

export const options = {
  scenarios: {
    saga: {
      executor: "per-vu-iterations",
      vus: ORDERS,
      iterations: 1,
      maxDuration: "5m",
    },
    // Break Payment after part 1 is over
    inject_fault: {
      executor: "per-vu-iterations",
      exec: "injectFault",
      vus: 1,
      iterations: 1,
      startTime: "40s",
    },
    compensation: {
      executor: "per-vu-iterations",
      exec: "compensate",
      vus: COMP_ORDERS,
      iterations: 1,
      startTime: "45s",
      maxDuration: "5m",
    },
  },
  thresholds: {
    saga_orders_confirmed: [`count==${TICKETS}`],
    saga_orders_rejected: [`count==${ORDERS - TICKETS}`],
    saga_orders_compensated: [`count==${COMP_ORDERS}`],
    saga_orders_unexpected: ["count==0"],
    checks: ["rate==1"],
  },
};

// Sends the order again if the connection could not be opened (error 12xx):
// in that case the request never reached the Order service
function postOrder(payload) {
  let res;
  for (let attempt = 1; attempt <= 5; attempt++) {
    res = http.post(`${ORDER_URL}/orders`, payload, JSON_HEADERS);
    if (res.status !== 0 || res.error_code < 1200 || res.error_code > 1299) break;
    sleep(0.3 * attempt);
  }
  return res;
}

// Reads one value from a Prometheus /metrics text
function metric(text, name, label) {
  const line = text
    .split("\n")
    .find(
      (l) => l.startsWith(name) && !l.startsWith("#") && (!label || l.includes(label))
    );
  return line ? Number(line.split(" ").pop()) : 0;
}

function sagaMetrics() {
  const text = http.get(`${ORDER_URL}/metrics`).body;
  return {
    initiated: metric(text, "saga_transactions_initiated_total"),
    success: metric(text, "saga_transactions_success_total"),
    aborted: metric(text, "saga_transactions_aborted_total"),
    compensated: metric(text, "saga_compensations_executed_total", 'outcome="success"'),
    compensationsFailed: metric(text, "saga_compensations_executed_total", 'outcome="failed"'),
    payments: metric(
      http.get(`${PAYMENT_URL}/metrics`).body,
      "payment_requests_total",
      'http_status="201"'
    ),
  };
}

function configurePayment(config) {
  http.post(
    `${PAYMENT_URL}/payments/configure-faults`,
    JSON.stringify(config),
    JSON_HEADERS
  );
}

// Creates the stock of an event (409 means it already exists from a previous run)
function createStock(eventId) {
  const res = http.post(
    `${INVENTORY_URL}/inventory/stock`,
    JSON.stringify({ event_id: eventId }),
    JSON_HEADERS
  );
  if (![201, 409].includes(res.status)) {
    throw new Error(`Could not create stock for ${eventId}: HTTP ${res.status}`);
  }
}

function getStock(eventId) {
  return http.get(`${INVENTORY_URL}/inventory/${eventId}`).json();
}

export function setup() {
  configurePayment({ error_rate: 0, latency_ms: 0 });
  createStock(EVENT_ID);
  createStock(COMP_EVENT_ID);

  // Give back the tickets sold in a previous run, so every run starts with 20
  let stock = getStock(EVENT_ID);
  if (stock.total_tickets !== TICKETS) {
    throw new Error(`${EVENT_ID} must have ${TICKETS} tickets, it has ${stock.total_tickets}`);
  }
  if (stock.available_tickets < TICKETS) {
    http.post(
      `${INVENTORY_URL}/inventory/release`,
      JSON.stringify({
        event_id: EVENT_ID,
        quantity: TICKETS - stock.available_tickets,
      }),
      JSON_HEADERS
    );
    stock = getStock(EVENT_ID);
  }
  if (stock.available_tickets !== TICKETS) {
    throw new Error(`Could not reset the stock of ${EVENT_ID}`);
  }

  // The Circuit Breaker may still be open from a previous run: wait until a normal purchase works
  let closed = false;
  for (let i = 0; i < 60 && !closed; i++) {
    const res = http.post(
      `${ORDER_URL}/orders`,
      JSON.stringify({ customer_id: "K6-warmup", event_id: COMP_EVENT_ID, quantity: 1 }),
      JSON_HEADERS
    );
    closed = res.status === 201;
    if (!closed) sleep(2);
  }
  if (!closed) {
    throw new Error("Payment is not answering, the Circuit Breaker did not close");
  }

  // runId marks the orders of this run, so check-saga-db.js can find them
  return {
    ...sagaMetrics(),
    compStock: getStock(COMP_EVENT_ID).available_tickets,
    runId: Date.now(),
  };
}

export default function (data) {
  const payload = JSON.stringify({
    customer_id: `K6-${data.runId}-${__VU}`,
    event_id: EVENT_ID,
    quantity: 1,
  });

  const res = postOrder(payload);

  if (res.status === 201) {
    confirmed.add(1);
    confirmedDuration.add(res.timings.duration);

    // The order must be saved as CONFIRMED in the Order database
    const order = http.get(`${ORDER_URL}/orders/${res.json("id")}`);
    check(order, {
      "confirmed order is CONFIRMED in Order": (r) =>
        r.status === 200 && r.json("status") === "CONFIRMED",
    });
  } else if (res.status === 409) {
    // No tickets left: nothing was reserved, so there is nothing to compensate
    rejected.add(1);
    rejectedDuration.add(res.timings.duration);
  } else {
    unexpected.add(1);
  }
}

export function injectFault() {
  configurePayment({ error_rate: 1, latency_ms: 0 });
}

export function compensate() {
  const payload = JSON.stringify({
    customer_id: `K6-comp-${__VU}`,
    event_id: COMP_EVENT_ID,
    quantity: 1,
  });

  const res = postOrder(payload);

  // Payment failed after the reservation: the ticket was given back (502, or 503 with the circuit open)
  if ([502, 503].includes(res.status)) {
    compensated.add(1);
    compensatedDuration.add(res.timings.duration);
  } else {
    unexpected.add(1);
  }
}

export function teardown(before) {
  configurePayment({ error_rate: 0, latency_ms: 0 });

  const after = sagaMetrics();
  const stock = getStock(EVENT_ID);
  const compStock = getStock(COMP_EVENT_ID);

  // Inventory, Order metrics and Payment must agree
  check(stock, {
    "Inventory: 0 tickets available": (s) => s.available_tickets === 0,
    "Inventory: total is still 20": (s) => s.total_tickets === TICKETS,
  });
  check(compStock, {
    "Inventory: every compensated ticket came back": (s) =>
      s.available_tickets === before.compStock,
  });
  check(after, {
    "Saga: all orders initiated": (a) =>
      a.initiated - before.initiated === ORDERS + COMP_ORDERS,
    "Saga: 20 successful": (a) => a.success - before.success === TICKETS,
    "Saga: all others aborted": (a) =>
      a.aborted - before.aborted === ORDERS - TICKETS + COMP_ORDERS,
    "Saga: one successful compensation per failed payment": (a) =>
      a.compensated - before.compensated === COMP_ORDERS,
    "Saga: no failed compensation": (a) =>
      a.compensationsFailed === before.compensationsFailed,
    "Payment: 20 payments approved": (a) => a.payments - before.payments === TICKETS,
  });
}
