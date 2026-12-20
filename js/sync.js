// 동기화 폴더를 지켜보며 합치고, 내용이 달라졌을 때만 자기 파일을 쓴다. 다른 기기의 파일은 읽기만 한다.
import { buildSyncFile, memosJson, parseSyncFile, UnsupportedVersionError } from './core.js';

const DEBOUNCE = 1000;
const PERIOD = 30000;

export class SyncService extends EventTarget {
  constructor(store, { deviceName = 'PC', clock = Date.now } = {}) {
    super();
    this.store = store;
    this.clock = clock;
    this.deviceName = deviceName;
    this.ownName = `locknote-windows-${store.deviceId.slice(0, 8)}.json`;
    /** needsPermission: 브라우저가 폴더 접근을 다시 물어봐야 하는 상태 */
    this.status = { lastSyncAt: null, remoteFiles: 0, error: null, notice: null, needsPermission: false };
    this.folder = null;
    this.queue = Promise.resolve();
    this.waiting = 0;
    this.onLocal = () => this.schedule();
    store.addEventListener('local', this.onLocal);
  }

  /** 폴더(FileSystemDirectoryHandle)를 정하고 켜거나 끈다. 켜면 곧바로 한 번 동기화한다. */
  configure(folder, enabled) {
    this.stop();
    this.folder = enabled ? folder : null;
    this.cache = new Map();
    this.lastMemos = null;
    this.setStatus({ error: null, notice: null, needsPermission: false });
    if (!this.folder) return this.queue;
    this.timer = setInterval(() => this.waiting || this.run(), PERIOD);
    this.observe();
    return this.run();
  }

  stop() {
    this.folder = null;
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.observer?.disconnect();
    this.observer = null;
  }

  schedule() {
    if (!this.folder) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.run(), DEBOUNCE);
  }

  /** 한 번에 하나씩만 돈다. */
  run() {
    this.waiting++;
    this.queue = this.queue.then(() => this.runOnce()).finally(() => { this.waiting--; });
    return this.queue;
  }

  async observe() {
    // 새 브라우저에만 있는 기능이다. 없거나 안 되는 폴더면 30초 타이머로만 확인한다
    if (!('FileSystemObserver' in self)) return;
    const folder = this.folder;
    const observer = new FileSystemObserver(records => {
      if (records.some(r => r.relativePathComponents?.at(-1) !== this.ownName)) this.schedule();
    });
    try {
      await observer.observe(folder);
      if (this.folder === folder) this.observer = observer; else observer.disconnect();
    } catch { observer.disconnect(); }
  }

  async runOnce() {
    const folder = this.folder;
    if (!folder) return;
    try {
      if (folder.queryPermission && await folder.queryPermission({ mode: 'readwrite' }) !== 'granted') {
        this.setStatus({ needsPermission: true });
        return;
      }
      const { files, notice } = await this.readRemotes(folder);
      if (this.folder !== folder) return;
      const memos = memosJson(this.store.merge(files.map(f => f.memos)));
      await this.writeOwn(folder, memos);
      if (this.folder !== folder) return;
      this.setStatus({ lastSyncAt: this.clock(), remoteFiles: files.length, error: null, notice, needsPermission: false });
    } catch (e) {
      // 폴더가 잠시 사라져도 앱은 계속 돌고, 다음 주기에 다시 해 본다
      if (this.folder !== folder) return;
      this.setStatus(e?.name === 'NotAllowedError' ? { needsPermission: true } : {
        error: e?.name === 'NotFoundError' ? '동기화 폴더를 찾을 수 없습니다. Google Drive가 켜져 있는지 확인해 주세요.' : String(e?.message ?? e)
      });
    }
  }

  async readRemotes(folder) {
    const files = [];
    const notices = [];
    const seen = new Set();
    for await (const [name, handle] of folder.entries()) {
      if (handle.kind !== 'file' || !/^locknote-.*\.json$/i.test(name) || name.toLowerCase() === this.ownName.toLowerCase()) continue;
      seen.add(name);
      let cached = this.cache.get(name);
      try {
        const file = await handle.getFile();
        if (!cached || cached.modified !== file.lastModified || cached.size !== file.size) {
          cached = { modified: file.lastModified, size: file.size, data: parseSyncFile(await file.text()) };
          this.cache.set(name, cached);
        }
      } catch (e) {
        if (e?.name === 'NotAllowedError') throw e;
        if (e instanceof UnsupportedVersionError) {
          notices.push(`${name}: ${e.message}`);
          this.cache.delete(name);
          continue;
        }
        // 쓰는 도중일 수 있다. 다음 주기에 다시 읽고, 그때까지는 앞서 읽은 내용을 쓴다
        notices.push(`${name}: 읽지 못해 다음에 다시 시도합니다`);
        if (!cached) continue;
      }
      if (cached.data.deviceId.toLowerCase() !== this.store.deviceId.toLowerCase()) files.push(cached.data);
    }
    for (const name of this.cache.keys()) if (!seen.has(name)) this.cache.delete(name);
    return { files, notice: notices.join('\n') || null };
  }

  async writeOwn(folder, memos) {
    let handle = null;
    try { handle = await folder.getFileHandle(this.ownName); } catch (e) { if (e?.name !== 'NotFoundError') throw e; }
    if (handle && this.lastMemos === null) {
      // 앱을 새로 연 뒤 처음이면 지난번에 쓴 파일과 견준다
      try { this.lastMemos = memosJson(parseSyncFile(await (await handle.getFile()).text()).memos); } catch { /* 새로 쓴다 */ }
    }
    if (handle && this.lastMemos === memos) return;
    handle ??= await folder.getFileHandle(this.ownName, { create: true });
    // createWritable 은 임시 파일(.crswap)에 쓰고 close 할 때 한꺼번에 바꾼다
    const stream = await handle.createWritable();
    try {
      await stream.write(buildSyncFile(this.store.deviceId, this.deviceName, this.clock(), memos));
      await stream.close();
    } catch (e) {
      await stream.abort().catch(() => {});
      throw e;
    }
    this.lastMemos = memos;
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.dispatchEvent(new Event('status'));
  }

  dispose() {
    this.stop();
    this.store.removeEventListener('local', this.onLocal);
  }
}
