/**
 * 台大健身中心現場回報 API（貼到既有的 Google Apps Script 並「重新部署」即可）
 * 支援：
 *   1. GET ?action=latest -> 回傳 45 分鐘內最新一筆現場回報 JSON 給 App 讀取
 *   2. POST JSON -> 接收 App 一鍵回報並寫入「現場回報資料」工作表
 */

const SHEET_ID = "1IRd1YRvmJbQCC3Nejz4xqRdWQP2zbwWTR8YgrDUShV4";
const REPORT_SHEET_NAME = "現場回報資料";
const VALID_MINUTES = 45;

function doGet(e) {
  const action = (e && e.parameter && e.parameter.action) || "";
  if (action === "latest") {
    return ContentService.createTextOutput(JSON.stringify(getLatestReport()))
      .setMimeType(ContentService.MimeType.JSON);
  }
  return ContentService.createTextOutput(
    JSON.stringify({ status: "ok", message: "Use ?action=latest to fetch latest crowd report." })
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const sh = ss.getSheetByName(REPORT_SHEET_NAME);
    const now = new Date();
    const tz = "Asia/Taipei";
    const timeStr = Utilities.formatDate(now, tz, "yyyy-MM-dd HH:mm:ss");
    const dateStr = Utilities.formatDate(now, tz, "yyyy-MM-dd");
    const hourNum = Number(Utilities.formatDate(now, tz, "H"));

    sh.appendRow([
      timeStr,
      dateStr,
      hourNum,
      Number(body.feel || 3),
      Number(body.est_people || 40),
      "否",
      String(body.note || "App一鍵回報"),
    ]);

    return ContentService.createTextOutput(JSON.stringify({ ok: true, time: timeStr }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function getLatestReport() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ss.getSheetByName(REPORT_SHEET_NAME);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { fresh: false };

  const row = sh.getRange(lastRow, 1, 1, 7).getValues()[0];
  const ts = row[0] instanceof Date ? row[0] : new Date(String(row[0]).replace(" ", "T") + "+08:00");
  const diffMin = Math.round((Date.now() - ts.getTime()) / 60000);

  if (isNaN(diffMin) || diffMin < 0 || diffMin > VALID_MINUTES) {
    return { fresh: false, minutes_ago: diffMin };
  }

  return {
    fresh: true,
    minutes_ago: diffMin,
    feel: Number(row[3]),
    est_people: Number(row[4]),
    note: String(row[6] || ""),
  };
}
