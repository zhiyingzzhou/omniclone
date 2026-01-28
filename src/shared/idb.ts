/**
 * 仅用于“导出大文件”的临时存储：
 * - MV3 Service Worker 里没有 DOM，因此也没有 `URL.createObjectURL`
 * - 我们把 Blob 先写入 IndexedDB，再让 Offscreen Document 读取并生成 blob URL
 *
 * 注意：这是一个很小的封装（避免引入额外依赖），并且只管理一个 object store。
 */

const DB_NAME = "omniclone";
const DB_VERSION = 1;
const STORE_EXPORTS = "exports";

export type ExportRecord = {
  id: string;
  createdAt: number;
  filename: string;
  blob: Blob;
};

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_EXPORTS)) {
        db.createObjectStore(STORE_EXPORTS, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("indexedDB.open 失败"));
  });
}

/** 把 IDBRequest 包装成 Promise，避免回调地狱。 */
function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IDB request 失败"));
  });
}

/** 等待 transaction 完成（确保数据真正落盘/删除）。 */
async function commitTx(tx: IDBTransaction): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("IDB tx abort"));
    tx.onerror = () => reject(tx.error || new Error("IDB tx error"));
  });
}

/** 写入一条导出记录（包含 Blob）。 */
export async function putExportRecord(record: ExportRecord): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_EXPORTS, "readwrite");
  const store = tx.objectStore(STORE_EXPORTS);
  await reqToPromise(store.put(record));
  await commitTx(tx);
}

/** 读取一条导出记录（不存在返回 undefined）。 */
export async function getExportRecord(id: string): Promise<ExportRecord | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE_EXPORTS, "readonly");
  const store = tx.objectStore(STORE_EXPORTS);
  return (await reqToPromise(store.get(id))) as ExportRecord | undefined;
}

/** 删除一条导出记录（不存在也不会报错）。 */
export async function deleteExportRecord(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_EXPORTS, "readwrite");
  const store = tx.objectStore(STORE_EXPORTS);
  await reqToPromise(store.delete(id));
  await commitTx(tx);
}
