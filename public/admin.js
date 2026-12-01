"use strict";

async function showAdmin() {
  let s = await api("/api/session");
  if (!s.admin) clearCollectorAccounts();
  $("loginBox").classList.toggle("hidden", s.admin);
  $("adminBox").classList.toggle("hidden", !s.admin);
  $("statsSyncActions").classList.toggle("hidden", !s.statsApiConfigured);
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
  return result;
}

$("loginBtn").onclick = login;
$("password").addEventListener("keydown", (e) => {
  if (e.key === "Enter") login();
});
$("logoutBtn").onclick = async () => {
  clearCollectorAccounts();
  await api("/api/logout", { method: "POST" });
  await showAdmin();
};

let collectorAccountsRequest = 0;
let collectorAccounts = [];
let resetAccount;
const resetDialog = $("resetPasswordDialog");

function clearCollectorAccounts() {
  collectorAccountsRequest++;
  collectorAccounts = [];
  if (resetDialog.open) resetDialog.close();
  $("collectorAccountRows").replaceChildren();
  $("collectorAccountsList").classList.add("hidden");
  $("collectorAccountsStatus").textContent = "";
}
function renderCollectorAccounts() {
  const search = collectorSearchKey($("collectorAccountSearch").value);
  const filter = $("collectorPasswordFilter").value;
  const filtered = collectorAccounts.filter(({ name, code, usesDefaultPassword }) =>
    (collectorSearchKey(name).includes(search) || code.includes(search)) &&
    (!filter || usesDefaultPassword === (filter === "default")),
  );
  const rows = $("collectorAccountRows");
  rows.replaceChildren();
  for (const account of filtered) {
    const row = rows.insertRow();
    row.insertCell().textContent = account.name;
    const code = document.createElement("code");
    code.textContent = account.code;
    row.insertCell().append(code);
    row.insertCell().textContent = account.usesDefaultPassword ? "Mặc định" : "Đã đặt riêng";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn small";
    button.textContent = "Đặt lại mật khẩu";
    button.onclick = () => {
      resetAccount = account;
      $("resetPasswordName").textContent = account.name;
      resetDialog.showModal();
    };
    row.insertCell().append(button);
  }
  $("collectorAccountsStatus").textContent = collectorAccounts.length
    ? `Hiển thị ${filtered.length}/${collectorAccounts.length} tài khoản.`
    : "Chưa có tài khoản. Hãy đồng bộ phiếu khảo sát từ cổng.";
}
$("collectorAccountSearch").oninput = renderCollectorAccounts;
$("collectorPasswordFilter").onchange = renderCollectorAccounts;
$("collectorAccountsBtn").onclick = async () => {
  clearCollectorAccounts();
  const request = collectorAccountsRequest;
  const status = $("collectorAccountsStatus");
  status.textContent = "Đang tải mã tài khoản…";
  try {
    const { accounts } = await api("/api/admin/collector-accounts");
    if (request !== collectorAccountsRequest) return;
    collectorAccounts = accounts;
    $("collectorAccountsList").classList.toggle("hidden", accounts.length === 0);
    renderCollectorAccounts();
  } catch (error) {
    if (request === collectorAccountsRequest) status.textContent = error.message;
  }
};
$("cancelPasswordReset").onclick = () => resetDialog.close();
resetDialog.onclose = () => {
  resetAccount = null;
  $("resetPasswordForm").reset();
  $("resetPasswordStatus").textContent = "";
};
$("resetPasswordForm").onsubmit = async (event) => {
  event.preventDefault();
  const account = resetAccount;
  const button = event.submitter || $("resetPasswordForm").querySelector("[type=submit]");
  const status = $("resetPasswordStatus");
  button.disabled = true;
  try {
    const result = await api("/api/admin/collector-accounts/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: account.code, password: $("resetPassword").value }),
    });
    if (collectorAccounts.includes(account)) {
      account.usesDefaultPassword = result.usesDefaultPassword;
      renderCollectorAccounts();
      notify("Đã đặt lại mật khẩu cho " + account.name);
    }
    if (resetAccount === account) resetDialog.close();
  } catch (error) {
    if (resetAccount === account) status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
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


$("householdFile").onchange = async (e) => {
  try {
    const d = await upload(e.target.files[0], "/api/import/households");

    if (!d) return;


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

    notify(`Đã lưu tổng số hộ của ${result.saved} ấp.`);
  } catch (error) {
    alert("Không lưu được tổng số hộ: " + error.message);
  }
};


showAdmin().catch(error => alert(error.message));
