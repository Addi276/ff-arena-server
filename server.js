const express = require("express");
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CORS allow taaki index.html se POST /create-payment block na ho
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

    pendingOrders.set(orderId, { user: rawUser, amount });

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
    const status = String(payload.status || payload.payment_status || "").toUpperCase();
    const orderId = String(payload.order_id || payload.orderId || "").trim();
    const matchedOrder = orderId ? pendingOrders.get(orderId) : null;

    const amount = Number(payload.amount || matchedOrder?.amount || 0);
    const rawUser = String(
      payload.user || payload.customer_id || payload.order_user || matchedOrder?.user || ""
    )
      .toLowerCase()
      .trim();

    if (status !== "SUCCESS" && status !== "PAID") {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (!rawUser || Number.isNaN(amount) || amount <= 0) {
      return res.status(200).json({ ok: true, invalidPayload: true });
    }

    const safeUserKey = rawUser.replace(/[^a-z0-9_-]/g, "_");
    const dbUrl = String(process.env.FIREBASE_DB_URL || "").replace(/\/+$/, "");

    if (!dbUrl) {
      return res.status(500).json({ ok: false, error: "Missing FIREBASE_DB_URL" });
    }

    const userRes = await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`);
    const userData = await userRes.json();

    if (!userData || typeof userData !== "object") {
      return res.status(200).json({ ok: false, error: "User not found" });
    }

    const currentDep = Number(userData.dep) || 0;
    const newDep = Number((currentDep + amount).toFixed(2));

    await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dep: newDep })
    });

    if (orderId) {
      pendingOrders.delete(orderId);
    }

    return res.status(200).json({ ok: true, newDep });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Webhook error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server running on port", PORT);
});
