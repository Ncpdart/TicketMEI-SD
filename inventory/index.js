
const express = require("express");
const Database = require("better-sqlite3");
const client = require("prom-client");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 8005;
const CATALOG_URL = process.env.CATALOG_URL || "http://localhost:8001";

app.use(express.json());

// Database
const databaseDirectory = path.join(__dirname, "database");
fs.mkdirSync(databaseDirectory, { recursive: true });

const db = new Database(
  path.join(databaseDirectory, "inventory.db")
);

db.exec(`
  CREATE TABLE IF NOT EXISTS inventory (
    event_id TEXT PRIMARY KEY,
    total_tickets INTEGER NOT NULL CHECK (total_tickets >= 0),
    available_tickets INTEGER NOT NULL CHECK (
      available_tickets >= 0
      AND available_tickets <= total_tickets
    )
  )
`);

// Prometheus
client.collectDefaultMetrics();

const inventoryRequests = new client.Counter({
  name: "inventory_requests_total",
  help: "Total number of inventory requests",
  labelNames: ["http_status"],
});

const inventoryProcessingDuration = new client.Histogram({
  name: "inventory_processing_duration_seconds",
  help: "Duration of inventory operations in seconds",
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5],
});

// POST /inventory/stock
app.post("/inventory/stock", async (req, res) => {
  const endTimer = inventoryProcessingDuration.startTimer();
  let httpStatus = 500;

  try {
    const { event_id } = req.body;

    if (
      typeof event_id !== "string" ||
      event_id.trim().length === 0
    ) {
      httpStatus = 400;

      return res.status(httpStatus).json({
        error: "Invalid event ID",
      });
    }

    const eventId = event_id.trim();

    // Obtain event capacity from Catalog
    let response;

    try {
      response = await fetch(
        `${CATALOG_URL}/events/${encodeURIComponent(eventId)}`
      );
    } catch (error) {
      console.error("Error communicating with Catalog:", error.message);

      httpStatus = 502;

      return res.status(httpStatus).json({
        error: "Catalog service unavailable",
      });
    }

    if (response.status === 404) {
      httpStatus = 404;

      return res.status(httpStatus).json({
        error: "Event not found in Catalog",
      });
    }

    if (!response.ok) {
      httpStatus = 502;

      return res.status(httpStatus).json({
        error: "Unable to retrieve event from Catalog",
      });
    }

    const event = await response.json();

    if (
      event.id !== eventId ||
      !Number.isInteger(event.total_tickets) ||
      event.total_tickets < 0
    ) {
      httpStatus = 502;

      return res.status(httpStatus).json({
        error: "Invalid event data received from Catalog",
      });
    }

    // Create stock using Catalog capacity
    const result = db.prepare(`
      INSERT INTO inventory (
        event_id,
        total_tickets,
        available_tickets
      )
      VALUES (?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `).run(
      eventId,
      event.total_tickets,
      event.total_tickets
    );

    if (result.changes === 0) {
      httpStatus = 409;

      return res.status(httpStatus).json({
        error: "Stock already configured for this event",
      });
    }

    const stock = db.prepare(`
      SELECT * FROM inventory WHERE event_id = ?
    `).get(eventId);

    httpStatus = 201;
    return res.status(httpStatus).json(stock);

  } catch (error) {
    console.error("Error creating stock:", error);

    httpStatus = 500;

    return res.status(httpStatus).json({
      error: "Unable to create event stock",
    });

  } finally {
    inventoryRequests.inc({
      http_status: String(httpStatus),
    });

    endTimer();
  }
});

// POST /inventory/reserve
app.post("/inventory/reserve", (req, res) => {
  const endTimer = inventoryProcessingDuration.startTimer();
  let httpStatus = 500;

  try {
    const { event_id, quantity } = req.body;

    if (
      typeof event_id !== "string" ||
      event_id.trim().length === 0 ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      httpStatus = 400;

      return res.status(httpStatus).json({
        error: "Invalid reservation data",
      });
    }

    const result = db.prepare(`
      UPDATE inventory
      SET available_tickets = available_tickets - ?
      WHERE event_id = ?
        AND available_tickets >= ?
    `).run(quantity, event_id.trim(), quantity);

    if (result.changes === 0) {
      const stock = db.prepare(`
        SELECT * FROM inventory WHERE event_id = ?
      `).get(event_id.trim());

      httpStatus = stock ? 409 : 404;

      return res.status(httpStatus).json({
        error: stock
          ? "Insufficient tickets available"
          : "Event stock not found",
      });
    }

    const stock = db.prepare(`
      SELECT * FROM inventory WHERE event_id = ?
    `).get(event_id.trim());

    httpStatus = 200;

    return res.status(httpStatus).json({
      message: "Tickets reserved successfully",
      stock,
    });

  } catch (error) {
    console.error("Error reserving tickets:", error);

    httpStatus = 500;

    return res.status(httpStatus).json({
      error: "Unable to reserve tickets",
    });

  } finally {
    inventoryRequests.inc({
      http_status: String(httpStatus),
    });

    endTimer();
  }
});

// POST /inventory/release
app.post("/inventory/release", (req, res) => {
  const endTimer = inventoryProcessingDuration.startTimer();
  let httpStatus = 500;

  try {
    const { event_id, quantity } = req.body;

    if (
      typeof event_id !== "string" ||
      event_id.trim().length === 0 ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      httpStatus = 400;

      return res.status(httpStatus).json({
        error: "Invalid release data",
      });
    }

    const result = db.prepare(`
      UPDATE inventory
      SET available_tickets = available_tickets + ?
      WHERE event_id = ?
        AND available_tickets + ? <= total_tickets
    `).run(quantity, event_id.trim(), quantity);

    if (result.changes === 0) {
      const stock = db.prepare(`
        SELECT * FROM inventory WHERE event_id = ?
      `).get(event_id.trim());

      httpStatus = stock ? 409 : 404;

      return res.status(httpStatus).json({
        error: stock
          ? "Release exceeds total ticket stock"
          : "Event stock not found",
      });
    }

    const stock = db.prepare(`
      SELECT * FROM inventory WHERE event_id = ?
    `).get(event_id.trim());

    httpStatus = 200;

    return res.status(httpStatus).json({
      message: "Tickets released successfully",
      stock,
    });

  } catch (error) {
    console.error("Error releasing tickets:", error);

    httpStatus = 500;

    return res.status(httpStatus).json({
      error: "Unable to release tickets",
    });

  } finally {
    inventoryRequests.inc({
      http_status: String(httpStatus),
    });

    endTimer();
  }
});

// GET /inventory/:event_id
app.get("/inventory/:event_id", (req, res) => {
  const endTimer = inventoryProcessingDuration.startTimer();
  let httpStatus = 500;

  try {
    const stock = db.prepare(`
      SELECT * FROM inventory WHERE event_id = ?
    `).get(req.params.event_id);

    if (!stock) {
      httpStatus = 404;

      return res.status(httpStatus).json({
        error: "Event stock not found",
      });
    }

    httpStatus = 200;
    return res.status(httpStatus).json(stock);

  } catch (error) {
    console.error("Error retrieving stock:", error);

    httpStatus = 500;

    return res.status(httpStatus).json({
      error: "Unable to retrieve event stock",
    });

  } finally {
    inventoryRequests.inc({
      http_status: String(httpStatus),
    });

    endTimer();
  }
});

// GET /metrics
app.get("/metrics", async (req, res) => {
  res.set("Content-Type", client.register.contentType);
  res.end(await client.register.metrics());
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Inventory service running on port ${PORT}`);
});
