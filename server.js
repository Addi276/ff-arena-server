const express = require("express");
const admin = require("firebase-admin");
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

const ordersMap = new Map();

function getDbUrl() {
  const raw = String(process.env.FIREBASE_DB_URL || "")
    .trim()
    .replace(/^["']+|["']+$/g, "");
  const match = raw.match(
    /https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=-]*)?/
  );
  const clean = (match ? match[0] : raw).replace(/\/+$/, "");
  return clean;
}

function toSafeKey(v) {
  return String(v || "").toLowerCase().trim().replace(/[^a-z0-9_-]/g, "_");
}

function normalizeStatus(raw) {
  const s = String(raw || "").toUpperCase().trim();
  if (
    s === "SUCCESS" ||
    s === "PAID" ||
    s === "COMPLETED" ||
    s === "COMPLETE" ||
    s === "PASS" ||
    s === "APPROVED"
  ) {
    return "SUCCESS";
  }
  if (
    s === "FAILED" ||
    s === "FAIL" ||
    s === "CANCELLED" ||
    s === "CANCELED" ||
    s === "EXPIRED" ||
    s === "REJECTED"
  ) {
    return "FAILED";
  }
  return "PENDING";
}

let pushReady = false;
try {
  const rawSvc = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  const dbUrl = getDbUrl();
  if (rawSvc && !admin.apps.length) {
    const serviceAccount = JSON.parse(rawSvc);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: dbUrl || undefined
    });
    pushReady = true;
  } else if (admin.apps.length) {
    pushReady = true;
  }
} catch (err) {
  console.error("Firebase Admin init error:", err?.message || err);
}

async function saveOrderRecord(orderId, data) {
  if (!orderId) return;
  ordersMap.set(orderId, data);
  const dbUrl = getDbUrl();
  if (!dbUrl) return;
  try {
    await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
  } catch (e) {
    console.error("saveOrderRecord error:", e?.message || e, e?.cause?.code || e?.cause || "");
  }
}

async function getOrderRecord(orderId) {
  if (!orderId) return null;
  if (ordersMap.has(orderId)) {
    return ordersMap.get(orderId);
  }
  const dbUrl = getDbUrl();
  if (!dbUrl) return null;
  try {
    const r = await fetch(`${dbUrl}/orders/${encodeURIComponent(orderId)}.json`);
    const d = await r.json().catch(() => null);
    if (d && typeof d === "object") {
      ordersMap.set(orderId, d);
      return d;
    }
  } catch (e) {
    console.error("getOrderRecord error:", e?.message || e, e?.cause?.code || e?.cause || "");
  }
  return null;
}

async function findAndCreditUser(rawUser, mobileHint, amount) {
  const dbUrl = getDbUrl();
  if (!dbUrl) return { ok: false, error: "Missing FIREBASE_DB_URL" };

  const paidAmount = Number(amount || 0);
  if (Number.isNaN(paidAmount) || paidAmount <= 0) {
    return { ok: false, error: "Invalid amount" };
  }

  const cleanUser = String(rawUser || "").toLowerCase().trim();
  const mobDigits = String(mobileHint || cleanUser || "").replace(/\D/g, "").slice(-10);

  let safeUserKey = toSafeKey(cleanUser);
  let userData = null;

  try {
    if (safeUserKey) {
      const userRes = await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`);
      const parsedUser = await userRes.json().catch(() => null);
      if (parsedUser && typeof parsedUser === "object") {
        userData = parsedUser;
      }
    }
  } catch (e) {
    console.error("findAndCreditUser direct lookup error:", e?.message || e, e?.cause?.code || "");
  }

  if (!userData || typeof userData !== "object") {
    try {
      const allUsersRes = await fetch(`${dbUrl}/users.json`);
      const allUsers = await allUsersRes.json().catch(() => null);

      if (allUsers && typeof allUsers === "object") {
        for (const k of Object.keys(allUsers)) {
          const uObj = allUsers[k];
          if (!uObj || typeof uObj !== "object") continue;
          const uKeyLower = String(k || "").toLowerCase().trim();
          const uEmail = String(uObj.user || "").toLowerCase().trim();
          const uPhoneDigits = String(uObj.phone || uObj.user || "").replace(/\D/g, "").slice(-10);
          if (
            (cleanUser && (uKeyLower === cleanUser || uKeyLower === safeUserKey || uEmail === cleanUser)) ||
            (mobDigits && uPhoneDigits === mobDigits)
          ) {
            safeUserKey = k;
            userData = uObj;
            break;
          }
        }
      }
    } catch (e) {
      console.error("findAndCreditUser allUsers lookup error:", e?.message || e, e?.cause?.code || "");
      return { ok: false, error: "Firebase users fetch failed" };
    }
  }

  if (!safeUserKey || !userData || typeof userData !== "object") {
    return { ok: false, error: "User not found in Firebase" };
  }

  const currentDep = Number(userData.dep) || 0;
  const newDep = Number((currentDep + paidAmount).toFixed(2));

  try {
    const patchRes = await fetch(`${dbUrl}/users/${encodeURIComponent(safeUserKey)}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dep: newDep })
    });
    if (!patchRes.ok) {
      return { ok: false, error: `Firebase PATCH failed (${patchRes.status})` };
    }
  } catch (e) {
    console.error("findAndCreditUser patch error:", e?.message || e, e?.cause?.code || "");
    return { ok: false, error: "Firebase user update fetch failed" };
  }

  return { ok: true, userKey: safeUserKey, newDep };
}

app.get("/", (req, res) => {
  res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FF Arena</title>
<style>
body{margin:0;font-family:sans-serif;background:#070d19;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;text-align:center}
.box{max-width:360px;width:100%;background:#0f1b33;border:1px solid #263759;border-radius:16px;padding:22px}
h3{margin:0 0 8px;color:#38bdf8}
p{margin:0 0 16px;font-size:14px;color:#cbd5e1;line-height:1.5}
button{width:100%;padding:12px;border:0;border-radius:10px;background:#10b981;color:#fff;font-size:15px;font-weight:bold;cursor:pointer}
</style>
</head>
<body>
  <div class="box">
    <h3>FF Arena Payment</h3>
    <p>Aapka payment process ho chuka hai. App mein wapas jaakar status apne aap update ho jayega.</p>
    <button type="button" onclick="goBackApp()">Back to FF Arena</button>
  </div>
  <script>
    function goBackApp(){
      try{ window.close(); }catch(e){}
      try{ window.history.go(-2); }catch(e){ window.history.back(); }
    }
  </script>
</body>
</html>`);
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, status: "awake", pushReady });
});

app.post("/send-push", async (req, res) => {
  try {
    if (!pushReady) {
      return res.status(400).json({ ok: false, error: "FIREBASE_SERVICE_ACCOUNT_JSON not configured" });
    }
    const dbUrl = getDbUrl();
    if (!dbUrl) {
      return res.status(400).json({ ok: false, error: "FIREBASE_DB_URL missing" });
    }

    const title = String(req.body?.title || "FF Arena").trim();
    const body = String(req.body?.body || "New tournament update!").trim();

    const tokRes = await fetch(`${dbUrl}/fcmTokens.json`);
    const tokMap = await tokRes.json().catch(() => null);
    const tokens = [];

    if (tokMap && typeof tokMap === "object") {
      for (const k of Object.keys(tokMap)) {
        const entry = tokMap[k];
        const t = typeof entry === "string" ? entry : entry?.token;
        if (t && tokens.indexOf(t) === -1) tokens.push(t);
      }
    }

    if (!tokens.length) {
      return res.status(200).json({ ok: true, sent: 0, message: "No FCM tokens found" });
    }

    const resp = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: { title, body }
    });

    return res.status(200).json({
      ok: true,
      sent: resp.successCount,
      failed: resp.failureCount
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "Send push failed" });
  }
});

app.post("/create-payment", async (req, res) => {
  try {
    const zapKey = String(process.env.ZAPUPI_KEY || "").trim();
    const amount = Number(req.body?.amount || 0);
    const rawUser = String(req.body?.user || "").toLowerCase().trim();
    const rawMobile = String(req.body?.customer_mobile || "").replace(/\D/g, "");
    const customerMobile = rawMobile.length >= 10 ? rawMobile.slice(-10) : "";
    const originUrl = String(
      req.body?.redirect_url || req.headers.origin || "https://ff-arena-server-54gn.onrender.com/"
    ).trim();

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
      amount,
      redirect_url: originUrl,
      success_url: String(req.body?.success_url || originUrl).trim(),
      failed_url: String(req.body?.failed_url || originUrl).trim()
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

    await saveOrderRecord(orderId, {
      user: rawUser,
      mobile: customerMobile,
      amount,
      status: "PENDING",
      credited: false,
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
    const orderId = String(payload.order_id || payload.orderId || payload.txn_id || "").trim();
    const status = normalizeStatus(payload.status || payload.payment_status || payload.txn_status);
    const matched = orderId ? await getOrderRecord(orderId) : null;

    const rawUser = String(
      payload.user || payload.customer_id || payload.order_user || matched?.user || "addi"
    )
      .toLowerCase()
      .trim();
    const paidAmount = Number(payload.amount || payload.txn_amount || matched?.amount || 0);
    const mobileVal = String(payload.customer_mobile || payload.mobile || matched?.mobile || "");

    if (orderId) {
      await saveOrderRecord(orderId, {
        user: rawUser,
        mobile: mobileVal,
        amount: paidAmount || Number(matched?.amount || 0),
        status,
        credited: Boolean(matched?.credited),
        newDep: matched?.newDep ?? null,
        createdAt: matched?.createdAt || Date.now()
      });
    }

    if (status !== "SUCCESS") {
      return res.status(200).json({ ok: true, status, credited: false });
    }

    if (matched?.credited) {
      return res.status(200).json({
        ok: true,
        status: "SUCCESS",
        alreadyCredited: true,
        newDep: matched.newDep
      });
    }

    if (orderId === "Abc123" && !payload.user && !mobileVal && !paidAmount) {
      return res.status(200).json({ ok: true, test: true, message: "Test payload received" });
    }

    const creditRes = await findAndCreditUser(rawUser, mobileVal, paidAmount);

    if (!creditRes.ok) {
      console.error("Webhook credit error:", creditRes.error, { orderId, rawUser, mobileVal, paidAmount });
      return res.status(200).json({ ok: false, error: creditRes.error });
    }

    if (orderId) {
      await saveOrderRecord(orderId, {
        user: rawUser,
        mobile: mobileVal,
        amount: paidAmount,
        status: "SUCCESS",
        credited: true,
        newDep: creditRes.newDep,
        createdAt: matched?.createdAt || Date.now()
      });
    }

    return res.status(200).json({
      ok: true,
      order_id: orderId,
      userKey: creditRes.userKey,
      newDep: creditRes.newDep
    });
  } catch (err) {
    console.error("Webhook handler error:", err?.message || err, err?.cause?.code || "");
    return res.status(200).json({ ok: false, error: err?.message || "Webhook error" });
  }
});

app.post("/check-order", async (req, res) => {
  try {
    const zapKey = String(process.env.ZAPUPI_KEY || "").trim();
    const orderId = String(req.body?.order_id || "").trim();
    const reqUser = String(req.body?.user || "").toLowerCase().trim();

    if (!orderId) {
      return res.status(400).json({ ok: false, status: "FAILED", credited: false, error: "Missing order_id" });
    }

    let item = (await getOrderRecord(orderId)) || null;
    let remoteStatus = "PENDING";
    let remoteAmount = Number(item?.amount || 0);

    if (item?.credited === true && Number(item?.newDep) > 0) {
      return res.status(200).json({
        ok: true,
        order_id: orderId,
        status: "SUCCESS",
        amount: remoteAmount,
        credited: true,
        newDep: Number(item.newDep)
      });
    }

    if (zapKey) {
      try {
        const statusRes = await fetch("https://pay.zapupi.com/api/order-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ zap_key: zapKey, order_id: orderId })
        });
        const statusTxt = await statusRes.text();
        console.log("ZAPUPI_STATUS_DEBUG:", orderId, statusTxt);

        let stData = {};
        try {
          stData = JSON.parse(statusTxt);
        } catch (_) {
          stData = {};
        }

        const innerSt = String(
          stData?.data?.status ??
          stData?.data?.payment_status ??
          stData?.data?.txn_status ??
          ""
        )
          .toUpperCase()
          .trim();

        if (
          innerSt === "SUCCESS" ||
          innerSt === "PAID" ||
          innerSt === "COMPLETED" ||
          innerSt === "COMPLETE"
        ) {
          remoteStatus = "SUCCESS";
        } else if (
          innerSt === "FAILED" ||
          innerSt === "FAIL" ||
          innerSt === "CANCELLED" ||
          innerSt === "CANCELED" ||
          innerSt === "EXPIRED" ||
          innerSt === "REJECTED"
        ) {
          remoteStatus = "FAILED";
        } else {
          remoteStatus = "PENDING";
        }

        const parsedAmt = Number(
          stData?.data?.amount ?? stData?.data?.pay_amount ?? item?.amount ?? 0
        );
        if (!Number.isNaN(parsedAmt) && parsedAmt > 0) {
          remoteAmount = parsedAmt;
        }
      } catch (e) {
        console.error("check-order poll error:", e?.message || e, e?.cause?.code || e?.cause || "");
        remoteStatus = "PENDING";
      }
    }

    const userVal = reqUser || item?.user || "addi";
    const mobVal = item?.mobile || "";
    let alreadyCredited = false;
    let currentNewDep = null;

    if (remoteStatus === "SUCCESS" && (userVal || mobVal) && remoteAmount > 0) {
      const creditRes = await findAndCreditUser(userVal, mobVal, remoteAmount);
      if (creditRes.ok) {
        alreadyCredited = true;
        currentNewDep = creditRes.newDep;
      } else {
        remoteStatus = "PENDING";
      }
    }

    const updatedItem = {
      user: userVal,
      mobile: mobVal,
      amount: remoteAmount,
      status: alreadyCredited ? "SUCCESS" : remoteStatus,
      credited: alreadyCredited,
      newDep: currentNewDep,
      createdAt: item?.createdAt || Date.now()
    };

    await saveOrderRecord(orderId, updatedItem);

    return res.status(200).json({
      ok: true,
      order_id: orderId,
      status: updatedItem.status,
      amount: remoteAmount,
      credited: alreadyCredited,
      newDep: currentNewDep
    });
  } catch (err) {
    return res.status(500).json({ ok: false, status: "PENDING", credited: false, error: "Check order error" });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log("Server running on port", PORT);
});
