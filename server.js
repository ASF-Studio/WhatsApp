require("dotenv").config();
const express = require("express");
const cors = require("cors");
const qrcode = require("qrcode-terminal");
const { Client, LocalAuth } = require("whatsapp-web.js");

const app = express();
app.use(cors());
app.use(express.json());

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const PORT = process.env.PORT || 3001;

const sbHeaders = {
  "Content-Type": "application/json",
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
};

let latestQr = null;
let isReady = false;

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "asf-wa-session" }),
  puppeteer: {
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  },
});

client.on("qr", (qr) => {
  latestQr = qr;
  isReady = false;
  console.log("امسح الباركود من واتساب (الأجهزة المرتبطة ← ربط جهاز):");
  qrcode.generate(qr, { small: true });
});

async function syncToSupabase() {
  try {
    const info = client.info;
    const phone = info?.wid?.user ? `+${info.wid.user}` : "";
    const accountType = info?.platform === "smb" ? "business" : "personal";
    const label = accountType === "business" ? "واتساب الأعمال" : "واتساب العادي";

    let avatarUrl = null;
    try {
      avatarUrl = await client.getProfilePicUrl(info.wid._serialized);
    } catch (_) {}

    // 1) تحديث حسابك الحقيقي في wa_accounts
    await fetch(`${SUPABASE_URL}/rest/v1/wa_accounts?account_type=eq.${accountType}`, {
      method: "PATCH",
      headers: { ...sbHeaders, Prefer: "return=minimal" },
      body: JSON.stringify({
        label,
        phone,
        avatar_url: avatarUrl,
        updated_at: new Date().toISOString(),
      }),
    });

    // 2) سحب جهات الاتصال وحفظها في wa_contacts
    const contacts = await client.getContacts();
    const rows = contacts
      .filter((c) => c.isUser && c.number && !c.isMe)
      .slice(0, 500)
      .map((c) => ({
        name: c.name || c.pushname || c.number,
        phone: c.number.replace(/\D/g, ""),
        avatar_url: null,
      }));

    if (rows.length) {
      await fetch(`${SUPABASE_URL}/rest/v1/wa_contacts?on_conflict=phone`, {
        method: "POST",
        headers: {
          ...sbHeaders,
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify(rows),
      });
    }

    console.log(`تمت المزامنة: ${phone} (${label}) | جهات الاتصال: ${rows.length}`);
  } catch (err) {
    console.error("خطأ في المزامنة مع Supabase:", err.message);
  }
}

client.on("ready", async () => {
  isReady = true;
  latestQr = null;
  console.log("واتساب متصل وجاهز!");
  await syncToSupabase();
});

// حالة الاتصال لعرضها في الواجهة
app.get("/status", (req, res) => {
  res.json({ ready: isReady, qr: latestQr });
});

// إعادة مزامنة فورية
app.post("/sync", async (req, res) => {
  if (!isReady) return res.status(400).json({ error: "واتساب غير متصل بعد" });
  await syncToSupabase();
  res.json({ ok: true });
});

// إرسال الرسالة للمحددين
app.post("/send", async (req, res) => {
  if (!isReady) return res.status(400).json({ error: "واتساب غير متصل بعد" });

  const { message, recipients } = req.body;
  if (!message || !Array.isArray(recipients) || !recipients.length) {
    return res.status(400).json({ error: "الرسالة أو المحددين ناقصين" });
  }

  const results = [];
  for (const r of recipients) {
    const digits = String(r.phone || "").replace(/\D/g, "");
    const chatId = `${digits}@c.us`;
    try {
      await client.sendMessage(chatId, message);
      results.push({ phone: digits, ok: true });
    } catch (err) {
      results.push({ phone: digits, ok: false, error: err.message });
    }
  }

  res.json({ results });
});

client.initialize();

app.listen(PORT, () => {
  console.log(`السيرفر شغال على http://localhost:${PORT}`);
});
