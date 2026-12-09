// سيرفر دليل أرقام الموظفين: يعرض الصفحات ويوفر API لقاعدة البيانات
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || "/data";
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, ".."));

// المشرفين: كلمة السر الأولى عشوائية وتنكتب في initial-passwords.txt، وبعدها تتغيّر من users.html
const ADMINS = ["fahad", "gharam"];

const pool = new Pool({
  host: process.env.DB_HOST || "db",
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER || "phone",
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || "phone",
});

// ---------- أدوات مساعدة ----------
function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function getJwtSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  ensureDataDir();
  const f = path.join(DATA_DIR, "jwt_secret");
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(48).toString("hex"), { mode: 0o600 });
  return fs.readFileSync(f, "utf8").trim();
}
const JWT_SECRET = getJwtSecret();

function randomPassword(len = 10) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  let s = "";
  for (let i = 0; i < len; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

// يشيل علامات الاتجاه المخفية والمسافات الزايدة
function cleanText(v, max = 200) {
  return String(v ?? "").replace(/[‎‏‪-‮⁦-⁩]/g, "").trim().slice(0, max);
}

// نفس تطبيع البحث في الموقع القديم: أ/إ/آ = ا، ى = ي، ة = ه
function normalizeText(v) {
  return String(v ?? "")
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim();
}

function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);
    if (n > max) return res.status(429).json({ error: "طلبات كثيرة، حاول بعد قليل" });
    next();
  };
}

const LOGIN_FAIL_MAX = 10;
const loginFails = new Map();
setInterval(() => loginFails.clear(), 15 * 60_000).unref();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// الصفحة تستخدم أسماء الحقول العربية نفسها اللي كانت في Supabase
const FIELDS = {
  job_title: "المسمى الوظيفي",
  name: "الإسم",
  internal_no: "الرقم الداخلي",
  direct_no: "الرقم المباشر",
  mobile: "الهاتف المحمول",
};

function toClient(row) {
  const o = { id: row.id };
  for (const [col, label] of Object.entries(FIELDS)) o[label] = row[col] || "";
  return o;
}

function fromClient(body) {
  const o = {};
  for (const [col, label] of Object.entries(FIELDS)) o[col] = cleanText(body?.[label], col === "name" || col === "job_title" ? 200 : 50);
  return o;
}

// ---------- تهيئة القاعدة ----------
async function initDatabase() {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query("SELECT 1");
      break;
    } catch (e) {
      if (attempt >= 30) throw e;
      console.log(`بانتظار قاعدة البيانات... (${attempt})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await pool.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  await seedAdmins();
  await importOnce();
}

// استيراد لمرة وحدة: إذا لقى DATA_DIR/import-employees.json والجدول فاضي يستورده،
// وبعدها يغيّر اسم الملف عشان ما يتكرر الاستيراد
async function importOnce() {
  const f = path.join(DATA_DIR, "import-employees.json");
  if (!fs.existsSync(f)) return;
  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM employees");
  if (rows[0].n > 0) {
    console.log(`ملف الاستيراد موجود بس الجدول فيه ${rows[0].n} موظف، ما استوردت`);
    return;
  }
  const list = JSON.parse(fs.readFileSync(f, "utf8"));
  if (!Array.isArray(list)) throw new Error("ملف الاستيراد لازم يكون قائمة");
  const employees = list
    .slice()
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .map(fromClient)
    .filter((e) => e.name);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const e of employees) {
      await client.query(
        "INSERT INTO employees (job_title, name, internal_no, direct_no, mobile) VALUES ($1, $2, $3, $4, $5)",
        [e.job_title, e.name, e.internal_no, e.direct_no, e.mobile]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  fs.renameSync(f, f + ".done");
  console.log(`تم استيراد ${employees.length} موظف من ${f}`);
}

async function seedAdmins() {
  const created = [];
  for (const username of ADMINS) {
    const exists = await pool.query("SELECT 1 FROM admins WHERE username = $1", [username]);
    if (exists.rowCount) continue;
    const pw = randomPassword();
    await pool.query("INSERT INTO admins (username, password_hash) VALUES ($1, $2)", [username, await bcrypt.hash(pw, 10)]);
    created.push(`${username}\t${pw}`);
  }
  if (created.length) {
    ensureDataDir();
    const f = path.join(DATA_DIR, "initial-passwords.txt");
    fs.appendFileSync(f, `# ${new Date().toISOString()}\n# اسم المستخدم\tكلمة السر\n${created.join("\n")}\n\n`, { mode: 0o600 });
    console.log(`تم إنشاء ${created.length} مشرف. كلمات السر في: ${f}`);
  }
}

// ---------- الصلاحيات ----------
function requireAuth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get("authorization") || "");
  if (!m) return res.status(401).json({ error: "سجّل الدخول أولاً" });
  try {
    req.user = jwt.verify(m[1], JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "انتهت الجلسة، سجّل الدخول من جديد" });
  }
}

// ---------- التطبيق ----------
const app = express();
app.set("trust proxy", process.env.TRUST_PROXY === "0" ? false : "loopback, linklocal, uniquelocal");
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "same-origin");
  res.set("X-Frame-Options", "DENY");
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});

app.get("/api/health", wrap(async (req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
}));

// ---- البحث (عام): يرجع بس النتائج المطابقة، مو كل الدليل ----
const SEARCH_MIN = 2;
const SEARCH_LIMIT = 50;
app.get("/api/search", rateLimit({ windowMs: 60_000, max: 60 }), wrap(async (req, res) => {
  const q = normalizeText(cleanText(req.query.q, 100));
  if (q.length < SEARCH_MIN) return res.status(400).json({ error: `اكتب ${SEARCH_MIN} أحرف على الأقل` });
  const { rows } = await pool.query("SELECT * FROM employees ORDER BY name, id");
  const results = rows
    .filter((r) => normalizeText(r.name).includes(q) || normalizeText(r.job_title).includes(q))
    .slice(0, SEARCH_LIMIT)
    .map(toClient);
  res.json({ results });
}));

// ---- تسجيل الدخول ----
app.post("/api/login", rateLimit({ windowMs: 15 * 60_000, max: 20 }), wrap(async (req, res) => {
  const username = cleanText(req.body.username, 100).toLowerCase();
  const password = String(req.body.password ?? "").slice(0, 200);
  if ((loginFails.get(username) || 0) >= LOGIN_FAIL_MAX) {
    return res.status(429).json({ error: "محاولات دخول كثيرة لهذا المستخدم، حاول بعد 15 دقيقة" });
  }
  const { rows } = await pool.query("SELECT id, username, password_hash FROM admins WHERE username = $1", [username]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) {
    loginFails.set(username, (loginFails.get(username) || 0) + 1);
    return res.status(401).json({ error: "اسم المستخدم أو كلمة السر غير صحيحة" });
  }
  loginFails.delete(username);
  const user = { id: u.id, username: u.username };
  res.json({ token: jwt.sign(user, JWT_SECRET, { expiresIn: "12h" }), user });
}));

app.get("/api/me", requireAuth, (req, res) => res.json({ user: req.user }));

app.post("/api/change-password", requireAuth, rateLimit({ windowMs: 15 * 60_000, max: 10 }), wrap(async (req, res) => {
  const oldPassword = String(req.body.oldPassword ?? "");
  const newPassword = String(req.body.newPassword ?? "");
  if (newPassword.length < 8) return res.status(400).json({ error: "كلمة السر الجديدة لازم تكون 8 أحرف على الأقل" });
  const { rows } = await pool.query("SELECT password_hash FROM admins WHERE id = $1", [req.user.id]);
  if (!rows[0] || !(await bcrypt.compare(oldPassword, rows[0].password_hash))) {
    return res.status(401).json({ error: "كلمة السر الحالية غير صحيحة" });
  }
  await pool.query("UPDATE admins SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(newPassword, 10), req.user.id]);
  res.json({ ok: true });
}));

// ---- إدارة الموظفين (المشرفين) ----
app.get("/api/admin/employees", requireAuth, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM employees ORDER BY id DESC");
  res.json({ employees: rows.map(toClient) });
}));

app.post("/api/admin/employees", requireAuth, wrap(async (req, res) => {
  const e = fromClient(req.body);
  if (!e.name) return res.status(400).json({ error: "يرجى كتابة اسم الموظف" });
  const { rows } = await pool.query(
    `INSERT INTO employees (job_title, name, internal_no, direct_no, mobile)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [e.job_title, e.name, e.internal_no, e.direct_no, e.mobile]
  );
  res.status(201).json({ employee: toClient(rows[0]) });
}));

app.put("/api/admin/employees/:id", requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "رقم غير صحيح" });
  const e = fromClient(req.body);
  if (!e.name) return res.status(400).json({ error: "يرجى كتابة اسم الموظف" });
  const r = await pool.query(
    `UPDATE employees SET job_title = $1, name = $2, internal_no = $3, direct_no = $4, mobile = $5, updated_at = now()
     WHERE id = $6 RETURNING *`,
    [e.job_title, e.name, e.internal_no, e.direct_no, e.mobile, id]
  );
  if (!r.rowCount) return res.status(404).json({ error: "الموظف غير موجود" });
  res.json({ employee: toClient(r.rows[0]) });
}));

app.delete("/api/admin/employees/:id", requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "رقم غير صحيح" });
  await pool.query("DELETE FROM employees WHERE id = $1", [id]);
  res.json({ ok: true });
}));

app.delete("/api/admin/employees", requireAuth, wrap(async (req, res) => {
  const r = await pool.query("DELETE FROM employees");
  res.json({ ok: true, deleted: r.rowCount });
}));

// رفع موظفين من ملف CSV (الصفحة تقرا الملف وترسل القائمة)
app.post("/api/admin/employees/bulk", requireAuth, wrap(async (req, res) => {
  const list = Array.isArray(req.body.employees) ? req.body.employees : [];
  if (list.length > 5000) return res.status(400).json({ error: "الملف كبير، الحد 5000 موظف" });
  const rows = list.map(fromClient).filter((e) => e.name);
  if (!rows.length) return res.status(400).json({ error: "ما في أسماء في الملف" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const e of rows) {
      await client.query(
        "INSERT INTO employees (job_title, name, internal_no, direct_no, mobile) VALUES ($1, $2, $3, $4, $5)",
        [e.job_title, e.name, e.internal_no, e.direct_no, e.mobile]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  res.status(201).json({ ok: true, added: rows.length });
}));

// ---- كلمات سر المشرفين ----
app.get("/api/admin/users", requireAuth, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT id, username FROM admins ORDER BY id");
  res.json({ users: rows });
}));

app.post("/api/admin/users/:id/password", requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  const password = String(req.body.password ?? "");
  if (!Number.isInteger(id)) return res.status(400).json({ error: "رقم غير صحيح" });
  if (password.length < 8) return res.status(400).json({ error: "كلمة السر لازم تكون 8 أحرف على الأقل" });
  if (password.length > 200) return res.status(400).json({ error: "كلمة السر طويلة جداً" });
  const r = await pool.query("UPDATE admins SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(password, 10), id]);
  if (!r.rowCount) return res.status(404).json({ error: "المستخدم غير موجود" });
  res.json({ ok: true });
}));

app.use("/api", (req, res) => res.status(404).json({ error: "غير موجود" }));

// ---- الصفحات: نعرض ملفات الموقع فقط، مو باقي ملفات المشروع ----
const PUBLIC_FILES = new Set(["/index.html", "/users.html", "/api.js", "/logo.PNG"]);
app.get(["/", "/index.html", "/users.html", "/users", "/api.js", "/logo.PNG"], (req, res) => {
  let p = req.path === "/" ? "/index.html" : req.path;
  if (p === "/users") p = "/users.html";
  if (!PUBLIC_FILES.has(p)) return res.status(404).end();
  res.set("Cache-Control", "no-cache");
  res.sendFile(path.join(PUBLIC_DIR, p));
});
app.use((req, res) => res.status(404).type("text/plain; charset=utf-8").send("غير موجود"));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "خطأ في السيرفر" });
});

if (require.main === module) {
  initDatabase()
    .then(() => app.listen(PORT, () => console.log(`السيرفر يعمل على المنفذ ${PORT}`)))
    .catch((e) => {
      console.error("فشل تشغيل السيرفر:", e);
      process.exit(1);
    });
}

module.exports = { app, pool, initDatabase, toClient, fromClient };
