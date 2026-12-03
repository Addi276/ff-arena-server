const express = require("express");
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  next();
});

const pendingOrders = new Map();

function toSafeKey(v) {
  return String(v || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "_");
}

app.get("/", (req, res) => {
  res.status(200).send("FF Arena ZapUPI Server Running");
});

app.post("/create-payment", async (req, res) => {
  try {
    const zapKey = String(process.env.ZAPUPI_KEY || "").trim();
    const amount = Number(req.body?.amount || 0);
    const rawUser = String(req.body?.user || "").toLowerCase().trim();
    const rawMobile = String(req.body?.customer_mobile || "").replace(/\D/g, "");
    const customerMobile = rawMobile.length >= 10 ? rawMobile.slice(-10) : "";

    if (!zapKey) {
      return res.status(500).json({ ok: false, error: "Missing ZAPUPI_KEY on server" });
    }

    if (!rawUser || Number.isNaN(amount) || amount <= 0) {
      return res.status(400).json({ ok: false, error: "Invalid user or amount" });
    }

    const orderId = `FFA_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
    const bodyData = {
      zap_key: zapKey,
      order_id: orderId,
      amount: amount
    };

    if (customerMobile) {
      bodyData.customer_mobile = customerMobile;
    }

    const apiRes = await fetch("https://pay.zapupi.com/api/create-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyData)
    });

    const rawText = await apiRes.text();
    let data = {};
    try {
      data = JSON.parse(rawText);
    } catch (_) {
      data = {};
    }

    const paymentUrl =
      data?.payment_url ||
      data?.paymentUrl ||
      data?.redirect_url ||
      data?.url ||
      data?.data?.payment_url ||
      data?.data?.paymentUrl ||
      data?.data?.url ||
      "";

    if (!apiRes.ok || !paymentUrl) {
      return res.status(502).json({
        ok: false,
        error: data?.message || data?.error || `ZapUPI error (${apiRes.status})`,
        details: data || rawText
      });
    }

    pendingOrders.set(orderId, {
      user: rawUser,
      amount: amount,
      status: "PENDING",
      createdAt: Date.now()
    });

    return res.status(200).json({
      ok: true,
      order_id: orderId,
      payment_url: paymentUrl
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || "Create payment error"
    });
  }
});

app.post("/webhook", async (req, res) => {
  try {
    const payload = req.body || {};
    const status = String(
      payload.status || payload.payment_status || payload.txn_status || ""
    ).toUpperCase();
    const orderId = String(payload.order_id || payload.orderId || payload.txn_id || "").trim();
    const matchedOrder = orderId ? pendingOrders.get(orderId) : null;

    if (matchedOrder && status) {
      matchedOrder.status =
        status === "SUCCESS" || status === "PAID" || status === "COMPLETED"
          ? "SUCCESS"
          : (status === "FAILED" || status === "CANCELLED" || status === "EXPIRED" ? "FAILED" : status);
      pendingOrders.set(orderId, matchedOrder);
    }

    if (status !== "SUCCESS" && status !== "PAID" && status !== "COMPLETED") {
      return res.status(200).json({ ok: true, ignoredStatus: status || "UNKNOWN" });
    }

    const dbUrl = String(process.env.FIREBASE_DB_URL || "").replace(/\/+$/, "");
    if (!dbUrl) {
      return res.status(500).json({ ok: false, error: "Missing FIREBASE_DB_URL" });
    }

    const rawUser = String(
      payload.user || payload.customer_id || payload.order_user || matchedOrder?.user || ""
    )
      .toLowerCase()
      .trim();

    const paidAmount = Number(payload.amount || payload.txn_amount || matchedOrder?.amount || 0);
    if (Number.isNaN(paidAmount) || paidAmount <= 0) {
      return res.status(200).json({ ok: true, invalidAmount: true });
    }

    let safeUserKey = toSafeKey(rawUser);
    let userRes = safeUserKey
      ? await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`)
      : null;
    let userData = userRes ? await userRes.json().catch(() => null) : null;

    if (!userData || typeof userData !== "object") {
      const allUsersRes = await fetch(`${dbUrl}/users.json`);
      const allUsers = await allUsersRes.json().catch(() => null);
      const mobDigits = String(payload.customer_mobile || payload.mobile || rawUser).replace(/\D/g, "").slice(-10);

      if (allUsers && typeof allUsers === "object") {
        for (const k of Object.keys(allUsers)) {
          const uObj = allUsers[k];
          if (!uObj || typeof uObj !== "object") continue;
          const uEmail = String(uObj.user || "").toLowerCase().trim();
          const uPhoneDigits = String(uObj.phone || uObj.user || "").replace(/\D/g, "").slice(-10);
          if ((rawUser && uEmail === rawUser) || (mobDigits && uPhoneDigits === mobDigits)) {
            safeUserKey = k;
            userData = uObj;
            break;
          }
        }
      }
    }

    if (!safeUserKey || !userData || typeof userData !== "object") {
      return res.status(200).json({ ok: false, error: "User not found in Firebase" });
    }

    const currentDep = Number(userData.dep) || 0;
    const newDep = Number((currentDep + paidAmount).toFixed(2));

    await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dep: newDep })
    });

    if (matchedOrder) {
      matchedOrder.status = "SUCCESS";
      matchedOrder.creditedDep = newDep;
      pendingOrders.set(orderId, matchedOrder);
    }

    return res.status(200).json({ ok: true, order_id: orderId, userKey: safeUserKey, newDep });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "Webhook error" });
  }
});

app.post("/check-order", async (req, res) => {
  try {
    const orderId = String(req.body?.order_id || "").trim();
    if (!orderId) {
      return res.status(400).json({ ok: false, error: "Missing order_id" });
    }
    const saved = pendingOrders.get(orderId) || null;
    return res.status(200).json({
      ok: true,
      order_id: orderId,
      status: saved?.status || "PENDING",
      amount: Number(saved?.amount || 0),
      creditedDep: saved?.creditedDep ?? null
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Check order error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server running on port", PORT);
});
