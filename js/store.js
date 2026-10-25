/* PDF 阅读器 · 本地存储（IndexedDB）
   库 pdf-reader v1：
   - docs      文档字节与元数据（key: id）
   - annots    批注：strokes / highlights / notes（key: docId）
   - audio     语音录音 Blob（key: id）
   - bookmarks 用户书签（key: docId）
   - session   上次会话（key: 'current'）
   所有数据仅存本机，原始 PDF 文件永不被修改。
*/

const DB_NAME = "pdf-reader";
const DB_VERSION = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("docs"))
        db.createObjectStore("docs", { keyPath: "id" });
      if (!db.objectStoreNames.contains("annots"))
        db.createObjectStore("annots", { keyPath: "docId" });
      if (!db.objectStoreNames.contains("audio"))
        db.createObjectStore("audio", { keyPath: "id" });
      if (!db.objectStoreNames.contains("bookmarks"))
        db.createObjectStore("bookmarks", { keyPath: "docId" });
      if (!db.objectStoreNames.contains("session"))
        db.createObjectStore("session", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(db, store, mode) {
  return db.transaction(store, mode).objectStore(store);
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** 写操作：等事务真正提交完成再返回（A03/A17：保存完成才可信） */
function wrapWrite(request, transaction) {
  return new Promise((resolve, reject) => {
    let result;
    request.onsuccess = () => (result = request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error("transaction aborted"));
  });
}

function runWrite(storeName, op) {
  return open().then((db) => {
    const tx = db.transaction(storeName, "readwrite");
    const result = op(tx.objectStore(storeName), tx);
    return wrapWrite(result, tx);
  });
}

/* ---------- 文档 ---------- */

export async function putDoc(rec) {
  await runWrite("docs", (os) => os.put(rec));
}

export async function getDoc(id) {
  const db = await open();
  return wrap(tx(db, "docs", "readonly").get(id));
}

export async function allDocs() {
  const db = await open();
  const all = await wrap(tx(db, "docs", "readonly").getAll());
  return all.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
}

export async function delDoc(id) {
  const db = await open();
  await wrap(tx(db, "docs", "readwrite").delete(id));
  await wrap(tx(db, "annots", "readwrite").delete(id));
  await wrap(tx(db, "bookmarks", "readwrite").delete(id));
  // 清理孤立音频
  const audios = await wrap(tx(db, "audio", "readonly").getAllKeys());
  for (const k of audios) {
    if (String(k).startsWith(id + ":")) {
      await wrap(tx(db, "audio", "readwrite").delete(k));
    }
  }
}

/* ---------- 批注 ---------- */

export async function getAnnots(docId) {
  const db = await open();
  const r = await wrap(tx(db, "annots", "readonly").get(docId));
  return r ? r.data : { strokes: [], highlights: [], notes: [] };
}

export async function saveAnnots(docId, data) {
  await runWrite("annots", (os) => os.put({ docId, data }));
}

/* ---------- 语音音频 ---------- */

export async function putAudio(id, blob, mime) {
  await runWrite("audio", (os) => os.put({ id, blob, mime }));
}

export async function getAudio(id) {
  const db = await open();
  return wrap(tx(db, "audio", "readonly").get(id));
}

/* ---------- 书签 ---------- */

export async function getBookmarks(docId) {
  const db = await open();
  const r = await wrap(tx(db, "bookmarks", "readonly").get(docId));
  return r ? r.items : [];
}

export async function saveBookmarks(docId, items) {
  await runWrite("bookmarks", (os) => os.put({ docId, items }));
}

/* ---------- 会话 ---------- */

export async function getSession() {
  const db = await open();
  return wrap(tx(db, "session", "readonly").get("current"));
}

export async function saveSession(data) {
  await runWrite("session", (os) => os.put({ key: "current", ...data }));
}

/** 估算存储占用 */
export async function estimateSize() {
  if (navigator.storage?.estimate) {
    const { usage } = await navigator.storage.estimate();
    return usage || 0;
  }
  return 0;
}
