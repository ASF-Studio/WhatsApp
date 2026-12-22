require("dotenv").config();
const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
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

let latestQrDataUrl = null;
let isReady = false;
let accountInfo = { phone: "", label: "", account_type: "personal", avatar_url: null };

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "asf-wa-session" }),
  puppeteer: {
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  },
});

client.on("qr", async (qr) => {
  isReady = false;
  latestQrDataUrl = await QRCode.toDataURL(qr);
  console.log("QR جاهز — افتح الواجهة وامسحه من واتساب جوالك.");
});

async function syncToSupabase() {
  const info = client.info;
  if (!info || !info.wid) return;

  const phone = `+${info.wid.user}`;
  const accountType = info.platform === "smb" ? "business" : "personal";
  const label = accountType === "business" ? "واتساب الأعمال" : "واتساب العادي";

  let avatarUrl = null;
  try {
    avatarUrl = await client.getProfilePicUrl(info.wid._serialized);
  } catch (_) {}

  accountInfo = { phone, label, account_type: accountType, avatar_url: avatarUrl };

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
}

client.on("ready", async () => {
  isReady = true;
  latestQrDataUrl = null;
  await syncToSupabase();
  console.log("تم الربط والمزامنة مع Supabase:", accountInfo.phone);
});

client.on("disconnected", () => {
  isReady = false;
  latestQrDataUrl = null;
});

app.get("/status", (req, res) => {
  res.json({ ready: isReady, qrDataUrl: latestQrDataUrl, account: accountInfo });
});

app.post("/sync", async (req, res) => {
  if (!isReady) return res.status(400).json({ error: "واتساب غير متصل بعد" });
  try {
    await syncToSupabase();
    res.json({ ok: true, account: accountInfo });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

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
    } catch (e) {
      results.push({ phone: digits, ok: false, error: e.message });
    }
  }

  await fetch(`${SUPABASE_URL}/rest/v1/wa_campaigns`, {
    method: "POST",
    headers: { ...sbHeaders, Prefer: "return=minimal" },
    body: JSON.stringify({
      sender_phone: accountInfo.phone,
      wa_account_type: accountInfo.account_type,
      message_text: message,
      recipients,
    }),
  });

  res.json({ results });
});

client.initialize();

app.listen(PORT, () => {
  console.log(`السيرفر يعمل على http://localhost:${PORT}`);
});
