import * as C from '../js/core.js';
import { Database, MemoStore } from '../js/store.js';
import { SyncService } from '../js/sync.js';

const tests = [];
const test = (name, run) => tests.push([name, run]);
const json = v => JSON.stringify(v);
function equal(actual, expected, note = '') {
  if (json(actual) !== json(expected)) throw new Error(`${note} 기대 ${json(expected)} / 실제 ${json(actual)}`);
}
const ok = (v, note = '참이어야 함') => { if (!v) throw new Error(note); };
function throws(run, type) {
  try { run(); } catch (e) { ok(e instanceof type, `다른 오류: ${e}`); return; }
  throw new Error('오류가 나야 함');
}

// ---- 병합 ----
const NOW = 1_800_000_000_000;
const live = (at, content = '내용', uuid = 'a') => C.normalizeMemo({ uuid, content, createdAt: 1, updatedAt: at });
const gone = (at, base, uuid = 'a') => ({ ...live(at, '내용', uuid), deleted: true, baseUpdatedAt: base });
// 시각을 200, 300처럼 작게 적은 시험은 '지금'도 작게 잡아야 90일 규칙에 걸리지 않는다
const SMALL = 1000;
const merge = (local, ...remotes) =>
  C.mergeMemos(local, remotes, [local, ...remotes].flat().some(m => m.updatedAt > SMALL) ? NOW : SMALL);
const one = r => { equal(r.memos.length, 1); return r.memos[0]; };
const sorted = list => list.map(json).sort();

test('최신 수정이 이긴다', () => {
  equal(one(merge([live(NOW - 10, '옛것')], [live(NOW - 5, '새것')])).content, '새것');
  equal(one(merge([live(NOW - 5, '새것')], [live(NOW - 10, '옛것')])).content, '새것');
});

test('시각이 같으면 로컬을 유지한다', () => {
  equal(one(merge([live(NOW, '로컬')], [live(NOW, '원격')])).content, '로컬');
  equal(one(merge([gone(NOW, 5)], [gone(NOW, 7)])).baseUpdatedAt, 5);
});

test('시각과 내용이 같으면 그대로다', () => {
  const r = merge([live(NOW)], [live(NOW)]);
  equal(one(r), live(NOW));
  equal(r.conflicts, []);
});

test('같은 시각이면 base 와 상관없이 삭제가 이긴다', () => {
  for (const base of [null, 5]) for (const r of [merge([live(NOW)], [gone(NOW, base)]), merge([gone(NOW, base)], [live(NOW)])]) {
    ok(one(r).deleted);
    equal(r.conflicts, []);
  }
});

test('하루 넘게 미래인 원격 시각은 지금으로 보고 값은 그대로 둔다', () => {
  const future = NOW + 10 * C.DAY_MILLIS;
  equal(one(merge([live(NOW + 1, '로컬')], [live(future, '미래')])).content, '로컬');
  equal(one(merge([live(NOW - 1, '로컬')], [live(future, '미래')])), live(future, '미래'));
  equal(one(merge([live(NOW + 1, '로컬')], [live(NOW + C.DAY_MILLIS, '원격')])).content, '원격');
});

test('90일 지난 삭제 표시는 없앤다', () => {
  equal(merge([gone(NOW - C.DELETED_KEEP_MILLIS - 1, 1)]).memos, []);
  equal(merge([], [gone(NOW - C.DELETED_KEEP_MILLIS - 1, 1)]).memos, []);
  one(merge([gone(NOW - C.DELETED_KEEP_MILLIS, 1)]));
  one(merge([live(1)]));
});

test('읽은 순서와 상관없이 같고 다시 합쳐도 같다', () => {
  const x = [live(NOW - 3, 'x'), live(NOW - 9, '둘', 'b'), gone(NOW - 2, NOW - 8, 'c')];
  const y = [live(NOW - 3, 'y'), gone(NOW - 1, NOW - 9, 'b'), live(NOW - 8, '셋', 'c')];
  const z = [live(NOW - 4, 'z'), live(NOW - 5, '셋 수정', 'c')];
  const orders = [[x, y, z], [x, z, y], [y, x, z], [y, z, x], [z, x, y], [z, y, x]];
  const results = orders.map(o => C.mergeMemos([], o, NOW));
  equal(results[0].conflicts.length, 1);
  for (const r of results) {
    equal(C.memosJson(r.memos), C.memosJson(results[0].memos));
    equal(sorted(r.conflicts), sorted(results[0].conflicts));
  }
  const again = C.mergeMemos(results[0].memos, orders[0], NOW, results[0].conflicts);
  equal(C.memosJson(again.memos), C.memosJson(results[0].memos));
  equal(sorted(again.conflicts), sorted(results[0].conflicts));
});

test('삭제한 기기가 못 본 수정이 있으면 충돌이고 메모는 남는다', () => {
  const l = live(200, '고침');
  for (const at of [150, 300]) {
    const other = merge([l], [gone(at, 100)]);
    equal(one(other), l);
    equal(other.conflicts, [{ uuid: 'a', deletedAt: at, deletedBase: 100, editedAt: 200, deletedHere: false }]);
    const here = merge([gone(at, 100)], [l]);
    equal(one(here), l);
    equal(here.conflicts, [{ uuid: 'a', deletedAt: at, deletedBase: 100, editedAt: 200, deletedHere: true }]);
  }
});

test('삭제할 때 본 내용이면 충돌 없이 지운다', () => {
  for (const at of [100, 99]) {
    const r = merge([live(at)], [gone(300, 100)]);
    ok(one(r).deleted);
    equal(r.conflicts, []);
  }
});

test('base 가 없으면 시각으로만 정한다', () => {
  ok(!one(merge([live(200)], [gone(199, null)])).deleted);
  ok(one(merge([live(200)], [gone(201, null)])).deleted);
  equal(merge([live(200)], [gone(199, null)]).conflicts, []);
});

test('삭제 표시가 여럿이면 모두 견준다', () => {
  const r = merge([live(200)], [gone(300, 100)], [gone(250, 200)]);
  equal(one(r).updatedAt, 250);
  equal(r.conflicts, []);
});

test('[유지] 결과는 원래 삭제 표시와 다시 합쳐도 남는다', () => {
  const [l, t] = [live(200, '고침'), gone(300, 100)];
  const kept = C.resolveConflict(l, merge([l], [t]).conflicts[0], true);
  equal(kept, { ...l, updatedAt: 301 });
  const r = C.mergeMemos([kept], [[t]], SMALL, [], new Set([C.decisionKey('a', 300)]));
  equal(one(r), kept);
  equal(r.conflicts, []);
  equal(one(merge([kept], [t])), kept);
});

test('[삭제] 결과는 원래 메모와 합쳐도 지워진다', () => {
  const [l, t] = [live(200, '고침'), gone(300, 100)];
  const d = C.resolveConflict(l, merge([l], [t]).conflicts[0], false);
  equal([d.deleted, d.updatedAt, d.baseUpdatedAt], [true, 301, 200]);
  for (const r of [merge([d], [l]), merge([l], [d]), merge([l], [d], [t])]) {
    equal(one(r), d);
    equal(r.conflicts, []);
  }
});

test('이미 정한 삭제 표시는 다시 묻지 않는다', () => {
  const decided = new Set([C.decisionKey('a', 300)]);
  const run = (at, t) => C.mergeMemos([live(at)], [[t]], SMALL, [], decided);
  equal(run(301, gone(300, 100)).conflicts, []);
  ok(one(run(299, gone(300, 100))).deleted);
  ok(one(run(300, gone(300, 100))).deleted);
  equal(run(301, gone(400, 100)).conflicts.length, 1, '새 삭제 표시는 묻는다');
});

test('다른 기기에서 정하면 대기가 풀린다', () => {
  for (const keep of [true, false]) {
    const [l, t] = [live(200, '고침'), gone(300, 100)];
    const onA = merge([t], [l]);
    const byB = C.resolveConflict(l, merge([l], [t]).conflicts[0], keep);
    const after = C.mergeMemos(onA.memos, [[byB]], SMALL, onA.conflicts);
    equal(after.conflicts, []);
    equal(one(after), byB);
    equal(after.settled.length, keep ? 1 : 0);
    const again = C.mergeMemos(after.memos, [[byB]], SMALL, after.conflicts, new Set(after.settled));
    equal(again.conflicts, []);
    equal(one(again), byB);
  }
});

test('삭제 표시가 어디에도 없으면 대기가 풀린다', () => {
  const w = merge([live(200)], [gone(300, 100)]);
  equal(C.mergeMemos(w.memos, [[live(200)]], SMALL, w.conflicts).conflicts, []);
});

test('이 기기에서 지운 충돌은 여러 번 합쳐도 남는다', () => {
  const l = live(200, '고침');
  let r = merge([gone(300, 100)], [l]);
  for (let i = 0; i < 5; i++) {
    r = C.mergeMemos(r.memos, [[l]], SMALL, r.conflicts);
    equal(r.conflicts, [{ uuid: 'a', deletedAt: 300, deletedBase: 100, editedAt: 200, deletedHere: true }]);
    equal(one(r), l);
  }
});

test('두 기기가 동시에 다르게 정하면 삭제로 모인다', () => {
  const l = live(200);
  const c = merge([l], [gone(300, 100)]).conflicts[0];
  const [kept, deleted] = [C.resolveConflict(l, c, true), C.resolveConflict(l, c, false)];
  equal(kept.updatedAt, deleted.updatedAt);
  const decided = new Set([C.decisionKey('a', 300)]);
  equal(one(C.mergeMemos([kept], [[deleted]], SMALL, [], decided)), deleted);
  equal(one(C.mergeMemos([deleted], [[kept]], SMALL, [], decided)), deleted);
});

test('기기 3대가 무작위로 써도 같은 상태로 모이고 더 쓰지 않는다 (300회)', () => {
  let totalConflicts = 0;
  for (let seed = 1; seed <= 300; seed++) {
    let s = seed * 2654435761 >>> 0;
    const rnd = n => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n; };
    let now = NOW;
    const devices = [0, 1, 2].map(() => ({ memos: [], conflicts: [], decided: new Set(), file: '[]', writes: 0 }));
    const sync = d => {
      const others = devices.filter(o => o !== d);
      if (rnd(2)) others.reverse();
      const r = C.mergeMemos(d.memos, others.map(o => JSON.parse(o.file)), now, d.conflicts, d.decided);
      [d.memos, d.conflicts] = [r.memos, r.conflicts];
      r.settled.forEach(k => d.decided.add(k));
      const file = C.memosJson(d.memos);
      if (file !== d.file) { d.file = file; d.writes++; }
    };
    const resolve = d => {
      const c = d.conflicts[rnd(d.conflicts.length)];
      totalConflicts++;
      d.memos = d.memos.map(m => m.uuid === c.uuid ? C.resolveConflict(m, c, rnd(2) === 0) : m);
      d.conflicts = d.conflicts.filter(x => x !== c);
      d.decided.add(C.decisionKey(c.uuid, c.deletedAt));
    };
    for (let step = 0; step < 80; step++) {
      now += 10;
      const d = devices[rnd(3)];
      const lives = d.memos.filter(m => !m.deleted);
      const pick = lives.length ? lives[rnd(lives.length)] : null;
      const act = rnd(6);
      if (act === 0) d.memos = [...d.memos, live(now, `새 ${step}`, `m${step}`)];
      else if (act === 1 && pick) d.memos = d.memos.map(m => m === pick ? { ...m, content: `고침 ${step}`, updatedAt: now } : m);
      else if (act === 2 && pick) {
        d.memos = d.memos.map(m => m === pick ? { ...m, deleted: true, baseUpdatedAt: m.updatedAt, updatedAt: now } : m);
        d.conflicts = d.conflicts.filter(c => c.uuid !== pick.uuid);
      } else if (act === 3 && d.conflicts.length) resolve(d);
      else sync(d);
    }
    for (let round = 0; round < 60; round++) {
      devices.forEach(sync);
      const w = devices.find(d => d.conflicts.length);
      if (w) resolve(w);
      now += 10;
    }
    for (const d of devices) {
      equal(d.conflicts, [], `seed ${seed}`);
      equal(d.file, devices[0].file, `seed ${seed}`);
    }
    const writes = devices.map(d => d.writes);
    for (let i = 0; i < 5; i++) devices.forEach(sync);
    equal(devices.map(d => d.writes), writes, `seed ${seed}`);
  }
  ok(totalConflicts > 100, '충돌이 충분히 일어나야 의미 있는 시험이다');
});

// ---- 파일 형식 ----
const EXAMPLE = '{"schemaVersion":1,"deviceId":"11111111-2222-3333-4444-555555555555","deviceName":"Galaxy","writtenAt":1766000000000,"memos":[{"uuid":"aaaaaaaa-0000-0000-0000-000000000001","content":"장보기","isChecked":false,"date":"2026-12-20","time":"18:30","quadrant":"NOT_URGENT_IMPORTANT","tag":"장보기","isPinned":true,"repeatRule":"WEEKLY","reminderMinutesBefore":30,"createdAt":1765900000000,"updatedAt":1765950000000,"deleted":false,"baseUpdatedAt":null}]}';

test('규격 9번 예시 파일을 읽고 똑같이 쓴다', () => {
  const f = C.parseSyncFile(EXAMPLE);
  equal([f.deviceName, f.memos.length, f.memos[0].quadrant, f.memos[0].reminderMinutesBefore], ['Galaxy', 1, 'NOT_URGENT_IMPORTANT', 30]);
  equal(C.buildSyncFile(f.deviceId, f.deviceName, f.writtenAt, C.memosJson(f.memos)), EXAMPLE);
});

test('구버전 파일: 없는 필드는 null, 모르는 필드는 무시', () => {
  const m = C.parseSyncFile('{"schemaVersion":1,"새것":[1],"memos":[{"uuid":"a","updatedAt":5,"deleted":true,"색":"빨강"}]}').memos[0];
  equal([m.baseUpdatedAt, m.date, m.tag, m.deleted, '색' in m], [null, null, null, true, false]);
});

test('깨진 파일과 높은 버전을 구분한다', () => {
  for (const bad of ['', '{"schemaVersion":1,"memos":[{"uuid":"a",', '[]', 'null']) throws(() => C.parseSyncFile(bad), SyntaxError);
  throws(() => C.parseSyncFile('{"schemaVersion":2,"memos":"다른 형식"}'), C.UnsupportedVersionError);
});

// ---- 반복과 목록 ----
test('반복 다음 회차 (말일, 윤년 포함)', () => {
  for (const [from, rule, today, expected] of [
    ['2026-12-20', 'DAILY', '2026-12-20', '2026-12-21'], ['2026-12-25', 'DAILY', '2026-12-20', '2026-12-26'],
    ['2026-12-01', 'DAILY', '2026-12-20', '2026-12-20'], ['2026-12-01', 'WEEKLY', '2026-12-20', '2026-12-22'],
    ['2026-12-20', 'WEEKLY', '2026-12-20', '2026-12-27'], ['2027-01-31', 'MONTHLY', '2027-01-31', '2027-02-28'],
    ['2028-01-31', 'MONTHLY', '2028-01-31', '2028-02-29'], ['2028-02-29', 'MONTHLY', '2029-02-01', '2029-02-28'],
    ['2027-01-31', 'MONTHLY', '2027-03-05', '2027-03-31'], ['2026-12-31', 'MONTHLY', '2026-12-31', '2027-01-31']
  ]) equal(C.nextOccurrence(from, rule, today), expected, `${from} ${rule} ${today}`);
});

test('정렬: 고정, 날짜, 시간, 최신 생성, 완료는 아래로', () => {
  const m = (uuid, o = {}) => C.normalizeMemo({ uuid, ...o });
  const list = [m('늦게', { date: '2026-12-20', time: '18:00' }), m('시간없음', { date: '2026-12-20' }), m('일찍', { date: '2026-12-20', time: '09:00' }),
    m('고정', { date: '2026-12-25', isPinned: true }), m('옛', { createdAt: 1 }), m('새', { createdAt: 2 }), m('끝', { date: '2026-12-20', time: '08:00', isChecked: true })];
  equal(C.sortMemos(list, 'BOTTOM').map(x => x.uuid), ['고정', '일찍', '늦게', '시간없음', '새', '옛', '끝']);
  equal(C.sortMemos(list)[1].uuid, '끝');
});

test('메모 탭은 메모만 보이고 검색은 할 일까지 찾는다', () => {
  const list = [{ uuid: '1', content: '우유 메모' }, { uuid: '2', content: '우유 사기', date: '2026-12-20' }, { uuid: '3', content: '기타', tag: '우유' }].map(C.normalizeMemo);
  equal(C.memoTab(list, '', false).length, 2);
  equal(C.memoTab(list, '우유', false).length, 3);
  equal(C.memoTab(list, '우유', true).length, 0);
});

// ---- 저장과 폴더 동기화 (브라우저 안의 시험용 폴더를 쓴다) ----
const root = await navigator.storage.getDirectory();
const runId = 'test-' + crypto.randomUUID().slice(0, 8);
let tick = NOW;
const clock = () => tick += 10;
const dbNames = [];
async function openStore(name) {
  const full = `${runId}-${name}`;
  if (!dbNames.includes(full)) dbNames.push(full);
  return MemoStore.load(await Database.open(full), clock);
}
const makeFolder = async name => (await root.getDirectoryHandle(runId, { create: true })).getDirectoryHandle(name, { create: true });
const put = async (dir, name, content) => {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await w.write(content);
  await w.close();
};
async function dump(dir) {
  const out = {};
  for await (const [name, h] of dir.entries()) out[name] = await (await h.getFile()).text();
  return Object.fromEntries(Object.entries(out).sort());
}
async function startSync(store, dir) {
  const s = new SyncService(store, { clock });
  await s.configure(dir, true);
  return s;
}

test('저장한 것을 다시 연다', async () => {
  const a = await openStore('a');
  const memo = a.add({ content: '가\n나 "따옴표"' });
  a.remove([a.add({ content: '지움' }).uuid]);
  await a.saved;
  const b = await openStore('a');
  equal(b.deviceId, a.deviceId);
  equal(C.memosJson(b.all()), C.memosJson(a.all()));
  equal(b.live(), [memo]);
});

test('삭제와 실행 취소는 규격대로 적는다', async () => {
  const a = await openStore('b');
  const memo = a.add({ content: '가' });
  a.remove([memo.uuid]);
  const t = a.find(memo.uuid);
  equal([t.deleted, t.baseUpdatedAt], [true, memo.updatedAt]);
  a.undoRemove(memo.uuid);
  const back = a.find(memo.uuid);
  equal([back.deleted, back.baseUpdatedAt], [false, null]);
  ok(back.updatedAt > t.updatedAt);
});

test('반복 할 일을 체크하면 다음 회차로 옮긴다', async () => {
  const a = await openStore('c');
  const r = a.add({ content: '약', date: '2026-12-20', repeatRule: 'DAILY' });
  const o = a.add({ content: '한 번', date: '2026-12-20' });
  a.toggle(r.uuid, '2026-12-20');
  a.toggle(o.uuid, '2026-12-20');
  equal([a.find(r.uuid).date, a.find(r.uuid).isChecked, a.find(o.uuid).isChecked], ['2026-12-21', false, true]);
  ok(a.find(r.uuid).updatedAt > r.updatedAt);
});

test('두 기기가 폴더로 주고받고, 바뀐 것이 없으면 쓰지 않는다', async () => {
  const dir = await makeFolder('pair');
  const [a, b] = [await openStore('d'), await openStore('e')];
  a.add({ content: '가' });
  const sa = await startSync(a, dir);
  const sb = await startSync(b, dir);
  equal(b.live().map(m => m.content), ['가']);
  b.update(b.live()[0].uuid, { content: '나' });
  await sb.run(); await sa.run(); await sb.run();
  equal(a.live().map(m => m.content), ['나']);
  const before = await dump(dir);
  equal(Object.keys(before).length, 2);
  for (let i = 0; i < 3; i++) { await sa.run(); await sb.run(); }
  await a.saved;
  const restarted = await startSync(await openStore('d'), dir);
  equal(await dump(dir), before, '다시 켜도 쓰지 않는다');
  equal(sa.status.remoteFiles, 1);
  [sa, sb, restarted].forEach(s => s.dispose());
});

test('다른 기기 파일은 건드리지 않고, 읽을 수 없는 것은 건너뛴다', async () => {
  const dir = await makeFolder('skip');
  const a = await openStore('f');
  a.add({ content: '가' });
  const files = {
    'locknote-android-11111111.json': '{"schemaVersion":1,"deviceId":"11111111-0","memos":[{"uuid":"p","content":"폰","updatedAt":5}]}',
    'locknote-android-22222222.json': '{"schemaVersion":2,"deviceId":"2","memos":[]}',
    'locknote-android-33333333.json': '{"schemaVersion":1,"deviceId":"3333',
    'locknote-windows-copy (1).json': `{"schemaVersion":1,"deviceId":"${a.deviceId}","memos":[{"uuid":"x","content":"내 복사본","updatedAt":5}]}`,
    '메모.json': '{"schemaVersion":1,"deviceId":"z","memos":[{"uuid":"z","content":"남","updatedAt":5}]}'
  };
  for (const [n, t] of Object.entries(files)) await put(dir, n, t);
  const s = await startSync(a, dir);
  equal(a.live().map(m => m.content).sort(), ['가', '폰']);
  equal([s.status.remoteFiles, s.status.error], [1, null]);
  ok(s.status.notice.includes('지원하지 않는 버전'));
  const after = await dump(dir);
  for (const [n, t] of Object.entries(files)) equal(after[n], t, n);
  equal(Object.keys(after).length, 6);
  equal(C.parseSyncFile(after[s.ownName]).memos.length, 2);
  s.dispose();
});

test('상대 파일이 쓰는 도중이어도 충돌 대기가 풀리지 않고, [유지]하면 끝난다', async () => {
  const dir = await makeFolder('conflict');
  const a = await openStore('g');
  const m = a.add({ content: '가' });
  a.update(m.uuid, { content: '고침' });
  const good = C.buildSyncFile('11111111-0', '폰', 1, C.memosJson([{ ...m, deleted: true, baseUpdatedAt: m.updatedAt, updatedAt: m.updatedAt + 1 }]));
  await put(dir, 'locknote-android-11111111.json', good);
  const s = await startSync(a, dir);
  equal(a.conflicts.map(c => c.deletedHere), [false]);
  await put(dir, 'locknote-android-11111111.json', good.slice(0, 40));
  await s.run();
  equal(a.conflicts.length, 1);
  await a.saved;
  equal((await openStore('g')).conflicts.length, 1, '다시 켜도 남는다');
  await put(dir, 'locknote-android-11111111.json', good);
  a.resolve(a.conflicts[0], true);
  await s.run();
  equal([a.conflicts.length, a.live()[0].content], [0, '고침']);
  s.dispose();
});

test('폴더가 없으면 오류만 알리고, 돌아오면 이어서 한다', async () => {
  const dir = await makeFolder('lost');
  const parent = await root.getDirectoryHandle(runId);
  const a = await openStore('h');
  a.add({ content: '가' });
  await parent.removeEntry('lost', { recursive: true });
  const s = await startSync(a, dir);
  ok(s.status.error, '오류가 표시되어야 함');
  await makeFolder('lost');
  await s.run();
  equal([s.status.error, Object.keys(await dump(dir)).length], [null, 1]);
  s.dispose();
});

test('바꾸면 1초 뒤 저절로 쓴다', async () => {
  const dir = await makeFolder('auto');
  const a = await openStore('i');
  const s = await startSync(a, dir);
  a.add({ content: '자동' });
  await new Promise(r => setTimeout(r, 2500));
  equal(C.parseSyncFile((await dump(dir))[s.ownName]).memos.map(m => m.content), ['자동']);
  s.dispose();
});

const lines = [];
let failed = 0;
for (const [name, run] of tests) {
  try { await run(); lines.push(`통과  ${name}`); } catch (e) { failed++; lines.push(`실패  ${name}\n      ${e.stack ?? e}`); }
}
// 이 시험이 만든 임시 폴더와 저장소만 치운다
await root.removeEntry(runId, { recursive: true }).catch(() => {});
dbNames.forEach(n => indexedDB.deleteDatabase(n));
document.getElementById('log').textContent = lines.join('\n');
document.getElementById('summary').textContent = `끝: 통과 ${tests.length - failed}, 실패 ${failed}`;
