"use strict";
const http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path"),
  crypto = require("node:crypto");
const { database, transaction, rows: queryRows, insertRows, itemColumns, initializeDatabase } = require("./postgres");
const { parseStats, readXlsx, excelDate } = require("./xlsx-reader");
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const PORT = Number(process.env.PORT || 3000),
  HOST = process.env.HOST || "127.0.0.1";
const ROOT = __dirname;
let databaseReady;
function ensureDatabase() {
  databaseReady ??= Promise.resolve().then(() => {
    const seed = JSON.parse(fs.readFileSync(path.join(ROOT, "seed.json"), "utf8"));
    return initializeDatabase(seed);
  }).catch((error) => {
    databaseReady = null;
    throw error;
  });
  return databaseReady;
}

const DEFAULT_COLLECTOR_PASSWORD = "BinhThanh@2026";
const deriveCollectorPassword = require("node:util").promisify(crypto.scrypt);
const collectorCodePattern = /^[0-9a-f]{32}$/;
const normalizeCollectorCode = (code) => typeof code === "string" ? code.trim().toLowerCase() : "";
async function matchesCollectorPassword(password, stored) {
  if (!stored) {
    const supplied = Buffer.from(password);
    const expected = Buffer.from(DEFAULT_COLLECTOR_PASSWORD);
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }
  const [salt, digest] = stored.split(":");
  const expected = Buffer.from(digest, "hex");
  const supplied = await deriveCollectorPassword(password, salt, expected.length);
  return crypto.timingSafeEqual(supplied, expected);
}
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
const getToken = (req, cookieName = "csdl_session") =>
  (req.headers.cookie || "")
    .split(";")
    .map((s) => s.trim())
    .find((x) => x.startsWith(cookieName + "="))
    ?.split("=")[1];
const sessionHash = (token) => crypto.createHash("sha256").update(token).digest("hex");
const collectorCookie = "csdl_collector_session";
function setCollectorCookie(req, res, token) {
  const secure = process.env.VERCEL === "1" || req.socket.encrypted;
  res.setHeader("Set-Cookie", collectorCookie + "=" + token +
    "; HttpOnly; SameSite=Strict; Path=/api/collector; Max-Age=" + (token ? 28800 : 0) +
    (secure ? "; Secure" : ""));
}
async function authorized(req) {
  const token = getToken(req);
  if (!token) return false;
  await ensureDatabase();
  return (await queryRows(database(), "SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > now()", [sessionHash(token)])).length > 0;
}
async function guard(req, res) {
  if (await authorized(req)) return true;
  json(res, 401, { error: "Cần đăng nhập quản trị" });
  return false;
}
async function meta(client) {
  return Object.fromEntries((await queryRows(client, "SELECT key,value FROM meta")).map(({ key, value }) => [key, value]));
}
async function data() {
  await ensureDatabase();
  return transaction(async (client) => ({
    meta: await meta(client),
    items: await queryRows(client, 'SELECT code, name, quantity, updated, category, unit, "unitStatus", note, level, active FROM items WHERE active = 1 ORDER BY position'),
  }), true);
}
async function setMeta(client, key, value) {
  await client.query("INSERT INTO meta(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key,value]);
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
  return { items, reportDate: payload.reportDate.trim(), hasCategories: true };
}

async function importStats(result, filename) {
  // Mẫu 4 cột không có phân loại: giữ nguyên phân loại đang lưu.
  if (result.hasCategories && result.items.filter((item) => normalizeStatsCategory(item.categoryFromExcel)).length < 100) {
    throw Error("Nguồn thống kê thiếu dữ liệu phân loại.");
  }
  return transaction(async (client) => {
    const existing = new Map((await queryRows(client, "SELECT code, name FROM items")).map((item) => [item.code, item]));
    const matched = result.items.filter((item) => existing.has(item.code));
    const newItems = result.items.filter((item) => !existing.has(item.code));
    if (matched.length < 100) throw Error("Quá ít mã khớp với cơ sở dữ liệu. Kiểm tra nguồn thống kê.");

    await client.query("UPDATE items SET active = 0");
    const updates = matched.map(({ code, name, quantity, updated, categoryFromExcel }) =>
      ({ code, name, quantity, updated, category: result.hasCategories ? normalizeStatsCategory(categoryFromExcel) : null }),
    );
    await client.query(
      "UPDATE items AS i SET name = v.name, quantity = v.quantity, updated = v.updated, category = COALESCE(v.category, i.category), active = 1 " +
      "FROM jsonb_to_recordset($1::jsonb) AS v(code text, name text, quantity double precision, updated text, category text) " +
      "WHERE i.code = v.code", [JSON.stringify(updates)],
    );
    await insertRows(client, "items", itemColumns, newItems.map((item) => ({
      ...item,
      category: normalizeStatsCategory(item.categoryFromExcel),
      unit: "Chưa phân công",
      unitStatus: "Chờ phân công đơn vị phụ trách",
      note: "Mã mới từ nguồn thống kê",
      level: item.code.split(".").length,
      active: 1,
    })));

    const at = new Date().toISOString();
    const unknown = newItems.map((item) => item.code);
    await setMeta(client, "source", filename);
    await setMeta(client, "reportDate", result.reportDate);
    await setMeta(client, "lastImportedAt", at);
    await client.query(
      "INSERT INTO imports (at, filename, matched, unknown, report_date) VALUES ($1,$2,$3,$4,$5)",
      [at, filename, matched.length, unknown.join(","), result.reportDate],
    );
    return {
      matched: matched.length,
      added: newItems.length,
      renamed: matched.filter((item) => existing.get(item.code).name.trim() !== item.name.trim()).map((item) => item.code),
      unknown,
      reportDate: result.reportDate,
    };
  });
}

async function importOwners(rows, filename) {
  let mappings = [];
  for (let r of rows.slice(1)) {
    let code = String(r[0] ?? "").trim(),
      unit = String(r[1] ?? "").trim(),
      note = String(r[2] ?? "").trim();
    if (/^\d+(\.\d+)*$/.test(code) && unit) mappings.push({ code, unit, note });
  }
  if (!mappings.length)
    throw Error("Không tìm thấy cột mã chỉ tiêu và đơn vị chủ trì");
  return transaction(async (client) => {
    let affected = 0;
    for (const { code, unit, note } of mappings) {
      const result = await client.query(
        `UPDATE items SET unit = $1, "unitStatus" = $2, note = COALESCE(NULLIF($3, ''), note)
         WHERE active = 1 AND (code = $4 OR code LIKE $4 || '.%')`,
        [unit, "Theo bảng phân công do quản trị import - cần đối chiếu phê duyệt", note, code],
      );
      affected += result.rowCount;
    }
    if (!affected) throw Error("Không tìm thấy mã phân công khớp với dữ liệu");
    await setMeta(client, "ownershipSource", "Bảng phân công import: " + filename);
    return { affected, mappings: mappings.length };
  });
}

function csvDelimiter(s) {
  let quoted = false,
    commas = 0,
    semicolons = 0;
  for (const c of s) {
    if (c === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (c === ",") commas++;
    else if (c === ";") semicolons++;
    else if ((c === "\n" || c === "\r") && commas + semicolons) break;
  }
  return semicolons > commas ? ";" : ",";
}

function parseCsv(s) {
  const delimiter = csvDelimiter(s);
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
    } else if (c === delimiter && !quoted) {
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

const collectorKey = (name) => householdName(name).normalize("NFC").toLocaleLowerCase("vi");

async function seedCollectorAccounts(client, names) {
  const existing = new Set((await queryRows(client, "SELECT collector_key FROM collector_accounts"))
    .map(({ collector_key }) => collector_key));
  const accounts = [];
  for (const name of names) {
    const key = collectorKey(name);
    if (existing.has(key)) continue;
    existing.add(key);
    accounts.push({ collector_key: key, name, login_code: crypto.randomBytes(16).toString("hex") });
  }
  await insertRows(client, "collector_accounts", ["collector_key", "name", "login_code"], accounts);
}

// Đưa ngày trong Excel về cùng dạng với API (YYYY-MM-DD HH:mm:ss) để so sánh được.
function householdExcelDate(value) {
  const text = excelDate(value);
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i.exec(text);
  if (!match) return text;
  const [, day, month, year, hour = "0", minute = "00", second = "00", period] = match;
  const hour24 = period ? (Number(hour) % 12) + (period.toUpperCase() === "PM" ? 12 : 0) : hour;
  const pad = (part) => String(part).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)} ${pad(hour24)}:${minute}:${second}`;
}

function importHouseholds(buffer) {
  const rows = readXlsx(buffer, 10);
  const headerIndex = rows.findIndex(
    (r) => householdKey(r[1]) === "id" && householdKey(r[6]) === "ap",
  );

  if (headerIndex < 0) {
    throw Error("Không tìm thấy tiêu đề ID ở cột B và Ấp ở cột G");
  }

  return replaceHouseholds(
    rows.slice(headerIndex + 1).map((r) => ({ id: r[1], hamlet: r[6], updated: householdExcelDate(r[9]) })),
  );
}

async function replaceHouseholds(rows, source = "excel") {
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

    const collector = householdName(row.collector).normalize("NFC");
    const key = collectorKey(collector);
    records.set(hash, {
      id_hash: hash,
      hamlet_key: householdKey(hamlet),
      hamlet_name: hamlet,
      updated: String(row.updated ?? "").trim(),
      collector_key: key || null,
      survey_id: key ? id : null,
      household_name: key ? householdName(row.householdName) : null,
      household_address: key ? householdName(row.address) : null,
    });

    if (collector) {
      const count = collectorCounts.get(key) || { name: collector, quantity: 0 };
      count.quantity++;
      collectorCounts.set(key, count);
    }
  }

  if (!records.size) {
    throw Error("Không có hộ hợp lệ. Kiểm tra cột ID và Ấp.");
  }

  await ensureDatabase();
  await transaction(async (client) => {
    await client.query("DELETE FROM household_records");
    await insertRows(client, "household_records", [
      "id_hash", "hamlet_key", "hamlet_name", "updated", "collector_key",
      "survey_id", "household_name", "household_address",
    ], [...records.values()]);
    await client.query("DELETE FROM household_collector_counts");
    await insertRows(client, "household_collector_counts", ["name", "quantity"], [...collectorCounts.values()]);
    if (collectorCounts.size) {
      await seedCollectorAccounts(client, [...collectorCounts.values()].map(({ name }) => name));
    }
    await setMeta(client, "householdSource", source);
    await setMeta(client, "householdCollectorDetails", source === "api" ? "1" : "0");
    await setMeta(client, "householdImportedAt", new Date().toISOString());
  });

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
const householdPageSize = 100;
const householdSafePageSize = 10;
const householdConcurrency = 4;
let householdSyncTask = null;
let nextPublicHouseholdSyncAt = 0;
const householdActivePhases = ["connecting", "fetching", "saving"];

// Trạng thái nằm trong cơ sở dữ liệu vì trên Vercel mỗi lượt gọi có thể vào một máy chủ khác nhau.
async function setHouseholdSyncStatus(status) {
  try {
    await database().query("UPDATE household_sync SET status = $1::jsonb, updated_at = now() WHERE id = 1", [JSON.stringify(status)]);
  } catch (error) {
    console.error("Không ghi được trạng thái đồng bộ:", error.message);
  }
}

// Chỉ một lượt đồng bộ được chạy; lượt im lặng quá 3 phút coi như đã bị ngắt.
async function claimHouseholdSync() {
  await ensureDatabase();
  const claimed = await queryRows(database(), `
    INSERT INTO household_sync (id, status, updated_at) VALUES (1, $1::jsonb, now())
    ON CONFLICT (id) DO UPDATE SET status = excluded.status, updated_at = now()
    WHERE NOT (household_sync.status->>'phase' = ANY($2::text[])) OR household_sync.updated_at < now() - interval '3 minutes'
    RETURNING id
  `, [JSON.stringify({ phase: "connecting" }), householdActivePhases]);
  if (!claimed.length) {
    throw Object.assign(Error("Đang có một lượt đồng bộ khác. Vui lòng chờ hoàn tất."), { status: 409 });
  }
}

async function readHouseholdSyncStatus() {
  await ensureDatabase();
  const [row] = await queryRows(database(),
    "SELECT status, updated_at < now() - interval '3 minutes' AS stale FROM household_sync WHERE id = 1");
  if (!row) return { phase: "idle" };
  if (row.stale && householdActivePhases.includes(row.status.phase)) {
    return { phase: "error", message: "Lượt đồng bộ trước bị ngắt giữa chừng. Hãy đồng bộ lại." };
  }
  return row.status;
}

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
      throw Object.assign(
        Error("Cổng khảo sát từ chối phiên. Kiểm tra cookie phiên và mã xác minh trên máy chủ."),
        { sessionRejected: true },
      );
    }
    throw Error("Không đọc được trang " + page + " từ API khảo sát hộ gia đình.");
  }
}

// Phiên cổng được mã hóa bằng khóa suy ra từ tài khoản cổng; đổi mật khẩu thì phiên cũ tự vô hiệu.
function householdSessionKey() {
  const username = process.env.HOUSEHOLD_PORTAL_USERNAME;
  const password = process.env.HOUSEHOLD_PORTAL_PASSWORD;
  if (!username || !password) return null;
  return deriveCollectorPassword(password, "household-portal-session:" + username, 32);
}

async function saveHouseholdSession(headers) {
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", await householdSessionKey(), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(headers), "utf8"), cipher.final()]);
    await database().query(
      "INSERT INTO household_portal_session (id, sealed, saved_at) VALUES (1, $1, now()) " +
      "ON CONFLICT (id) DO UPDATE SET sealed = excluded.sealed, saved_at = excluded.saved_at",
      [Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")],
    );
  } catch (error) {
    console.error("Không lưu được phiên cổng khảo sát:", error.message);
  }
}

async function loadHouseholdSession() {
  try {
    const key = await householdSessionKey();
    if (!key) return null;
    const [row] = await queryRows(database(), "SELECT sealed FROM household_portal_session WHERE id = 1");
    if (!row) return null;
    const sealed = Buffer.from(row.sealed, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(sealed.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8"));
  } catch {
    return null;
  }
}

async function householdSessionHeaders() {
  const username = process.env.HOUSEHOLD_PORTAL_USERNAME;
  const password = process.env.HOUSEHOLD_PORTAL_PASSWORD;
  if (username || password) {
    if (!username || !password) throw Error("Cần cấu hình đầy đủ tài khoản và mật khẩu cổng khảo sát.");
    const headers = await openHouseholdSession(username, password);
    await saveHouseholdSession(headers);
    return headers;
  }

  const session = process.env.HOUSEHOLD_API_COOKIE?.trim();
  const token = process.env.HOUSEHOLD_API_VERIFICATION_TOKEN?.trim();
  if (!session || !token) throw Error("Chưa cấu hình tài khoản cổng khảo sát trên máy chủ.");
  return { Cookie: session, RequestVerificationToken: token, TabId: "766", ModuleId: "4941" };
}

// Đăng nhập bằng các lượt gọi HTTP giống trang đăng nhập của cổng, không cần trình duyệt.
async function loginToHouseholdPortalByHttp(username, password) {
  const cookies = new Map();
  let stage = "mở trang đăng nhập";
  const request = async (url, options = {}) => {
    for (let hop = 0; hop < 6; hop++) {
      const response = await fetch(url, {
        ...options,
        redirect: "manual",
        signal: AbortSignal.timeout(25_000),
        headers: { ...options.headers, Cookie: [...cookies].map(([name, value]) => name + "=" + value).join("; ") },
      });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(";", 1)[0];
        const at = pair.indexOf("=");
        if (at < 1) continue;
        const value = pair.slice(at + 1).trim();
        if (value) cookies.set(pair.slice(0, at).trim(), value);
        else cookies.delete(pair.slice(0, at).trim());
      }
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) {
        if (!response.ok) {
          await response.body?.cancel();
          throw Error("cổng trả mã " + response.status);
        }
        return { url, text: await response.text() };
      }
      await response.body?.cancel();
      const next = new URL(location, url);
      if (next.origin !== householdPortal || options.method === "POST") throw Error("cổng chuyển hướng bất thường");
      url = next.href;
    }
    throw Error("cổng chuyển hướng quá nhiều lần");
  };
  const verificationToken = (html) => {
    const input = /<input[^>]*name="__RequestVerificationToken"[^>]*>/i.exec(html)?.[0];
    const token = /value="([^"]+)"/i.exec(input || "")?.[1];
    if (!token) throw Error("không thấy mã xác minh");
    return token;
  };

  try {
    const loginPage = await request(householdPortal + "/dang-nhap");
    const id = (name) => new RegExp("window\\.global\\." + name + "\\s*=\\s*(\\d+)").exec(loginPage.text)?.[1];
    const token = verificationToken(loginPage.text);

    stage = "gửi đăng nhập";
    const answer = await request(householdPortal + "/DesktopModules/ICT/Common/API/User/DangNhap", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json;charset=utf-8",
        Origin: householdPortal,
        Referer: householdPortal + "/dang-nhap",
        RequestVerificationToken: token,
        TabId: id("tabId") || "272",
        ModuleId: id("moduleId") || "1673",
      },
      body: JSON.stringify({ Username: username, Password: password, Remember: false }),
    });
    const result = answer.text ? JSON.parse(answer.text) : "";
    if (typeof result === "string" && result) {
      throw Object.assign(Error("cổng không chấp nhận tài khoản hoặc mật khẩu"), { rejected: true });
    }

    stage = "mở trang phiếu khảo sát";
    const surveyPage = await request(householdSurveyPage);
    if (new URL(surveyPage.url).pathname !== new URL(householdSurveyPage).pathname) {
      throw Error("cổng chưa ghi nhận đăng nhập");
    }
    return {
      Cookie: [...cookies].map(([name, value]) => name + "=" + value).join("; "),
      RequestVerificationToken: verificationToken(surveyPage.text),
      TabId: "766",
      ModuleId: "4941",
    };
  } catch (error) {
    const reason = error.name === "TimeoutError" ? "quá thời gian chờ"
      : error instanceof TypeError ? "không kết nối được"
      : error instanceof SyntaxError ? "phản hồi không đúng định dạng"
      : error.message;
    throw Object.assign(Error("Lỗi ở bước " + stage + " (" + reason + ")."), { rejected: error.rejected });
  }
}

async function openHouseholdSession(username, password) {
  try {
    return await loginToHouseholdPortalByHttp(username, password);
  } catch (error) {
    console.error("Đăng nhập trực tiếp cổng khảo sát thất bại:", error.message);
    // Sai tài khoản thì thử lại bằng trình duyệt cũng vô ích và có thể làm khóa tài khoản.
    if (error.rejected) throw Error("Không lấy được phiên khảo sát. " + error.message);
    try {
      return await loginToHouseholdPortal(username, password);
    } catch (browserError) {
      throw Error("Đăng nhập trực tiếp: " + error.message + " Dùng trình duyệt: " + browserError.message);
    }
  }
}

const householdLoginStages = {
  "prepare-browser": "chuẩn bị trình duyệt trên máy chủ",
  "launch-browser": "khởi động trình duyệt trên máy chủ",
  "open-login-page": "mở trang đăng nhập của cổng",
  "fill-login-form": "điền biểu mẫu đăng nhập",
  "submit-login-form": "gửi đăng nhập (kiểm tra tài khoản, mật khẩu cổng)",
  "wait-for-survey-response": "chờ cổng trả danh sách phiếu sau khi đăng nhập",
  "read-session-headers": "đọc phiên khảo sát",
};

async function loginToHouseholdPortal(username, password) {
  let chromium;
  try {
    const localRuntime = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "CSDL-Binh-Thanh", "runtime")
      : null;
    if (localRuntime && process.env.VERCEL !== "1") {
      const modulePath = require.resolve("playwright", { paths: [localRuntime, __dirname] });
      ({ chromium } = require(modulePath));
    } else {
      ({ chromium } = require("playwright"));
    }
  } catch {
    throw Error("Thiếu Playwright. Chạy npm install và npx playwright install chromium.");
  }

  const loginUrl = new URL(process.env.HOUSEHOLD_PORTAL_LOGIN_URL || householdSurveyPage, householdPortal);
  if (loginUrl.origin !== householdPortal || loginUrl.username || loginUrl.password) {
    throw Error("Địa chỉ đăng nhập phải thuộc cổng khảo sát Tây Ninh.");
  }

  let browser;
  let stage = "prepare-browser";
  let surveyStatus;
  try {
    const launchOptions = { timeout: 20_000 };
    if (process.env.VERCEL === "1") {
      const { default: serverlessChromium } = await import("@sparticuz/chromium");
      launchOptions.executablePath = await serverlessChromium.executablePath();
      launchOptions.args = serverlessChromium.args;
    }
    stage = "launch-browser";
    browser = await chromium.launch(launchOptions);
    stage = "open-login-page";
    const page = await browser.newPage({ locale: "vi-VN" });
    page.setDefaultTimeout(30_000);
    await page.goto(loginUrl.href, { waitUntil: "domcontentloaded" });
    stage = "fill-login-form";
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
    stage = "submit-login-form";
    await page.locator(
      process.env.HOUSEHOLD_PORTAL_SUBMIT_SELECTOR || '[ng-click="login.dangNhapNguoiDung()"]:visible',
    ).click();
    await passwordInput.waitFor({ state: "hidden" });

    stage = "wait-for-survey-response";
    const [response] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        if (url.origin + url.pathname !== householdEndpoint ||
            response.request().method() !== "GET") return false;
        surveyStatus = response.status();
        return response.ok();
      }, { timeout: 45_000 }),
      page.goto(householdSurveyPage, { waitUntil: "domcontentloaded", timeout: 45_000 }),
    ]);
    stage = "read-session-headers";
    const headers = await response.request().allHeaders();
    if (!headers.cookie || !headers.requestverificationtoken) throw Error("Missing session headers");
    return {
      Cookie: headers.cookie,
      RequestVerificationToken: headers.requestverificationtoken,
      TabId: headers.tabid || "766",
      ModuleId: headers.moduleid || "4941",
    };
  } catch (error) {
    console.error("Household portal login failed", {
      stage,
      errorType: error?.name === "TimeoutError" ? "timeout" : "error",
      surveyStatus,
    });
    throw Error("Không lấy được phiên khảo sát. Lỗi ở bước: " + householdLoginStages[stage] +
      (error?.name === "TimeoutError" ? " (quá thời gian chờ)" : "") +
      (surveyStatus ? " (cổng trả mã " + surveyStatus + ")" : "") + ".");
  } finally {
    await browser?.close().catch(() => {});
  }
}

// freshLogin: lịch tự động đăng nhập mới để phiên còn hạn dài nhất cho giờ làm việc.
function syncHouseholds({ freshLogin = false } = {}) {
  householdSyncTask ??= claimHouseholdSync()
    .then(async () => {
      try {
        const result = await fetchAndReplaceHouseholds(freshLogin);
        await setHouseholdSyncStatus({ phase: "done", count: result.imported, completedAt: new Date().toISOString() });
        return result;
      } catch (error) {
        await setHouseholdSyncStatus({ phase: "error", message: error.message });
        throw error;
      }
    })
    .finally(() => {
      householdSyncTask = null;
    });
  return householdSyncTask;
}

// Xin trang lớn trước; nếu cổng từ chối thì quay về cỡ trang cũ.
async function fetchFirstHouseholdPage(headers, signal) {
  try {
    const result = await fetchHouseholdPage(1, householdPageSize, headers, signal);
    if (Array.isArray(result?.Datas) && result.Datas.length) return { result, requested: householdPageSize };
  } catch (error) {
    if (error.sessionRejected || signal.aborted) throw error;
  }
  return {
    result: await fetchHouseholdPage(1, householdSafePageSize, headers, signal),
    requested: householdSafePageSize,
  };
}

async function openHouseholdSurvey(freshLogin) {
  const open = async (session) => {
    const headers = {
      Accept: "application/json",
      ...session,
      Referer: householdSurveyPage,
    };
    const signal = AbortSignal.timeout(120_000);
    return { headers, signal, ...await fetchFirstHouseholdPage(headers, signal) };
  };
  // Lấy thẳng từ API bằng phiên đã lưu; chỉ đăng nhập khi phiên không còn dùng được.
  const saved = await loadHouseholdSession();
  if (saved && freshLogin) {
    let session;
    try {
      session = await householdSessionHeaders();
    } catch (error) {
      console.error("Không lấy được phiên mới, dùng phiên đã lưu:", error.message);
      session = saved;
    }
    return open(session);
  }
  if (saved) {
    try {
      const survey = await open(saved);
      if (survey.result?.TotalRows > 0 && survey.result.Datas?.length) return survey;
    } catch (error) {
      console.log("Phiên cổng đã lưu không dùng được, đăng nhập lại:", error.message);
    }
  }
  return open(await householdSessionHeaders());
}

async function fetchAndReplaceHouseholds(freshLogin) {
  try {
    return await fetchAndReplaceHouseholdsOnce(freshLogin);
  } catch (error) {
    if (!error.inconsistent) throw error;
    // Có phiếu mới phát sinh trong lúc tải làm lệch trang: tải lại từ đầu một lần.
    console.log("Danh sách phiếu thay đổi khi đang tải, thử lại:", error.message);
    await setHouseholdSyncStatus({ phase: "connecting" });
    return fetchAndReplaceHouseholdsOnce();
  }
}

async function fetchAndReplaceHouseholdsOnce(freshLogin = false) {
  const startedAt = Date.now();
  const { headers, signal, result: first, requested } = await openHouseholdSurvey(freshLogin);
  const fetchStartedAt = Date.now();
  const total = first?.TotalRows;
  if (!Number.isSafeInteger(total) || total < 1 || !Array.isArray(first.Datas) || !first.Datas.length) {
    throw Error("API trả về số phiếu không nhất quán tại trang 1.");
  }
  // Cổng có thể tự giới hạn cỡ trang; khi đó dùng đúng số phiếu cổng trả về.
  const pageSize = first.Datas.length < Math.min(requested, total) ? first.Datas.length : requested;
  const pageCount = Math.ceil(total / pageSize);
  const records = [];
  const ids = new Set();
  const cutoff = Number(householdCutoffId);
  let previousId = Infinity;
  let newestFirst = true;

  // Trả về true khi gặp phiếu mốc. Các trang luôn được xử lý đúng thứ tự.
  const addPage = (page, result) => {
    if (result?.TotalRows !== total || !Array.isArray(result.Datas) ||
        result.Datas.length !== Math.min(pageSize, total - records.length)) {
      throw Object.assign(Error("API trả về số phiếu không nhất quán tại trang " + page + "."), { inconsistent: true });
    }
    for (const row of result.Datas) {
      const id = String(row?.PhieuKhaoSatId ?? "").trim();
      const hamlet = typeof row?.TenAp === "string" ? householdName(row.TenAp) : "";
      if (ids.has(id)) {
        throw Object.assign(Error("API trả về phiếu trùng mã tại trang " + page + "."), { inconsistent: true });
      }
      if (!/^[1-9]\d*$/.test(id) || !hamlet ||
          String(row.Xa) !== householdFilters.Xa || String(row.Tinh) !== householdFilters.Tinh) {
        throw Error("API trả về phiếu thiếu thông tin hoặc sai địa bàn tại trang " + page + ".");
      }
      // Phiếu mốc có thể đã bị xóa: khi danh sách xếp mới trước, gặp mã nhỏ hơn mốc là đã lấy đủ.
      const number = Number(id);
      newestFirst &&= number < previousId;
      previousId = number;
      if (newestFirst && number < cutoff && records.length) return true;
      ids.add(id);
      records.push({
        id,
        hamlet,
        updated: householdApiDate(row.NgayCapNhat),
        collector: typeof row.HoTenNguoiKhaoSat === "string" ? row.HoTenNguoiKhaoSat : "",
        householdName: typeof row.HGD_TenHo === "string" ? row.HGD_TenHo : "",
        address: typeof row.HGD_DiaChi === "string" ? row.HGD_DiaChi : "",
      });
      if (id === householdCutoffId) return true;
    }
    return false;
  };

  let found = addPage(1, first);
  let reportedAt = Date.now();
  await setHouseholdSyncStatus({ phase: "fetching", count: records.length, total: null });
  for (let page = 2; !found && page <= pageCount; page += householdConcurrency) {
    const pages = Array.from({ length: Math.min(householdConcurrency, pageCount - page + 1) }, (_, i) => page + i);
    const results = await Promise.all(pages.map((n) => fetchHouseholdPage(n, pageSize, headers, signal)));
    for (let i = 0; i < pages.length && !found; i++) found = addPage(pages[i], results[i]);
    if (Date.now() - reportedAt > 1000) {
      reportedAt = Date.now();
      await setHouseholdSyncStatus({ phase: "fetching", count: records.length, total: null });
    }
  }
  if (!found) {
    throw Error("Không tìm thấy phiếu mốc " + householdCutoffId + ". Dữ liệu đang lưu được giữ nguyên.");
  }

  const savingAt = Date.now();
  await setHouseholdSyncStatus({ phase: "saving", count: records.length, total: records.length });
  const saved = await replaceHouseholds(records, "api");
  console.log("Đồng bộ hộ gia đình:", {
    phieu: records.length,
    coTrang: pageSize,
    ketNoiMs: fetchStartedAt - startedAt,
    taiMs: savingAt - fetchStartedAt,
    luuMs: Date.now() - savingAt,
  });
  return saved;
}

function startHouseholdAutoSync() {
  // Trên Vercel lịch chạy do vercel.json (crons) đảm nhiệm.
  if (process.env.VERCEL === "1") return;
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

async function householdSummary() {
  await ensureDatabase();
  const { collected, targets, importedAt } = await transaction(async (client) => ({
    collected: await queryRows(client,
      'SELECT hamlet_key, MAX(hamlet_name) AS name, COUNT(*)::int AS collected, MAX(updated) AS "lastUpdated" ' +
      "FROM household_records GROUP BY hamlet_key",
    ),
    targets: await queryRows(client, "SELECT * FROM household_targets"),
    importedAt: (await meta(client)).householdImportedAt || null,
  }), true);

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
    importedAt,
  };
}

async function serve(req, res) {
  let u = new URL(req.url, "http://localhost"),
    p = u.pathname;
  if (p === "/api/data" && req.method === "GET") return json(res, 200, await data());
  if (p === "/api/session" && req.method === "GET")
    return json(res, 200, {
      admin: await authorized(req),
      statsApiConfigured: Boolean(process.env.STATS_API_URL?.trim()),
    });
  if (p === "/api/login" && req.method === "POST")
    return readBody(req, 5000).then(async (b) => {
      let input = JSON.parse(b.toString());
      let a = Buffer.from(String(input.password || "")),
        bpass = Buffer.from(ADMIN_PASS);
      if (a.length !== bpass.length || !crypto.timingSafeEqual(a, bpass))
        return json(res, 401, { error: "Mật khẩu không đúng" });
      let token = crypto.randomBytes(32).toString("hex");
      await ensureDatabase();
      await database().query("DELETE FROM admin_sessions WHERE expires_at <= now()");
      await database().query("INSERT INTO admin_sessions (token_hash, expires_at) VALUES ($1, now() + interval '8 hours')", [sessionHash(token)]);
      res.setHeader(
        "Set-Cookie",
        `csdl_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`,
      );
      json(res, 200, { ok: true });
    });
  if (p === "/api/logout" && req.method === "POST") {
    const token = getToken(req);
    if (token) {
      await ensureDatabase();
      await database().query("DELETE FROM admin_sessions WHERE token_hash = $1", [sessionHash(token)]);
    }
    res.setHeader(
      "Set-Cookie",
      "csdl_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
    );
    return json(res, 200, { ok: true });
  }
  if ((p === "/api/admin/collector-accounts" && req.method === "GET") ||
      (p === "/api/admin/collector-accounts/reset-password" && req.method === "POST")) {
    if (!(await guard(req, res))) return;
    if (ADMIN_PASS === DEFAULT_COLLECTOR_PASSWORD) {
      return json(res, 403, { error: "Hãy đặt ADMIN_PASSWORD riêng và khởi động lại ứng dụng để quản lý tài khoản." });
    }
    if (req.method === "POST") {
      const input = JSON.parse((await readBody(req, 5000)).toString());
      const code = normalizeCollectorCode(input?.code);
      const password = input?.password;
      if (!collectorCodePattern.test(code) || typeof password !== "string" ||
          (password && (password.trim().length < 12 || password.length > 128))) {
        return json(res, 400, { error: "Mật khẩu mới phải có từ 12 đến 128 ký tự. Để trống để dùng mật khẩu mặc định." });
      }
      let hash = null;
      if (password && password !== DEFAULT_COLLECTOR_PASSWORD) {
        const salt = crypto.randomBytes(16).toString("hex");
        hash = salt + ":" + (await deriveCollectorPassword(password, salt, 64)).toString("hex");
      }
      const updated = await transaction(async (client) => {
        const [account] = await queryRows(client, `
          UPDATE collector_accounts SET password_hash = $2 WHERE login_code = $1 RETURNING collector_key
        `, [code, hash]);
        if (!account) return false;
        await client.query("DELETE FROM collector_sessions WHERE collector_key = $1", [account.collector_key]);
        return true;
      });
      if (!updated) return json(res, 404, { error: "Không tìm thấy tài khoản khảo sát." });
      return json(res, 200, { usesDefaultPassword: hash === null });
    }
    const accounts = await transaction(async (client) => {
      const counts = await queryRows(client, "SELECT name FROM household_collector_counts");
      await seedCollectorAccounts(client, counts.map(({ name }) => name));
      return queryRows(client, `
        SELECT name, login_code AS code, password_hash IS NULL AS "usesDefaultPassword"
        FROM collector_accounts ORDER BY name
      `);
    });
    return json(res, 200, { accounts });
  }
  if (p === "/api/collector/login" && req.method === "POST") {
    const input = JSON.parse((await readBody(req, 5000)).toString());
    const code = normalizeCollectorCode(input?.code);
    const password = input?.password;
    const invalid = { error: "Mã tài khoản hoặc mật khẩu không đúng." };
    if (!collectorCodePattern.test(code) || typeof password !== "string" ||
        !password || password.length > 128) return json(res, 401, invalid);

    await ensureDatabase();
    const token = crypto.randomBytes(32).toString("hex");
    const previous = getToken(req, collectorCookie);
    const result = await transaction(async (client) => {
      const [account] = await queryRows(client, "SELECT collector_key, password_hash FROM collector_accounts WHERE login_code = $1", [code]);
      if (!account || !(await matchesCollectorPassword(password, account.password_hash))) return false;
      await client.query("DELETE FROM collector_sessions WHERE expires_at <= now() OR token_hash = $1", [previous ? sessionHash(previous) : null]);
      await client.query("INSERT INTO collector_sessions (token_hash, collector_key, expires_at) VALUES ($1, $2, now() + interval '8 hours')", [sessionHash(token), account.collector_key]);
      return true;
    });
    if (!result) return json(res, 401, invalid);
    setCollectorCookie(req, res, token);
    return json(res, 200, { ok: true });
  }
  if (p === "/api/collector/logout" && req.method === "POST") {
    const token = getToken(req, collectorCookie);
    if (token) {
      await ensureDatabase();
      await database().query("DELETE FROM collector_sessions WHERE token_hash = $1", [sessionHash(token)]);
    }
    setCollectorCookie(req, res, "");
    return json(res, 200, { ok: true });
  }
  if (p === "/api/collector/households" && req.method === "GET") {
    const token = getToken(req, collectorCookie);
    if (!token) return json(res, 401, { error: "Cần đăng nhập tài khoản khảo sát." });
    await ensureDatabase();
    const result = await transaction(async (client) => {
      const [account] = await queryRows(client, `
        SELECT a.collector_key, a.name FROM collector_sessions s
        JOIN collector_accounts a USING (collector_key)
        WHERE s.token_hash = $1 AND s.expires_at > now()
      `, [sessionHash(token)]);
      if (!account) return null;
      const households = await queryRows(client, `
        SELECT survey_id AS id, household_name AS name, household_address AS address,
          hamlet_name AS hamlet, updated
        FROM household_records WHERE collector_key = $1
        ORDER BY updated DESC NULLS LAST, survey_id
      `, [account.collector_key]);
      return { name: account.name, households, available: (await meta(client)).householdCollectorDetails === "1" };
    }, true);
    if (!result) return json(res, 401, { error: "Phiên khảo sát đã hết hạn. Vui lòng đăng nhập lại." });
    return json(res, 200, result);
  }
  if (p === "/api/import/stats/sync" && req.method === "POST") {
    if (!(await guard(req, res))) return;
    return json(res, 200, await importStats(await fetchStats(), "API thống kê"));
  }
  if (p === "/api/import/stats" && req.method === "POST") {
    if (!(await guard(req, res))) return;
    return readBody(req).then(async (b) =>
      json(
        res,
        200,
        await importStats(
          parseStats(b),
          basename(
            decodeURIComponent(req.headers["x-filename"] || "import.xlsx"),
          ),
        ),
      ),
    );
  }
  if (p === "/api/import/owners" && req.method === "POST") {
    if (!(await guard(req, res))) return;
    return readBody(req).then(async (b) => {
      let filename = basename(
          decodeURIComponent(req.headers["x-filename"] || "phan_cong.csv"),
        ),
        rows = filename.toLowerCase().endsWith(".csv")
          ? parseCsv(b.toString("utf8"))
          : readXlsx(b);
      json(res, 200, await importOwners(rows, filename));
    });
  }

  if (p === "/api/households" && req.method === "GET") {
    return json(res, 200, await householdSummary());
  }

  if (p === "/api/import/households/sync/status" && req.method === "GET") {
    return json(res, 200, await readHouseholdSyncStatus());
  }
  if (p === "/api/cron/households" && req.method === "GET") {
    const secret = process.env.CRON_SECRET;
    if (secret ? req.headers.authorization !== "Bearer " + secret : !/^vercel-cron\//.test(req.headers["user-agent"] || "")) {
      return json(res, 401, { error: "Chỉ dành cho lịch tự động." });
    }
    return json(res, 200, await syncHouseholds({ freshLogin: true }));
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
    if (!(await guard(req, res))) return;

    return readBody(req).then(async (b) => {
      if (householdSyncTask) throw Error("Đang đồng bộ hộ gia đình từ API.");
      json(res, 200, await importHouseholds(b));
    });
  }

  if (p === "/api/households/collectors" && req.method === "GET") {
    await ensureDatabase();
    const summary = await transaction(async (client) => {
      const available = (await meta(client)).householdSource === "api";
      if (!available) return { available, collectors: [], unassigned: 0 };
      const collectors = await queryRows(client, "SELECT name, quantity FROM household_collector_counts");
      collectors.sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name, "vi"));
      const [{ total }] = await queryRows(client, "SELECT COUNT(*)::int AS total FROM household_records");
      const unassigned = total - collectors.reduce((sum, row) => sum + row.quantity, 0);
      return { available, collectors, unassigned };
    }, true);
    return json(res, 200, summary);
  }

  if (p === "/api/households/targets" && req.method === "POST") {
    if (!(await guard(req, res))) return;

    return readBody(req, 50000).then(async (b) => {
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

      await transaction(async (client) => {
        await client.query("DELETE FROM household_targets");
        await insertRows(client, "household_targets", ["hamlet_key", "hamlet_name", "target"],
          targets.map(({ key, name, total }) => ({ hamlet_key: key, hamlet_name: name, target: total })),
        );
      });

      json(res, 200, { saved: targets.length });
    });
  }

  if (p === "/api/history" && req.method === "GET") {
    if (!(await guard(req, res))) return;
    return json(
      res,
      200,
      await queryRows(database(), "SELECT * FROM imports ORDER BY id DESC LIMIT 20"),
    );
  }
  if (req.method !== "GET")
    return json(res, 404, { error: "Không tìm thấy chức năng" });
  if (p === "/") p = "/index.html";
  if (p === "/admin" || p === "/admin/") p = "/admin.html";
  const publicFiles = {
    "/index.html": "text/html; charset=utf-8",
    "/admin.html": "text/html; charset=utf-8",
    "/styles.css": "text/css; charset=utf-8",
    "/shared.js": "application/javascript; charset=utf-8",
    "/admin.js": "application/javascript; charset=utf-8",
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
