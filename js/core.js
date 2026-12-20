// 동기화 규격 v1 의 순수 로직. 폰 앱의 mergeMemos / resolveConflict / nextOccurrence 와 같은 결과를 내야 한다.

export const DAY_MILLIS = 24 * 60 * 60 * 1000;
export const DELETED_KEEP_MILLIS = 90 * DAY_MILLIS;
export const SCHEMA_VERSION = 1;
export const QUADRANTS = ['URGENT_IMPORTANT', 'URGENT_NOT_IMPORTANT', 'NOT_URGENT_IMPORTANT', 'NOT_URGENT_NOT_IMPORTANT'];
export const REPEAT_RULES = ['DAILY', 'WEEKLY', 'MONTHLY'];

const text = v => typeof v === 'string' ? v : null;
const int = v => Number.isSafeInteger(v) ? v : null;
const choice = (v, list) => list.includes(v) ? v : null;

/** 규격 7번의 필드만, 규격 2번의 순서로 담는다. 모르는 필드는 버리고 없는 필드는 null 로 채운다. uuid 가 없으면 null. */
export function normalizeMemo(o) {
  if (!o || typeof o !== 'object' || !text(o.uuid)) return null;
  const deleted = o.deleted === true;
  return {
    uuid: o.uuid,
    content: text(o.content) ?? '',
    isChecked: o.isChecked === true,
    date: text(o.date),
    time: text(o.time),
    quadrant: choice(o.quadrant, QUADRANTS),
    tag: text(o.tag),
    isPinned: o.isPinned === true,
    repeatRule: choice(o.repeatRule, REPEAT_RULES),
    reminderMinutesBefore: int(o.reminderMinutesBefore),
    createdAt: int(o.createdAt) ?? 0,
    updatedAt: int(o.updatedAt) ?? 0,
    deleted,
    baseUpdatedAt: deleted ? int(o.baseUpdatedAt) : null
  };
}

export class UnsupportedVersionError extends Error {
  constructor(version) { super(`지원하지 않는 버전(${version})`); }
}

/** 깨진 파일이면 SyntaxError, 버전이 높으면 UnsupportedVersionError. */
export function parseSyncFile(json) {
  const root = JSON.parse(json.replace(/^\uFEFF/, ''));
  if (!root || typeof root !== 'object' || !Number.isInteger(root.schemaVersion)) throw new SyntaxError('동기화 파일 형식이 아님');
  if (root.schemaVersion > SCHEMA_VERSION) throw new UnsupportedVersionError(root.schemaVersion);
  if (!Array.isArray(root.memos)) throw new SyntaxError('memos 없음');
  return {
    deviceId: text(root.deviceId) ?? '',
    deviceName: text(root.deviceName) ?? '',
    writtenAt: int(root.writtenAt) ?? 0,
    memos: root.memos.map(normalizeMemo).filter(Boolean)
  };
}

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export const memoJson = memo => JSON.stringify(normalizeMemo(memo));
export const sameMemo = (a, b) => memoJson(a) === memoJson(b);

/** uuid 순으로 정렬한 memos 배열. 직전에 쓴 내용과 견줄 때도 이것을 쓴다. */
export const memosJson = memos =>
  JSON.stringify([...memos].sort((a, b) => compareText(a.uuid, b.uuid)).map(normalizeMemo));

export const buildSyncFile = (deviceId, deviceName, writtenAt, memos) =>
  `{"schemaVersion":1,"deviceId":${JSON.stringify(deviceId)},"deviceName":${JSON.stringify(deviceName)},"writtenAt":${writtenAt},"memos":${memos}}`;

/** 이미 정한 충돌을 Set 에 담을 때의 열쇠. */
export const decisionKey = (uuid, deletedAt) => `${uuid}|${deletedAt}`;

export const isExpired = (memo, now) => memo.deleted && memo.updatedAt < now - DELETED_KEEP_MILLIS;

/**
 * 규격 4~5번. 충돌은 {uuid, deletedAt, deletedBase, editedAt, deletedHere}.
 * waiting 은 이 기기에서 대기 중인 충돌, decided 는 이미 정한 충돌(decisionKey)의 Set.
 * 결과의 settled 는 다른 기기에서 정해져 저절로 풀린 충돌(decisionKey)이다.
 */
export function mergeMemos(local, remoteFiles, now, waiting = [], decided = new Set()) {
  const records = new Map();
  const put = (memo, at, here) => {
    if (!records.has(memo.uuid)) records.set(memo.uuid, []);
    records.get(memo.uuid).push({ memo, at, here });
  };
  for (const m of local) put(m, m.updatedAt, true);
  // 하루 넘게 미래인 원격 값은 지금으로 보고 견준다
  for (const file of remoteFiles) for (const m of file) put(m, m.updatedAt > now + DAY_MILLIS ? now : m.updatedAt, false);

  const waits = new Map(waiting.map(w => [w.uuid, w]));
  const conflicts = [];
  const settled = [];
  const memos = [];
  for (const [uuid, list] of records) {
    const memo = mergeOne(uuid, list, waits.get(uuid), decided, conflicts, settled);
    if (!isExpired(memo, now)) memos.push(memo);
  }
  return { memos, conflicts, settled };
}

function mergeOne(uuid, list, wait, decided, conflicts, settled) {
  const live = newest(list.filter(r => !r.memo.deleted));
  const marks = list.filter(r => r.memo.deleted);
  if (!live) return newest(marks).memo;

  // 이 기기에서 지운 것이 충돌로 대기 중이면 삭제 표시는 대기 정보에만 남아 있다
  if (wait?.deletedHere) marks.push({
    memo: { ...live.memo, deleted: true, updatedAt: wait.deletedAt, baseUpdatedAt: wait.deletedBase }, at: wait.deletedAt, here: true
  });

  const isOpen = r => r.memo.baseUpdatedAt !== null && !decided.has(decisionKey(uuid, r.memo.updatedAt));

  // 삭제 표시가 여럿이면 하나하나 견준다. 시각이 같으면 삭제가 이긴다
  const deletion = newest(marks.filter(t => isOpen(t)
    ? live.at <= t.memo.baseUpdatedAt || live.at === t.at
    : live.at <= t.at));
  if (deletion) return deletion.memo;

  const mark = newest(marks.filter(isOpen));
  if (!mark) return live.memo;

  // 대기하던 충돌에 다른 기기의 더 새로운 메모가 들어왔다: 그쪽에서 남기기로 정한 것
  if (wait?.deletedAt === mark.memo.updatedAt && !live.here && live.at > mark.at && live.at > wait.editedAt)
    settled.push(decisionKey(uuid, mark.memo.updatedAt));
  else conflicts.push({
    uuid, deletedAt: mark.memo.updatedAt, deletedBase: mark.memo.baseUpdatedAt, editedAt: live.memo.updatedAt, deletedHere: mark.here
  });
  return live.memo;
}

/** 시각이 같으면 이 기기 것이 먼저이고, 원격끼리는 읽은 순서와 상관없도록 내용으로 정한다. */
function newest(records) {
  return records.reduce((best, r) => !best || compareRecord(r, best) > 0 ? r : best, null);
}

const compareRecord = (a, b) =>
  a.at - b.at || a.here - b.here || compareText(memoJson(a.memo), memoJson(b.memo));

/** 충돌에서 사용자가 고른 결과. 두 쪽보다 늦은 시각으로 적어 모든 기기가 따르게 한다. */
export function resolveConflict(live, conflict, keep) {
  const updatedAt = Math.max(live.updatedAt, conflict.deletedAt) + 1;
  return keep
    ? { ...live, deleted: false, baseUpdatedAt: null, updatedAt }
    : { ...live, deleted: true, baseUpdatedAt: live.updatedAt, updatedAt };
}

// ---- 날짜: 시간대 변환이 끼어들지 않게 "YYYY-MM-DD" 문자열로만 다룬다 ----

const pad = n => String(n).padStart(2, '0');
const utcText = d => `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

export const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') && !Number.isNaN(Date.parse(s)) && utcText(new Date(s)) === s;

export function addDays(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return utcText(new Date(Date.UTC(y, m - 1, d + days)));
}

/** 그 날이 없는 달은 말일로 한다. */
export function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  return utcText(new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))));
}

/** 0 = 일요일 */
export const weekday = date => new Date(date).getUTCDay();

/** 항상 from 보다 뒤이고 today 보다 이르지 않다. 매월은 처음 일자에서 센다. */
export function nextOccurrence(from, rule, today) {
  for (let step = 1; ; step++) {
    const next = rule === 'DAILY' ? addDays(from, step) : rule === 'WEEKLY' ? addDays(from, 7 * step) : addMonths(from, step);
    if (next >= today) return next;
  }
}

// ---- 화면 목록 ----

/** 날짜나 사분면이 있으면 할 일, 둘 다 없으면 메모. */
export const isTodo = m => m.date !== null || m.quadrant !== null;

/** 고정 우선, 날짜 순(없으면 뒤), 같은 날짜는 시간 순(없으면 뒤), 그 외 최신 생성 순. */
export function sortMemos(memos, doneBehavior = 'STRIKE') {
  const sunk = m => doneBehavior === 'BOTTOM' && isTodo(m) && m.isChecked;
  return [...memos].sort((a, b) =>
    sunk(a) - sunk(b) || b.isPinned - a.isPinned
    || compareText(a.date ?? '~', b.date ?? '~')
    || (a.date ? compareText(a.time ?? '~', b.time ?? '~') : 0)
    || b.createdAt - a.createdAt || compareText(a.uuid, b.uuid));
}

/** "다음 날부터 숨기기"일 때 어제 이전에 완료한 것을 감춘다. */
export const isHiddenDone = (m, doneBehavior, today) =>
  doneBehavior === 'HIDE' && isTodo(m) && m.isChecked && localDate(new Date(m.updatedAt)) < today;

/** 메모 탭. 검색어가 있으면 할 일까지 모두 찾는다. */
export function memoTab(memos, search, pinnedOnly) {
  const word = search.trim().toLocaleLowerCase();
  return memos.filter(m => (word
    ? m.content.toLocaleLowerCase().includes(word) || (m.tag ?? '').toLocaleLowerCase().includes(word)
    : !isTodo(m)) && (!pinnedOnly || m.isPinned));
}

/** 태그 이름으로 정해지는 색 번호(0~7). */
export function tagColor(tag) {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (Math.imul(31, h) + tag.charCodeAt(i)) | 0;
  return (h & 0x7fffffff) % 8;
}
