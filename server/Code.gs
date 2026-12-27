// T2MED Connect - Google Sheets server
// This script turns the Google Sheet it lives in into the database of the T2MED Connect website.
// The website sends every change here, and this script saves it in the sheet "records".
// It also builds easy-to-read sheets (outreach, contacts, organizations, logs) and makes a daily backup copy in Drive.

// The team code that everyone types when signing in.
// setup() creates a random code by itself and writes it in the sheet tab "קוד צוות".
// To choose your own code instead: Project Settings > Script properties > TEAM_CODE.
function teamCode() {
  return PropertiesService.getScriptProperties().getProperty("TEAM_CODE") || "";
}

// The Google Sheet that holds the data. Leave empty when the script was opened from the sheet itself (Extensions > Apps Script).
const SHEET_ID = "";

// ----- names used by the script (no need to change) -----
const DATA_SHEET = "records";                       // the sheet that holds all the data
const BACKUP_FOLDER = "T2MED Connect גיבויים";       // the Drive folder for daily backup copies
const KEEP_BACKUPS_DAYS = 30;                       // backup copies older than this are moved to the trash

// =====================================================================
// 1. Answer the website
// =====================================================================

// Opening the address in a browser just shows that the server is running
function doGet() {
  return ContentService.createTextOutput("T2MED Connect server is running.");
}

// The website sends all its requests here
function doPost(e) {
  let req = {};
  try { req = JSON.parse(e.postData.contents); } catch (err) { return reply({ error: "bad_request" }); }   // read the request
  const code = teamCode();
  if (code.length < 8) return reply({ error: "not_configured" });                                       // the code was not set yet
  if (String(req.code || "") !== code) return reply({ error: "unauthorized" });                         // wrong team code
  try {
    if (req.a === "ping") return reply({ ok: true, now: Date.now() });              // check the code at sign-in
    if (req.a === "all") return reply(readRows(0, true));                          // everything, when the site opens
    if (req.a === "since") return reply(readRows(Number(req.ts) || 0, false));     // only what changed lately
    if (req.a === "put") return reply(saveRow(req.col, req.id, req.data, false));  // add or update a record
    if (req.a === "del") return reply(saveRow(req.col, req.id, null, true));       // delete a record
    if (req.a === "ai") return reply(askGemini(req.body || {}));                   // the AI assistant
    return reply({ error: "bad_request" });
  } catch (err) {
    return reply({ error: "server_error", message: String(err && err.message || err) });
  }
}

// Send a JSON answer back to the website
function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// =====================================================================
// 2. Reading and saving data
// Columns of the "records" sheet: A collection, B id, C data (JSON), D updated (time), E deleted
// =====================================================================

// The spreadsheet file: by its id, or the one this script was opened from
function book() {
  return SHEET_ID ? SpreadsheetApp.openById(SHEET_ID) : SpreadsheetApp.getActive();
}

// Get the data sheet, and create it if it is missing
function dataSheet() {
  const ss = book();
  let sh = ss.getSheetByName(DATA_SHEET);
  if (!sh) {
    sh = ss.insertSheet(DATA_SHEET);
    sh.getRange(1, 1, 1, 5).setValues([["collection", "id", "data", "updated", "deleted"]]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}

// Read records. all=true: every record that is not deleted. Otherwise: records changed after the time "since".
function readRows(since, all) {
  const sh = dataSheet();
  const n = sh.getLastRow() - 1;                                    // number of data rows
  const rows = [];
  if (n > 0) {
    const values = sh.getRange(2, 1, n, 5).getValues();            // read all rows at once (fast)
    for (const v of values) {
      const deleted = v[4] === true;
      if (all ? deleted : Number(v[3]) <= since) continue;         // skip what the website does not need
      let d = null;
      if (!deleted) { try { d = JSON.parse(v[2]); } catch (err) { continue; } }
      rows.push({ c: v[0], i: String(v[1]), d: d, del: deleted });
    }
  }
  return { now: Date.now(), rows: rows };
}

// Add, update or delete one record
function saveRow(col, id, data, del) {
  if (!col || !id) return { error: "bad_request" };
  const json = del ? "" : JSON.stringify(data || {});
  if (json.length > 49000) return { error: "too_big" };            // a Google Sheets cell holds up to 50,000 characters
  const lock = LockService.getScriptLock();                        // one save at a time, so two people never overwrite a row
  lock.waitLock(15000);
  try {
    const sh = dataSheet();
    const n = sh.getLastRow() - 1;
    let row = -1;
    if (n > 0) {
      const keys = sh.getRange(2, 1, n, 2).getValues();            // collection and id of every row
      for (let k = 0; k < keys.length; k++) {
        if (keys[k][0] === col && String(keys[k][1]) === String(id)) { row = k + 2; break; }
      }
    }
    const now = Date.now();
    if (row === -1) {
      if (del) return { ok: true, now: now };                      // nothing to delete
      sh.appendRow([col, String(id), json, now, false]);           // a new record
    } else {
      sh.getRange(row, 3, 1, 3).setValues([[json, now, del]]);     // update the existing record
    }
    return { ok: true, now: now };
  } finally {
    lock.releaseLock();
  }
}

// =====================================================================
// 3. AI assistant (optional)
// The Gemini key is kept in Project Settings > Script properties, under the name GEMINI_API_KEY.
// =====================================================================
function askGemini(body) {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty("GEMINI_API_KEY");
  if (!key) return { error: "no_key" };
  const messages = (body.messages || []).filter(function (m) { return m && m.text; });
  const contents = messages.map(function (m, i) {
    const parts = [{ text: String(m.text).slice(0, 200000) }];
    if (i === messages.length - 1) {                                // pictures go with the last message only
      (body.images || []).slice(0, 4).forEach(function (img) { parts.push({ inlineData: { mimeType: img.mime, data: img.data } }); });
    }
    return { role: m.role === "assistant" ? "model" : "user", parts: parts };
  });
  const models = [props.getProperty("GEMINI_MODEL") || "gemini-3.8-flash", "gemini-3.5-flash-lite"];
  for (const model of models) {
    const res = UrlFetchApp.fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
      method: "post",
      contentType: "application/json",
      headers: { "x-goog-api-key": key },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        systemInstruction: { parts: [{ text: String(body.system || "").slice(0, 400000) }] },
        contents: contents,
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
      })
    });
    const status = res.getResponseCode();
    if (status === 200) {
      const data = JSON.parse(res.getContentText());
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
      const text = parts.map(function (p) { return p.text || ""; }).join("");
      return text ? { text: text, model: model } : { error: "empty" };
    }
    if (status === 429) return { error: "rate_limited" };           // too many requests right now
  }
  return { error: "upstream" };
}

// =====================================================================
// 4. Easy-to-read sheets and daily backup
// =====================================================================

// A menu in the sheet, for running things by hand
function onOpen() {
  SpreadsheetApp.getUi().createMenu("T2MED Connect")
    .addItem("רענון הגיליונות לקריאה", "refreshViews")
    .addItem("גיבוי עכשיו", "dailyBackup")
    .addToUi();
}

// Run this once from the editor: it creates the sheets and sets the automatic schedule
function setup() {
  dataSheet();
  makeTeamCode();
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });   // remove old schedules
  ScriptApp.newTrigger("refreshViews").timeBased().everyHours(1).create();                // readable sheets: every hour
  ScriptApp.newTrigger("dailyBackup").timeBased().everyDays(1).atHour(3).create();        // backup copy: every night around 3:00
  ScriptApp.newTrigger("onOpen").forSpreadsheet(book()).onOpen().create();                // the T2MED Connect menu in the sheet
  refreshViews();
  backupFolder();
}

// Create a random team code once, and show it in the sheet tab "קוד צוות" (only people with access to this sheet see it)
function makeTeamCode() {
  const props = PropertiesService.getScriptProperties();
  let code = props.getProperty("TEAM_CODE");
  if (!code) {
    const abc = "abcdefghjkmnpqrstuvwxyz23456789";                    // letters and digits that are easy to read
    let part = function () { let t = ""; for (let i = 0; i < 4; i++) t += abc[Math.floor(Math.random() * abc.length)]; return t; };
    code = "T2-" + part() + "-" + part() + "-" + part();
    props.setProperty("TEAM_CODE", code);
  }
  const ss = book();
  const sh = ss.getSheetByName("קוד צוות") || ss.insertSheet("קוד צוות");
  sh.setRightToLeft(true);
  sh.clearContents();
  sh.getRange(1, 1, 3, 1).setValues([["קוד הצוות לכניסה ל-T2MED Connect:"], [code], ["מעבירים את הקוד רק לחברי הצוות. לשינוי: Apps Script, הגדרות הפרויקט, Script properties, TEAM_CODE."]]);
  sh.getRange(2, 1).setFontSize(18).setFontWeight("bold");
  sh.setColumnWidth(1, 520);
}

// Build the readable sheets from the data
function refreshViews() {
  const all = readRows(0, true).rows;
  const by = function (c) { return all.filter(function (r) { return r.c === c; }).map(function (r) { return Object.assign({ id: r.i }, r.d); }); };
  const orgs = by("orgs"), contacts = by("contacts"), outreach = by("outreach"), notes = by("notes");
  const orgName = {}; orgs.forEach(function (g) { orgName[g.id] = g.name || ""; });
  const conName = {}; contacts.forEach(function (c) { conName[c.id] = c.name || ""; });
  const outTitle = {}; outreach.forEach(function (o) { outTitle[o.id] = o.title || ""; });
  const date = function (t) { return t ? Utilities.formatDate(new Date(t), "Asia/Jerusalem", "dd.MM.yyyy HH:mm") : ""; };
  const meet = function (s) { return s ? String(s).replace("T", " ") : ""; };

  writeView("פניות", ["נושא", "ארגון", "איש קשר", "סוג", "סטטוס", "תחום", "אחראי", "עדיפות", "הפעולה הבאה", "תאריך מעקב", "מועד פגישה", "פלטפורמה", "סיכום", "בארכיון", "נוצרה על ידי", "עדכון אחרון"],
    outreach.map(function (o) { return [o.title, orgName[o.orgId] || "", conName[o.contactId] || "", o.type, o.status, o.cat, o.owner, o.pri, o.next, o.followUp, meet(o.meetAt), o.meetVia, o.summary, o.archived ? "כן" : "", o.createdBy, date(o.updatedAt)]; }));
  writeView("אנשי קשר", ["שם", "תפקיד", "ארגון", "מייל", "טלפון", "LinkedIn", "מדינה", "עיר", "מומחיות", "אחראי הקשר", "מי הכיר", "מקור"],
    contacts.map(function (c) { return [c.name, c.position, orgName[c.orgId] || "", c.email, c.phone, c.linkedin, c.country, c.city, c.expertise, c.relOwner, c.introducedBy, c.source]; }));
  writeView("ארגונים", ["ארגון", "סוג", "תעשייה", "מדינה", "עיר", "אתר", "חשיבות", "שיתופי פעולה קודמים", "הזדמנויות"],
    orgs.map(function (g) { return [g.name, g.type, g.industry, g.country, g.city, g.website, g.importance, g.previous, g.opportunities]; }));
  writeView("תיעוד", ["תאריך", "שייך ל", "שם", "תוכן", "נכתב על ידי"],
    notes.sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).map(function (n) {
      const name = n.targetType === "o" ? outTitle[n.targetId] : n.targetType === "c" ? conName[n.targetId] : orgName[n.targetId];
      return [date(n.at), n.targetType === "o" ? "פנייה" : n.targetType === "c" ? "איש קשר" : "ארגון", name || "", n.text, n.by];
    }));
}

// Write one readable sheet: header row, then the data, right-to-left
function writeView(name, head, rows) {
  const ss = book();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clearContents();
  sh.setRightToLeft(true);
  const table = [head].concat(rows.map(function (r) { return r.map(function (v) { return v == null ? "" : v; }); }));
  sh.getRange(1, 1, table.length, head.length).setValues(table);
  sh.getRange(1, 1, 1, head.length).setFontWeight("bold").setBackground("#e6f4f2");
  sh.setFrozenRows(1);
}

// Find or create the backup folder in Drive
function backupFolder() {
  const it = DriveApp.getFoldersByName(BACKUP_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER);
}

// Copy the whole sheet into the backup folder, and remove copies older than 30 days
function dailyBackup() {
  refreshViews();
  const folder = backupFolder();
  const file = DriveApp.getFileById(book().getId());
  const stamp = Utilities.formatDate(new Date(), "Asia/Jerusalem", "yyyy-MM-dd");
  file.makeCopy("T2MED Connect גיבוי " + stamp, folder);
  const limit = Date.now() - KEEP_BACKUPS_DAYS * 86400000;
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.getDateCreated().getTime() < limit) f.setTrashed(true);
  }
}
