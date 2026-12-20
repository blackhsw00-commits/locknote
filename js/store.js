// 이 브라우저에 저장하는 전체 메모와 충돌 정보. 충돌과 결정 기록, 설정은 동기화하지 않는다.
import { decisionKey, isExpired, memoJson, mergeMemos, nextOccurrence, normalizeMemo, resolveConflict, sameMemo } from './core.js';

/** IndexedDB 를 열쇠-값 저장소로만 쓴다. 한 번의 저장은 전부 되거나 전부 안 된다. */
export class Database {
  static open(name) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => resolve(new Database(request.result));
      request.onerror = () => reject(request.error);
    });
  }

  constructor(db) { this.db = db; }

  get(key) {
    return new Promise((resolve, reject) => {
      const request = this.db.transaction('kv').objectStore('kv').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  set(key, value) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('kv', 'readwrite', { durability: 'strict' });
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
}

const conflictsKey = list => JSON.stringify(list.map(c => [c.uuid, c.deletedAt, c.deletedBase, c.editedAt, c.deletedHere]).sort());

/** 'change' 는 무엇이든 바뀌었을 때, 'local' 은 사용자가 이 기기에서 바꾸었을 때(동기화 예약용) 온다. */
export class MemoStore extends EventTarget {
  static async load(db, clock = Date.now) {
    const data = await db.get('data');
    const store = new MemoStore(db, data ?? { deviceId: crypto.randomUUID(), memos: [], conflicts: [], decisions: [] }, clock);
    if (!data) await store.save();
    return store;
  }

  constructor(db, data, clock) {
    super();
    this.db = db;
    this.clock = clock;
    this.deviceId = data.deviceId;
    const now = clock();
    this.memos = new Map(data.memos.map(normalizeMemo).filter(m => m && !isExpired(m, now)).map(m => [m.uuid, m]));
    this.conflicts = data.conflicts;
    this.decisions = new Set(data.decisions);
    /** 저장하지 못했을 때의 안내 문구 */
    this.problem = null;
  }

  async save() {
    try {
      await this.db.set('data', {
        deviceId: this.deviceId, memos: [...this.memos.values()], conflicts: this.conflicts, decisions: [...this.decisions]
      });
      this.problem = null;
    } catch (e) {
      this.problem = '이 브라우저에 저장하지 못했습니다: ' + (e?.message ?? e);
      this.dispatchEvent(new Event('problem'));
    }
  }

  changed(byUser) {
    this.saved = this.save();
    this.dispatchEvent(new Event('change'));
    if (byUser) this.dispatchEvent(new Event('local'));
  }

  all() { return [...this.memos.values()]; }
  live() { return this.all().filter(m => !m.deleted); }
  find(uuid) { return this.memos.get(uuid) ?? null; }

  /** 새로 만든다. uuid 와 시각은 여기서 채운다. */
  add(draft) {
    const now = this.clock();
    const memo = normalizeMemo({ ...draft, uuid: crypto.randomUUID(), createdAt: now, updatedAt: now, deleted: false });
    this.memos.set(memo.uuid, memo);
    this.changed(true);
    return memo;
  }

  /** revive: 그 사이 다른 기기에서 지워졌어도 입력한 내용을 버리지 않고 되살려 적는다. */
  update(uuid, patch, { revive = false } = {}) {
    const old = this.find(uuid);
    if (!old || (old.deleted && !revive)) return;
    const next = { ...old, ...patch, deleted: false, baseUpdatedAt: null };
    if (sameMemo(old, next)) return;
    this.memos.set(uuid, normalizeMemo({ ...next, updatedAt: this.clock() }));
    this.changed(true);
  }

  /** 반복 할 일은 체크하는 대신 다음 회차로 옮긴다(규격 8번). */
  toggle(uuid, today) {
    const m = this.find(uuid);
    if (!m) return;
    this.update(uuid, m.repeatRule && !m.isChecked
      ? { date: nextOccurrence(m.date ?? today, m.repeatRule, today) }
      : { isChecked: !m.isChecked });
  }

  remove(uuids) {
    const now = this.clock();
    const gone = uuids.map(u => this.find(u)).filter(m => m && !m.deleted);
    if (!gone.length) return;
    for (const m of gone) this.memos.set(m.uuid, { ...m, deleted: true, updatedAt: now, baseUpdatedAt: m.updatedAt });
    this.conflicts = this.conflicts.filter(c => !gone.some(m => m.uuid === c.uuid));
    this.changed(true);
  }

  undoRemove(uuid) {
    const m = this.find(uuid);
    if (!m?.deleted) return;
    this.memos.set(uuid, { ...m, deleted: false, baseUpdatedAt: null, updatedAt: this.clock() });
    this.changed(true);
  }

  resolve(conflict, keep) {
    if (!this.conflicts.some(c => c.uuid === conflict.uuid && c.deletedAt === conflict.deletedAt)) return;
    const live = this.find(conflict.uuid);
    if (live && !live.deleted) this.memos.set(live.uuid, resolveConflict(live, conflict, keep));
    this.decisions.add(decisionKey(conflict.uuid, conflict.deletedAt));
    this.conflicts = this.conflicts.filter(c => c.uuid !== conflict.uuid);
    this.changed(true);
  }

  /** 다른 기기의 파일들을 합치고, 합친 전체 상태를 돌려준다. */
  merge(remoteFiles) {
    const r = mergeMemos(this.all(), remoteFiles, this.clock(), this.conflicts, this.decisions);
    const changed = r.memos.length !== this.memos.size || r.settled.length > 0
      || conflictsKey(r.conflicts) !== conflictsKey(this.conflicts)
      || r.memos.some(m => { const old = this.memos.get(m.uuid); return old !== m && (!old || memoJson(old) !== memoJson(m)); });
    if (changed) {
      this.memos = new Map(r.memos.map(m => [m.uuid, m]));
      this.conflicts = r.conflicts;
      for (const key of r.settled) this.decisions.add(key);
      this.changed(false);
    }
    return this.all();
  }
}
