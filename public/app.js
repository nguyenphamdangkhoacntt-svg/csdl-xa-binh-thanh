"use strict";
const $ = (id) => document.getElementById(id);
let DATA = { meta: {}, items: [] },
  items = [],
  filtered = [],
  page = 0;
const perPage = 35;
const esc = (x) =>
  String(x ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const num = (x) => (typeof x === "number" ? x.toLocaleString("vi-VN") : "—");
// Các dòng có phân loại hợp lệ mới là chỉ tiêu; tiêu đề nhóm không tính.
const VALID_CATEGORIES = new Set([
  "Bắt buộc", "Khuyến khích", "Khai thác", "Xã khai thác"
]);
const normalizeCategory = (value) =>
  String(value || "").trim() === "Xã khai thác"
    ? "Khai thác"
    : String(value || "").trim();
const isIndicator = (i) => VALID_CATEGORIES.has(String(i.category || "").trim());
const leaf = (i) => !items.some((x) => x.code.startsWith(i.code + "."));

const cclass = (c) =>
  c === "Bắt buộc"
    ? "b"
    : c === "Khuyến khích"
      ? "k"
      : (c === "Xã khai thác" || c === "Khai thác")
        ? "x"
        : "t";
let toastTimer;
function notify(s) {
  $("toast").textContent = s;
  $("toast").style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").style.display = "none"), 4200);
}
async function api(url, opts) {
  let res = await fetch(url, {
    cache: "no-store",
    credentials: "same-origin",
    ...opts,
  });
  let d = await res.json();
  if (!res.ok) throw Error(d.error || "Lỗi " + res.status);
  return d;
}
async function load(silent = false) {
  let d = await api("/api/data");
  let changed =
    JSON.stringify(DATA.meta) !== JSON.stringify(d.meta) ||
    JSON.stringify(DATA.items) !== JSON.stringify(d.items);
  DATA = d;
  items = d.items;
  if (changed || !silent) render();
}
function render() {
  const indicators = items.filter(isIndicator),
    units = [...new Set(indicators.map((i) => i.unit).filter(Boolean))].sort(
      (a, b) => a.localeCompare(b, "vi"),
    );
  $("sourceInfo").textContent =
    "Ngày báo cáo: " + (DATA.meta.reportDate || "Chưa xác định");
  $("total").textContent = num(indicators.length);
  const requiredItems = indicators.filter(
    (i) => normalizeCategory(i.category) === "Bắt buộc",
  );

  const requiredWithData = requiredItems.filter(
    (i) => Number.isFinite(i.quantity) && i.quantity > 0,
  );

  $("required").textContent =
    requiredWithData.length + "/" + requiredItems.length;

  $("required").title =
    "Số chỉ tiêu bắt buộc có dữ liệu / tổng số theo Excel hệ thống";

  const validData = indicators.filter(
    (i) =>
      typeof i.quantity === "number" &&
      Number.isFinite(i.quantity) &&
      i.quantity > 0 &&
      /^\d{2}\/\d{2}\/\d{4}/.test(i.updated || ""),
  );

  const getYear = (i) => Number(i.updated.slice(6, 10));

  $("oldDataCount").textContent = num(
    validData.filter((i) => getYear(i) <= 2024).length,
  );

  $("newDataCount").textContent = num(
    validData.filter((i) => getYear(i) >= 2025).length,
  );

  let prev = $("unit").value;
  $("unit").innerHTML =
    '<option value="">Tất cả đơn vị</option>' +
    units.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join("");
  $("unit").value = units.includes(prev) ? prev : "";
  let counts = Object.entries(
    indicators.reduce((o, i) => ((o[i.unit] = (o[i.unit] || 0) + 1), o), {}),
  ).sort((a, b) => b[1] - a[1]);
  $("unitsSummary").innerHTML = counts
    .map(
      ([u, n]) =>
        `<div class="unitrow"><span>${esc(u)}</span><b>${num(n)}</b></div><div class="bar"><div class="fill" style="width:${(n / indicators.length) * 100}%"></div></div>`,
    )
    .join("");
  filter();
}

function filter() {
  const q = $("search").value.trim().toLowerCase();
  const cat = $("category").value;
  const unit = $("unit").value;
  const lev = $("level").value;
  const dataStatus = $("dataStatusFilter").value;

  filtered = items.filter(isIndicator).filter((i) => {
    const hasData =
      typeof i.quantity === "number" &&
      Number.isFinite(i.quantity) &&
      i.quantity > 0;

    // Lọc mã hoặc tên chỉ tiêu
    if (q && !(i.code + " " + i.name + " " + i.unit).toLowerCase().includes(q))
      return false;

    // Lọc phân loại
    if (cat && normalizeCategory(i.category) !== cat) return false;

    // Lọc đơn vị phụ trách
    if (unit && i.unit !== unit) return false;

    // Mặc định tất cả chỉ tiêu có phân loại; chỉ lọc cuối nhánh khi được chọn.
    if (
      lev !== "all" &&
      !(lev === "leaf" ? leaf(i) : typeof i.quantity === "number")
    )
      return false;

    // Lọc tình trạng phát sinh dữ liệu
    if (dataStatus === "missing" && hasData) {
      return false;
    }

    if (dataStatus === "available" && !hasData) {
      return false;
    }

    return true;
  });

  page = 0;
  renderTable();
}

function renderTable() {
  let start = page * perPage,
    seg = filtered.slice(start, start + perPage);
  const headings = new Map(
    items.filter((i) => !isIndicator(i)).map((i) => [i.code, i]),
  );
  const shownHeadings = new Set();
  $("resultCount").textContent = num(filtered.length) + " chỉ tiêu phù hợp";
  $("tbody").innerHTML =
    seg
      .map((i) => {
        const parts = i.code.split(".");
        const rows = [];
        for (let depth = 1; depth < parts.length; depth++) {
          const code = parts.slice(0, depth).join(".");
          const heading = headings.get(code);
          if (!heading || shownHeadings.has(code)) continue;
          shownHeadings.add(code);
          rows.push(`<tr><td class="code">${esc(code)}</td><td colspan="6"><strong>${esc(heading.name)}</strong></td></tr>`);
        }
        rows.push(`<tr><td class="code">${esc(i.code)}</td><td class="name">${esc(i.name)}</td><td><span class="pill ${cclass(i.category)}">${esc(normalizeCategory(i.category))}</span></td><td class="owner">${esc(i.unit || "Chưa xác định")}<em>${esc(i.unitStatus || "")}</em></td><td class="num">${num(i.quantity)}</td><td style="white-space:nowrap">${esc(i.updated || "—")}</td><td><button class="btn small" data-code="${esc(i.code)}">Xem</button></td></tr>`);
        return rows.join("");
      })
      .join("") || '<tr><td colspan="7">Không có dữ liệu phù hợp.</td></tr>';
  $("pageLabel").textContent =
    `Hiển thị ${filtered.length ? start + 1 : 0}–${Math.min(start + perPage, filtered.length)} / ${filtered.length}`;
  $("prev").disabled = page === 0;
  $("next").disabled = start + perPage >= filtered.length;
}
function detail(code) {
  let i = items.find((x) => x.code === code);
  if (!i) return;
  $("detailName").textContent = i.code + " · " + i.name;
  $("detailContent").innerHTML =
    `<p><b>Phân loại:</b> ${esc(i.category || "Chưa phân loại")}</p><p><b>Đơn vị phụ trách:</b> ${esc(i.unit || "Chưa xác định")}</p><p><b>Trạng thái phân công:</b> ${esc(i.unitStatus || "")}</p><p><b>Số lượng xã Bình Thành:</b> ${num(i.quantity)}</p><p><b>Ngày cập nhật:</b> ${esc(i.updated || "Không có")}</p>${i.note ? "<p><b>Ghi chú:</b> " + esc(i.note) + "</p>" : ""}`;
  $("detailModal").classList.add("show");
}
async function showAdmin() {
  let s = await api("/api/session");
  $("loginBox").classList.toggle("hidden", s.admin);
  $("adminBox").classList.toggle("hidden", !s.admin);
  $("statsSyncActions").classList.toggle("hidden", !s.statsApiConfigured);
  $("adminModal").classList.add("show");
}
async function login() {
  try {
    await api("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: $("password").value }),
    });
    $("password").value = "";
    await showAdmin();
    notify("Đã đăng nhập quản trị");
  } catch (e) {
    alert(e.message);
  }
}
async function upload(file, url) {
  if (!file) return;
  if (file.size > 6 * 1024 * 1024) throw Error("Giới hạn file 6 MB");
  let result = await api(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(file.name),
    },
    body: await file.arrayBuffer(),
  });
  await load();
  return result;
}
function download(name, content, type = "text/csv;charset=utf-8") {
  let b = new Blob([content], { type }),
    a = document.createElement("a"),
    u = URL.createObjectURL(b);
  a.href = u;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}

function report() {
  // Lấy phân loại trực tiếp từ Excel hệ thống đã import.
  const danhMuc = items.filter(isIndicator);

  const coDuLieu = (i) =>
    typeof i.quantity === "number" &&
    Number.isFinite(i.quantity) &&
    i.quantity > 0;

  const thongKe = (category) => {
    const rows = danhMuc.filter(
      (i) => normalizeCategory(i.category) === category,
    );

    return {
      tong: rows.length,
      co: rows.filter(coDuLieu).length,
      chua: rows.filter((i) => !coDuLieu(i)),
    };
  };

  const batBuoc = thongKe("Bắt buộc");
  const khuyenKhich = thongKe("Khuyến khích");
  const khaiThac = thongKe("Khai thác");

  const tiLe = (a, b) =>
    b > 0
      ? ((a / b) * 100).toFixed(1).replace(".", ",") + "%"
      : "Chưa xác định";

  const sapXep = (a, b) =>
    String(a.code).localeCompare(String(b.code), "vi", {
      numeric: true,
    });

  const danhSach = (rows) => {
    if (!rows.length) return "Không có.";

    return [...rows]
      .sort(sapXep)
      .map((i, index) => {
        const donVi = i.unit || "Chưa xác định đơn vị";
        return (
          `${index + 1}. ${i.code} - ${i.name}` +
          ` | ${donVi}` +
          ` | Số lượng: ${i.quantity ?? "Trống"}`
        );
      })
      .join("\n");
  };

  const reportDate = DATA.meta.reportDate || "Chưa xác định";

  const source = DATA.meta.source || "Excel thống kê hệ thống";

  const co = danhMuc.filter(coDuLieu).length;
  const chua = danhMuc.length - co;

  return `BÁO CÁO NHANH
TÌNH HÌNH CẬP NHẬT CƠ SỞ DỮ LIỆU CẤP XÃ

Đơn vị: UBND xã Bình Thành
Ngày báo cáo: ${reportDate}
Nguồn dữ liệu: ${source}

I. KẾT QUẢ TỔNG HỢP

1. Tổng số mã có phân loại: ${danhMuc.length}
2. Số mã đã có dữ liệu: ${co}
3. Số mã chưa có dữ liệu: ${chua}

II. KẾT QUẢ THEO PHÂN LOẠI

1. CHỈ TIÊU BẮT BUỘC
- Tổng số: ${batBuoc.tong}
- Đã có dữ liệu: ${batBuoc.co}
- Chưa có dữ liệu: ${batBuoc.chua.length}
- Tỷ lệ: ${tiLe(batBuoc.co, batBuoc.tong)}

2. CHỈ TIÊU KHUYẾN KHÍCH
- Tổng số: ${khuyenKhich.tong}
- Đã có dữ liệu: ${khuyenKhich.co}
- Chưa có dữ liệu: ${khuyenKhich.chua.length}
- Tỷ lệ: ${tiLe(khuyenKhich.co, khuyenKhich.tong)}

3. DỮ LIỆU KHAI THÁC
- Tổng số: ${khaiThac.tong}
- Đã có dữ liệu: ${khaiThac.co}
- Chưa có dữ liệu: ${khaiThac.chua.length}`;
}

["search", "category", "unit", "level", "dataStatusFilter"].forEach((id) =>
  $(id).addEventListener(id === "search" ? "input" : "change", filter),
);

$("tbody").addEventListener("click", (e) => {
  let b = e.target.closest("button[data-code]");
  if (b) detail(b.dataset.code);
});
$("prev").onclick = () => {
  page--;
  renderTable();
};
$("next").onclick = () => {
  page++;
  renderTable();
};
$("adminBtn").onclick = () => showAdmin().catch((e) => alert(e.message));
$("closeModal").onclick = $("closeAdmin").onclick = () =>
  $("adminModal").classList.remove("show");
$("closeDetail").onclick = () => $("detailModal").classList.remove("show");
$("loginBtn").onclick = login;
$("password").addEventListener("keydown", (e) => {
  if (e.key === "Enter") login();
});
$("logoutBtn").onclick = async () => {
  await api("/api/logout", { method: "POST" });
  await showAdmin();
};
$("syncStatsBtn").onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  $("importMessage").textContent = "Đang lấy dữ liệu thống kê từ API…";
  try {
    const result = await api("/api/import/stats/sync", { method: "POST" });
    const message = `Đã cập nhật ${result.matched} mã, thêm ${result.added} mã mới. Ngày báo cáo: ${result.reportDate}.`;
    $("importMessage").textContent = message;
    notify(message);
    await load().catch(() => notify("Đã đồng bộ. Hãy tải lại trang để xem số liệu mới."));
  } catch (error) {
    $("importMessage").textContent = "Đồng bộ API thất bại: " + error.message;
  } finally {
    button.disabled = false;
  }
};
$("excelFile").onchange = async (e) => {
  try {
    let d = await upload(e.target.files[0], "/api/import/stats");
    if (!d) return;
    let msg =
      `Đã cập nhật ${d.matched} mã, thêm ${d.added ?? 0} mã mới cần đối chiếu. Ngày báo cáo: ${d.reportDate}.` +
      (d.unknown.length
        ? ` Mã mới chờ đối chiếu: ${d.unknown.join(", ")}`
        : "");
    $("importMessage").textContent = msg;
    notify(msg);
  } catch (ex) {
    alert("Import Excel thất bại: " + ex.message);
  }
  e.target.value = "";
};
$("ownerFile").onchange = async (e) => {
  try {
    let d = await upload(e.target.files[0], "/api/import/owners");
    if (!d) return;
    let msg = `Đã áp dụng ${d.mappings} dòng phân công lên ${d.affected} mã dữ liệu.`;
    $("importMessage").textContent = msg;
    notify(msg);
  } catch (ex) {
    alert("Import phân công thất bại: " + ex.message);
  }
  e.target.value = "";
};
$("mappingTemplate").onclick = () =>
  download(
    "mau_phan_cong_csdl.csv",
    "\ufeffMã chỉ tiêu,Đơn vị chủ trì,Ghi chú\n1,Văn phòng HĐND và UBND,Ví dụ - thay bằng phân công chính thức\n12.4,Phòng Văn hóa - Xã hội,Ví dụ mã nhóm",
  );
$("historyBtn").onclick = async () => {
  try {
    let h = await api("/api/history");
    alert(
      "Lịch sử import gần nhất:\n" +
        (h.map((x) => `${x.at} | ${x.filename} | ${x.matched} mã`).join("\n") ||
          "Chưa có lượt import"),
    );
  } catch (e) {
    alert(e.message);
  }
};

$("copyBtn").onclick = async () => {
  try {
    if (typeof report !== "function") {
      throw new Error("Không tìm thấy hàm tạo báo cáo report().");
    }

    const noiDung = report();

    if (!noiDung || !noiDung.trim()) {
      throw new Error("Nội dung báo cáo đang trống.");
    }

    // Ưu tiên chức năng sao chép của trình duyệt
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(noiDung);
    } else {
      // Dự phòng khi không sử dụng được Clipboard API
      const textarea = document.createElement("textarea");
      textarea.value = noiDung;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();

      const copied = document.execCommand("copy");
      textarea.remove();

      if (!copied) {
        window.prompt("Sao chép nội dung báo cáo:", noiDung);
        return;
      }
    }

    notify("Đã sao chép báo cáo nhanh thành công.");
  } catch (error) {
    console.error("Lỗi báo cáo nhanh:", error);
    alert("Không thể tạo báo cáo nhanh: " + error.message);
  }
};

$("exportCsvBtn").onclick = async () => {
  const btn = $("exportCsvBtn");
  const oldLabel = btn.textContent;

  try {
    if (typeof ExcelJS === "undefined") {
      throw new Error(
        "Chưa tải được thư viện ExcelJS. Kiểm tra kết nối Internet.",
      );
    }

    if (!filtered.length) {
      notify("Không có dữ liệu để xuất Excel.");
      return;
    }

    btn.disabled = true;
    btn.textContent = "Đang tạo Excel...";

    const wb = new ExcelJS.Workbook();
    wb.creator = "UBND xã Bình Thành";
    wb.created = new Date();

    const ws = wb.addWorksheet("Danh muc CSDL", {
      views: [{ state: "frozen", ySplit: 6 }],
      pageSetup: {
        paperSize: 9,
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        margins: {
          left: 0.25,
          right: 0.25,
          top: 0.4,
          bottom: 0.4,
          header: 0.2,
          footer: 0.2,
        },
      },
    });

    const blue = "17365D";
    const paleBlue = "EAF2F8";
    const white = "FFFFFF";
    const gray = "E5E7EB";

    // Độ rộng từng cột
    ws.columns = [
      { width: 9 }, // STT
      { width: 17 }, // Mã
      { width: 52 }, // Tên dữ liệu
      { width: 20 }, // Phân loại
      { width: 38 }, // Đơn vị
      { width: 43 }, // Trạng thái phân công
      { width: 16 }, // Số lượng
      { width: 21 }, // Ngày cập nhật
      { width: 20 }, // Tình trạng dữ liệu
    ];

    // Tiêu đề chính
    ws.mergeCells("A1:I1");
    const title = ws.getCell("A1");
    title.value = "ỦY BAN NHÂN DÂN XÃ BÌNH THÀNH";
    title.font = {
      name: "Times New Roman",
      size: 14,
      bold: true,
      color: { argb: white },
    };
    title.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: blue },
    };
    title.alignment = {
      horizontal: "center",
      vertical: "middle",
    };
    ws.getRow(1).height = 32;

    ws.mergeCells("A2:I2");
    const reportTitle = ws.getCell("A2");
    reportTitle.value = "DANH MỤC THEO DÕI CẬP NHẬT CƠ SỞ DỮ LIỆU CẤP XÃ";
    reportTitle.font = {
      name: "Times New Roman",
      size: 14,
      bold: true,
      color: { argb: blue },
    };
    reportTitle.alignment = {
      horizontal: "center",
      vertical: "middle",
    };
    ws.getRow(2).height = 31;

    ws.mergeCells("A3:I3");
    ws.getCell("A3").value =
      "Ngày báo cáo: " + (DATA.meta.reportDate || "Chưa xác định");
    ws.getCell("A3").alignment = {
      horizontal: "center",
    };
    ws.getCell("A3").font = {
      name: "Times New Roman",
      size: 12,
      italic: true,
    };

    ws.mergeCells("A4:I4");
    ws.getCell("A4").value =
      "Tổng số dòng xuất: " +
      filtered.length.toLocaleString("vi-VN") +
      " | Số lượng bằng 0 hoặc để trống: chưa có dữ liệu";
    ws.getCell("A4").font = {
      name: "Times New Roman",
      size: 11,
    };
    ws.getCell("A4").alignment = {
      horizontal: "center",
    };

    ws.getRow(5).height = 12;

    // Tiêu đề bảng
    const headers = [
      "STT",
      "Mã chỉ tiêu",
      "Tên dữ liệu",
      "Phân loại",
      "Đơn vị phụ trách",
      "Trạng thái phân công",
      "Số lượng xã",
      "Ngày cập nhật",
      "Tình trạng dữ liệu",
    ];

    const headerRow = ws.getRow(6);
    headerRow.values = headers;
    headerRow.height = 38;

    headerRow.eachCell((cell) => {
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: blue },
      };
      cell.font = {
        name: "Times New Roman",
        bold: true,
        size: 11,
        color: { argb: white },
      };
      cell.alignment = {
        horizontal: "center",
        vertical: "middle",
        wrapText: true,
      };
      cell.border = {
        top: { style: "thin" },
        left: { style: "thin" },
        bottom: { style: "thin" },
        right: { style: "thin" },
      };
    });

    // Dữ liệu theo bộ lọc đang hiển thị
    filtered.forEach((i, index) => {
      const hasData =
        typeof i.quantity === "number" &&
        Number.isFinite(i.quantity) &&
        i.quantity > 0;

      const row = ws.addRow([
        index + 1,
        String(i.code ?? ""),
        i.name || "",
        normalizeCategory(i.category),
        i.unit || "Chưa xác định",
        i.unitStatus || "",
        typeof i.quantity === "number" ? i.quantity : null,
        i.updated || "",
        hasData ? "Đã có dữ liệu" : "Chưa có dữ liệu",
      ]);

      row.height = 38;

      row.eachCell({ includeEmpty: true }, (cell) => {
        cell.font = {
          name: "Times New Roman",
          size: 11,
          color: { argb: "222222" },
        };

        cell.alignment = {
          vertical: "middle",
          wrapText: true,
        };

        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: {
            argb: index % 2 === 0 ? white : "F3F7FC",
          },
        };

        cell.border = {
          top: { style: "thin", color: { argb: gray } },
          left: { style: "thin", color: { argb: gray } },
          bottom: { style: "thin", color: { argb: gray } },
          right: { style: "thin", color: { argb: gray } },
        };
      });

      // Mã chỉ tiêu giữ dạng văn bản
      row.getCell(2).numFmt = "@";

      // Căn giữa
      [1, 2, 4, 8, 9].forEach((col) => {
        row.getCell(col).alignment = {
          horizontal: "center",
          vertical: "middle",
          wrapText: true,
        };
      });

      // Định dạng số lượng
      row.getCell(7).numFmt = "#,##0";
      row.getCell(7).alignment = {
        horizontal: "right",
        vertical: "middle",
      };

      // Phân loại
      const categoryCell = row.getCell(4);
      if (normalizeCategory(i.category) === "Bắt buộc") {
        categoryCell.font = {
          name: "Times New Roman",
          size: 11,
          bold: true,
          color: { argb: "174EA6" },
        };
      } else if (normalizeCategory(i.category) === "Khuyến khích") {
        categoryCell.font = {
          name: "Times New Roman",
          size: 11,
          color: { argb: "217346" },
        };
      }

      // Tình trạng dữ liệu
      const status = row.getCell(9);
      status.font = {
        name: "Times New Roman",
        size: 11,
        bold: true,
        color: {
          argb: hasData ? "217346" : "B45309",
        },
      };
    });

    const endRow = ws.lastRow.number;

    // Bộ lọc tại hàng tiêu đề
    ws.autoFilter = {
      from: "A6",
      to: "I" + endRow,
    };

    // In lặp lại tiêu đề bảng
    ws.pageSetup.printTitlesRow = "1:6";
    ws.pageSetup.printArea = "A1:I" + endRow;

    ws.headerFooter.oddFooter = "UBND xã Bình Thành - Trang &P / &N";

    // Tạo file XLSX
    const buffer = await wb.xlsx.writeBuffer();

    const blob = new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");

    const reportDate = String(DATA.meta.reportDate || "").match(
      /\d{2}\/\d{2}\/\d{4}/,
    );

    const suffix = reportDate
      ? reportDate[0].replaceAll("/", "")
      : new Date().toISOString().slice(0, 10);

    a.href = url;
    a.download = `CSDL_Binh_Thanh_${suffix}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 3000);
    notify("Đã xuất file Excel có định dạng.");
  } catch (error) {
    alert("Không xuất được Excel: " + error.message);
  } finally {
    btn.disabled = false;
    btn.textContent = oldLabel;
  }
};

let HOUSEHOLDS = null;

const hhNumber = (value) =>
  value === null || value === undefined
    ? "—"
    : Number(value).toLocaleString("vi-VN");

const hhPercent = (value) =>
  value === null || value === undefined
    ? "Chưa có mẫu số"
    : value.toFixed(1).replace(".", ",") + "%";

async function loadHouseholds() {
  HOUSEHOLDS = await api("/api/households");

  const d = HOUSEHOLDS;
  $("hhCollected").textContent = hhNumber(d.totalCollected);
  $("hhTarget").textContent = hhNumber(d.totalTarget);
  $("hhRemaining").textContent = hhNumber(d.remaining);
  $("hhPercent").textContent = hhPercent(d.percent);

  const select = $("hhHamletFilter");
  const previous = select.value;

  select.innerHTML =
    '<option value="">Tất cả các ấp</option>' +
    d.hamlets
      .map((r) => `<option value="${esc(r.key)}">${esc(r.name)}</option>`)
      .join("");

  select.value = d.hamlets.some((r) => r.key === previous) ? previous : "";

  renderHouseholds();
}

function renderHouseholds() {
  if (!HOUSEHOLDS) return;

  const selected = $("hhHamletFilter").value;
  const hamlets = HOUSEHOLDS.hamlets.filter(
    (r) => !selected || r.key === selected,
  );

  $("hhTable").innerHTML =
    hamlets
      .map(
        (r) => `
    <tr>
      <td><b>${esc(r.name)}</b></td>
      <td class="num">${hhNumber(r.target)}</td>
      <td class="num">${hhNumber(r.collected)}</td>
      <td class="num">${hhNumber(r.remaining)}</td>
      <td class="num">${hhPercent(r.percent)}</td>
      <td style="min-width:130px">
        <div class="bar">
          <div class="fill"
               style="width:${Math.min(100, Math.max(0, r.percent ?? 0))}%">
          </div>
        </div>
      </td>
    </tr>
  `,
      )
      .join("") || '<tr><td colspan="6">Chưa có dữ liệu.</td></tr>';

  $("hhNote").textContent =
    `Đã thống kê ${HOUSEHOLDS.hamlets.length} ấp. ` +
    (HOUSEHOLDS.totalTarget === null
      ? "Chưa nhập đủ tổng số hộ các ấp để tính tỷ lệ toàn xã."
      : "Tỷ lệ được tính theo tổng số hộ đã khai báo.");
}

$("hhHamletFilter").addEventListener("change", renderHouseholds);

let householdSyncStatusLoading = false;
let lastHouseholdSyncSeen;

function renderHouseholdSyncStatus(status) {
  const { phase, count, total, message } = status;
  const text = {
    connecting: "Đang kết nối và xác thực với cổng khảo sát…",
    fetching: count > 0
      ? `Đã tải ${hhNumber(count)} phiếu…`
      : "Đã xác thực. Đang tải trang đầu tiên…",
    saving: "Đang lưu dữ liệu đã tải…",
    done: `Đã đồng bộ ${hhNumber(count)} phiếu khảo sát hộ gia đình.`,
    error: "Đồng bộ thất bại: " + (message || "Lỗi xử lý"),
  }[phase] || "";
  const progress = $("householdSyncProgress");
  const active = ["connecting", "fetching", "saving"].includes(phase);
  progress.classList.toggle("hidden", !active);
  if (total > 0 && active) {
    progress.max = total;
    progress.value = count;
  } else {
    progress.removeAttribute("value");
  }
  $("householdSyncFeedback").classList.toggle("hidden", !text);
  const label = $("householdSyncStatus");
  if (label.textContent !== text) label.textContent = text;
}

async function refreshHouseholdSyncStatus() {
  if (householdSyncStatusLoading) return;
  householdSyncStatusLoading = true;
  try {
    const status = await api("/api/import/households/sync/status");
    if (status.phase !== "idle" || !$("syncHouseholdsBtn").disabled) {
      renderHouseholdSyncStatus(status);
    }
    if (status.phase === "done" && status.completedAt !== lastHouseholdSyncSeen) {
      await loadHouseholds();
      lastHouseholdSyncSeen = status.completedAt;
      void loadCollectors();
    }
  } catch {
    // The next status check can recover from a temporary connection failure.
  } finally {
    householdSyncStatusLoading = false;
  }
}

$("syncHouseholdsBtn").onclick = async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  renderHouseholdSyncStatus({ phase: "connecting" });
  try {
    const result = await api("/api/import/households/sync", { method: "POST" });
    renderHouseholdSyncStatus({ phase: "done", count: result.imported });
  } catch (error) {
    renderHouseholdSyncStatus({ phase: "error", message: error.message });
    notify(error.message);
  } finally {
    button.disabled = false;
    void refreshHouseholdSyncStatus();
  }
};

let collectorSummary = null;
let collectorRequest = 0;

const collectorSearchKey = (value) => value
  .normalize("NFD")
  .replace(/\p{M}/gu, "")
  .toLocaleLowerCase("vi")
  .replace(/đ/g, "d")
  .trim()
  .replace(/\s+/g, " ");

function renderCollectors() {
  const query = collectorSearchKey($("collectorSearch").value);
  const rows = collectorSummary?.collectors.filter((row) =>
    collectorSearchKey(row.name).includes(query),
  ) ?? [];

  $("collectorRows").innerHTML = rows.map(({ name, quantity }) =>
    `<tr><td>${esc(name)}</td><td>${hhNumber(quantity)}</td></tr>`,
  ).join("");
  $("collectorTable").classList.toggle("hidden", rows.length === 0);

  const status = $("collectorStatus");
  if (!collectorSummary) {
    status.textContent = "";
  } else if (!collectorSummary.available) {
    status.textContent = "Đồng bộ phiếu từ API để có số liệu theo người thu thập.";
  } else {
    const matched = rows.length ? `${hhNumber(rows.length)} người khảo sát.` : "Không tìm thấy người khảo sát.";
    const unassigned = collectorSummary.unassigned;
    status.textContent = matched + (unassigned > 0 ? ` ${hhNumber(unassigned)} phiếu thiếu tên người khảo sát.` : "");
  }
}

async function loadCollectors() {
  const request = ++collectorRequest;
  $("collectorStatus").textContent = "Đang tải số phiếu theo người khảo sát…";
  try {
    const summary = await api("/api/households/collectors");
    if (request !== collectorRequest) return;
    collectorSummary = summary;
    renderCollectors();
  } catch (error) {
    if (request !== collectorRequest) return;
    collectorSummary = null;
    renderCollectors();
    $("collectorStatus").textContent = "Không tải được số phiếu: " + error.message;
  }
}

$("collectorSearch").oninput = renderCollectors;

$("householdFile").onchange = async (e) => {
  try {
    const d = await upload(e.target.files[0], "/api/import/households");

    if (!d) return;

    await loadHouseholds();
    void loadCollectors();

    const message =
      `Đã import ${d.imported} hộ; ` +
      `bỏ qua ${d.skipped} dòng thiếu thông tin; ` +
      `${d.duplicates} ID trùng.`;

    $("importMessage").textContent = message;
    notify(message);
  } catch (error) {
    alert("Import hộ gia đình thất bại: " + error.message);
  }

  e.target.value = "";
};

$("saveHhTargets").onclick = async () => {
  try {
    const targets = $("hhTargets")
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((line) => {
        const pos = line.lastIndexOf("|");

        if (pos < 1) {
          throw Error("Sai định dạng: " + line);
        }

        return {
          name: line.slice(0, pos).trim(),
          target: line.slice(pos + 1).trim(),
        };
      });

    const result = await api("/api/households/targets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targets }),
    });

    await loadHouseholds();
    notify(`Đã lưu tổng số hộ của ${result.saved} ấp.`);
  } catch (error) {
    alert("Không lưu được tổng số hộ: " + error.message);
  }
};

$("copyHouseholdReport").onclick = async () => {
  if (!HOUSEHOLDS) {
    alert("Chưa tải được dữ liệu hộ gia đình");
    return;
  }

  const d = HOUSEHOLDS;

  const rows = d.hamlets
    .map(
      (r, index) =>
        `${index + 1}. ${r.name}: ` +
        `${hhNumber(r.collected)}/${hhNumber(r.target)} hộ; ` +
        `đạt ${hhPercent(r.percent)}; ` +
        `còn ${hhNumber(r.remaining)} hộ.`,
    )
    .join("\n");

  const report = `BÁO CÁO
TIẾN ĐỘ THU THẬP DỮ LIỆU HỘ GIA ĐÌNH
Đơn vị: UBND xã Bình Thành

I. KẾT QUẢ TOÀN XÃ

1. Số hộ đã thu thập: ${hhNumber(d.totalCollected)} hộ.
2. Tổng số hộ phải thu thập: ${hhNumber(d.totalTarget)} hộ.
3. Số hộ còn lại: ${hhNumber(d.remaining)} hộ.
4. Tỷ lệ hoàn thành: ${hhPercent(d.percent)}.

II. KẾT QUẢ THEO TỪNG ẤP

${rows || "Chưa có dữ liệu."}

Ghi chú: Số liệu đã thu thập được tổng hợp theo ID hộ
gia đình trong Excel. Tổng số hộ là chỉ tiêu do
quản trị viên khai báo.`;

  try {
    await navigator.clipboard.writeText(report);
    notify("Đã sao chép báo cáo hộ gia đình");
  } catch {
    prompt("Sao chép báo cáo hộ gia đình", report);
  }
};

void loadCollectors();
void refreshHouseholdSyncStatus();
setInterval(() => {
  if (!document.hidden) void refreshHouseholdSyncStatus();
}, 1500);

loadHouseholds().catch((e) => {
  $("hhNote").textContent = "Không tải được thống kê hộ gia đình: " + e.message;
});

load().catch((e) => {
  $("sourceInfo").textContent = "Không tải được dữ liệu: " + e.message;
});
setInterval(() => {
  if (!document.hidden) load(true).catch(() => {});
}, 30000);
