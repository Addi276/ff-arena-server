const express = require("express");
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/", (req, res) => {
  res.status(200).send("FF Arena ZapUPI Server Running");
});

app.post("/webhook", async (req, res) => {
  try {
    const payload = req.body || {};
    const status = String(payload.status || payload.payment_status || "").toUpperCase();
    const amount = Number(payload.amount || 0);
    const rawUser = String(payload.user || payload.customer_id || payload.order_user || "").toLowerCase().trim();

    if (status !== "SUCCESS" && status !== "PAID") {
      return res.status(200).json({ ok: true, ignored: true });
    }

    if (!rawUser || amount <= 0) {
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
    const newDep = currentDep + amount;

    await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dep: newDep })
    });

    return res.status(200).json({ ok: true, newDep });
  } catch (err) {
    return res.status(500).json({ ok: false, error: "Webhook error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server running on port", PORT);
});

