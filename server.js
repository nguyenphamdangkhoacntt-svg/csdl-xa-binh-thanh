"use strict";
const http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { parseStats, readXlsx } = require("./xlsx-reader");
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const PORT = Number(process.env.PORT || 3000),
  HOST = process.env.HOST || "127.0.0.1";
const ROOT = __dirname;
const storageDir = path.join(ROOT, "storage");
const bundledDatabase = path.join(storageDir, "csdl.sqlite");
let databasePath = bundledDatabase;
if (process.env.VERCEL === "1") {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "csdl-"));
  databasePath = path.join(runtimeDir, "csdl.sqlite");
  if (fs.existsSync(bundledDatabase)) {
    fs.copyFileSync(bundledDatabase, databasePath);
    // The bundled WAL may hold committed rows that are absent from the database file.
    const bundledWal = path.join(storageDir, "csdl.sqlite-wal");
    if (fs.existsSync(bundledWal)) fs.copyFileSync(bundledWal, databasePath + "-wal");
  }
} else {
  fs.mkdirSync(storageDir, { recursive: true });
}
const db = new DatabaseSync(databasePath);
db.exec(
  `PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS items(code TEXT PRIMARY KEY,name TEXT NOT NULL,quantity REAL,updated TEXT,category TEXT,unit TEXT,unitStatus TEXT,note TEXT,level INTEGER); CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS imports(id INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,filename TEXT NOT NULL,matched INTEGER NOT NULL,unknown TEXT NOT NULL,report_date TEXT NOT NULL);`,
);

db.exec(`
  CREATE TABLE IF NOT EXISTS household_records (
    id_hash TEXT PRIMARY KEY,
    hamlet_key TEXT NOT NULL,
    hamlet_name TEXT NOT NULL,
    updated TEXT
  );

  CREATE TABLE IF NOT EXISTS household_collector_counts (
    name TEXT PRIMARY KEY,
    quantity INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS household_targets (
    hamlet_key TEXT PRIMARY KEY,
    hamlet_name TEXT NOT NULL,
    target INTEGER NOT NULL CHECK(target >= 0)
  );
`);

// Giữ lịch sử các mã cũ nhưng chỉ hiển thị mã có trong bản Excel nhập gần nhất.
if (!db.prepare("PRAGMA table_info(items)").all().some((c) => c.name === "active")) {
  db.exec("ALTER TABLE items ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
}

const seed = JSON.parse(fs.readFileSync(path.join(ROOT, "seed.json"), "utf8"));
if (db.prepare("SELECT count(*) AS c FROM items").get().c === 0) {
  db.exec("BEGIN");
  try {
    let add = db.prepare(
      "INSERT INTO items(code,name,quantity,updated,category,unit,unitStatus,note,level) VALUES(?,?,?,?,?,?,?,?,?)",
    );
    for (let i of seed.items)
      add.run(
        i.code,
        i.name,
        i.quantity,
        i.updated,
        i.category,
        i.unit,
        i.unitStatus,
        i.note,
        i.level,
      );
    for (let [k, v] of Object.entries(seed.meta))
      db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(
        k,
        String(v),
      );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
const sessions = new Map(),
  TOKEN_SECRET = crypto.randomBytes(32).toString("hex");

const ADMIN_PASS = process.env.ADMIN_PASSWORD || "BinhThanh@2026";
const json = (res, status, data) => {
  let b = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": b.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(b);
};
const readBody = (req, max = 6 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    let total = 0,
      chunks = [];
    req.on("data", (b) => {
      total += b.length;
      if (total > max) {
        reject(
          Object.assign(Error("Tệp quá lớn (giới hạn 6 MB)"), { status: 413 }),
        );
        req.destroy();
      } else chunks.push(b);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
const getToken = (req) =>
  (req.headers.cookie || "")
    .split(";")
    .map((s) => s.trim())
    .find((x) => x.startsWith("csdl_session="))
    ?.split("=")[1];
const authorized = (req) => {
  let t = getToken(req);
  return !!t && sessions.has(t) && sessions.get(t) > Date.now();
};
const guard = (req, res) => {
  if (!authorized(req)) {
    json(res, 401, { error: "Cần đăng nhập quản trị" });
    return false;
  }
  return true;
};
const meta = () =>
  Object.fromEntries(
    db
      .prepare("SELECT key,value FROM meta")
      .all()
      .map((x) => [x.key, x.value]),
  );
function data() {
  return {
    meta: meta(),
    items: db.prepare("SELECT * FROM items WHERE active = 1 ORDER BY rowid").all(),
  };
}
function setMeta(k, v) {
  db.prepare(
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(k, v);
}
const basename = (s) =>
  path
    .basename(String(s || "import.xlsx"))
    .slice(0, 160)
    .replace(/[\x00-\x1f]/g, "");

const statsCategories = new Set(["Bắt buộc", "Khuyến khích", "Khai thác"]);

function normalizeStatsCategory(value) {
  const category = String(value ?? "").trim();
  if (category === "Xã khai thác") return "Khai thác";
  return statsCategories.has(category) ? category : "";
}

async function fetchStats() {
  const endpoint = process.env.STATS_API_URL?.trim();
  if (!endpoint) throw Error("Chưa cấu hình STATS_API_URL trên máy chủ.");

  const url = URL.parse(endpoint);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw Error("STATS_API_URL phải là địa chỉ HTTP hoặc HTTPS hợp lệ.");
  }

  const headers = { Accept: "application/json" };
  const token = process.env.STATS_API_TOKEN;
  if (token) headers.Authorization = "Bearer " + token;

  let payload;
  try {
    const response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Error("Phản hồi HTTP không hợp lệ.");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 5 * 1024 * 1024) throw Error("Phản hồi vượt quá 5 MB.");
      chunks.push(chunk);
    }
    payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Error("Không đọc được dữ liệu JSON từ API thống kê. Kiểm tra kết nối và cấu hình máy chủ.");
  }

  if (typeof payload?.reportDate !== "string" || !payload.reportDate.trim() || !Array.isArray(payload.items)) {
    throw Error("API thống kê phải trả về reportDate và danh sách items.");
  }
  const codes = new Set();
  const items = payload.items.map((row, index) => {
    const code = typeof row?.code === "string" ? row.code.trim() : "";
    const name = typeof row?.name === "string" ? row.name.trim() : "";
    const category = typeof row?.category === "string" ? row.category.trim() : null;
    if (
      !/^\d+(\.\d+)*$/.test(code) ||
      codes.has(code) ||
      !name ||
      category === null ||
      !(row.quantity === null || Number.isFinite(row.quantity)) ||
      !(row.updated === null || typeof row.updated === "string")
    ) {
      throw Error("Dữ liệu API không hợp lệ hoặc trùng mã tại dòng " + (index + 1) + ".");
    }
    codes.add(code);
    return { code, name, categoryFromExcel: category, quantity: row.quantity, updated: row.updated };
  });
  return { items, reportDate: payload.reportDate.trim() };
}

function importStats(result, filename) {

  const existingRows = db.prepare("SELECT code, name FROM items").all();

  const existing = new Map(existingRows.map((i) => [i.code, i]));

  const matched = result.items.filter((i) => existing.has(i.code));

  const newItems = result.items.filter((i) => !existing.has(i.code));

  if (matched.length < 100) {
    throw Error("Quá ít mã khớp với cơ sở dữ liệu. Kiểm tra nguồn thống kê.");
  }

  const classifiedCount = result.items.filter((i) =>
    normalizeStatsCategory(i.categoryFromExcel),
  ).length;

  if (classifiedCount < 100) {
    throw Error("Nguồn thống kê thiếu dữ liệu phân loại.");
  }

  // Cảnh báo các mã có tên thay đổi
  const changedNames = matched.filter(
    (i) => String(existing.get(i.code).name).trim() !== String(i.name).trim(),
  );

  db.exec("BEGIN IMMEDIATE");

  try {
    // Lưu lịch sử các mã vắng mặt trong bản thống kê mới.
    db.prepare("UPDATE items SET active = 0").run();

    const update = db.prepare(`
      UPDATE items
      SET name = ?,
          quantity = ?,
          updated = ?,
          category = ?,
          active = 1
      WHERE code = ?
    `);

    // Không thay đổi unit, unitStatus, note
    for (const i of matched) {
      update.run(
        i.name,
        i.quantity,
        i.updated,
        normalizeStatsCategory(i.categoryFromExcel),
        i.code,
      );
    }

    const insert = db.prepare(`
      INSERT INTO items (
        code, name, quantity, updated,
        category, unit, unitStatus, note, level, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `);

    for (const i of newItems) {
      insert.run(
        i.code,
        i.name,
        i.quantity,
        i.updated,
        normalizeStatsCategory(i.categoryFromExcel),
        "Chưa phân công",
        "Chờ phân công đơn vị phụ trách",
        "Mã mới từ nguồn thống kê",
        i.code.split(".").length,
      );
    }

    setMeta("source", filename);
    setMeta("reportDate", result.reportDate);

    const at = new Date().toISOString();
    setMeta("lastImportedAt", at);

    db.prepare(
      `
      INSERT INTO imports (
        at, filename, matched, unknown, report_date
      ) VALUES (?, ?, ?, ?, ?)
    `,
    ).run(
      at,
      filename,
      matched.length,
      newItems.map((i) => i.code).join(","),
      result.reportDate,
    );

    db.exec("COMMIT");

    return {
      matched: matched.length,
      added: newItems.length,
      renamed: changedNames.map((i) => i.code),
      unknown: newItems.map((i) => i.code),
      reportDate: result.reportDate,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function importOwners(rows, filename) {
  let mappings = [];
  for (let r of rows.slice(1)) {
    let code = String(r[0] ?? "").trim(),
      unit = String(r[1] ?? "").trim(),
      note = String(r[2] ?? "").trim();
    if (/^\d+(\.\d+)*$/.test(code) && unit) mappings.push({ code, unit, note });
  }
  if (!mappings.length)
    throw Error("Không tìm thấy cột mã chỉ tiêu và đơn vị chủ trì");
  let affected = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    let all = db.prepare("SELECT code FROM items WHERE active = 1").all();
    let stmt = db.prepare(
      "UPDATE items SET unit=?,unitStatus=?,note=CASE WHEN ?<>'' THEN ? ELSE note END WHERE code=?",
    );
    for (let m of mappings) {
      for (let i of all) {
        if (i.code === m.code || i.code.startsWith(m.code + ".")) {
          stmt.run(
            m.unit,
            "Theo bảng phân công do quản trị import - cần đối chiếu phê duyệt",
            m.note,
            m.note,
            i.code,
          );
          affected++;
        }
      }
    }
    if (!affected) throw Error("Không tìm thấy mã phân công khớp với dữ liệu");
    setMeta("ownershipSource", "Bảng phân công import: " + filename);
    db.exec("COMMIT");
    return { affected, mappings: mappings.length };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function parseCsv(s) {
  let lines = [],
    row = [],
    field = "",
    quoted = false;
  for (let i = 0; i < s.length; i++) {
    let c = s[i];
    if (c === '"') {
      if (quoted && s[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = !quoted;
    } else if ((c === "," || (c === ";" && !s.includes(","))) && !quoted) {
      row.push(field);
      field = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      if (row.some(Boolean)) lines.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some(Boolean)) lines.push(row);
  if (lines[0]?.[0]) lines[0][0] = lines[0][0].replace(/^\ufeff/, "");
  return lines;
}

const householdKey = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

const householdName = (value) =>
  String(value ?? "")
    .trim()
    .replace(/\s+/g, " ");

function importHouseholds(buffer) {
  const rows = readXlsx(buffer);
  const headerIndex = rows.findIndex(
    (r) => householdKey(r[1]) === "id" && householdKey(r[6]) === "ap",
  );

  if (headerIndex < 0) {
    throw Error("Không tìm thấy tiêu đề ID ở cột B và Ấp ở cột G");
  }

  return replaceHouseholds(
    rows.slice(headerIndex + 1).map((r) => ({ id: r[1], hamlet: r[6], updated: r[9] })),
  );
}

function replaceHouseholds(rows, source = "excel") {
  const records = new Map();
  const collectorCounts = new Map();
  let skipped = 0,
    duplicates = 0;

  for (const row of rows) {
    const id = String(row.id ?? "").trim();
    const hamlet = householdName(row.hamlet);

    if (!id && !hamlet) continue;

    if (!id || !hamlet) {
      skipped++;
      continue;
    }

    const hash = crypto
      .createHmac("sha256", ADMIN_PASS)
      .update(id)
      .digest("hex");

    if (records.has(hash)) {
      duplicates++;
      continue;
    }

    records.set(hash, {
      hash,
      key: householdKey(hamlet),
      name: hamlet,
      updated: String(row.updated ?? "").trim(),
    });

    const collector = householdName(row.collector).normalize("NFC");
    if (collector) {
      const key = collector.toLocaleLowerCase("vi");
      const count = collectorCounts.get(key) || { name: collector, quantity: 0 };
      count.quantity++;
      collectorCounts.set(key, count);
    }
  }

  if (!records.size) {
    throw Error("Không có hộ hợp lệ. Kiểm tra cột ID và Ấp.");
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM household_records");

    const insert = db.prepare(`
      INSERT INTO household_records
      (id_hash, hamlet_key, hamlet_name, updated)
      VALUES (?, ?, ?, ?)
    `);

    for (const r of records.values()) {
      insert.run(r.hash, r.key, r.name, r.updated);
    }

    db.exec("DELETE FROM household_collector_counts");
    const insertCollector = db.prepare(
      "INSERT INTO household_collector_counts (name, quantity) VALUES (?, ?)",
    );
    for (const { name, quantity } of collectorCounts.values()) {
      insertCollector.run(name, quantity);
    }

    setMeta("householdSource", source);
    setMeta("householdImportedAt", new Date().toISOString());
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }

  return {
    imported: records.size,
    skipped,
    duplicates,
  };
}

const householdPortal = "https://cdscapxa.tayninh.gov.vn";
const householdSurveyPage = householdPortal + "/van-phong/dan-cu/phieu-khao-sat";
const householdEndpoint =
  householdPortal + "/DesktopModules/ICT/CDSXa_TongHop/API/PhieuKhaoSat/GetPhieuKhaoSatsByPage";
const householdFilters = {
  Xa: "27868", Tinh: "80", LocDuLieu: "CoAp",
  Ap: "", HGD_DiaChi: "", HGD_ToDanPho: "", Ap_Old: "",
  HoTenNguoiKhaoSat: "", DienThoaiNguoiKhaoSat: "", HGD_TenHo: "",
  SoCCCD: "", HGD_Zalo: "", TieuChi: "", SuDungSmartPhone: "",
  SuDungMangXaHoi: "", SuDungNganHang: "", SuDungThuongMaiDienTu: "",
  ThanhVien_HoTen: "", ThanhVien_CCCD: "", TuNgay_NgayTao: "",
  DenNgay_NgayTao: "", TuNgay_NgayCapNhat: "", DenNgay_NgayCapNhat: "",
};
const householdCutoffId = "545553";
let householdSyncTask = null;
let nextPublicHouseholdSyncAt = 0;
let householdSyncStatus = { phase: "idle" };

function householdApiDate(value) {
  if (value == null || value === "") return "";
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (1[0-2]|[1-9]):([0-5]\d):([0-5]\d) (AM|PM)$/i.exec(value);
  if (!match) throw Error("API trả về ngày cập nhật hộ gia đình sai định dạng.");
  const [, day, month, year, hour, minute, second, period] = match;
  const date = year + "-" + month + "-" + day;
  const calendar = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== date) {
    throw Error("API trả về ngày cập nhật hộ gia đình không hợp lệ.");
  }
  const hour24 = (Number(hour) % 12) + (period.toUpperCase() === "PM" ? 12 : 0);
  return date + " " + String(hour24).padStart(2, "0") + ":" + minute + ":" + second;
}

async function fetchHouseholdPage(page, pageSize, headers, signal) {
  const url = new URL(householdEndpoint);
  url.searchParams.set("param", JSON.stringify({
    Filters: householdFilters, Search: "", PageNumber: page, PageSize: pageSize,
  }));
  try {
    const response = await fetch(url, { headers, signal, redirect: "manual" });
    if (!response.ok) {
      await response.body?.cancel();
      if ([301, 302, 303, 307, 308, 401, 403].includes(response.status)) {
        throw Error("session");
      }
      throw Error("http");
    }
    return await response.json();
  } catch (error) {
    if (error.message === "session") {
      throw Error("Cổng khảo sát từ chối phiên. Kiểm tra cookie phiên và mã xác minh trên máy chủ.");
    }
    throw Error("Không đọc được trang " + page + " từ API khảo sát hộ gia đình.");
  }
}

async function householdSessionHeaders() {
  const username = process.env.HOUSEHOLD_PORTAL_USERNAME;
  const password = process.env.HOUSEHOLD_PORTAL_PASSWORD;
  if (username || password) {
    if (!username || !password) throw Error("Cần cấu hình đầy đủ tài khoản và mật khẩu cổng khảo sát.");
    return loginToHouseholdPortal(username, password);
  }

  const session = process.env.HOUSEHOLD_API_COOKIE?.trim();
  const token = process.env.HOUSEHOLD_API_VERIFICATION_TOKEN?.trim();
  if (!session || !token) throw Error("Chưa cấu hình tài khoản cổng khảo sát trên máy chủ.");
  return { Cookie: session, RequestVerificationToken: token, TabId: "766", ModuleId: "4941" };
}

async function loginToHouseholdPortal(username, password) {
  let chromium;
  try {
    const localRuntime = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "CSDL-Binh-Thanh", "runtime")
      : null;
    const modulePath = require.resolve("playwright", localRuntime
      ? { paths: [localRuntime, __dirname] }
      : undefined);
    ({ chromium } = require(modulePath));
  } catch {
    throw Error("Thiếu Playwright. Chạy npm install và npx playwright install chromium.");
  }

  const loginUrl = new URL(process.env.HOUSEHOLD_PORTAL_LOGIN_URL || householdSurveyPage, householdPortal);
  if (loginUrl.origin !== householdPortal || loginUrl.username || loginUrl.password) {
    throw Error("Địa chỉ đăng nhập phải thuộc cổng khảo sát Tây Ninh.");
  }

  let browser;
  try {
    browser = await chromium.launch({ timeout: 20_000 });
    const page = await browser.newPage({ locale: "vi-VN" });
    page.setDefaultTimeout(15_000);
    await page.goto(loginUrl.href, { waitUntil: "domcontentloaded" });
    const passwordInput = page.locator(
      process.env.HOUSEHOLD_PORTAL_PASSWORD_SELECTOR || 'input[type="password"]:visible',
    );
    await passwordInput.waitFor({ state: "visible" });
    if (new URL(page.url()).origin !== householdPortal) {
      throw Error("Unexpected login origin");
    }
    const usernameInput = page.locator(
      process.env.HOUSEHOLD_PORTAL_USERNAME_SELECTOR ||
        'input[autocomplete="username"]:visible, input[name*="username" i]:visible, input[id*="username" i]:visible',
    );
    await usernameInput.fill(username);
    await passwordInput.fill(password);
    await page.locator(
      process.env.HOUSEHOLD_PORTAL_SUBMIT_SELECTOR || '[ng-click="login.dangNhapNguoiDung()"]:visible',
    ).click();
    await passwordInput.waitFor({ state: "hidden" });

    const [response] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return response.ok() && url.origin + url.pathname === householdEndpoint &&
          response.request().method() === "GET";
      }),
      page.goto(householdSurveyPage, { waitUntil: "domcontentloaded" }),
    ]);
    const headers = await response.request().allHeaders();
    if (!headers.cookie || !headers.requestverificationtoken) throw Error("Missing session headers");
    return {
      Cookie: headers.cookie,
      RequestVerificationToken: headers.requestverificationtoken,
      TabId: headers.tabid || "766",
      ModuleId: headers.moduleid || "4941",
    };
  } catch {
    throw Error("Không đăng nhập được hoặc chưa nhận được phiên khảo sát. Kiểm tra tài khoản, trang đăng nhập và cấu hình Playwright.");
  } finally {
    await browser?.close().catch(() => {});
  }
}

function syncHouseholds() {
  householdSyncTask ??= fetchAndReplaceHouseholds()
    .then((result) => {
      householdSyncStatus = { phase: "done", count: result.imported, completedAt: new Date().toISOString() };
      return result;
    })
    .catch((error) => {
      householdSyncStatus = { phase: "error", message: error.message };
      throw error;
    })
    .finally(() => {
      householdSyncTask = null;
    });
  return householdSyncTask;
}

async function fetchAndReplaceHouseholds() {
  householdSyncStatus = { phase: "connecting" };
  const headers = {
    Accept: "application/json",
    ...await householdSessionHeaders(),
    Referer: householdSurveyPage,
  };
  householdSyncStatus = { phase: "fetching", count: 0, total: null };
  const pageSize = 10;
  const signal = AbortSignal.timeout(120_000);
  const records = [];
  const ids = new Set();
  let total;
  for (let page = 1; total === undefined || records.length < total; page++) {
    const result = await fetchHouseholdPage(page, pageSize, headers, signal);
    total ??= result?.TotalRows;
    if (!Number.isSafeInteger(total) || total < 1 || total !== result?.TotalRows ||
        !Array.isArray(result.Datas) ||
        result.Datas.length !== Math.min(pageSize, total - records.length)) {
      throw Error("API trả về số phiếu không nhất quán tại trang " + page + ".");
    }
    for (const row of result.Datas) {
      const id = String(row?.PhieuKhaoSatId ?? "").trim();
      const hamlet = typeof row?.TenAp === "string" ? householdName(row.TenAp) : "";
      if (!/^[1-9]\d*$/.test(id) || !hamlet || ids.has(id) ||
          String(row.Xa) !== householdFilters.Xa || String(row.Tinh) !== householdFilters.Tinh) {
        throw Error("API trả về phiếu thiếu thông tin, trùng mã hoặc sai địa bàn tại trang " + page + ".");
      }
      ids.add(id);
      records.push({
        id,
        hamlet,
        updated: householdApiDate(row.NgayCapNhat),
        collector: typeof row.HoTenNguoiKhaoSat === "string" ? row.HoTenNguoiKhaoSat : "",
      });
      if (id === householdCutoffId) {
        householdSyncStatus = { phase: "saving", count: records.length, total: records.length };
        return replaceHouseholds(records, "api");
      }
    }
    householdSyncStatus = { phase: "fetching", count: records.length, total: null };
  }
  throw Error("Không tìm thấy phiếu mốc " + householdCutoffId + ". Dữ liệu đang lưu được giữ nguyên.");
}

function startHouseholdAutoSync() {
  if (!process.env.HOUSEHOLD_PORTAL_USERNAME || !process.env.HOUSEHOLD_PORTAL_PASSWORD) return;
  const minutes = Number(process.env.HOUSEHOLD_SYNC_INTERVAL_MINUTES ?? 60);
  if (minutes === 0) return;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    console.error("HOUSEHOLD_SYNC_INTERVAL_MINUTES phải từ 1 đến 1440, hoặc 0 để tắt.");
    return;
  }

  const run = async () => {
    try {
      if (!householdSyncTask) {
        const result = await syncHouseholds();
        console.log("Đã tự động đồng bộ " + result.imported + " phiếu khảo sát.");
      }
    } catch (error) {
      console.error("Tự động đồng bộ hộ gia đình thất bại:", error.message);
    } finally {
      setTimeout(run, minutes * 60_000).unref();
    }
  };
  void run();
}

function householdSummary() {
  const collected = db
    .prepare(
      `
    SELECT hamlet_key, MAX(hamlet_name) AS name,
           COUNT(*) AS collected,
           MAX(updated) AS lastUpdated
    FROM household_records
    GROUP BY hamlet_key
  `,
    )
    .all();

  const targets = db.prepare("SELECT * FROM household_targets").all();

  const byKey = new Map();

  for (const t of targets) {
    byKey.set(t.hamlet_key, {
      key: t.hamlet_key,
      name: t.hamlet_name,
      target: t.target,
      collected: 0,
      lastUpdated: "",
    });
  }

  for (const r of collected) {
    const item = byKey.get(r.hamlet_key) || {
      key: r.hamlet_key,
      name: r.name,
      target: null,
      collected: 0,
      lastUpdated: "",
    };

    item.collected = r.collected;
    item.lastUpdated = r.lastUpdated;
    byKey.set(r.hamlet_key, item);
  }

  const hamlets = [...byKey.values()]
    .map((r) => ({
      ...r,
      remaining: r.target === null ? null : Math.max(0, r.target - r.collected),
      percent:
        r.target === null || r.target === 0
          ? null
          : (r.collected / r.target) * 100,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "vi"));

  const hasAllTargets = hamlets.every((r) => r.target !== null);

  const totalCollected = hamlets.reduce((sum, r) => sum + r.collected, 0);

  const totalTarget = hasAllTargets
    ? hamlets.reduce((sum, r) => sum + r.target, 0)
    : null;

  return {
    hamlets,
    totalCollected,
    totalTarget,
    remaining:
      totalTarget === null ? null : Math.max(0, totalTarget - totalCollected),
    percent: totalTarget > 0 ? (totalCollected / totalTarget) * 100 : null,
    importedAt: meta().householdImportedAt || null,
  };
}

function serve(req, res) {
  let u = new URL(req.url, "http://localhost"),
    p = u.pathname;
  if (p === "/api/data" && req.method === "GET") return json(res, 200, data());
  if (p === "/api/session" && req.method === "GET")
    return json(res, 200, {
      admin: authorized(req),
      statsApiConfigured: Boolean(process.env.STATS_API_URL?.trim()),
    });
  if (p === "/api/login" && req.method === "POST")
    return readBody(req, 5000).then((b) => {
      let input = JSON.parse(b.toString());
      let a = Buffer.from(String(input.password || "")),
        bpass = Buffer.from(ADMIN_PASS);
      if (a.length !== bpass.length || !crypto.timingSafeEqual(a, bpass))
        return json(res, 401, { error: "Mật khẩu không đúng" });
      let token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, Date.now() + 8 * 3600e3);
      res.setHeader(
        "Set-Cookie",
        `csdl_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`,
      );
      json(res, 200, { ok: true });
    });
  if (p === "/api/logout" && req.method === "POST") {
    sessions.delete(getToken(req));
    res.setHeader(
      "Set-Cookie",
      "csdl_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
    );
    return json(res, 200, { ok: true });
  }
  if (p === "/api/import/stats/sync" && req.method === "POST") {
    if (!guard(req, res)) return;
    return fetchStats().then((result) =>
      json(res, 200, importStats(result, "API thống kê")),
    );
  }
  if (p === "/api/import/stats" && req.method === "POST") {
    if (!guard(req, res)) return;
    return readBody(req).then((b) =>
      json(
        res,
        200,
        importStats(
          parseStats(b),
          basename(
            decodeURIComponent(req.headers["x-filename"] || "import.xlsx"),
          ),
        ),
      ),
    );
  }
  if (p === "/api/import/owners" && req.method === "POST") {
    if (!guard(req, res)) return;
    return readBody(req).then((b) => {
      let filename = basename(
          decodeURIComponent(req.headers["x-filename"] || "phan_cong.csv"),
        ),
        rows = filename.toLowerCase().endsWith(".csv")
          ? parseCsv(b.toString("utf8"))
          : readXlsx(b);
      json(res, 200, importOwners(rows, filename));
    });
  }

  if (p === "/api/households" && req.method === "GET") {
    return json(res, 200, householdSummary());
  }

  if (p === "/api/import/households/sync/status" && req.method === "GET") {
    return json(res, 200, householdSyncStatus);
  }
  if (p === "/api/import/households/sync" && req.method === "POST") {
    if (!householdSyncTask) {
      const now = Date.now();
      if (now < nextPublicHouseholdSyncAt) {
        const seconds = Math.ceil((nextPublicHouseholdSyncAt - now) / 1000);
        res.setHeader("Retry-After", seconds);
        return json(res, 429, { error: "Vui lòng chờ " + seconds + " giây trước khi đồng bộ lại." });
      }
      nextPublicHouseholdSyncAt = now + 60_000;
    }
    return syncHouseholds().then((result) => json(res, 200, result));
  }
  if (p === "/api/import/households" && req.method === "POST") {
    if (!guard(req, res)) return;

    return readBody(req).then((b) => {
      if (householdSyncTask) throw Error("Đang đồng bộ hộ gia đình từ API.");
      json(res, 200, importHouseholds(b));
    });
  }

  if (p === "/api/households/collectors" && req.method === "GET") {
    const available = meta().householdSource === "api";
    if (!available) return json(res, 200, { available, collectors: [], unassigned: 0 });
    const collectors = db.prepare(
      "SELECT name, quantity FROM household_collector_counts ORDER BY quantity DESC",
    ).all().sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name, "vi"));
    const total = db.prepare("SELECT COUNT(*) AS total FROM household_records").get().total;
    const unassigned = total - collectors.reduce((sum, row) => sum + row.quantity, 0);
    return json(res, 200, { available, collectors, unassigned });
  }

  if (p === "/api/households/targets" && req.method === "POST") {
    if (!guard(req, res)) return;

    return readBody(req, 50000).then((b) => {
      const body = JSON.parse(b.toString());
      const rows = body.targets;

      if (!Array.isArray(rows) || !rows.length) {
        throw Error("Chưa nhập tổng số hộ của các ấp");
      }

      const seen = new Set();
      const targets = rows.map((r) => {
        const name = householdName(r.name);
        const key = householdKey(name);
        const total = Number(r.target);

        if (
          !key ||
          !Number.isSafeInteger(total) ||
          total < 0 ||
          seen.has(key)
        ) {
          throw Error("Tên ấp hoặc tổng số hộ không hợp lệ, bị trùng");
        }

        seen.add(key);
        return { key, name, total };
      });

      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM household_targets");

        const stmt = db.prepare(`
          INSERT INTO household_targets
          (hamlet_key, hamlet_name, target)
          VALUES (?, ?, ?)
        `);

        for (const t of targets) {
          stmt.run(t.key, t.name, t.total);
        }

        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }

      json(res, 200, { saved: targets.length });
    });
  }

  if (p === "/api/history" && req.method === "GET") {
    if (!guard(req, res)) return;
    return json(
      res,
      200,
      db.prepare("SELECT * FROM imports ORDER BY id DESC LIMIT 20").all(),
    );
  }
  if (req.method !== "GET")
    return json(res, 404, { error: "Không tìm thấy chức năng" });
  if (p === "/") p = "/index.html";
  const publicFiles = {
    "/index.html": "text/html; charset=utf-8",
    "/app.js": "application/javascript; charset=utf-8",
  };
  if (!Object.hasOwn(publicFiles, p))
    return json(res, 404, { error: "Không tồn tại" });
  const file = fs.readFileSync(path.join(ROOT, "public", p.slice(1)));
  res.writeHead(200, {
    "Content-Type": publicFiles[p],
    "Cache-Control": "no-store",
    "Content-Length": file.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(file);
}
http
  .createServer((req, res) => {
    Promise.resolve()
      .then(() => serve(req, res))
      .catch((e) => {
        if (!res.headersSent)
          json(res, e.status || 400, { error: e.message || "Lỗi xử lý" });
        console.error("Lỗi:", e.message);
      });
  })
  .listen(PORT, HOST, () => {
    startHouseholdAutoSync();
    console.log(
      `\nCSDL xã Bình Thành: http://${HOST}:${PORT}\nMật khẩu quản trị: ${ADMIN_PASS === "BinhThanh@2026" ? "MẶC ĐỊNH – cần đổi trước khi dùng" : "đã đặt bằng biến môi trường"}\n`,
    );
  });
