// =========================================================================
// LEDGERFLOW API SERVER
// =========================================================================
require("dotenv").config(); // must stay first so .env is loaded before other files read it
const required = [
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "JWT_SECRET",
  "RESEND_API_KEY",
];
// The frontend URL is only mandatory in production (locally it falls back to localhost)
if (process.env.NODE_ENV === "production") {
  required.push("FRONTEND_PRODUCTION_URL");
}
for (const k of required)
  if (!process.env[k]) throw new Error(`Missing env var: ${k}`);
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const pool = require("./db");
const clientService = require("./clientService");
const invoiceService = require("./invoiceService");
const analyticsRepository = require("./analyticsRepository");
const reminderService = require("./reminderService");
const agent = require("./agent");
const authService = require("./authService");
const authenticateToken = require("./authMiddleware");
const checkSubscription = require("./subscriptionMiddleware"); // paywall: use AFTER authenticateToken
const paymentRouter = require("./payment");
const connectRouter = require("./connect");
const payRouter = require("./pay");
const paymentLinks = require("./paymentLinks");
const connectWebhookRouter = require("./connectWebhook");
const { AppError } = require("./errors");
const { generateInvoicePdfStream } = require("./utils/invoiceGenerator");
const { sendResetEmail } = require("./resetEmail");
const app = express();
const PORT = process.env.PORT || 3000;

// =========================================================================
// HELPERS
// =========================================================================

// Reads the logged-in user's id from the verified token. Never falls back to a default user.
function getUserId(req) {
  const id = Number(req.user?.userId ?? req.user?.id);
  if (!Number.isInteger(id) || id < 1) {
    throw new AppError("Invalid session", 401);
  }
  return id;
}

// Known errors (AppError) show their message and status.
// Anything unexpected is logged and the user sees a generic 500.
function sendError(res, error, label) {
  if (error instanceof AppError) {
    return res
      .status(error.status)
      .json({ success: false, error: error.message, code: error.code });
  }
  console.error(`${label}:`, error);
  return res
    .status(500)
    .json({ success: false, error: "Something went wrong" });
}

// =========================================================================
// MIDDLEWARE (order matters)
// =========================================================================
// Origins are trimmed and trailing slashes removed, so a stray "/" in an env
// variable can't silently break CORS. Add more with CORS_EXTRA_ORIGINS
// (comma separated), for example the www version of your domain.
const allowedOrigins = [
  process.env.FRONTEND_PRODUCTION_URL,
  ...(process.env.CORS_EXTRA_ORIGINS || "").split(","),
  ...(process.env.NODE_ENV !== "production"
    ? ["http://localhost:5173", "http://localhost:3000"]
    : []),
]
  .map((s) => (s || "").trim().replace(/\/+$/, ""))
  .filter(Boolean);

app.set("trust proxy", 1);
app.use(helmet());
// CORS first, so even rate-limit rejections carry CORS headers
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow tools like curl (no origin) and the allowed frontend origins
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        // The browser blocks the request; the server just logs it (no 500)
        console.warn("CORS blocked origin:", origin);
        callback(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// Slow down password guessing on login/register
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }));
// Limit AI requests per IP, since every call costs money
app.use("/api/chat", rateLimit({ windowMs: 15 * 60 * 1000, max: 60 }));

// Mounted BEFORE express.json() on purpose: Stripe webhooks need the raw body.
app.use("/api/payment", paymentRouter);
// Payments made to our users' connected accounts (also needs the raw body)
app.use("/api/payment/connect-webhook", connectWebhookRouter);
app.use(express.json({ limit: "100kb" }));

// Stripe Connect: users connect their own Stripe account to get paid directly
app.use("/api/connect", authenticateToken, checkSubscription, connectRouter);

// Public pay links from invoice PDFs and emails: /pay/<token> -> Stripe Checkout
app.use("/pay", payRouter);

// =========================================================================
// HEALTH
// =========================================================================
app.get("/api/health", async (req, res) => {
  try {
    const dbResult = await pool.query("SELECT NOW()");
    res.json({ status: "healthy", database_time: dbResult.rows[0].now });
  } catch (error) {
    console.error("Health check failed:", error.message);
    res.status(500).json({ status: "unhealthy" });
  }
});

// =========================================================================
// AUTH
// =========================================================================
app.post("/api/auth/register", async (req, res) => {
  const { username, email, password } = req.body;
  try {
    const newUser = await authService.register(username, email, password);
    return res.status(201).json({ success: true, user: newUser });
  } catch (error) {
    if (error instanceof authService.AuthError) {
      return res
        .status(error.status)
        .json({ success: false, error: error.message });
    }
    console.error("register failed:", error);
    return res
      .status(500)
      .json({ success: false, error: "Something went wrong" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  try {
    const session = await authService.login(username, password);
    return res.json({
      success: true,
      token: session.token,
      user: session.user,
    });
  } catch (error) {
    if (error instanceof authService.AuthError) {
      return res
        .status(error.status)
        .json({ success: false, error: error.message });
    }
    console.error("login failed:", error);
    return res
      .status(500)
      .json({ success: false, error: "Something went wrong" });
  }
});

app.post(
  "/api/auth/forgot-password",
  rateLimit({ windowMs: 60 * 60 * 1000, max: 5 }),
  async (req, res) => {
    try {
      const reset = await authService.createPasswordReset(req.body?.email);
      if (reset) {
        // Not awaited, so response time doesn't reveal whether the account exists
        sendResetEmail({
          to: reset.email,
          username: reset.username,
          token: reset.token,
        }).catch((e) => console.error("Reset email failed:", e.message));
      }
    } catch (e) {
      console.error("forgot-password failed:", e);
    }
    return res.json({
      success: true,
      message: "If an account exists for that email, we've sent a reset link.",
    });
  },
);

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    await authService.resetPassword(req.body?.token, req.body?.newPassword);
    return res.json({
      success: true,
      message: "Password updated. You can log in now.",
    });
  } catch (e) {
    if (e instanceof authService.AuthError) {
      return res.status(e.status).json({ success: false, error: e.message });
    }
    console.error("reset-password failed:", e);
    return res
      .status(500)
      .json({ success: false, error: "Could not reset password." });
  }
});

// =========================================================================
// CURRENT USER (login required, but NOT behind the paywall, so the frontend
// can read billing_status and decide whether to show the subscribe screen)
// =========================================================================
app.get("/api/me", authenticateToken, async (req, res) => {
  try {
    const userId = getUserId(req);
    const result = await pool.query(
      `SELECT id, username, email, subscription_tier, billing_status, current_period_end
       FROM users WHERE id = $1`,
      [userId],
    );
    if (!result.rows[0]) throw new AppError("Account not found", 401);
    return res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    return sendError(res, error, "me failed");
  }
});

// =========================================================================
// CLIENTS  (everything below requires login AND an active subscription)
// =========================================================================
app.post(
  "/api/clients",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const { name, email, phone_number } = req.body;
      const client = await clientService.registerClient(
        userId,
        name,
        email,
        phone_number,
      );
      return res
        .status(201)
        .json({ message: "Client created successfully", client });
    } catch (error) {
      return sendError(res, error, "create client failed");
    }
  },
);

app.get(
  "/api/clients",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const clients = await clientService.listClients(getUserId(req));
      return res.json({ success: true, clients });
    } catch (error) {
      return sendError(res, error, "list clients failed");
    }
  },
);

// =========================================================================
// INVOICES
// =========================================================================
app.post(
  "/api/invoices",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      // invoice_number is optional: if omitted, the server generates the next one
      const { client_id, invoice_number, due_date, items } = req.body;
      const invoice = await invoiceService.createFullInvoice(
        userId,
        client_id,
        invoice_number,
        due_date,
        items,
      );
      return res.status(201).json({
        message:
          "Invoice and line items created successfully inside a secure transaction!",
        invoice,
      });
    } catch (error) {
      return sendError(res, error, "create invoice failed");
    }
  },
);

// Optional filters: ?status=pending&overdue=true&client_id=3&due_before=2026-12-31&limit=50&offset=0
app.get(
  "/api/invoices",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const { status, overdue, client_id, due_before, limit, offset } =
        req.query;
      const invoices = await invoiceService.getAllInvoices(userId, {
        status,
        overdue: overdue === "true",
        clientId: client_id ? Number(client_id) : undefined,
        dueBefore: due_before,
        limit,
        offset,
      });
      return res.json({ message: "Invoices retrieved successfully", invoices });
    } catch (error) {
      return sendError(res, error, "list invoices failed");
    }
  },
);

app.patch(
  "/api/invoices/:id/settle",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const invoice = await invoiceService.settleInvoiceBalance(
        req.params.id,
        userId,
      );
      return res.json({
        message: "Invoice marked as PAID successfully",
        invoice,
      });
    } catch (error) {
      return sendError(res, error, "settle invoice failed");
    }
  },
);

// Line items for one invoice (for the invoice detail view).
// -> { success, items: [{ id, description, quantity, unit_amount_cents,
//      line_total_cents }], total_cents }
app.get(
  "/api/invoices/:id/items",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const invoiceId = Number(req.params.id);
      if (!Number.isInteger(invoiceId) || invoiceId < 1) {
        throw new AppError("Invalid invoice id", 400);
      }

      // Only the owner can read an invoice's items
      const owned = await pool.query(
        "SELECT id FROM invoices WHERE id = $1 AND user_id = $2",
        [invoiceId, userId],
      );
      if (!owned.rows[0]) throw new AppError("Invoice not found", 404);

      const result = await pool.query(
        `SELECT id, description, quantity, unit_amount_cents
         FROM invoice_items WHERE invoice_id = $1 ORDER BY id`,
        [invoiceId],
      );
      const items = result.rows.map((r) => ({
        id: r.id,
        description: r.description,
        quantity: Number(r.quantity),
        unit_amount_cents: Number(r.unit_amount_cents),
        line_total_cents: Number(r.quantity) * Number(r.unit_amount_cents),
      }));
      const total = items.reduce((sum, i) => sum + i.line_total_cents, 0);
      return res.json({ success: true, items, total_cents: total });
    } catch (error) {
      return sendError(res, error, "invoice items failed");
    }
  },
);

// =========================================================================
// ANALYTICS
// =========================================================================
app.get(
  "/api/analytics/overview",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const metrics = await analyticsRepository.getOverviewMetrics(
        getUserId(req),
      );
      return res.json({
        message: "Analytics calculations computed successfully!",
        data: metrics,
      });
    } catch (error) {
      return sendError(res, error, "analytics failed");
    }
  },
);

// Unpaid invoices grouped by age (not yet due, 1-30, 31-60, 61-90, 90+ days)
app.get(
  "/api/analytics/aging",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const data = await analyticsRepository.getAgingReport(getUserId(req));
      return res.json({ success: true, data });
    } catch (error) {
      return sendError(res, error, "aging report failed");
    }
  },
);

// Per-client balances and payment habits.
// Optional: ?sort=outstanding|overdue|paid|invoices&limit=5&q=acme
app.get(
  "/api/analytics/clients",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const { sort, limit, q } = req.query;
      const data = await analyticsRepository.getClientSummary(getUserId(req), {
        sortBy: typeof sort === "string" ? sort : undefined,
        limit,
        clientName: typeof q === "string" ? q.slice(0, 100) : undefined,
      });
      return res.json({ success: true, data });
    } catch (error) {
      return sendError(res, error, "client summary failed");
    }
  },
);

// Invoiced and collected totals per month. Optional: ?months=6 (1 to 24)
app.get(
  "/api/analytics/revenue",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const data = await analyticsRepository.getRevenueByPeriod(
        getUserId(req),
        req.query.months,
      );
      return res.json({ success: true, data });
    } catch (error) {
      return sendError(res, error, "revenue report failed");
    }
  },
);

// =========================================================================
// INVOICE PDF
// =========================================================================
app.get(
  "/api/invoices/:id/pdf",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const invoiceId = Number(req.params.id);
      if (!Number.isInteger(invoiceId) || invoiceId < 1) {
        throw new AppError("Invalid invoice id", 400);
      }

      const invoiceResult = await pool.query(
        `SELECT i.*, c.name AS client_name, c.email AS client_email, c.phone_number AS client_phone
       FROM invoices i
       JOIN clients c ON c.id = i.client_id AND c.user_id = i.user_id
       WHERE i.id = $1 AND i.user_id = $2`,
        [invoiceId, userId],
      );
      const invoice = invoiceResult.rows[0];
      if (!invoice) throw new AppError("Invoice not found", 404);

      const itemsResult = await pool.query(
        "SELECT description, quantity, unit_amount_cents FROM invoice_items WHERE invoice_id = $1 ORDER BY id",
        [invoiceId],
      );

      const ownerResult = await pool.query(
        "SELECT username, email FROM users WHERE id = $1",
        [userId],
      );
      const owner = ownerResult.rows[0] || {};

      // An online payment link, only for unpaid invoices of users who have
      // connected Stripe. If it can't be made, the PDF is still produced.
      let paymentUrl = null;
      if (invoice.status === "pending") {
        try {
          const link = await paymentLinks.getInvoicePaymentLink(
            userId,
            invoiceId,
          );
          if (link.enabled) paymentUrl = link.url;
        } catch (linkError) {
          console.warn(
            `No pay link for invoice ${invoiceId}:`,
            linkError.message,
          );
        }
      }

      // The generator sets the PDF headers and streams the file
      generateInvoicePdfStream(
        res,
        invoice,
        itemsResult.rows,
        { name: owner.username, email: owner.email },
        { paymentUrl },
      );
    } catch (error) {
      if (!res.headersSent) return sendError(res, error, "pdf failed");
      res.end();
    }
  },
);

// =========================================================================
// REMINDERS (email). The preview stores exactly what will be sent;
// only confirming sends it.
// =========================================================================
app.post(
  "/api/reminders/preview",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const { channel, invoice_ids } = req.body;
      if (channel && channel !== "email") {
        throw new AppError(
          "Only email reminders are supported right now.",
          400,
        );
      }
      const preview = await reminderService.previewReminders(userId, {
        invoiceIds: invoice_ids,
      });
      return res.json({ success: true, ...preview });
    } catch (error) {
      return sendError(res, error, "reminder preview failed");
    }
  },
);

app.post(
  "/api/reminders/:id/confirm",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const result = await reminderService.confirmReminders(
        userId,
        req.params.id,
      );
      return res.json({ success: true, ...result });
    } catch (error) {
      return sendError(res, error, "reminder confirm failed");
    }
  },
);

// =========================================================================
// AI AGENT: chat. The model can look things up and propose actions; it never
// changes data. Writes only happen in /api/chat/confirm after the user approves.
// =========================================================================
app.post(
  "/api/chat",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const { message, history } = req.body;

      if (typeof message !== "string" || message.trim() === "") {
        throw new AppError("Message content cannot be blank.", 400);
      }
      if (message.length > 2000) {
        throw new AppError("Message is too long (max 2000 characters).", 400);
      }

      // Exact-match menu request only, so "help me create an invoice" still reaches the model
      const normalized = message.toLowerCase().trim().replace(/[?!.]/g, "");
      const menuRequests = [
        "help",
        "menu",
        "what can you do",
        "capabilities",
        "features",
        "options",
      ];
      if (menuRequests.includes(normalized)) {
        return res.json({
          type: "action_deck",
          message:
            "Welcome to your active LedgerFlow workspace hub. Click an action card helper below or input a standard text prompt to execute autonomous system directives hands-free:",
          data: {},
        });
      }

      // history (optional): [{ role: "user" | "assistant", text: "..." }, ...]
      const reply = await agent.run({
        userId,
        message: message.trim(),
        history,
      });
      return res.json(reply);
    } catch (error) {
      if (error instanceof AppError)
        return sendError(res, error, "chat failed");

      const msg = String(error?.message || "");
      if (msg.includes("503") || msg.includes("UNAVAILABLE")) {
        return res.status(200).json({
          type: "text",
          message:
            "My language processor is experiencing heavy traffic right now. Please try again in a few moments!",
        });
      }
      if (msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
        return res.status(200).json({
          type: "text",
          message:
            "The assistant is busy right now. Please try again in a minute.",
        });
      }

      console.error("AI chat failed:", error);
      return res
        .status(500)
        .json({ error: "Failed to process conversational agent request." });
    }
  },
);

// =========================================================================
// AI AGENT: confirm (runs the approved action through the normal services)
//
// Proposals are saved in pending_actions by the agent. The browser sends back
// only the id, and this route loads what was saved, so the payload can't be
// changed on the way and an approval can only be used once.
// =========================================================================
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// Atomically claims a pending proposal: it must belong to this user, match the
// action, still be pending, and not be expired. Returns the saved payload or null.
async function claimPending(userId, actionType, id) {
  const pid = toId(id);
  if (!pid) return null;
  const { rows } = await pool.query(
    `UPDATE pending_actions SET status = 'confirmed'
     WHERE id = $1 AND user_id = $2 AND action_type = $3
       AND status = 'pending' AND expires_at > now()
     RETURNING payload`,
    [pid, userId, actionType],
  );
  return rows[0]?.payload || null;
}

// Records the outcome. A problem here must never turn a finished action into an error.
async function finishPending(id, status) {
  try {
    await pool.query(
      "UPDATE pending_actions SET status = $2, resolved_at = now() WHERE id = $1",
      [toId(id), status],
    );
  } catch (error) {
    console.error("finishPending failed:", error.message);
  }
}

app.post(
  "/api/chat/confirm",
  authenticateToken,
  checkSubscription,
  async (req, res) => {
    try {
      const userId = getUserId(req);
      const { action, data } = req.body;

      if (!action || typeof data !== "object" || data === null) {
        throw new AppError("Missing confirmation payload", 400);
      }

      if (
        ["create_client", "create_invoice", "settle_invoice"].includes(action)
      ) {
        const id = data.pendingActionId;
        const p = await claimPending(userId, action, id);
        if (!p) {
          throw new AppError(
            "This action expired or was already confirmed.",
            409,
          );
        }

        try {
          let message;
          if (action === "create_client") {
            const client = await clientService.registerClient(
              userId,
              p.name,
              p.email,
              p.phone_number,
            );
            message = `Client '${client.name}' created.`;
          } else if (action === "create_invoice") {
            let clientId = p.client_id;
            let createdClient = null;

            // The proposal may add a brand-new client together with the invoice
            if (p.new_client) {
              createdClient = await clientService.registerClient(
                userId,
                p.new_client.name,
                p.new_client.email,
                p.new_client.phone_number,
              );
              clientId = createdClient?.id;
              if (!clientId) {
                const found = await pool.query(
                  "SELECT id FROM clients WHERE user_id = $1 AND email = $2",
                  [userId, String(p.new_client.email).toLowerCase()],
                );
                clientId = found.rows[0]?.id;
              }
              if (!clientId) {
                throw new AppError(
                  "The client was added, but I couldn't find it to create the invoice. Please try the invoice again.",
                  500,
                );
              }
            }

            let invoice;
            try {
              invoice = await invoiceService.createFullInvoice(
                userId,
                clientId,
                p.invoice_number,
                p.due_date,
                p.items,
              );
            } catch (invoiceError) {
              if (createdClient) {
                // Step 1 worked, step 2 did not: say so plainly
                throw new AppError(
                  `Client '${p.new_client.name}' was added, but the invoice could not be created (${invoiceError.message}). Ask me to create the invoice again.`,
                  invoiceError.status || 400,
                );
              }
              throw invoiceError;
            }

            message = createdClient
              ? `Client '${p.new_client.name}' added and invoice ${invoice.invoice_number} created with ${invoice.items.length} line item(s).`
              : `Invoice ${invoice.invoice_number} created with ${invoice.items.length} line item(s).`;
          } else {
            const invoice = await invoiceService.settleInvoiceBalance(
              p.invoiceId,
              userId,
            );
            message = `Invoice ${invoice.invoice_number} marked as PAID.`;
          }
          await finishPending(id, "executed");
          return res.json({ success: true, message });
        } catch (error) {
          await finishPending(id, "failed");
          throw error;
        }
      }

      if (action === "send_reminders") {
        // The browser only sends back an id; the recipients were stored on the server
        const result = await reminderService.confirmReminders(
          userId,
          data.pendingActionId,
        );
        return res.json({
          success: true,
          message: `Sent ${result.sent} reminder email(s)${result.failed ? `, ${result.failed} failed` : ""}.`,
          results: result.results,
        });
      }

      throw new AppError(`Unsupported action '${action}'`, 400);
    } catch (error) {
      return sendError(res, error, "confirm failed");
    }
  },
);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[LEDGERFLOW] API running on port ${PORT}`);
});
// CI/CD OIDC test
