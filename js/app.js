// 화면. 저장소(store)가 바뀌면 보이는 화면만 다시 그린다. 편집 패널은 따로 두어 다시 그려도 입력이 사라지지 않는다.
import {
  addDays, addMonths, isDate, isHiddenDone, isTodo, localDate, memoTab, QUADRANTS, sortMemos, tagColor, weekday
} from './core.js';
import { Database, MemoStore } from './store.js';
import { SyncService } from './sync.js';

const QUADRANT_NAMES = ['긴급 · 중요', '긴급 · 덜 중요', '여유 · 중요', '여유 · 덜 중요'];
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const REMINDERS = [['', '없음'], ['0', '정시'], ['10', '10분 전'], ['30', '30분 전'], ['60', '1시간 전']];
const REPEAT_NAMES = { DAILY: '매일', WEEKLY: '매주', MONTHLY: '매월' };
/** app.css 의 전환 기준과 맞춘다. */
const OVERLAY_QUERY = matchMedia('(max-width: 999.98px)');
const AUTOSAVE_DELAY = 700;
const UNDO_TIME = 3000;

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const icon = (name, extra = 'tiny') => `<svg viewBox="0 0 24 24" class="icon ${extra}"><use href="#i-${name}"/></svg>`;
const canSync = () => 'showDirectoryPicker' in window;

let db, store, sync, settings;
/** 4분면에서 끌고 있는 할 일의 uuid */
let dragged = null;
let today = localDate();
const ui = { tab: 'calendar', month: today.slice(0, 7), day: today, zoom: null, search: '', pinnedOnly: false };

// ---------------------------------------------------------------- 목록

const dayLabel = date => {
  const [y, m, d] = date.split('-').map(Number);
  const year = y === Number(today.slice(0, 4)) ? '' : `${y}년 `;
  return `${year}${m}월 ${d}일 (${WEEKDAYS[weekday(date)]})`;
};

function rowHtml(m, { showDate = true, drag = false } = {}) {
  const todo = isTodo(m);
  const meta = [];
  if (store.conflicts.some(c => c.uuid === m.uuid)) meta.push(`<span title="확인이 필요한 충돌">${icon('warn', 'tiny warn')}확인 필요</span>`);
  if (m.isPinned) meta.push(`<span title="고정">${icon('pin')}</span>`);
  if (showDate && m.date) {
    const late = !m.isChecked && m.date < today;
    meta.push(`<span class="${late ? 'late' : ''}">${m.date === today ? '오늘' : esc(isDate(m.date) ? dayLabel(m.date) : m.date)}</span>`);
  }
  if (m.time) meta.push(`<span>${esc(m.time)}</span>`);
  if (m.repeatRule) meta.push(`<span title="반복">${icon('repeat')}${REPEAT_NAMES[m.repeatRule]}</span>`);
  if (m.reminderMinutesBefore !== null) meta.push(`<span title="폰에서 알림">${icon('bell')}</span>`);
  if (m.tag) meta.push(`<span class="tag tag${tagColor(m.tag)}" title="${esc(m.tag)}">${esc(m.tag)}</span>`);
  const metaHtml = meta.length ? `<div class="row-meta">${meta.join('')}</div>` : '';
  const q = m.quadrant ? ` q${QUADRANTS.indexOf(m.quadrant)}` : '';
  const selected = editor.uuid === m.uuid ? ' selected' : '';
  const open = body => `<button class="row-main" data-act="open" data-key="open-${esc(m.uuid)}">${body}${metaHtml}</button>`;
  if (!todo) {
    const [title, ...rest] = m.content.trim().split('\n');
    const preview = rest.join('\n').trim();
    return `<div class="row memo${selected}" data-uuid="${esc(m.uuid)}">${open(
      `<div class="row-text">${esc(title)}</div>${preview ? `<div class="row-text preview">${esc(preview)}</div>` : ''}`)}</div>`;
  }
  return `<div class="row${q}${m.isChecked ? ' done' : ''}${selected}" data-uuid="${esc(m.uuid)}"${drag ? ' draggable="true"' : ''}>
    <input type="checkbox" data-act="toggle" data-key="check-${esc(m.uuid)}" aria-label="완료: ${esc(m.content.slice(0, 40))}"${m.isChecked ? ' checked' : ''}>
    ${open(`<div class="row-text">${esc(m.content.trim())}</div>`)}</div>`;
}

const listHtml = (memos, emptyText, options) =>
  sortMemos(memos, settings.doneBehavior).map(m => rowHtml(m, options)).join('') || `<p class="empty">${emptyText}</p>`;

const visible = () => store.live().filter(m => !isHiddenDone(m, settings.doneBehavior, today));

/** 다시 그려도 키보드 초점과 스크롤이 그대로이게 한다. */
function setHtml(element, html) {
  if (element.lastHtml === html) return;
  const key = element.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const scrolls = [element, ...element.querySelectorAll('.scroll')].map(e => e.scrollTop);
  element.innerHTML = html;
  element.lastHtml = html;
  [element, ...element.querySelectorAll('.scroll')].forEach((e, i) => { e.scrollTop = scrolls[i] ?? 0; });
  if (key) element.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

// ---------------------------------------------------------------- 화면별 그리기

function renderCalendar() {
  const memos = visible();
  const byDate = Map.groupBy(memos.filter(m => m.date), m => m.date);
  const [y, m] = ui.month.split('-').map(Number);
  $('month-title').textContent = `${y}년 ${m}월`;
  const first = `${ui.month}-01`;
  const start = addDays(first, -weekday(first));
  let html = WEEKDAYS.map((w, i) => `<div class="weekday${i ? '' : ' sunday'}">${w}</div>`).join('');
  for (let i = 0; i < 42; i++) {
    const date = addDays(start, i);
    const items = byDate.get(date) ?? [];
    const colors = [...new Set(items.map(t => t.quadrant ? QUADRANTS.indexOf(t.quadrant) : 9))].sort();
    const classes = [i % 7 ? '' : 'sunday', date.startsWith(ui.month) ? '' : 'outside', date === today ? 'today' : ''].join(' ');
    html += `<button class="${classes}" data-act="day" data-date="${date}" data-key="day-${date}" aria-pressed="${date === ui.day}" aria-label="${dayLabel(date)}${items.length ? `, ${items.length}건` : ''}">
      <span class="num">${Number(date.slice(8))}</span><span class="dots">${colors.map(c => `<i class="q${c}"></i>`).join('')}</span></button>`;
  }
  setHtml($('month'), html);
  $('day-title').textContent = (ui.day === today ? '오늘 · ' : '') + dayLabel(ui.day);
  setHtml($('day-list'), listHtml(byDate.get(ui.day) ?? [], '이 날의 할 일이 없습니다.', { showDate: false }));

  const left = yesterdayLeft();
  $('yesterday').hidden = !left.length;
  setHtml($('yesterday'), `<span>어제 미완료 ${left.length}건</span><button class="soft" data-act="bring">오늘로 가져오기</button>`);
}

const yesterdayLeft = () => store.live().filter(m => m.date === addDays(today, -1) && !m.isChecked);

function renderQuadrants() {
  if (dragged) return; // 끄는 중에 다시 그리면 끌기가 끊긴다. 끝나면 그린다
  $('hide-done').checked = settings.hideDone;
  const memos = visible().filter(m => !(settings.hideDone && m.isChecked));
  const shown = QUADRANTS.map((q, i) => [q, i]).filter(([q]) => !ui.zoom || ui.zoom === q);
  $('quads').classList.toggle('zoomed', !!ui.zoom);
  setHtml($('quads'), shown.map(([q, i]) => {
    const items = memos.filter(m => m.quadrant === q);
    return `<div class="card quad q${i}" data-quadrant="${q}">
      <header class="bar small"><button class="title" data-act="zoom" data-key="zoom-${q}" title="${ui.zoom ? '네 칸 모두 보기' : '크게 보기'}">${QUADRANT_NAMES[i]} <small>${items.filter(m => !m.isChecked).length}</small></button>
      <button class="icon-button" data-act="new-quadrant" data-key="new-${q}" aria-label="${QUADRANT_NAMES[i]}에 할 일 추가">${icon('plus', '')}</button></header>
      <div class="list scroll">${listHtml(items, '비어 있음', { drag: true })}</div></div>`;
  }).join(''));
}

function renderMemos() {
  for (const b of document.querySelectorAll('.chips button')) b.setAttribute('aria-pressed', String(!!b.dataset.pinned === ui.pinnedOnly));
  setHtml($('memo-list'), listHtml(memoTab(store.live(), ui.search, ui.pinnedOnly),
    ui.search.trim() ? '찾은 내용이 없습니다.' : ui.pinnedOnly ? '고정한 메모가 없습니다.' : '아직 메모가 없습니다. [새 메모]로 적어 보세요.'));
}

function renderSettings() {
  const s = sync.status;
  const on = settings.syncOn && !!settings.folder;
  $('sync-unsupported').hidden = canSync();
  $('pick-folder').disabled = !canSync();
  $('pick-folder').textContent = settings.folder ? '폴더 변경' : '연결하기';
  $('folder-name').textContent = settings.folder ? settings.folder.name : '아직 고르지 않았습니다';
  $('sync-on').checked = on;
  $('sync-on').disabled = !settings.folder;
  $('sync-now').disabled = !on;
  $('sync-info').textContent = !on ? '꺼져 있음'
    : s.lastSyncAt ? `${new Date(s.lastSyncAt).toLocaleString('ko-KR')} · 읽은 상대 파일 ${s.remoteFiles}개` : '아직 하지 않음';
  $('conflict-count').textContent = `확인 필요 충돌 ${store.conflicts.length}건`;
  $('conflict-open').disabled = !store.conflicts.length;
  $('sync-error').textContent = [store.problem, s.error, s.notice].filter(Boolean).join('\n') || '없음';
  $('done-behavior').value = settings.doneBehavior;
  const done = doneTodos().length;
  $('done-count').textContent = `완료한 할 일 ${done}건`;
  $('delete-done').disabled = !done;
  $('install-card').hidden = !installPrompt;
}

const doneTodos = () => store.live().filter(m => isTodo(m) && m.isChecked);

/** 사용자가 손대야 풀리는 일만 화면 위에 알린다. */
function renderNotice() {
  const s = sync.status;
  const [message, button] = store.problem ? [store.problem, '']
    : s.needsPermission ? ['동기화 폴더 접근을 다시 허용해 주세요.', '<button class="primary" data-act="permit">허용하기</button>']
    : s.error ? [`동기화가 멈췄습니다: ${s.error}`, '<button class="soft" data-act="sync-now">다시 시도</button>'] : ['', ''];
  $('notice').hidden = !message;
  setHtml($('notice'), `<span>${esc(message)}</span>${button}`);
}

const RENDER = { calendar: renderCalendar, quadrants: renderQuadrants, memos: renderMemos, settings: renderSettings };

function render() {
  for (const tab of Object.keys(RENDER)) $(`view-${tab}`).hidden = tab !== ui.tab;
  for (const b of document.querySelectorAll('#nav button')) {
    b.title = b.textContent.trim();
    if (b.dataset.tab === ui.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  renderNotice();
  RENDER[ui.tab]();
}

// ---------------------------------------------------------------- 편집 패널 (자동 저장)

const form = $('editor-form');
const FIELDS = ['content', 'date', 'time', 'quadrant', 'tag', 'repeatRule', 'reminderMinutesBefore', 'isPinned'];

const editor = {
  open: false,
  /** 저장된 메모의 uuid. 새로 만드는 중이면 null */
  uuid: null,
  /** 패널에 마지막으로 채운 값. 이것과 달라진 항목만 저장해 다른 기기의 수정을 덮지 않는다 */
  base: null,
  timer: null,

  show(memo, asMemo) {
    this.flush();
    this.open = true;
    this.uuid = memo.uuid ?? null;
    this.asMemo = asMemo;
    this.fill(memo);
    $('editor-empty').hidden = true;
    form.hidden = false;
    $('app').classList.add('editing');
    $('app').classList.toggle('editing-memo', asMemo);
    $('save-state').textContent = '';
    form.querySelector('.fields').scrollTop = 0;
    form.content.placeholder = asMemo ? '첫 줄이 제목이 됩니다' : '할 일을 적으세요';
    if (!this.uuid) form.content.focus();
    render();
  },

  fill(memo) {
    this.base = Object.fromEntries(FIELDS.map(f => [f, memo[f] ?? (f === 'content' ? '' : f === 'isPinned' ? false : null)]));
    const reminder = this.base.reminderMinutesBefore;
    const options = [...REMINDERS];
    // 폰에서 정한 다른 값도 잃지 않게 그대로 보여 준다
    if (reminder !== null && !options.some(([v]) => v === String(reminder))) options.push([String(reminder), `${reminder}분 전`]);
    form.reminderMinutesBefore.replaceChildren(...options.map(([v, t]) => new Option(t, v)));
    for (const f of FIELDS) {
      if (f === 'isPinned') form[f].checked = this.base[f];
      else form[f].value = this.base[f] ?? '';
    }
    // 입력칸이 보여 줄 수 없는 값(형식이 다른 날짜 등)을 사용자가 지운 것으로 오해하지 않게, 채운 직후의 모습과 견준다
    this.shown = Object.fromEntries(FIELDS.map(f => [f, this.read(f)]));
    $('tags').replaceChildren(...[...new Set(store.live().map(m => m.tag).filter(Boolean))].sort().map(t => new Option(t)));
    $('editor-title').textContent = (this.uuid ? '' : '새 ') + (this.asMemo ? '메모' : '할 일');
    $('editor-delete').hidden = !this.uuid;
  },

  read(f) {
    const input = form[f];
    return f === 'isPinned' ? input.checked
      : f === 'content' ? input.value
      : f === 'tag' ? input.value.trim() || null
      : f === 'reminderMinutesBefore' ? (input.value === '' ? null : Number(input.value))
      : input.value || null;
  },

  /** 사용자가 바꾼 항목만. 날짜를 치는 도중(badInput)인 칸은 아직 저장하지 않는다. */
  patch() {
    const patch = {};
    for (const f of FIELDS) {
      if (form[f].validity.badInput) continue;
      const value = this.read(f);
      if (value !== this.shown[f]) patch[f] = value;
    }
    // 내용을 다 지운 채로는 저장하지 않는다. 없애려면 [삭제]를 쓴다
    if (!form.content.value.trim()) delete patch.content;
    return patch;
  },

  changed() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), AUTOSAVE_DELAY);
  },

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.open) return;
    const patch = this.patch();
    if (this.uuid) {
      if (!Object.keys(patch).length) return;
      Object.assign(this.base, patch);
      Object.assign(this.shown, patch);
      store.update(this.uuid, patch, { revive: true });
    } else {
      if (!form.content.value.trim()) return;
      const memo = store.add({ ...this.base, ...patch });
      this.uuid = memo.uuid;
      Object.assign(this.base, patch);
      Object.assign(this.shown, patch);
      $('editor-title').textContent = this.asMemo ? '메모' : '할 일';
      $('editor-delete').hidden = false;
      render();
    }
    $('save-state').textContent = store.problem ? '저장하지 못했습니다' : '저장됨';
  },

  /** 동기화나 목록에서 같은 메모가 바뀌었을 때. 입력 중인 항목은 두고 나머지만 새 값으로 바꾼다. */
  refresh() {
    if (!this.open || !this.uuid) return;
    const memo = store.find(this.uuid);
    const patch = this.patch();
    if (!memo || memo.deleted) {
      if (!Object.keys(patch).length) this.close();
      return;
    }
    if (FIELDS.every(f => memo[f] === this.base[f])) return;
    if (FIELDS.some(f => form[f].validity.badInput)) return;
    const caret = [form.content.selectionStart, form.content.selectionEnd];
    this.fill(memo);
    for (const [f, v] of Object.entries(patch)) if (f === 'isPinned') form[f].checked = v; else form[f].value = v ?? '';
    if (document.activeElement === form.content) form.content.setSelectionRange(...caret);
  },

  close() {
    if (!this.open) return;
    this.flush();
    this.open = false;
    this.uuid = null;
    form.hidden = true;
    $('editor-empty').hidden = false;
    $('app').classList.remove('editing', 'editing-memo');
    render();
  }
};

form.addEventListener('input', () => { $('save-state').textContent = ''; editor.changed(); });
form.addEventListener('change', e => { if (e.target !== form.content) editor.flush(); });
form.addEventListener('submit', e => { e.preventDefault(); editor.flush(); });

const openDraft = (draft, asMemo = false) => editor.show(draft, asMemo);

// ---------------------------------------------------------------- 삭제 알림, 확인 창, 충돌 창

let undoUuid = null, undoTimer;
function showUndo(uuid) {
  undoUuid = uuid;
  $('toast').firstElementChild.textContent = '삭제했습니다';
  $('toast').hidden = false;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('toast').hidden = true; }, UNDO_TIME);
}

let confirmDone = null;
function askConfirm(message) {
  $('confirm-text').textContent = message;
  $('confirm-dialog').showModal();
  return new Promise(resolve => { confirmDone = resolve; });
}
$('confirm-dialog').addEventListener('close', () => { confirmDone?.($('confirm-dialog').returnValue === '1'); confirmDone = null; });

const conflictKey = c => `${c.uuid}|${c.deletedAt}`;
/** [나중에]를 고른 충돌. 다음에 앱을 열 때 다시 묻는다. */
const postponed = new Set();
let shownConflict = null;

function showConflicts() {
  const dialog = $('conflict-dialog');
  const next = store.conflicts.find(c => shownConflict && conflictKey(c) === conflictKey(shownConflict))
    ?? store.conflicts.find(c => !postponed.has(conflictKey(c)));
  shownConflict = next ?? null;
  if (!next) { if (dialog.open) dialog.close(); return; }
  $('conflict-reason').textContent = next.deletedHere
    ? '이 기기에서 삭제했지만 다른 기기에서 수정되었습니다.' : '다른 기기에서 삭제되었지만 이 기기에서 수정되었습니다.';
  $('conflict-content').textContent = store.find(next.uuid)?.content ?? '';
  if (!dialog.open && !$('guide').open && !$('confirm-dialog').open && !$('blocked-dialog').open) dialog.showModal();
}

function answerConflict(choice) {
  const c = shownConflict;
  shownConflict = null;
  if (!c) return;
  if (choice === 'later') { postponed.add(conflictKey(c)); showConflicts(); return; }
  editor.flush();
  store.resolve(c, choice === 'keep');
}
$('conflict-dialog').addEventListener('cancel', e => { e.preventDefault(); answerConflict('later'); });
$('confirm-dialog').addEventListener('close', () => showConflicts());

// ---------------------------------------------------------------- 연결 도우미 (처음 열면 한 단계씩 따라 하게 한다)

const GUIDE_STEPS = ['phone', 'drive', 'folder', 'done'];
const guide = {
  step: 'phone', folder: null, message: '', busy: false,

  show(step) {
    this.step = step;
    this.folder = null;
    this.message = '';
    this.render();
    if (!$('guide').open) $('guide').showModal();
  },

  render() {
    const button = (act, label, data = '', kind = 'primary') => `<button class="${kind}" data-act="${act}" ${data} ${this.busy ? 'disabled' : ''}>${label}</button>`;
    const next = (step, label) => button('guide-step', label, `data-step="${step}"`);
    const back = step => button('guide-step', '이전', `data-step="${step}"`, 'soft');
    const pages = {
      unsupported: () => `<h2>Edge나 Chrome에서 열어 주세요</h2>
        <p>이 브라우저로는 폰과 연결할 수 없습니다. PC의 Edge나 Chrome에서 아래 주소를 열어 주세요.</p><blockquote>${esc(location.origin + location.pathname)}</blockquote>
        <footer>${button('guide-close', '연결 없이 둘러보기', '', 'soft')}</footer>`,
      phone: () => `<h2>1. 폰에서 동기화 켜기</h2>
        <p>폰의 LockNote 설정에서 Google Drive의 <b>LockNote</b> 폴더로 동기화를 켜 주세요.</p>
        <p>이미 켜져 있으면 바로 다음으로 넘어가세요.</p>
        <footer>${button('guide-close', '나중에 하기', '', 'soft')}${next('drive', '켰어요, 다음')}</footer>`,
      drive: () => `<h2>2. 이 PC에 Google Drive 준비</h2>
        <ol><li>Google Drive가 없으면 아래 버튼으로 받아 설치하세요.</li><li><b>폰과 같은 구글 계정</b>으로 로그인하세요.</li><li>파일 탐색기의 <b>내 PC</b>에 Google Drive가 보이면 준비가 끝난 것입니다.</li></ol>
        <p><a class="soft" href="https://www.google.com/drive/download/" target="_blank" rel="noopener">Google Drive 받기</a></p>
        <footer>${back('phone')}${next('folder', '로그인했어요, 다음')}</footer>`,
      folder: () => `<h2>3. LockNote 폴더 고르기</h2>
        <ol><li>아래 <b>폴더 고르기</b>를 누르세요.</li><li><b>내 PC → Google Drive → 내 드라이브 → LockNote</b>를 고르세요.</li><li>브라우저가 물으면 <b>허용</b>을 누르세요.</li></ol>
        ${this.message ? `<p class="warn-text" role="alert">${esc(this.message)}</p>` : ''}
        <footer>${this.folder ? button('guide-use', '그래도 이 폴더 쓰기', '', 'soft') : settings.folder ? button('guide-close', '취소', '', 'soft') : back('drive')}${button('guide-pick', this.busy ? '확인하는 중…' : this.message ? '다시 고르기' : '폴더 고르기')}</footer>`,
      done: () => `<h2>연결됐습니다</h2>
        <p>${sync.status.remoteFiles ? `다른 기기와 연결되어 메모와 할 일 <b>${store.live().length}건</b>이 이 PC에 있습니다.` : '폴더를 연결했습니다. 폰에서 동기화하면 메모가 이 PC에 나타납니다.'}</p>
        <p>LockNote가 열려 있는 동안 폰과 저절로 맞춰집니다.</p>
        ${installPrompt ? `<p>앱으로 설치하면 바탕화면이나 시작 메뉴에서 바로 열 수 있습니다.</p>` : ''}
        <footer>${installPrompt ? button('install', '앱으로 설치', '', 'soft') : ''}${button('guide-close', '시작하기')}</footer>`
    };
    const step = canSync() ? this.step : 'unsupported';
    const at = GUIDE_STEPS.indexOf(step);
    setHtml($('guide-body'), (at < 0 ? '' : `<div class="steps" aria-label="${GUIDE_STEPS.length}단계 중 ${at + 1}단계">${GUIDE_STEPS.map((_, i) => `<i class="${i <= at ? 'on' : ''}"></i>`).join('')}</div>`) + pages[step]());
  },

  async pick() {
    let folder;
    try { folder = await window.showDirectoryPicker({ id: 'locknote', mode: 'readwrite' }); }
    catch (e) {
      this.message = e.name === 'AbortError' ? '폴더를 고르지 않았거나 허용하지 않았습니다. 다시 골라 주세요.' : '폴더를 열지 못했습니다: ' + e.message;
      this.render();
      return;
    }
    this.busy = true;
    this.folder = null;
    this.message = '';
    this.render();
    try {
      let found = await hasOtherDevice(folder);
      if (!found) {
        // 한 단계 위(내 드라이브)를 골랐으면 그 안의 LockNote 폴더를 쓴다
        const inner = await folder.getDirectoryHandle('LockNote').catch(() => null);
        if (inner && await hasOtherDevice(inner)) { folder = inner; found = true; }
      }
      if (found) { await this.connect(folder); return; }
      this.folder = folder;
      this.message = `"${folder.name}" 폴더에는 폰의 LockNote 파일이 없습니다. 다른 폴더를 골랐거나, 폰에서 아직 동기화하지 않은 것 같습니다.`;
    } catch (e) {
      this.message = '폴더를 읽지 못했습니다: ' + (e?.message ?? e);
    } finally {
      this.busy = false;
      this.render();
    }
  },

  async connect(folder) {
    settings.folder = folder;
    settings.syncOn = true;
    await saveSettings();
    await startSync();
    this.busy = false;
    if (sync.status.error || sync.status.needsPermission) {
      this.folder = null;
      this.message = sync.status.error ?? '폴더 접근이 허용되지 않았습니다. 다시 고르고 [허용]을 눌러 주세요.';
      this.render();
    } else this.show('done');
  }
};

/** 폴더에 다른 기기가 쓴 동기화 파일이 있는지. */
async function hasOtherDevice(folder) {
  for await (const [name, handle] of folder.entries())
    if (handle.kind === 'file' && /^locknote-.*\.json$/i.test(name) && name !== sync.ownName) return true;
  return false;
}

$('guide').addEventListener('close', () => {
  if (!settings.guideSeen) { settings.guideSeen = true; saveSettings(); }
  render();
  showConflicts();
});

// ---------------------------------------------------------------- 동작

const saveSettings = () => db.set('settings', settings).catch(e => { store.problem = '설정을 저장하지 못했습니다: ' + e.message; renderNotice(); });

const ACTIONS = {
  month: (_, d) => { ui.month = addMonths(`${ui.month}-01`, Number(d.step)).slice(0, 7); render(); },
  today: () => { ui.day = today; ui.month = today.slice(0, 7); render(); },
  day: (_, d) => { ui.day = d.date; ui.month = d.date.slice(0, 7); render(); },
  bring: () => { editor.flush(); for (const m of yesterdayLeft()) store.update(m.uuid, { date: today }); },
  toggle: (uuid) => { editor.flush(); store.toggle(uuid, today); render(); },
  open: uuid => { const m = store.find(uuid); if (m) editor.show(m, !isTodo(m)); },
  'new-dated': () => openDraft({ date: ui.day }),
  'new-quadrant': (_, _d, el) => openDraft({ quadrant: el.closest('[data-quadrant]').dataset.quadrant }),
  'new-memo': () => openDraft({}, true),
  zoom: (_, _d, el) => { ui.zoom = ui.zoom ? null : el.closest('[data-quadrant]').dataset.quadrant; render(); },
  filter: (_, d) => { ui.pinnedOnly = !!d.pinned; render(); },
  'close-editor': () => editor.close(),
  delete: () => {
    const uuid = editor.uuid;
    if (!uuid) return;
    editor.flush();
    store.remove([uuid]);
    editor.close();
    showUndo(uuid);
  },
  undo: () => { $('toast').hidden = true; store.undoRemove(undoUuid); },
  confirm: (_, d) => $('confirm-dialog').close(d.choice),
  conflict: (_, d) => answerConflict(d.choice),
  'conflict-open': () => { postponed.clear(); showConflicts(); },
  'delete-done': async () => {
    const count = doneTodos().length;
    if (count && await askConfirm(`완료한 할 일 ${count}건을 모두 삭제할까요? 폰에서도 지워지고 되돌릴 수 없습니다.`)) {
      editor.flush();
      store.remove(doneTodos().map(m => m.uuid));
    }
  },
  'guide-open': () => guide.show(settings.folder ? 'folder' : 'phone'),
  'guide-step': (_, d) => guide.show(d.step),
  'guide-pick': () => guide.pick(),
  'guide-use': () => guide.connect(guide.folder),
  'guide-close': () => $('guide').close(),
  permit: async () => {
    if (await settings.folder.requestPermission({ mode: 'readwrite' }) === 'granted') startSync();
  },
  'sync-now': () => { editor.flush(); sync.run(); },
  install: async () => {
    const p = installPrompt;
    installPrompt = null;
    await p.prompt();
    render();
    if ($('guide').open) guide.render();
  },
  'take-over': () => takeLock(true)
};

document.addEventListener('click', e => {
  const tab = e.target.closest('[data-tab]');
  if (tab) { ui.tab = tab.dataset.tab; render(); return; }
  const el = e.target.closest('[data-act]');
  if (el && !el.disabled) ACTIONS[el.dataset.act](el.closest('[data-uuid]')?.dataset.uuid, el.dataset, el);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) editor.close();
});
$('search').addEventListener('input', e => { ui.search = e.target.value; renderMemos(); });
$('hide-done').addEventListener('change', e => { settings.hideDone = e.target.checked; saveSettings(); render(); });
$('done-behavior').addEventListener('change', e => { settings.doneBehavior = e.target.value; saveSettings(); });
$('sync-on').addEventListener('change', async e => {
  settings.syncOn = e.target.checked;
  await saveSettings();
  if (settings.syncOn && await settings.folder.queryPermission({ mode: 'readwrite' }) !== 'granted')
    await settings.folder.requestPermission({ mode: 'readwrite' }).catch(() => {});
  startSync();
});

// 4분면 사이 끌어 옮기기
const clearOver = () => document.querySelectorAll('.quad.over').forEach(q => q.classList.remove('over'));
$('quads').addEventListener('dragstart', e => {
  dragged = e.target.closest('[data-uuid]')?.dataset.uuid ?? null;
  if (dragged) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); }
});
$('quads').addEventListener('dragover', e => {
  const quad = e.target.closest('.quad');
  if (!dragged || !quad) return;
  e.preventDefault();
  if (!quad.classList.contains('over')) { clearOver(); quad.classList.add('over'); }
});
$('quads').addEventListener('drop', e => {
  const quad = e.target.closest('.quad');
  if (!dragged || !quad) return;
  e.preventDefault();
  clearOver();
  editor.flush();
  const uuid = dragged;
  dragged = null;
  store.update(uuid, { quadrant: quad.dataset.quadrant });
  render();
});
const endDrag = () => { if (!dragged) return; dragged = null; clearOver(); render(); };
$('quads').addEventListener('dragend', endDrag);
document.addEventListener('pointerdown', endDrag);

// ---------------------------------------------------------------- 시작

let installPrompt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; if (!store) return; render(); if ($('guide').open) guide.render(); });

function checkDay() {
  const now = localDate();
  if (now === today) return;
  if (ui.day === today) { ui.day = now; ui.month = now.slice(0, 7); }
  today = now;
  render();
}

const startSync = () => { const done = sync.configure(settings.folder, settings.syncOn && !!settings.folder); render(); return done; };

/** 두 창이 서로의 저장을 덮어쓰지 않도록 한 번에 한 창에서만 쓴다. */
function takeLock(steal) {
  let blocked = false;
  navigator.locks.request('locknote', steal ? { steal: true } : { ifAvailable: true }, async lock => {
    if (!lock) { blocked = true; return; }
    if ($('blocked-dialog').open) $('blocked-dialog').close();
    await start();
    await new Promise(() => {});
  }).catch(e => { if (e.name !== 'AbortError') throw e; blocked = true; })
    .finally(() => {
      if (!blocked) return;
      // 다른 창이 가져갔으면 이 창은 저장도 동기화도 멈춘다. 다시 쓰려면 새로 읽어 온다
      clearTimeout(editor.timer);
      sync?.dispose();
      sync = null;
      document.querySelectorAll('dialog[open]').forEach(d => d.close());
      $('blocked-dialog').showModal();
    });
}
$('blocked-dialog').addEventListener('cancel', e => e.preventDefault());

let started = false;
async function start() {
  // 한 번 멈췄던 창은 예전 내용을 들고 있으므로 통째로 다시 연다
  if (started) { location.reload(); return; }
  started = true;
  try {
    db = await Database.open('locknote');
    store = await MemoStore.load(db);
    settings = { folder: null, syncOn: false, doneBehavior: 'STRIKE', hideDone: false, ...await db.get('settings') };
  } catch (e) {
    $('notice').hidden = false;
    $('notice').textContent = '저장된 내용을 열지 못했습니다. 창을 닫고 다시 열어 주세요. (' + (e?.message ?? e) + ')';
    throw e;
  }
  form.quadrant.replaceChildren(new Option('없음', ''), ...QUADRANTS.map((q, i) => new Option(QUADRANT_NAMES[i], q)));
  sync = new SyncService(store, { deviceName: navigator.userAgent.includes('Edg/') ? 'PC (Edge)' : 'PC (Chrome)' });
  store.addEventListener('change', () => { editor.refresh(); render(); showConflicts(); });
  store.addEventListener('problem', render);
  sync.addEventListener('status', () => { renderNotice(); if (ui.tab === 'settings') renderSettings(); });
  startSync();
  if (!settings.folder && !settings.guideSeen) guide.show('phone');
  showConflicts();
  setInterval(checkDay, 60000);
  document.addEventListener('visibilitychange', () => {
    if (!sync) return;
    if (document.hidden) { editor.flush(); return; }
    checkDay();
    sync.run();
  });
  addEventListener('pagehide', () => { if (sync) editor.flush(); });
  OVERLAY_QUERY.addEventListener('change', () => editor.flush());
  navigator.storage?.persist?.();
}

takeLock(false);
if ('serviceWorker' in navigator && !['localhost', '127.0.0.1'].includes(location.hostname)) navigator.serviceWorker.register('sw.js');
