"use strict";
const $ = (id) => document.getElementById(id);
const collectorSearchKey = (value) => value
  .normalize("NFD")
  .replace(/\p{M}/gu, "")
  .toLocaleLowerCase("vi")
  .replace(/đ/g, "d")
  .trim()
  .replace(/\s+/g, " ");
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
  if (!res.ok) throw Object.assign(Error(d.error || "Lỗi " + res.status), { status: res.status });
  return d;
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
