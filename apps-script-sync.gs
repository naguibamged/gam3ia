/**
 * Gam3ia two-person sync backend.
 *
 * Setup:
 * 1. Create a Google Sheet.
 * 2. Extensions > Apps Script, paste this file, save.
 * 3. Project Settings > Script properties, add:
 *      SYNC_KEY = a long shared secret known only to the two people
 * 4. Run setupSync() once and authorize.
 * 5. Deploy > New deployment > Web app
 *      Execute as: Me
 *      Who has access: Anyone
 * 6. Copy the Web App URL into the PWA settings on both devices,
 *    together with the same SYNC_KEY.
 *
 * The key is required on every request. Do not commit the real key.
 */

const SCHEMA_VERSION = 1;
const RECORDS_SHEET = "records";
const OPS_SHEET = "ops_log";
const META_SHEET = "meta";
const OPS_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

function setupSync() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ensureSheets_();
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    assertKey_(params.key);
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      ensureSheets_();
      const full = String(params.full || "") === "1";
      const since = full ? 0 : Number(params.since || 0) || 0;
      const records = readRecords_().filter(record => full || record.seq > since);
      return json_({
        ok: true,
        schema: SCHEMA_VERSION,
        cursor: getCursor_(),
        empty: readRecords_().filter(record => !record.deleted).length === 0,
        records: records
      });
    } finally {
      lock.releaseLock();
    }
  } catch (error) {
    return json_({ ok: false, error: String(error && error.message ? error.message : error) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    ensureSheets_();
    const body = parseBody_(e);
    assertKey_(body.key);
    const action = String(body.action || "ops");

    if (action === "bootstrap" || action === "replace") {
      return json_(writeSnapshot_(body.records || [], action === "replace"));
    }

    const ops = Array.isArray(body.ops) ? body.ops : [];
    const results = ops.map(op => applyOp_(op));
    pruneOpsLog_();
    return json_({
      ok: true,
      cursor: getCursor_(),
      results: results
    });
  } catch (error) {
    return json_({ ok: false, error: String(error && error.message ? error.message : error) });
  } finally {
    lock.releaseLock();
  }
}

function writeSnapshot_(records, replace) {
  const existing = readRecords_();
  const live = existing.filter(record => !record.deleted);
  if (!replace && live.length > 0) {
    throw new Error("cloud-not-empty");
  }

  const now = new Date().toISOString();
  const nextCursorBase = getCursor_();
  const incomingIds = {};
  const written = [];

  (records || []).forEach(item => {
    if (!item || !item.id) return;
    const id = String(item.id);
    incomingIds[id] = true;
    const current = findRecord_(existing, id);
    const version = current ? current.version + 1 : 1;
    const seq = nextCursorBase + written.length + 1;
    const row = {
      id: id,
      json: JSON.stringify(item.value == null ? null : item.value),
      version: version,
      updatedAt: now,
      deleted: Boolean(item.deleted),
      seq: seq,
      value: item.deleted ? null : item.value
    };
    upsertRecord_(row);
    written.push(publicRecord_(row));
  });

  if (replace) {
    existing.forEach(record => {
      if (incomingIds[record.id] || record.deleted) return;
      const seq = nextCursorBase + written.length + 1;
      const row = {
        id: record.id,
        json: record.json,
        version: record.version + 1,
        updatedAt: now,
        deleted: true,
        seq: seq,
        value: null
      };
      upsertRecord_(row);
      written.push(publicRecord_(row));
    });
  }

  const cursor = nextCursorBase + written.length;
  setCursor_(cursor);
  setMeta_("schema", String(SCHEMA_VERSION));
  return {
    ok: true,
    cursor: cursor,
    records: written
  };
}

function applyOp_(op) {
  const opId = String(op && op.opId ? op.opId : "");
  const recordId = String(op && op.recordId ? op.recordId : "");
  if (!opId || !recordId) {
    return { opId: opId, status: "error", error: "missing-op" };
  }

  if (hasOp_(opId)) {
    const current = findRecord_(readRecords_(), recordId);
    return {
      opId: opId,
      status: "duplicate",
      record: current ? publicRecord_(current) : null
    };
  }

  const records = readRecords_();
  const current = findRecord_(records, recordId);
  const baseVersion = Number(op.baseVersion || 0) || 0;
  const currentVersion = current ? Number(current.version) || 0 : 0;

  if (current && currentVersion !== baseVersion) {
    return {
      opId: opId,
      status: "conflict",
      version: currentVersion,
      record: publicRecord_(current)
    };
  }

  if (!current && baseVersion !== 0) {
    return {
      opId: opId,
      status: "conflict",
      version: 0,
      record: {
        id: recordId,
        json: "null",
        value: null,
        version: 0,
        updatedAt: "",
        deleted: true,
        seq: 0
      }
    };
  }

  const nextVersion = currentVersion + 1;
  const cursor = getCursor_() + 1;
  const deleted = Boolean(op.deleted);
  const value = deleted ? null : op.value;
  const row = {
    id: recordId,
    json: JSON.stringify(value),
    version: nextVersion,
    updatedAt: new Date().toISOString(),
    deleted: deleted,
    seq: cursor,
    value: value
  };
  upsertRecord_(row);
  rememberOp_(opId);
  setCursor_(cursor);
  return {
    opId: opId,
    status: "acked",
    record: publicRecord_(row)
  };
}

function parseBody_(e) {
  const raw = e && e.postData && e.postData.contents ? e.postData.contents : "{}";
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("bad-json");
  }
  return parsed;
}

function assertKey_(provided) {
  const expected = String(PropertiesService.getScriptProperties().getProperty("SYNC_KEY") || "").trim();
  if (!expected) {
    throw new Error("sync-key-not-set");
  }
  if (String(provided || "").trim() !== expected) {
    throw new Error("unauthorized");
  }
}

function ensureSheets_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error("sheet-missing");
  }
  ensureSheet_(ss, RECORDS_SHEET, ["id", "json", "version", "updatedAt", "deleted", "seq"]);
  ensureSheet_(ss, OPS_SHEET, ["opId", "appliedAt"]);
  ensureSheet_(ss, META_SHEET, ["key", "value"]);
  if (getMeta_("cursor") == null) setCursor_(0);
  if (getMeta_("schema") == null) setMeta_("schema", String(SCHEMA_VERSION));
}

function ensureSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  const first = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  const empty = first.every(cell => cell === "" || cell == null);
  if (empty) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

function readRecords_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RECORDS_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, 6).getValues();
  return values
    .filter(row => row[0])
    .map(row => {
      let value = null;
      try {
        value = row[1] === "" || row[1] == null ? null : JSON.parse(row[1]);
      } catch (error) {
        value = null;
      }
      return {
        id: String(row[0]),
        json: String(row[1] || ""),
        version: Number(row[2]) || 0,
        updatedAt: String(row[3] || ""),
        deleted: String(row[4]) === "true" || row[4] === true,
        seq: Number(row[5]) || 0,
        value: value
      };
    });
}

function findRecord_(records, id) {
  for (let i = 0; i < records.length; i++) {
    if (records[i].id === id) return records[i];
  }
  return null;
}

function upsertRecord_(record) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RECORDS_SHEET);
  const lastRow = sheet.getLastRow();
  const rowValues = [
    record.id,
    record.json,
    record.version,
    record.updatedAt,
    record.deleted ? "true" : "false",
    record.seq
  ];
  if (lastRow >= 2) {
    const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === record.id) {
        sheet.getRange(i + 2, 1, 1, 6).setValues([rowValues]);
        return;
      }
    }
  }
  sheet.appendRow(rowValues);
}

function publicRecord_(record) {
  return {
    id: record.id,
    json: record.json,
    value: record.deleted ? null : record.value,
    version: record.version,
    updatedAt: record.updatedAt,
    deleted: Boolean(record.deleted),
    seq: record.seq
  };
}

function hasOp_(opId) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OPS_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === opId) return true;
  }
  return false;
}

function rememberOp_(opId) {
  SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OPS_SHEET).appendRow([
    opId,
    new Date().toISOString()
  ]);
}

function pruneOpsLog_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OPS_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return;
  const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  const cutoff = Date.now() - OPS_KEEP_MS;
  const kept = values.filter(row => {
    const time = Date.parse(row[1]);
    return row[0] && (!time || time >= cutoff);
  });
  sheet.getRange(2, 1, Math.max(lastRow - 1, 1), 2).clearContent();
  if (kept.length) {
    sheet.getRange(2, 1, kept.length, 2).setValues(kept);
  }
}

function getCursor_() {
  return Number(getMeta_("cursor") || 0) || 0;
}

function setCursor_(cursor) {
  setMeta_("cursor", String(Number(cursor) || 0));
}

function getMeta_(key) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(META_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0]) === key) return values[i][1];
  }
  return null;
}

function setMeta_(key, value) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(META_SHEET);
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    for (let i = 0; i < values.length; i++) {
      if (String(values[i][0]) === key) {
        sheet.getRange(i + 2, 2).setValue(value);
        return;
      }
    }
  }
  sheet.appendRow([key, value]);
}

function json_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}
