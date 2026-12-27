/* 讀經日常：Google 雲端同步
 * 資料存在「你自己的 Google 雲端硬碟」的應用程式專用資料夾（只有這個工具能讀寫，其他人看不到）。
 * 只同步與「筆記備份」相同的資料（感動、顏色、心情故事、進度、設定）。
 * 沒有按「用 Google 帳號同步」之前，這個檔案不會做任何事。
 */
(function () {
  "use strict";

  var CLIENT_ID = "621342929212-uph6u2ohasfkn4lkl6qo5gncbg22ov1g.apps.googleusercontent.com";
  var SCOPE = "https://www.googleapis.com/auth/drive.appdata";
  var FILE_NAME = "bible-daily-data.json";
  var SYNC_RE = /^(vn:|hl:|note:|rd:|seq:|set:|flag:|mig:)/;
  var ON_KEY = "gd:on";

  var tokenClient = null, accessToken = null, tokenExp = 0;
  var pending = null, timer = null, busy = false;

  function $(id) { return document.getElementById(id); }
  function setStatus(t) { var el = $("gdStatus"); if (el) el.textContent = t; }
  function isOn() { try { return localStorage.getItem(ON_KEY) === "1"; } catch (e) { return false; } }
  function notify(t) { if (typeof window.toast === "function") window.toast(t); }

  // ---------- 登入（Google Identity Services，token 模式，不需要後端）----------
  function ensureClient() {
    if (tokenClient) return true;
    if (!window.google || !google.accounts || !google.accounts.oauth2) return false;
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      callback: function (resp) {
        var p = pending; pending = null;
        if (!p) return;
        if (resp.error) return p.reject(new Error(resp.error));
        accessToken = resp.access_token;
        tokenExp = Date.now() + (resp.expires_in || 3600) * 1000;
        p.resolve(accessToken);
      },
      error_callback: function (err) {
        var p = pending; pending = null;
        if (p) p.reject(new Error((err && err.type) || "登入被取消"));
      }
    });
    return true;
  }

  function getToken(interactive) {
    return new Promise(function (resolve, reject) {
      if (accessToken && Date.now() < tokenExp - 60000) return resolve(accessToken);
      if (!ensureClient()) return reject(new Error("Google 登入還在載入，請稍後再試"));
      pending = { resolve: resolve, reject: reject };
      tokenClient.requestAccessToken({ prompt: interactive ? "consent" : "" });
    });
  }

  // 呼叫 Drive API；權杖過期時自動重取一次
  function api(url, opts, retry) {
    opts = opts || {};
    return getToken(false).then(function (t) {
      var headers = Object.assign({}, opts.headers || {}, { Authorization: "Bearer " + t });
      return fetch(url, Object.assign({}, opts, { headers: headers })).then(function (res) {
        if (res.status === 401 && retry !== false) { accessToken = null; return api(url, opts, false); }
        return res;
      });
    });
  }

  // ---------- 雲端檔案 ----------
  function findFile() {
    var q = encodeURIComponent("name='" + FILE_NAME + "' and trashed=false");
    return api("https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=" + q + "&fields=files(id,name)")
      .then(function (res) {
        if (!res.ok) throw new Error("搜尋雲端檔案失敗（" + res.status + "）");
        return res.json();
      })
      .then(function (d) { return d.files && d.files[0] ? d.files[0].id : null; });
  }

  function download(fileId) {
    return api("https://www.googleapis.com/drive/v3/files/" + fileId + "?alt=media").then(function (res) {
      if (!res.ok) throw new Error("下載失敗（" + res.status + "）");
      return res.json();
    });
  }

  function upload(fileId, items) {
    var boundary = "bd" + Date.now();
    var meta = fileId ? {} : { name: FILE_NAME, parents: ["appDataFolder"] };
    var body = { app: "bible-daily", at: new Date().toISOString(), items: items };
    var multipart =
      "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(meta) + "\r\n" +
      "--" + boundary + "\r\nContent-Type: application/json\r\n\r\n" + JSON.stringify(body) + "\r\n--" + boundary + "--";
    var url = "https://www.googleapis.com/upload/drive/v3/files" + (fileId ? "/" + fileId : "") + "?uploadType=multipart";
    return api(url, {
      method: fileId ? "PATCH" : "POST",
      headers: { "Content-Type": "multipart/related; boundary=" + boundary },
      body: multipart
    }).then(function (res) {
      if (!res.ok) throw new Error("上傳失敗（" + res.status + "）");
    });
  }

  // ---------- 合併（照 index.html 的 bkCheck 還原規則）----------
  function localItems() {
    var out = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (SYNC_RE.test(k)) out[k] = localStorage.getItem(k);
    }
    return out;
  }

  function mergeNotes(mineStr, otherStr) {
    var cur = [], inc = [];
    try { cur = JSON.parse(mineStr) || []; } catch (e) {}
    try { inc = JSON.parse(otherStr) || []; } catch (e) {}
    var seen = {};
    cur.forEach(function (n) { seen[n.ts + "|" + n.date + "|" + n.text] = true; });
    inc.forEach(function (n) {
      var id = n.ts + "|" + n.date + "|" + n.text;
      if (!seen[id]) { seen[id] = true; cur.push(n); }
    });
    cur.sort(function (a, b) { return a.date === b.date ? a.ts - b.ts : (a.date < b.date ? -1 : 1); });
    return JSON.stringify(cur);
  }

  function newerNote(mineStr, otherStr) {
    try {
      var m = JSON.parse(mineStr), o = JSON.parse(otherStr);
      return String(m.updatedAt || "") > String(o.updatedAt || "") ? mineStr : otherStr;
    } catch (e) { return otherStr; }
  }

  function mergeItems(local, remote) {
    var out = Object.assign({}, remote);
    Object.keys(local).forEach(function (k) {
      if (!(k in out)) { out[k] = local[k]; return; }
      if (out[k] === local[k]) return;
      if (/^vn:\d{1,2}:\d{1,3}$/.test(k)) out[k] = mergeNotes(local[k], out[k]);
      else if (/^note:\d{4}-\d{2}-\d{2}(:\d{1,2}:\d{1,3})?$/.test(k)) out[k] = newerNote(local[k], out[k]);   // 心情故事：舊的（日期）和新的（日期:章:節）都留比較新的
      // 其他（顏色、進度、設定…）：保留雲端的版本
    });
    return out;
  }

  // ---------- 同步主流程 ----------
  function syncNow() {
    if (busy) return Promise.resolve(0);
    busy = true;
    setStatus("同步中…");
    var fileId = null;
    return findFile()
      .then(function (id) {
        fileId = id;
        return id ? download(id).then(function (d) { return (d && d.items) || {}; }) : {};
      })
      .then(function (remote) {
        var local = localItems();
        var merged = mergeItems(local, remote);
        var changed = 0;
        Object.keys(merged).forEach(function (k) {
          if (local[k] !== merged[k]) { localStorage.setItem(k, merged[k]); changed++; }
        });
        return upload(fileId, merged).then(function () {
          var t = new Date().toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
          setStatus("已同步（" + t + "）。筆記會在各裝置之間自動合併。");
          return changed;
        });
      })
      .catch(function (e) {
        setStatus("同步沒有成功：" + e.message + "。可以稍後再按「立即同步」。");
        return 0;
      })
      .then(function (changed) { busy = false; return changed; });
  }

  // 有新變動時，等 4 秒再同步（避免每按一下就送一次）
  function schedule() {
    if (!isOn()) return;
    clearTimeout(timer);
    timer = setTimeout(function () { syncNow(); }, 4000);
  }
  window.gdTouch = schedule;

  // 雲端有新資料時，重新整理頁面讓畫面更新
  function applyAndMaybeReload(changed) {
    if (changed > 0) {
      notify("已從雲端載入新的筆記");
      setTimeout(function () { location.reload(); }, 900);
    }
  }

  function signIn() {
    accessToken = null;
    setStatus("請在跳出的視窗中選擇你的 Google 帳號…");
    getToken(true).then(function () {
      localStorage.setItem(ON_KEY, "1");
      return syncNow();
    }).then(applyAndMaybeReload).catch(function (e) {
      setStatus("登入沒有完成：" + e.message);
    });
  }

  function syncButton() {
    if (!isOn()) { setStatus("只會在你自己的裝置之間同步。按上面的按鈕，用同一個 Google 帳號登入即可。"); return; }
    syncNow().then(applyAndMaybeReload);
  }

  function init() {
    var inBtn = $("gdIn"), nowBtn = $("gdNow");
    if (inBtn) inBtn.onclick = signIn;
    if (nowBtn) nowBtn.onclick = syncButton;
    if (isOn()) {
      setStatus("已開啟 Google 雲端同步，正在檢查雲端資料…");
      setTimeout(function () { syncNow().then(applyAndMaybeReload); }, 1500);
    }
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden && isOn()) schedule();
    });
    window.addEventListener("online", function () { if (isOn()) schedule(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
