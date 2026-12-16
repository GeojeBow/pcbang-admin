// PC방 관리자 웹앱 (PC / 핸드폰 공용)
// Supabase 라이브러리는 vendor/ 폴더에 함께 들어 있다 (index.html에서 먼저 불러옴)
const { createClient } = window.supabase;

// 화면 버전 (업데이트할 때마다 올린다)
const APP_VERSION = '1.9.2';
const APP_UPDATED = '2026-12-15 07:20';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const won = (n) => (n || 0).toLocaleString('ko-KR') + '원';
const hm = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

// ---------- 상태 ----------
const S = {
  seats: new Map(),     // id -> seat row + { _at: 받은 시각 }
  thumbs: new Map(),    // id -> dataURL
  orders: [],
  messages: new Map(),  // seatId -> [rows]
  menu: [],
  passes: [],           // 추가 이용권 (null = 아직 SQL 설정 안 됨)
  angels: [],           // 수호천사 발동권 (null = 아직 SQL 설정 안 됨)
  rules: new Map(),     // 사용 제한 seatId -> seat_rules (null = 아직 SQL 설정 안 됨)
  seen: new Map(),      // seatId -> seat_seen (켠 적 있는 프로그램, 막힌 사이트)
  pending: new Map(),   // seatId -> [commands 미실행]
  openSeat: null,
  openChat: null,
};
let sb = null;
let control = null;

// 켜짐 판정: 실시간 연결(presence)에 들어와 있으면 켜짐. 시계가 틀린 PC도 정확히 잡힌다.
// 실시간 연결 정보가 아직 없으면 마지막 기록 시각으로 판단 (손님 PC 시계가 늦으면 꺼짐으로 보일 수 있음)
const isOnline = (s) => !!S.agentVer?.has(s.id) || (s.online && Date.now() - new Date(s.last_seen).getTime() < 45_000);
function remainingOf(s) {
  if (s.mode !== 'timed') return null;
  const elapsed = isOnline(s) && !s.locked ? Math.floor((Date.now() - s._at) / 1000) : 0;
  return Math.max(0, s.remaining_sec - elapsed);
}
function statusOf(s) {
  if (!isOnline(s)) return { cls: 'off', label: '꺼짐' };
  if (s.locked) return { cls: 'lock', label: '잠김' };
  return { cls: 'use', label: s.mode === 'free' ? '자유 이용' : '사용 중' };
}

// ---------- 로그인 ----------
function getCfg() { return { url: store.get('pcb_url') || '', key: store.get('pcb_key') || '' }; }

function showLogin(err = '') {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  const c = getCfg();
  $('#cfgFields').classList.toggle('hidden', !!(c.url && c.key));
  $('#editCfg').classList.toggle('hidden', !(c.url && c.key));
  $('#cfgUrl').value = c.url; $('#cfgKey').value = c.key;
  $('#loginErr').textContent = err;
}
$('#editCfg').onclick = () => { $('#cfgFields').classList.remove('hidden'); $('#editCfg').classList.add('hidden'); };

$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const url = $('#cfgUrl').value.trim().replace(/\/(rest|auth|realtime)\/v1.*$/, '').replace(/\/+$/, '');
  const key = $('#cfgKey').value.trim();
  if (!/^https?:\/\/.+/.test(url) || !key) { $('#loginErr').textContent = 'Supabase 주소와 공개 키를 입력하세요.'; $('#cfgFields').classList.remove('hidden'); return; }
  $('#loginBtn').disabled = true; $('#loginErr').textContent = '';
  try {
    if (url !== getCfg().url || key !== getCfg().key || !sb) {
      store.set('pcb_url', url); store.set('pcb_key', key);
      sb = createClient(url, key);
    }
    const { error } = await sb.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#password').value });
    if (error) throw new Error(error.message === 'Invalid login credentials' ? '이메일 또는 비밀번호가 틀렸습니다.' : error.message);
    await enter();
    // 안드로이드 앱이면 앱을 닫아도 알림을 받도록 앱에도 로그인시킨다 (비밀번호는 앱에 저장되지 않음)
    if (inApp) { window.PCBangApp.login(url, key, $('#email').value.trim(), $('#password').value); setTimeout(updateNotifyBtn, 4000); }
  } catch (err) {
    $('#loginErr').textContent = String(err.message || err);
  } finally { $('#loginBtn').disabled = false; }
};

$('#logout').onclick = async () => {
  if (!confirm('로그아웃할까요?')) return;
  await sb.removeAllChannels();
  await sb.auth.signOut();
  window.PCBangApp?.logout();
  showLogin();
};

async function enter() {
  const { data: role, error } = await sb.rpc('my_role');
  if (error) throw new Error('설정 확인 실패: ' + error.message + ' (SQL 설정을 실행했는지 확인하세요)');
  if (role !== 'admin') { await sb.auth.signOut(); throw new Error('이 계정은 관리자(admin) 역할이 아닙니다.'); }
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await loadAll();
  await subscribe();
  renderAll();
}

// ---------- 데이터 ----------
async function loadAll() {
  const since = new Date(Date.now() - 1000 * 60 * 60 * 24 * 3).toISOString();
  const [seats, orders, msgs, menu, cmds] = await Promise.all([
    sb.from('seats').select('*'),
    sb.from('orders').select('*').gte('created_at', since).order('created_at', { ascending: false }).limit(200),
    sb.from('messages').select('*').gte('created_at', since).order('created_at').limit(1000),
    sb.from('menu').select('*').order('sort').order('id'),
    sb.from('commands').select('*').eq('done', false).order('id'),
  ]);
  const now = Date.now();
  S.seats = new Map((seats.data || []).map((s) => [s.id, { ...s, _at: now }]));
  S.orders = orders.data || [];
  S.messages = new Map();
  for (const m of msgs.data || []) pushMsg(m);
  S.menu = menu.data || [];
  S.pending = new Map();
  for (const c of cmds.data || []) addPending(c);
  const ps = await sb.from('passes').select('*').order('created_at', { ascending: false }).limit(500);
  S.passes = ps.error ? null : ps.data || [];
  const ag = await sb.from('angel_passes').select('*').order('created_at', { ascending: false }).limit(300);
  S.angels = ag.error ? null : ag.data || [];
  const [rl, sn] = await Promise.all([sb.from('seat_rules').select('*'), sb.from('seat_seen').select('*')]);
  S.rules = rl.error ? null : new Map((rl.data || []).map((r) => [r.seat_id, r]));
  S.seen = new Map((sn.data || []).map((r) => [r.seat_id, r]));
}
function pushMsg(m) {
  const list = S.messages.get(m.seat_id) || [];
  if (list.some((x) => x.id === m.id)) return false;
  list.push(m); S.messages.set(m.seat_id, list.slice(-200));
  return true;
}
function addPending(c) { const l = S.pending.get(c.seat_id) || []; if (!l.some((x) => x.id === c.id)) l.push(c); S.pending.set(c.seat_id, l); }
// 대기 중인 명령 이름
function cmdLabel(c) {
  const n = Number(c.arg) || 0, t = new Date(c.created_at || Date.now());
  const when = `${t.getMonth() + 1}/${t.getDate()} ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  const m = (x) => fmtMin(Math.abs(x));
  const label = {
    addTime: n >= 0 ? `＋ ${m(n)} 추가` : `－ ${m(n)} 빼기`, setTime: `남은 시간 ${m(n)}으로 설정`, setFree: '자유 이용',
    lock: '잠금', unlock: '잠금 해제', endSession: '사용 종료', shutdown: 'PC 끄기', restart: '재시작',
    notice: `공지: ${String(c.arg || '').slice(0, 30)}`,
  }[c.cmd] || c.cmd;
  return `${label} (${when})`;
}
// 아직 실행되지 않은 명령 취소 (PC가 켜지기 전에만 의미 있음)
async function cancelCommands(seatId, ids) {
  if (!ids.length) return;
  const { error } = await sb.from('commands').delete().in('id', ids).eq('done', false);
  if (error) { toast('취소 실패: ' + error.message, 'timeout'); return; }
  S.pending.set(seatId, (S.pending.get(seatId) || []).filter((c) => !ids.includes(c.id)));
  toast(`명령 ${ids.length}개를 취소했습니다.`); renderModal();
}
function removePending(c) { const l = (S.pending.get(c.seat_id) || []).filter((x) => x.id !== c.id); S.pending.set(c.seat_id, l); }

async function subscribe() {
  await sb.removeAllChannels();
  sb.channel('admin-db')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'seats' }, (p) => {
      if (p.eventType === 'DELETE') S.seats.delete(p.old.id);
      else {
        const before = S.seats.get(p.new.id);
        S.seats.set(p.new.id, { ...p.new, _at: Date.now() });
        if (before && !before.locked && p.new.locked && p.new.mode === 'timed' && p.new.remaining_sec === 0) {
          alertUser('timeout', `${p.new.name} 사용 시간이 끝나 잠겼습니다.`, p.new.id);
        }
      }
      renderSeats(); renderModal();
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'orders' }, (p) => {
      if (S.orders.some((o) => o.id === p.new.id)) return;
      S.orders.unshift(p.new);
      alertUser('order', `${p.new.seat_name} 주문: ${p.new.items.map((i) => `${i.name}×${i.qty}`).join(', ')}`, null, () => showTab('orders'));
      renderOrders();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'orders' }, (p) => {
      const i = S.orders.findIndex((o) => o.id === p.new.id);
      if (i >= 0) S.orders[i] = p.new; renderOrders();
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, (p) => {
      if (!pushMsg(p.new)) return;
      const seat = S.seats.get(p.new.seat_id);
      if (p.new.sender === 'guest') {
        const viewing = S.openSeat === p.new.seat_id || S.openChat === p.new.seat_id;
        if (viewing && !document.hidden) markRead(p.new.seat_id);
        if (p.new.kind === 'call') alertUser('call', `🔔 ${seat?.name || 'PC'}에서 카운터를 호출했습니다.`, p.new.seat_id);
        else alertUser('chat', `💬 ${seat?.name || 'PC'}: ${p.new.text}`, p.new.seat_id, () => openChat(p.new.seat_id));
      }
      renderChats(); renderModal(); renderSeats();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, (p) => {
      const l = S.messages.get(p.new.seat_id) || [];
      const i = l.findIndex((m) => m.id === p.new.id); if (i >= 0) l[i] = p.new;
      renderChats(); renderSeats();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'menu' }, async () => {
      const { data } = await sb.from('menu').select('*').order('sort').order('id');
      S.menu = data || []; renderMenu();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'passes' }, (p) => {
      if (!S.passes) return;
      if (p.eventType === 'DELETE') S.passes = S.passes.filter((x) => x.id !== p.old.id);
      else {
        const i = S.passes.findIndex((x) => x.id === p.new.id);
        const before = i >= 0 ? S.passes[i] : null;
        if (i >= 0) S.passes[i] = p.new; else S.passes.unshift(p.new);
        if (before && before.status !== 'used' && p.new.status === 'used') {
          alertUser('order', `🎟 ${p.new.used_seat_name || 'PC'}에서 이용권 ${fmtMin(p.new.minutes)}${p.new.holder ? ` (${p.new.holder})` : ''}을 사용했습니다.`, p.new.seat_id);
        }
      }
      renderPasses(); renderModal();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'angel_passes' }, (p) => {
      if (!S.angels) return;
      if (p.eventType === 'DELETE') S.angels = S.angels.filter((x) => x.id !== p.old.id);
      else {
        const i = S.angels.findIndex((x) => x.id === p.new.id);
        const before = i >= 0 ? S.angels[i] : null;
        if (i >= 0) S.angels[i] = p.new; else S.angels.unshift(p.new);
        const name = p.new.used_seat_name || seatName(p.new.seat_id);
        if (before && before.status === 'active' && p.new.status === 'used') {
          alertUser('call', `👼 ${name}에서 수호천사 발동! ${p.new.minutes}분 동안 잠금·끄기가 막혀요.`, p.new.seat_id);
        } else if (before && !before.ended_at && p.new.ended_at) {
          toast(`👼 ${name} 수호천사 보호가 비밀번호로 해제되었습니다.`);
        }
      }
      renderAngels(); renderModal(); renderSeats();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'seat_rules' }, (p) => {
      if (!S.rules) return;
      if (p.eventType === 'DELETE') S.rules.delete(p.old.seat_id); else S.rules.set(p.new.seat_id, p.new);
      renderSeats(); renderModal();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'seat_seen' }, (p) => {
      if (p.eventType === 'DELETE') S.seen.delete(p.old.seat_id); else S.seen.set(p.new.seat_id, p.new);
      if (RL.seat) renderRules();
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'commands' }, (p) => {
      if (p.eventType === 'DELETE') {
        for (const [k, l] of S.pending) S.pending.set(k, l.filter((x) => x.id !== p.old.id));
        renderModal(); return;
      }
      if (p.new.done) removePending(p.new); else addPending(p.new);
      renderModal();
    })
    .subscribe((status) => setConn(status === 'SUBSCRIBED'));

  // 화면 전송 채널 (비공개). 관리자가 접속해 있다는 신호(presence)를 보내야 손님 PC가 화면을 보낸다.
  control = sb.channel('pcbang-control', { config: { private: true, broadcast: { self: false }, presence: { key: 'admin:' + crypto.randomUUID() } } })
    .on('presence', { event: 'sync' }, () => {
      S.agentVer = new Map();
      for (const metas of Object.values(control.presenceState())) {
        for (const m of metas) if (m.role === 'agent' && m.seatId) S.agentVer.set(m.seatId, m);
      }
      renderSeats(); renderModal(); if (RL.seat) renderRules();
    })
    .on('broadcast', { event: 'thumb' }, ({ payload }) => {
      if (!payload?.seatId) return;
      S.thumbs.set(payload.seatId, payload.img);
      const img = document.querySelector(`[data-thumb="${payload.seatId}"]`);
      if (img) img.src = payload.img; else renderSeats();
    })
    .on('broadcast', { event: 'frame' }, ({ payload }) => {
      if (payload?.seatId !== S.openSeat) return;
      $('#mFrame').src = payload.img; $('#mLiveMsg').textContent = '';
      if (zoom.open) $('#zImg').src = payload.img;
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') await control.track({ role: 'admin', at: Date.now() });
    });
}

let connOk = false, connSince = 0;
function setConn(ok) {
  if (ok && !connOk) connSince = Date.now();
  connOk = ok;
  $('#conn').className = 'conn ' + (ok ? 'ok' : 'bad');
  $('#conn').textContent = ok ? '실시간' : '연결 중';
}

// 앱을 다시 열었을 때 최신 상태로
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !sb || $('#app').classList.contains('hidden')) return;
  await loadAll(); renderAll();
  if (S.openSeat) markRead(S.openSeat);
});

// ---------- 명령 ----------
async function command(seatId, cmd, arg = null) {
  const { error } = await sb.from('commands').insert({ seat_id: seatId, cmd, arg: arg == null ? null : String(arg) });
  if (error) { toast('명령 실패: ' + error.message, 'timeout'); return false; }
  const s = S.seats.get(seatId);
  if (s && !isOnline(s)) toast(`${s.name}이(가) 꺼져 있어 켜지면 실행됩니다.`);
  return true;
}
async function markRead(seatId) {
  const unread = (S.messages.get(seatId) || []).filter((m) => m.sender === 'guest' && !m.read);
  if (!unread.length) return;
  unread.forEach((m) => (m.read = true));
  renderSeats(); renderChats();
  await sb.from('messages').update({ read: true }).eq('seat_id', seatId).eq('sender', 'guest').eq('read', false);
}
const unreadOf = (seatId) => (S.messages.get(seatId) || []).filter((m) => m.sender === 'guest' && !m.read).length;

// ---------- 화면 ----------
function showTab(t) {
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $$('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-' + t));
  if (t === 'usage') loadUsage();
}
$$('#tabs button').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

function sortedSeats() {
  return [...S.seats.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
}

function renderAll() { renderSeats(); renderOrders(); renderChats(); renderMenu(); renderPasses(); renderAngels(); if ($('#pane-usage').classList.contains('on')) loadUsage(); }

function renderSeats() {
  const seats = sortedSeats();
  $('#noSeats').classList.toggle('hidden', seats.length > 0);
  const on = seats.filter(isOnline).length, use = seats.filter((s) => isOnline(s) && !s.locked).length;
  $('#summary').textContent = `전체 ${seats.length}대 · 켜짐 ${on} · 사용 중 ${use}`;
  $('#seats').innerHTML = seats.map((s) => {
    const st = statusOf(s), rem = remainingOf(s), thumb = S.thumbs.get(s.id), un = unreadOf(s.id);
    return `<button class="seat ${st.cls === 'off' ? 'off' : ''}" data-seat="${s.id}">
      <div class="thumb">${thumb && isOnline(s) ? `<img data-thumb="${s.id}" src="${thumb}" alt="">` : `<span>${isOnline(s) ? '화면 대기 중' : '꺼짐'}</span>`}
        ${isOnline(s) && s.locked ? '<span class="lockico">🔒</span>' : ''}${rlOn(s.id) ? '<span class="rl-tag">🛡 제한</span>' : ''}${angelOf(s.id) ? `<span class="ag-tag">👼 보호 <span data-agleft="${s.id}">${agLeft(angelOf(s.id))}</span></span>` : ''}</div>
      <div class="info">
        <div class="name"><span>${esc(s.name)} ${un ? `<b class="badge">${un}</b>` : ''}</span><span class="pill ${st.cls}">${st.label}</span></div>
        <div class="time ${rem != null && rem <= 300 && !s.locked ? 'low' : ''}" data-time="${s.id}">${rem == null ? '자유 이용' : fmtTime(rem)}</div>
      </div></button>`;
  }).join('');
  $$('[data-seat]').forEach((b) => (b.onclick = () => openSeat(b.dataset.seat)));
  const totalUnread = seats.reduce((a, s) => a + unreadOf(s.id), 0);
  $('#chatBadge').textContent = totalUnread || '';
}

// 1초마다 남은 시간만 갱신
setInterval(() => {
  for (const el of $$('[data-time]')) {
    const s = S.seats.get(el.dataset.time); if (!s) continue;
    const rem = remainingOf(s);
    el.textContent = rem == null ? '자유 이용' : fmtTime(rem);
  }
  if (S.openSeat) {
    const s = S.seats.get(S.openSeat);
    if (s) { const rem = remainingOf(s); $('#mRemain').textContent = rem == null ? '자유 이용' : fmtTime(rem); }
  }
  // 수호천사 남은 보호 시간
  let ended = false;
  for (const el of $$('[data-agleft]')) {
    const a = angelOf(el.dataset.agleft);
    if (a) el.textContent = agLeft(a); else ended = true;
  }
  if (ended) { renderSeats(); renderModal(); renderAngels(); }
}, 1000);
// 켜짐/꺼짐 판정 갱신 + 사용 중이던 PC가 갑자기 끊기면 알림 (정상 종료는 PC가 '꺼짐'을 먼저 기록한다)
const wasInUse = new Map();
function checkDrops() {
  // 관리자 쪽 연결이 막 살아났거나 끊긴 상태면 판단하지 않는다 (가짜 알림 방지)
  if (!connOk || document.hidden || Date.now() - connSince < 60_000) { wasInUse.clear(); return; }
  for (const s of S.seats.values()) {
    const on = isOnline(s), inUse = on && !s.locked;
    if (wasInUse.get(s.id) && !on && s.online) {
      alertUser('call', `⚠️ ${s.name} 연결이 갑자기 끊겼어요. 프로그램 강제 종료, 전원 또는 인터넷 문제일 수 있어요.`, s.id);
    }
    wasInUse.set(s.id, inUse);
  }
}
setInterval(() => { if (!$('#app').classList.contains('hidden')) { checkDrops(); renderSeats(); } }, 15000);

$('#lockAll').onclick = async () => {
  const inUse = sortedSeats().filter((s) => isOnline(s) && !s.locked);
  const targets = inUse.filter((s) => !angelOf(s.id));
  if (inUse.length > targets.length) toast(`👼 수호천사 보호 중인 ${inUse.length - targets.length}대는 빼고 잠급니다.`);
  if (!targets.length) return toast(inUse.length ? '사용 중인 PC가 모두 수호천사 보호 중입니다.' : '사용 중인 PC가 없습니다.');
  if (!confirm(`사용 중인 ${targets.length}대를 모두 잠글까요?`)) return;
  await sb.from('commands').insert(targets.map((s) => ({ seat_id: s.id, cmd: 'lock' })));
};

// ---------- 좌석 상세 ----------
let watchTimer = null;
function openSeat(id) {
  S.openSeat = id;
  $('#mFrame').removeAttribute('src');
  $('#mLiveMsg').textContent = '화면 불러오는 중…';
  $('#seatModal').classList.remove('hidden');
  renderModal();
  markRead(id);
  const ping = () => control?.send({ type: 'broadcast', event: 'watch', payload: { seatId: id } });
  ping(); clearInterval(watchTimer); watchTimer = setInterval(ping, 4000);
}
function closeSeat() {
  closeZoom();
  S.openSeat = null; clearInterval(watchTimer);
  $('#seatModal').classList.add('hidden');
}
$('#mClose').onclick = closeSeat;
$('#seatModal').onclick = (e) => { if (e.target.id === 'seatModal') closeSeat(); };

function renderModal() {
  const id = S.openSeat; if (!id) return;
  const s = S.seats.get(id);
  if (!s) { closeSeat(); return; }
  const st = statusOf(s);
  $('#mName').textContent = s.name;
  $('#mStatus').className = 'pill ' + st.cls; $('#mStatus').textContent = st.label;
  if (!isOnline(s)) { $('#mFrame').removeAttribute('src'); $('#mLiveMsg').textContent = 'PC가 꺼져 있습니다'; }
  const rem = remainingOf(s);
  $('#mRemain').textContent = rem == null ? '자유 이용' : fmtTime(rem);
  $('#mVer').textContent = guestVerText(id, s);
  const pend = S.pending.get(id) || [];
  $('#mPending').classList.toggle('hidden', !pend.length);
  $('#mPending').innerHTML = pend.length ? `<div class="ph"><b>PC가 켜지면 실행될 명령 ${pend.length}개</b>
      <button class="btn small" data-cancel-all>모두 취소</button></div>
    ${pend.map((c) => `<div class="pr"><span>${esc(cmdLabel(c))}</span><button class="btn small" data-cancel="${c.id}">취소</button></div>`).join('')}` : '';
  $$('[data-cancel]').forEach((b) => (b.onclick = () => cancelCommands(id, [Number(b.dataset.cancel)])));
  const all = $('[data-cancel-all]'); if (all) all.onclick = () => { if (confirm('대기 중인 명령을 모두 취소할까요?')) cancelCommands(id, pend.map((c) => c.id)); };
  $('#mDelete').disabled = isOnline(s);
  const mine = activePassesOf(id);
  $('#mPasses').textContent = S.passes == null ? '이용권: SQL 설정 필요' : mine.length ? `🎟 이용권 ${mine.length}장 보유 (${fmtMin(mine.reduce((a, p) => a + p.minutes, 0))})` : '이용권 없음';
  const ag = angelOf(id);
  $('#mAngel').classList.toggle('hidden', !ag);
  $('#mAngel').innerHTML = ag ? `<img src="angel-icon.svg" alt=""><div class="grow">👼 <b>수호천사 보호 중</b><br>남은 보호 <b class="left" data-agleft="${id}">${agLeft(ag)}</b><br><small>잠금·종료·끄기·시간 빼기가 막혀 있어요</small></div>
    <button class="btn small" id="mAngelOff">비밀번호로 해제</button>` : '';
  if (ag) $('#mAngelOff').onclick = () => releaseAngel(ag);
  const myAngels = activeAngelsOf(id);
  $('#mAngels').textContent = S.angels == null ? '수호천사: SQL 설정 필요' : myAngels.length ? `👼 수호천사 발동권 ${myAngels.length}장 보유` : '수호천사 발동권 없음';
  $('#mRules').innerHTML = `${esc(rulesSummary(id))}<br><small class="meta">${esc(guestRulesText(id))}</small>`;
  renderChatBox($('#mChat'), id);
  renderSeatUsageLine(id);
}

// 시간 입력: 분 칸 하나에 숫자로 입력 (예: 90 = 1시간 30분)
const fmtMin = (m) => [m >= 60 ? `${Math.floor(m / 60)}시간` : '', m % 60 ? `${m % 60}분` : ''].filter(Boolean).join(' ') || '0분';
function inputMin() { return Math.min(1440, Math.max(0, parseInt($('#mM').value, 10) || 0)); }
function clearInput() { $('#mM').value = ''; }
function needInput() { const n = inputMin(); if (!n) { toast('분을 입력하세요.'); $('#mM').focus(); } return n; }
$('#mSet').onclick = () => {
  const n = needInput(); if (!n) return;
  const s = S.seats.get(S.openSeat), m = S.agentVer?.get(S.openSeat);
  if (angelOf(S.openSeat) && n * 60 < (remainingOf(s) || 0) - 60) return angelBlocked(S.openSeat);
  // 손님 PC 프로그램이 1.2.4보다 예전이면 '설정' 명령을 몰라서, 지금 남은 시간과의 차이만큼 더하기/빼기로 보낸다
  const oldGuest = !m || !m.version || m.version.localeCompare('1.2.4', undefined, { numeric: true }) < 0;
  if (oldGuest && s && isOnline(s)) {
    const cur = s.mode === 'timed' ? Math.round((remainingOf(s) || 0) / 60) : 0;
    if (s.mode !== 'timed') command(S.openSeat, 'addTime', n);
    else if (n !== cur) command(S.openSeat, 'addTime', n - cur);
  } else command(S.openSeat, 'setTime', n);
  toast(`남은 시간을 ${fmtMin(n)}으로 맞췄습니다.`); clearInput();
};
$('#mAdjAdd').onclick = () => {
  const n = needInput(); if (!n) return;
  command(S.openSeat, 'addTime', n); toast(`${fmtMin(n)} 충전했습니다.`); clearInput();
};
$('#mAdjSub').onclick = () => {
  const n = needInput(); if (!n) return;
  if (angelOf(S.openSeat)) return angelBlocked(S.openSeat);
  const s = S.seats.get(S.openSeat);
  if (confirm(`${s.name}에서 ${fmtMin(n)}을 뺄까요?`)) { command(S.openSeat, 'addTime', -n); clearInput(); }
};
$('#mFree').onclick = () => command(S.openSeat, 'setFree');
$$('[data-cmd]').forEach((b) => (b.onclick = () => {
  const cmd = b.dataset.cmd;
  const s = S.seats.get(S.openSeat);
  if (ANGEL_BLOCKED.includes(cmd) && angelOf(S.openSeat)) return angelBlocked(S.openSeat);
  const ask = { shutdown: `${s.name}을(를) 끌까요?`, restart: `${s.name}을(를) 다시 시작할까요?`, endSession: `${s.name} 사용을 종료할까요? 남은 시간이 0이 됩니다.` }[cmd];
  if (ask && !confirm(ask)) return;
  command(S.openSeat, cmd);
}));
$('#mSendNotice').onclick = () => {
  const t = $('#mNotice').value.trim(); if (!t) return;
  command(S.openSeat, 'notice', t); $('#mNotice').value = '';
};
$('#mRenameBtn').onclick = async () => {
  const name = $('#mRename').value.trim(); if (!name) return;
  const { error } = await sb.from('seats').update({ name }).eq('id', S.openSeat);
  if (error) toast(error.message); else $('#mRename').value = '';
};
$('#mDelete').onclick = async () => {
  const s = S.seats.get(S.openSeat);
  if (!confirm(`${s.name}을(를) 목록에서 삭제할까요? 채팅/주문/사용 기록도 지워집니다.`)) return;
  const { error } = await sb.from('seats').delete().eq('id', s.id);
  if (error) return toast(error.message);
  S.seats.delete(s.id); closeSeat(); renderSeats();
};

// ---------- 채팅 ----------
function renderChatBox(el, seatId) {
  const msgs = S.messages.get(seatId) || [];
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.innerHTML = msgs.map((m) => m.kind === 'call'
    ? `<div class="msg call">🔔 카운터 호출 · ${hm(m.created_at)}</div>`
    : `<div class="msg ${m.sender}">${esc(m.text)}<small>${hm(m.created_at)}</small></div>`).join('')
    || '<div style="color:var(--muted);text-align:center;margin-top:30px;font-size:14px">대화가 없습니다</div>';
  if (atBottom || el.dataset.seat !== seatId) el.scrollTop = el.scrollHeight;
  el.dataset.seat = seatId;
}
async function sendChat(seatId, input) {
  const text = input.value.trim(); if (!text) return;
  input.value = '';
  const { data, error } = await sb.from('messages').insert({ seat_id: seatId, sender: 'admin', text }).select().single();
  if (error) return toast('전송 실패: ' + error.message);
  pushMsg(data); renderModal(); renderChats();
}
// 보내고 나서도 입력칸에 포커스를 유지해 핸드폰 자판이 내려가지 않게 한다
function chatForm(form, input, seatOf) {
  const btn = form.querySelector('button');
  // 보내기 버튼을 눌러도 입력칸이 포커스를 잃지 않게 (잃으면 자판이 닫힘)
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('touchend', (e) => {
    e.preventDefault();
    if (form.requestSubmit) form.requestSubmit(); else form.dispatchEvent(new Event('submit', { cancelable: true }));
  }, { passive: false });
  form.onsubmit = (e) => { e.preventDefault(); input.focus(); sendChat(seatOf(), input); };
}
chatForm($('#mChatForm'), $('#mChatText'), () => S.openSeat);
chatForm($('#cChatForm'), $('#cChatText'), () => S.openChat);

function openChat(id) {
  S.openChat = id;
  $('#cName').textContent = (S.seats.get(id)?.name || 'PC') + ' 채팅';
  $('#chatModal').classList.remove('hidden');
  renderChatBox($('#cChat'), id);
  markRead(id);
}
$('#cClose').onclick = () => { S.openChat = null; $('#chatModal').classList.add('hidden'); };
$('#chatModal').onclick = (e) => { if (e.target.id === 'chatModal') $('#cClose').onclick(); };

function renderChats() {
  const seats = sortedSeats().map((s) => ({ s, last: (S.messages.get(s.id) || []).at(-1), un: unreadOf(s.id) }))
    .sort((a, b) => (b.last ? new Date(b.last.created_at) : 0) - (a.last ? new Date(a.last.created_at) : 0));
  $('#chatList').innerHTML = seats.map(({ s, last, un }) => `
    <button class="row" data-chat="${s.id}" style="text-align:left">
      <div class="grow"><b>${esc(s.name)}</b> ${un ? `<b class="badge">${un}</b>` : ''}
        <div class="meta">${last ? esc(last.kind === 'call' ? '🔔 카운터 호출' : (last.sender === 'admin' ? '나: ' : '') + last.text) : '대화 없음'}</div></div>
      <span class="meta">${last ? hm(last.created_at) : ''}</span>
    </button>`).join('') || '<p class="empty">손님 PC가 없습니다.</p>';
  $$('[data-chat]').forEach((b) => (b.onclick = () => openChat(b.dataset.chat)));
  if (S.openChat) renderChatBox($('#cChat'), S.openChat);
}

// ---------- 주문 ----------
const statusLabel = { new: '새 주문', making: '준비 중', done: '완료', canceled: '취소' };
$('#showDone').onchange = renderOrders;
function renderOrders() {
  const showDone = $('#showDone').checked;
  const list = S.orders.filter((o) => showDone || o.status === 'new' || o.status === 'making');
  const newCount = S.orders.filter((o) => o.status === 'new').length;
  $('#orderBadge').textContent = newCount || '';
  const today = S.orders.filter((o) => o.status === 'done' && new Date(o.created_at).toDateString() === new Date().toDateString());
  $('#orderSummary').textContent = `오늘 완료 ${today.length}건 · ${won(today.reduce((a, o) => a + o.total, 0))}`;
  $('#orders').innerHTML = list.map((o) => `
    <div class="row ${o.status === 'new' ? 'new' : ''}">
      <div class="grow">
        <b>${esc(o.seat_name)}</b> <span class="st ${o.status}">${statusLabel[o.status]}</span>
        <div>${esc(o.items.map((i) => `${i.name} × ${i.qty}`).join(', '))}</div>
        ${o.note ? `<div class="meta">요청: ${esc(o.note)}</div>` : ''}
        <div class="meta">${hm(o.created_at)} · ${won(o.total)}</div>
      </div>
      <div class="acts">
        ${o.status === 'new' ? `<button class="btn small" data-o="${o.id}" data-s="making">준비 시작</button>` : ''}
        ${o.status === 'new' || o.status === 'making' ? `<button class="btn small primary" data-o="${o.id}" data-s="done">완료</button><button class="btn small danger" data-o="${o.id}" data-s="canceled">취소</button>` : ''}
      </div>
    </div>`).join('') || '<p class="empty">처리할 주문이 없습니다.</p>';
  $$('[data-o]').forEach((b) => (b.onclick = async () => {
    const { error } = await sb.from('orders').update({ status: b.dataset.s }).eq('id', b.dataset.o);
    if (error) toast(error.message);
  }));
}

// ---------- 메뉴 ----------
// 메뉴 이름으로 어울리는 그림과 색을 고른다 (사진이 없을 때)
const MENU_ART = [
  [/라면|라멘|우동|국수|짬뽕/, '🍜', ['#fde68a', '#f97316']],
  [/콜라|사이다|탄산|환타|펩시/, '🥤', ['#fecaca', '#dc2626']],
  [/커피|아메리카노|라떼|카페/, '☕', ['#e7d3c1', '#92400e']],
  [/주스|에이드|스무디/, '🧃', ['#fef08a', '#65a30d']],
  [/물|생수/, '💧', ['#bae6fd', '#0284c7']],
  [/과자|스낵|칩/, '🍪', ['#fde68a', '#b45309']],
  [/핫도그|소시지/, '🌭', ['#fed7aa', '#c2410c']],
  [/햄버거|버거/, '🍔', ['#fde68a', '#a16207']],
  [/피자/, '🍕', ['#fecaca', '#ea580c']],
  [/치킨|닭/, '🍗', ['#fed7aa', '#b45309']],
  [/감자|튀김|프라이/, '🍟', ['#fef08a', '#dc2626']],
  [/밥|덮밥|볶음밥|김밥/, '🍚', ['#e2e8f0', '#475569']],
  [/떡볶이/, '🌶️', ['#fecaca', '#b91c1c']],
  [/만두/, '🥟', ['#f5f5f4', '#78716c']],
  [/아이스티|티$|녹차|홍차|밀크티/, '🧋', ['#fef3c7', '#b45309']],
  [/아이스크림|빙수|콘$/, '🍦', ['#e0f2fe', '#7c3aed']],
  [/초코|초콜릿/, '🍫', ['#e7d3c1', '#78350f']],
  [/빵|샌드위치|토스트/, '🥪', ['#fef3c7', '#a16207']],
  [/에너지|핫식스|레드불|몬스터/, '⚡', ['#d9f99d', '#15803d']],
  [/맥주|음료/, '🥤', ['#ddd6fe', '#6d28d9']],
];
function menuArt(name) {
  for (const [re, emoji, colors] of MENU_ART) if (re.test(name || '')) return { emoji, colors };
  return { emoji: '🍽️', colors: ['#e0e7ff', '#4f46e5'] };
}
function menuPic(m) {
  if (m.image && /^data:image\//.test(m.image)) return `<img src="${m.image}" alt="">`;
  const a = menuArt(m.name);
  return `<span style="background:linear-gradient(135deg, ${a.colors[0]}, ${a.colors[1]})">${a.emoji}</span>`;
}
// 사진을 정사각형 400px JPEG로 줄여서 메뉴에 바로 저장한다 (약 30~60KB)
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const size = 400, c = document.createElement('canvas');
      c.width = c.height = size;
      const r = Math.max(size / img.width, size / img.height);
      const w = img.width * r, h = img.height * r;
      c.getContext('2d').drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => reject(new Error('이미지를 읽을 수 없습니다.'));
    img.src = URL.createObjectURL(file);
  });
}
async function saveMenuImage(id, image) {
  const { error } = await sb.from('menu').update({ image }).eq('id', id);
  if (error) return toast(/image/.test(error.message) ? '사진 기능을 쓰려면 Supabase에서 SQL 한 줄을 먼저 실행해야 합니다. (설치 안내 참고)' : error.message);
  const m = S.menu.find((x) => String(x.id) === String(id));
  if (m) { m.image = image; renderMenu(); }
  toast(image ? '사진을 저장했습니다.' : '사진을 지웠습니다.');
}
function renderMenu() {
  $('#menuList').innerHTML = S.menu.map((m) => `
    <div class="row" data-m="${m.id}">
      <label class="mpic" title="사진 바꾸기">${menuPic(m)}<input type="file" accept="image/*" data-img="${m.id}" hidden></label>
      <div class="grow"><input value="${esc(m.name)}" data-f="name" maxlength="40"></div>
      <input class="price" type="number" min="0" step="100" value="${m.price}" data-f="price">
      <label class="chk"><input type="checkbox" data-f="sold_out" ${m.sold_out ? 'checked' : ''}> 품절</label>
      ${m.image ? `<button class="btn small" data-noimg="${m.id}">사진 지우기</button>` : ''}
      <button class="btn small danger" data-del="${m.id}">삭제</button>
    </div>`).join('') || '<p class="empty">메뉴가 없습니다.</p>';
  $$('[data-img]').forEach((inp) => (inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    try { await saveMenuImage(inp.dataset.img, await shrinkImage(f)); } catch (e) { toast(e.message); }
  }));
  $$('[data-noimg]').forEach((b) => (b.onclick = () => saveMenuImage(b.dataset.noimg, null)));
  $$('[data-m] [data-f]').forEach((inp) => (inp.onchange = async () => {
    const id = inp.closest('[data-m]').dataset.m, f = inp.dataset.f;
    const v = f === 'sold_out' ? inp.checked : f === 'price' ? Math.max(0, parseInt(inp.value, 10) || 0) : inp.value.trim();
    if (f === 'name' && !v) return renderMenu();
    const { error } = await sb.from('menu').update({ [f]: v }).eq('id', id);
    toast(error ? error.message : '저장했습니다.');
  }));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    if (!confirm('이 메뉴를 삭제할까요?')) return;
    const { error } = await sb.from('menu').delete().eq('id', b.dataset.del);
    if (error) toast(error.message);
  }));
}
$('#addMenu').onclick = async () => {
  const name = prompt('메뉴 이름'); if (!name?.trim()) return;
  const price = parseInt(prompt('가격 (원)', '1000'), 10) || 0;
  const sort = Math.max(0, ...S.menu.map((m) => m.sort)) + 1;
  const { error } = await sb.from('menu').insert({ name: name.trim().slice(0, 40), price, sort });
  if (error) toast(error.message);
};

// ---------- 추가 이용권 ----------
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`; };
const isExpired = (p) => p.status === 'active' && p.expires_at && new Date(p.expires_at) < new Date();
const activePassesOf = (seatId) => (S.passes || []).filter((p) => p.seat_id === seatId && p.status === 'active' && !isExpired(p));
const seatName = (id) => S.seats.get(id)?.name || '(삭제된 PC)';
function passState(p) {
  if (isExpired(p)) return ['expired', '기한 지남'];
  return { active: ['active', '사용 전'], used: ['used', '사용됨'], canceled: ['canceled', '취소됨'] }[p.status] || ['', p.status];
}
function seatOptions(selected) {
  return sortedSeats().map((s) => `<option value="${s.id}" ${s.id === selected ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
}
$$('[data-psmin]').forEach((b) => (b.onclick = () => { $('#psMin').value = b.dataset.psmin; }));
$('#psFilter').onchange = renderPasses;
$('#mGivePass').onclick = () => {
  const id = S.openSeat; closeSeat(); showTab('passes');
  renderPasses(); $('#psSeat').value = id; $('#psMin').focus();
};
$('#psGive').onclick = async () => {
  if (!S.passes) return toast('이용권 기능을 쓰려면 Supabase에서 이용권 SQL을 먼저 실행해야 합니다.', 'call');
  const seat_id = $('#psSeat').value;
  if (!seat_id) return toast('이용권을 줄 PC를 고르세요.');
  const minutes = Math.min(1440, Math.max(0, parseInt($('#psMin').value, 10) || 0));
  if (!minutes) { toast('이용권 시간을 분으로 입력하세요.'); $('#psMin').focus(); return; }
  const count = Math.min(20, Math.max(1, parseInt($('#psCount').value, 10) || 1));
  const days = Number($('#psExp').value) || 0;
  const holder = $('#psHolder').value.trim() || null, note = $('#psNote').value.trim() || null;
  if (!confirm(`${seatName(seat_id)}에 ${fmtMin(minutes)} 이용권 ${count}장을 줄까요?${holder ? `\n받는 손님: ${holder}` : ''}`)) return;
  const expires_at = days ? new Date(Date.now() + days * 86400_000).toISOString() : null;
  $('#psGive').disabled = true;
  const rows = Array.from({ length: count }, () => ({ seat_id, minutes, holder, note, expires_at }));
  const { data, error } = await sb.from('passes').insert(rows).select();
  $('#psGive').disabled = false;
  if (error) return toast('실패: ' + error.message, 'timeout');
  for (const p of data) if (!S.passes.some((x) => x.id === p.id)) S.passes.unshift(p);
  $('#psMin').value = ''; $('#psHolder').value = ''; $('#psNote').value = ''; $('#psCount').value = 1; $('#psFilter').value = 'active';
  renderPasses(); toast(`${seatName(seat_id)}에 이용권 ${data.length}장을 넣었습니다.`);
};
function renderPasses() {
  const keep = $('#psSeat').value;
  $('#psSeat').innerHTML = '<option value="">받을 손님 PC 선택</option>' + seatOptions(keep);
  const box = $('#passList');
  if (!S.passes) {
    $('#psSummary').textContent = '';
    box.innerHTML = '<p class="empty">이용권 기능을 쓰려면 Supabase <b>SQL Editor</b>에서 <b>이용권 SQL</b>을 한 번 실행해야 합니다.</p>';
    return;
  }
  const f = $('#psFilter').value;
  const active = S.passes.filter((p) => p.status === 'active' && !isExpired(p));
  const usedToday = S.passes.filter((p) => p.status === 'used' && new Date(p.used_at).toDateString() === new Date().toDateString());
  $('#psSummary').textContent = `사용 전 ${active.length}장 (${fmtMin(active.reduce((a, p) => a + p.minutes, 0))}) · 오늘 사용 ${usedToday.length}장`;
  const list = S.passes.filter((p) => f === 'all' || (f === 'active' ? p.status === 'active' && !isExpired(p) : p.status === 'used'));
  box.innerHTML = list.map((p) => {
    const [cls, label] = passState(p);
    const info = [
      p.status === 'used' ? `${esc(p.used_seat_name || seatName(p.seat_id))}에서 ${ymd(p.used_at)} ${hm(p.used_at)} 사용` : `${esc(seatName(p.seat_id))} 보유`,
      p.holder ? `손님: ${esc(p.holder)}` : '', p.note ? esc(p.note) : '',
      `준 날 ${ymd(p.created_at)}`, p.expires_at && cls === 'active' ? `${ymd(p.expires_at)}까지` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="row ${cls === 'active' ? '' : 'cp-done'}">
      <div class="grow"><span class="ps-min">🎟 ${fmtMin(p.minutes)}</span> <span class="cp-st ${cls}">${label}</span>
        <div class="meta">${info}</div></div>
      <div class="acts">
        ${cls === 'active' ? `<select data-psmove="${p.id}" title="다른 PC로 옮기기">${seatOptions(p.seat_id)}</select>
          <button class="btn small danger" data-pscancel="${p.id}">취소</button>` : `<button class="btn small" data-psdel="${p.id}">기록 삭제</button>`}
      </div></div>`;
  }).join('') || `<p class="empty">${f === 'active' ? '아직 사용하지 않은 이용권이 없습니다.' : '이용권이 없습니다.'}</p>`;
  const byId = (id) => S.passes.find((p) => String(p.id) === String(id));
  $$('[data-psmove]').forEach((sel) => (sel.onchange = async () => {
    const p = byId(sel.dataset.psmove);
    if (!confirm(`이 이용권을 ${seatName(sel.value)}(으)로 옮길까요?`)) { sel.value = p.seat_id; return; }
    const { error } = await sb.from('passes').update({ seat_id: sel.value }).eq('id', p.id).eq('status', 'active');
    if (error) { sel.value = p.seat_id; return toast(error.message); }
    p.seat_id = sel.value; renderPasses(); toast('옮겼습니다.');
  }));
  $$('[data-pscancel]').forEach((b) => (b.onclick = async () => {
    const p = byId(b.dataset.pscancel);
    if (!confirm(`${seatName(p.seat_id)}의 ${fmtMin(p.minutes)} 이용권을 취소할까요?`)) return;
    const { error } = await sb.from('passes').update({ status: 'canceled' }).eq('id', p.id).eq('status', 'active');
    if (error) return toast(error.message);
    p.status = 'canceled'; renderPasses();
  }));
  $$('[data-psdel]').forEach((b) => (b.onclick = async () => {
    if (!confirm('이 이용권 기록을 삭제할까요?')) return;
    const { error } = await sb.from('passes').delete().eq('id', b.dataset.psdel);
    if (error) return toast(error.message);
    S.passes = S.passes.filter((p) => String(p.id) !== String(b.dataset.psdel)); renderPasses();
  }));
}

// ---------- 수호천사 발동권 ----------
// 아이가 남은 5분 미만일 때 발동 → 보호 시간 동안 잠금/종료/끄기/시간 빼기가 막힌다. 해제는 그 권의 비밀번호로만.
const ANGEL_BLOCKED = ['lock', 'endSession', 'shutdown', 'restart'];
const angelOf = (seatId) => (S.angels || []).find((a) => a.seat_id === seatId && a.status === 'used' && !a.ended_at && new Date(a.protect_until) > new Date());
const activeAngelsOf = (seatId) => (S.angels || []).filter((a) => a.seat_id === seatId && a.status === 'active' && !(a.expires_at && new Date(a.expires_at) < new Date()));
function agLeft(a) {
  const sec = Math.max(0, Math.round((new Date(a.protect_until) - Date.now()) / 1000));
  return `${Math.floor(sec / 60)}:${p2(sec % 60)}`;
}
function angelState(a) {
  if (a.status === 'active') return a.expires_at && new Date(a.expires_at) < new Date() ? ['expired', '기한 지남'] : ['active', '사용 전'];
  if (a.status === 'canceled') return ['canceled', '취소됨'];
  if (a.status === 'used' && !a.ended_at && new Date(a.protect_until) > new Date()) return ['protect', '👼 보호 중'];
  return ['used', a.end_reason === 'released' ? '비번 해제' : '보호 끝'];
}
function angelBlocked(seatId) {
  const a = angelOf(seatId); if (!a) return;
  releaseAngel(a, true);
}
// 비밀번호 창
let agmDo = null;
function askAngelPw(title, text, run) {
  $('#agmTitle').textContent = title; $('#agmText').innerHTML = text; $('#agmErr').textContent = ''; $('#agmPw').value = '';
  agmDo = run; $('#agModal').classList.remove('hidden'); setTimeout(() => $('#agmPw').focus(), 50);
}
function closeAgm() { agmDo = null; $('#agModal').classList.add('hidden'); }
$('#agmClose').onclick = closeAgm;
$('#agModal').onclick = (e) => { if (e.target.id === 'agModal') closeAgm(); };
$('#agmForm').onsubmit = async (e) => {
  e.preventDefault();
  const pw = $('#agmPw').value; if (!pw || !agmDo) return;
  const btn = $('#agmForm button'); btn.disabled = true;
  const err = await agmDo(pw).catch((x) => String(x.message || x));
  btn.disabled = false;
  if (err) { $('#agmErr').textContent = err; $('#agmPw').select(); } else closeAgm();
};
function releaseAngel(a, fromBlock) {
  const name = a.used_seat_name || seatName(a.seat_id);
  askAngelPw('👼 수호천사 보호 중', `${fromBlock ? '<b>지금은 끄거나 잠글 수 없어요.</b><br>' : ''}${esc(name)}은(는) 수호천사가 지켜 주고 있어요. (남은 보호 <b>${agLeft(a)}</b>)<br>
    보호가 끝나면 저절로 풀려요. 지금 풀려면 발동권 비밀번호를 입력하세요.`, async (pw) => {
    const { data, error } = await sb.rpc('release_angel', { p_id: a.id, p_password: pw });
    if (error) return error.message;
    if (!data?.ok) return data?.error || '해제하지 못했습니다.';
    Object.assign(a, { ended_at: new Date().toISOString(), end_reason: 'released', protect_until: new Date().toISOString() });
    toast(`👼 ${name} 수호천사 보호를 해제했습니다. 이제 잠그거나 끌 수 있어요.`);
    renderSeats(); renderModal(); renderAngels();
  });
}
$$('[data-agmin]').forEach((b) => (b.onclick = () => { $('#agMin').value = b.dataset.agmin; }));
$('#agFilter').onchange = renderAngels;
$('#mGiveAngel').onclick = () => {
  const id = S.openSeat; closeSeat(); showTab('angels');
  renderAngels(); $('#agSeat').value = id; $('#agPw').focus();
};
$('#agGive').onclick = async () => {
  if (!S.angels) return toast('수호천사 기능을 쓰려면 Supabase에서 수호천사 SQL을 먼저 실행해야 합니다.', 'call');
  const seat = $('#agSeat').value;
  if (!seat) return toast('발동권을 줄 PC를 고르세요.');
  const minutes = parseInt($('#agMin').value, 10) || 0;
  if (minutes < 5 || minutes > 60) { toast('보호 시간은 5~60분으로 정해 주세요.'); return $('#agMin').focus(); }
  const pw = $('#agPw').value;
  if (pw.length < 4) { toast('해제 비밀번호를 4자 이상 입력하세요.'); return $('#agPw').focus(); }
  if (pw !== $('#agPw2').value) { toast('비밀번호가 서로 다릅니다.'); return $('#agPw2').focus(); }
  const count = Math.min(10, Math.max(1, parseInt($('#agCount').value, 10) || 1));
  const days = Number($('#agExp').value) || 0;
  const holder = $('#agHolder').value.trim() || null, note = $('#agNote').value.trim() || null;
  if (!confirm(`${seatName(seat)}에 수호천사 발동권(보호 ${minutes}분) ${count}장을 줄까요?\n비밀번호를 꼭 기억해 두세요. 비밀번호를 아는 사람만 보호를 풀 수 있어요.`)) return;
  $('#agGive').disabled = true;
  const { data, error } = await sb.rpc('issue_angel', { p_seat: seat, p_minutes: minutes, p_password: pw, p_count: count, p_holder: holder, p_note: note,
    p_expires: days ? new Date(Date.now() + days * 86400_000).toISOString() : null });
  $('#agGive').disabled = false;
  if (error) return toast('실패: ' + error.message, 'timeout');
  if (!data?.ok) return toast(data?.error || '실패했습니다.', 'timeout');
  const ag = await sb.from('angel_passes').select('*').order('created_at', { ascending: false }).limit(300);
  if (!ag.error) S.angels = ag.data || [];
  for (const k of ['agPw', 'agPw2', 'agHolder', 'agNote']) $('#' + k).value = '';
  $('#agCount').value = 1; $('#agFilter').value = 'active';
  renderAngels(); renderModal(); toast(`👼 ${seatName(seat)}에 수호천사 발동권 ${data.ids.length}장을 넣었습니다.`);
};
function renderAngels() {
  const keep = $('#agSeat').value;
  $('#agSeat').innerHTML = '<option value="">받을 아이 PC 선택</option>' + seatOptions(keep);
  const box = $('#agList');
  if (!S.angels) {
    $('#agSummary').textContent = '';
    box.innerHTML = '<p class="empty">수호천사 기능을 쓰려면 Supabase <b>SQL Editor</b>에서 <b>수호천사 SQL</b>을 한 번 실행해야 합니다.</p>';
    return;
  }
  const f = $('#agFilter').value;
  const active = S.angels.filter((a) => angelState(a)[0] === 'active');
  const protecting = S.angels.filter((a) => angelState(a)[0] === 'protect');
  const month = S.angels.filter((a) => a.used_at && new Date(a.used_at).getMonth() === new Date().getMonth() && new Date(a.used_at).getFullYear() === new Date().getFullYear());
  $('#agSummary').textContent = `사용 전 ${active.length}장 · 보호 중 ${protecting.length}대 · 이번 달 발동 ${month.length}번`;
  const list = S.angels.filter((a) => f === 'all' || (f === 'active' ? a.status === 'active' : a.status === 'used'));
  box.innerHTML = list.map((a) => {
    const [cls, label] = angelState(a);
    const usedMin = a.used_at ? Math.round((new Date(a.ended_at || a.protect_until) - new Date(a.used_at)) / 60000) : 0;
    const info = [
      a.status === 'used' ? `${esc(a.used_seat_name || seatName(a.seat_id))}에서 ${ymd(a.used_at)} ${hm(a.used_at)} 발동` : `${esc(seatName(a.seat_id))} 보유`,
      a.status === 'used' && cls !== 'protect' ? (a.end_reason === 'released' ? `${usedMin}분 뒤 ${esc(a.released_by || '관리자')}가 비번으로 해제` : `${a.minutes}분 보호 끝까지`) : '',
      a.holder ? `받은 아이: ${esc(a.holder)}` : '', a.note ? esc(a.note) : '',
      `준 날 ${ymd(a.created_at)}${a.issued_by ? ` (${esc(a.issued_by)})` : ''}`, a.expires_at && cls === 'active' ? `${ymd(a.expires_at)}까지` : '',
    ].filter(Boolean).join(' · ');
    const acts = cls === 'active' ? `<select data-agmove="${a.id}" title="다른 PC로 옮기기">${seatOptions(a.seat_id)}</select>
          <button class="btn small danger" data-agcancel="${a.id}">취소(비번)</button>`
      : cls === 'protect' ? `<button class="btn small danger" data-agoff="${a.id}">해제(비번)</button>`
      : `<button class="btn small" data-agdel="${a.id}">기록 삭제</button>`;
    return `<div class="row ${cls === 'active' || cls === 'protect' ? '' : 'cp-done'}">
      <div class="grow"><span class="ps-min"><img src="angel-icon.svg" alt="" class="ag-ico"> 보호 ${a.minutes}분</span> <span class="cp-st ${cls}">${label}${cls === 'protect' ? ` <span data-agleft="${a.seat_id}">${agLeft(a)}</span>` : ''}</span>
        <div class="meta">${info}</div></div>
      <div class="acts">${acts}</div></div>`;
  }).join('') || `<p class="empty">${f === 'active' ? '아직 사용하지 않은 발동권이 없습니다.' : '기록이 없습니다.'}</p>`;
  const byId = (id) => S.angels.find((a) => String(a.id) === String(id));
  $$('[data-agmove]').forEach((sel) => (sel.onchange = async () => {
    const a = byId(sel.dataset.agmove);
    if (!confirm(`이 발동권을 ${seatName(sel.value)}(으)로 옮길까요?`)) { sel.value = a.seat_id; return; }
    const { error } = await sb.from('angel_passes').update({ seat_id: sel.value }).eq('id', a.id).eq('status', 'active');
    if (error) { sel.value = a.seat_id; return toast(error.message); }
    a.seat_id = sel.value; renderAngels(); toast('옮겼습니다.');
  }));
  $$('[data-agcancel]').forEach((b) => (b.onclick = () => {
    const a = byId(b.dataset.agcancel);
    askAngelPw('👼 발동권 취소', `${esc(seatName(a.seat_id))}의 수호천사 발동권(보호 ${a.minutes}분)을 취소할까요?<br>발행할 때 정한 비밀번호가 필요해요.`, async (pw) => {
      const { data, error } = await sb.rpc('cancel_angel', { p_id: a.id, p_password: pw });
      if (error) return error.message;
      if (!data?.ok) return data?.error || '취소하지 못했습니다.';
      a.status = 'canceled'; renderAngels(); renderModal(); toast('발동권을 취소했습니다.');
    });
  }));
  $$('[data-agoff]').forEach((b) => (b.onclick = () => releaseAngel(byId(b.dataset.agoff))));
  $$('[data-agdel]').forEach((b) => (b.onclick = async () => {
    if (!confirm('이 발동권 기록을 삭제할까요?')) return;
    const { error } = await sb.from('angel_passes').delete().eq('id', b.dataset.agdel);
    if (error) return toast(error.message);
    S.angels = S.angels.filter((a) => String(a.id) !== String(b.dataset.agdel)); renderAngels();
  }));
}

// ---------- 사용 제한 (허용한 프로그램·사이트만) ----------
// seat_rules: 관리자가 정한 규칙 / seat_seen: 손님 PC가 알려 준 '켠 적 있는 프로그램'과 '막힌 사이트'
const WEBTOON_SITES = ['comic.naver.com', 'webtoon.kakao.com', 'page.kakao.com', 'webtoons.com', 'lezhin.com', 'toptoon.com', 'bomtoon.com', 'toomics.com', 'mrblue.com', 'kidmang.com'];
const STUDY_SITES = ['ebs.co.kr', 'ebsi.co.kr', 'ebsoc.co.kr', 'edunet.net'];
function rlHost(h) {
  let s = String(h || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '');
  if ((s.match(/:/g) || []).length === 1) s = s.replace(/:\d+$/, '');
  return s.replace(/\.$/, '').replace(/^\*\./, '').replace(/^www\./, '');
}
function rlExe(e) {
  let s = String(e || '').trim().toLowerCase().replace(/\\/g, '/').split('/').pop();
  if (!s) return '';
  return s.endsWith('.exe') ? s : s + '.exe';
}
function rlBase(h) {
  if (/^[\d.]+$/.test(h) || h.includes(':')) return h;
  const p = h.split('.');
  if (p.length <= 2) return h;
  const two = /^(co|or|go|ac|ne|re|pe|ms|hs|es|sc|kg|com|net|org|edu|gov)$/.test(p[p.length - 2]) && p[p.length - 1].length === 2;
  return p.slice(two ? -3 : -2).join('.');
}
const rlMatch = (h, list) => list.some((d) => h === d || h.endsWith('.' + d));
const rulesOf = (id) => S.rules?.get(id) || null;
function rulesSummary(id) {
  if (S.rules == null) return '사용 제한: SQL 설정 필요';
  const r = rulesOf(id);
  const parts = [];
  if (r?.apps_on) parts.push(`프로그램 ${(r.apps_allow || []).length}개만`);
  if (r?.sites_mode === 'allow') parts.push(`사이트 ${(r.sites_allow || []).length}곳만`);
  if (r?.sites_mode === 'block') parts.push(`사이트 ${(r.sites_block || []).length}곳 막음`);
  return parts.length ? `🛡 ${parts.join(' · ')}` : '사용 제한 없음';
}
// 아이 PC가 알려 준 '실제로 적용된 제한' (손님 1.9.1 이상, 켜져 있을 때만)
function guestRulesText(id) {
  const s = S.seats.get(id);
  if (!s || !isOnline(s)) return '아이 PC가 꺼져 있어서 확인할 수 없어요.';
  const m = S.agentVer?.get(id);
  if (!m?.rules) return '아이 PC 프로그램이 1.9.1로 업데이트되면 여기서 실제 적용 상태를 볼 수 있어요.';
  const r = m.rules;
  const apps = r.appsOn ? `프로그램 ${r.apps}개만` : '프로그램 제한 없음';
  const sites = r.sitesMode === 'allow' ? `사이트 ${r.sites}곳만` : r.sitesMode === 'block' ? `사이트 ${r.sites}곳 막음` : '사이트 제한 없음';
  const gate = r.proxy == null ? '' : /127\.0\.0\.1:178/.test(r.proxy) && /^\d+/.test(r.proxy) && (Number(r.proxy.split('|')[0]) & 2) ? ' · 인터넷 관문 켜짐' : ' · 인터넷 관문 꺼짐';
  return `아이 PC 확인: ${apps} · ${sites}${gate}${r.fixes ? ` · 인터넷 설정 되돌림 ${r.fixes}번` : ''}`;
}
const rlOn = (id) => { const r = rulesOf(id); return !!r && (r.apps_on || r.sites_mode !== 'off'); };

const RL = { seat: null, d: null, dirty: false };
function openRules(id) {
  if (S.rules == null) return toast('사용 제한을 쓰려면 먼저 Supabase에서 사용제한 SQL을 한 번 실행해 주세요.');
  const r = rulesOf(id) || {};
  RL.seat = id; RL.dirty = false;
  RL.d = {
    apps_on: !!r.apps_on, apps_allow: [...(r.apps_allow || [])], apps_labels: { ...(r.apps_labels || {}) },
    sites_mode: r.sites_mode || 'off', sites_allow: [...(r.sites_allow || [])], sites_block: [...(r.sites_block || [])],
  };
  $('#rlModal').classList.remove('hidden');
  renderRules();
}
function closeRules(force) {
  if (!force && RL.dirty && !confirm('아직 저장하지 않았어요. 이대로 닫으면 아이 PC에는 바뀐 내용이 적용되지 않아요.\n저장하지 않고 닫을까요?')) return;
  RL.seat = null; $('#rlModal').classList.add('hidden');
}
$('#rlClose').onclick = () => closeRules();
$('#rlModal').onclick = (e) => { if (e.target.id === 'rlModal') closeRules(); };
$('#mRulesBtn').onclick = () => openRules(S.openSeat);
const rlChange = () => { RL.dirty = true; renderRules(); };
const rlLabel = (exe) => RL.d.apps_labels[exe] || (S.seen?.get(RL.seat)?.apps || []).find((a) => a.exe === exe)?.label || exe;
function chip(text, sub, attr) {
  return `<span class="rl-chip">${esc(text)}${sub ? ` <small>${esc(sub)}</small>` : ''}<button type="button" ${attr} title="빼기">✕</button></span>`;
}
function renderRules() {
  if (!RL.seat) return;
  const d = RL.d, seen = S.seen?.get(RL.seat) || { apps: [], sites: [] };
  $('#rlTitle').textContent = `🛡 ${seatName(RL.seat)} 사용 제한`;
  $('#rlNow').innerHTML = `지금 적용 중: <b>${esc(rulesSummary(RL.seat).replace(/^🛡 /, ''))}</b>${RL.dirty ? '<br><span class="rl-bad">바꾼 내용은 아래 [저장하고 바로 적용]을 눌러야 적용돼요</span>' : ''}`;
  $('#rlOffAll').classList.toggle('hidden', !rlOn(RL.seat));
  $('#rlGuest').textContent = guestRulesText(RL.seat);
  $('#rlAppsOn').checked = d.apps_on;
  $('#rlAppsBody').classList.toggle('dim', !d.apps_on);
  $('#rlApps').innerHTML = d.apps_allow.map((e) => chip(rlLabel(e), rlLabel(e) === e ? '' : e, `data-rlapp-del="${esc(e)}"`)).join('')
    || '<span class="meta">아직 허용한 프로그램이 없어요.</span>';
  const warn = [];
  if (d.apps_on && !d.apps_allow.length) warn.push('허용한 프로그램이 없어서 브라우저·게임 등 모든 프로그램이 꺼져요.');
  if (d.apps_on && d.sites_mode !== 'off' && !d.apps_allow.some((e) => ['chrome.exe', 'msedge.exe', 'whale.exe'].includes(e))) warn.push('인터넷을 쓰려면 브라우저(크롬 chrome.exe · 엣지 msedge.exe · 웨일 whale.exe)도 허용해야 해요.');
  $('#rlWarn').innerHTML = warn.map((w) => `<div>⚠️ ${esc(w)}</div>`).join('');
  $('#rlWarn').classList.toggle('hidden', !warn.length);
  const apps = [...(seen.apps || [])].sort((a, b) => (a.last < b.last ? 1 : -1));
  $('#rlSeenApps').innerHTML = apps.map((a) => {
    const on = d.apps_allow.includes(a.exe);
    return `<div class="rl-row"><div class="grow"><b>${esc(a.label || a.exe)}</b> <small class="meta">${esc(a.exe)}</small><br>
      <small class="meta">마지막 ${esc(shortDate(a.last))}${a.blocked ? ` · <span class="rl-bad">막힘 ${a.blocked}번</span>` : ''}${a.cant ? ' · ⚠️ 관리자 권한으로 켜져 끌 수 없었어요' : ''}</small></div>
      <button type="button" class="btn small ${on ? 'rl-ok' : 'primary'}" data-rlapp-toggle="${esc(a.exe)}" data-label="${esc(a.label || '')}">${on ? '✓ 허용됨' : '허용'}</button></div>`;
  }).join('') || '<p class="meta">아직 기록이 없어요. 아이 PC에서 프로그램을 켜면 여기에 나타나요 (손님 PC 1.9.0 이상).</p>';
  $$('[name="rlMode"]').forEach((r) => (r.checked = r.value === d.sites_mode));
  $('#rlAllowBox').classList.toggle('hidden', d.sites_mode !== 'allow');
  $('#rlBlockBox').classList.toggle('hidden', d.sites_mode === 'off');
  $('#rlSitesAllow').innerHTML = d.sites_allow.map((h) => chip(h, '', `data-rlsite-del="${esc(h)}"`)).join('') || '<span class="meta">아직 허용한 사이트가 없어요. 이대로면 모든 사이트가 막혀요.</span>';
  $('#rlSitesBlock').innerHTML = d.sites_block.map((h) => chip(h, '', `data-rlblock-del="${esc(h)}"`)).join('') || '<span class="meta">없음</span>';
  const sites = [...(seen.sites || [])].sort((a, b) => (a.last < b.last ? 1 : -1));
  $('#rlSeenSites').innerHTML = d.sites_mode === 'off' ? '<p class="meta">사이트 제한이 꺼져 있어요.</p>' : sites.map((s) => {
    const base = rlBase(s.host);
    const allowed = d.sites_mode === 'allow' ? rlMatch(s.host, d.sites_allow) && !rlMatch(s.host, d.sites_block) : !rlMatch(s.host, d.sites_block);
    const btns = allowed ? '<span class="rl-ok-t">✓ 이제 열림</span>'
      : rlMatch(s.host, d.sites_block) ? `<button type="button" class="btn small" data-rlunblock="${esc(s.host)}">막기 풀기</button>`
      : `<button type="button" class="btn small primary" data-rlallow="${esc(s.host)}">허용</button>${base !== s.host ? `<button type="button" class="btn small" data-rlallow="${esc(base)}">${esc(base)} 전체</button>` : ''}`;
    return `<div class="rl-row"><div class="grow"><b>${esc(s.host)}</b><br><small class="meta">${esc(shortDate(s.last))} · ${s.n}번 막힘</small></div><div class="rl-btns">${btns}</div></div>`;
  }).join('') || '<p class="meta">아직 막힌 사이트가 없어요.</p>';
  $('#rlSave').textContent = RL.dirty ? '저장하고 바로 적용' : '저장됨';
  $('#rlSave').disabled = !RL.dirty;
  $('#rlCopy').classList.toggle('hidden', S.seats.size < 2);

  $$('[data-rlapp-del]').forEach((b) => (b.onclick = () => { d.apps_allow = d.apps_allow.filter((e) => e !== b.dataset.rlappDel); rlChange(); }));
  $$('[data-rlapp-toggle]').forEach((b) => (b.onclick = () => {
    const e = b.dataset.rlappToggle;
    if (d.apps_allow.includes(e)) d.apps_allow = d.apps_allow.filter((x) => x !== e);
    else { d.apps_allow.push(e); if (b.dataset.label) d.apps_labels[e] = b.dataset.label; }
    rlChange();
  }));
  $$('[data-rlsite-del]').forEach((b) => (b.onclick = () => { d.sites_allow = d.sites_allow.filter((h) => h !== b.dataset.rlsiteDel); rlChange(); }));
  $$('[data-rlblock-del]').forEach((b) => (b.onclick = () => { d.sites_block = d.sites_block.filter((h) => h !== b.dataset.rlblockDel); rlChange(); }));
  $$('[data-rlallow]').forEach((b) => (b.onclick = () => {
    const h = b.dataset.rlallow;
    if (rlMatch(h, d.sites_block) || d.sites_block.some((x) => x.endsWith('.' + h))) {
      if (!confirm(`${h} 안에 '막을 사이트'로 정한 곳이 있어요. 그곳은 계속 막혀요. 계속할까요?`)) return;
    }
    if (!d.sites_allow.includes(h)) d.sites_allow.push(h);
    rlChange();
  }));
  $$('[data-rlunblock]').forEach((b) => (b.onclick = () => { const h = b.dataset.rlunblock; d.sites_block = d.sites_block.filter((x) => !(h === x || h.endsWith('.' + x))); rlChange(); }));
}
$('#rlAppsOn').onchange = (e) => { RL.d.apps_on = e.target.checked; rlChange(); };
$$('[name="rlMode"]').forEach((r) => (r.onchange = () => { if (r.checked) { RL.d.sites_mode = r.value; rlChange(); } }));
$('#rlAppForm').onsubmit = (e) => {
  e.preventDefault();
  const v = rlExe($('#rlAppIn').value);
  if (!v || v === '.exe') return;
  if (!RL.d.apps_allow.includes(v)) RL.d.apps_allow.push(v);
  $('#rlAppIn').value = ''; rlChange();
};
function addSites(listName, input) {
  const hosts = String(input).split(/[\s,]+/).map(rlHost).filter((h) => h && h.includes('.'));
  if (!hosts.length) { toast('사이트 주소를 입력하세요. 예: ebs.co.kr'); return false; }
  for (const h of hosts) if (!RL.d[listName].includes(h)) RL.d[listName].push(h);
  rlChange(); return true;
}
$('#rlAllowForm').onsubmit = (e) => { e.preventDefault(); if (addSites('sites_allow', $('#rlAllowIn').value)) $('#rlAllowIn').value = ''; };
$('#rlBlockForm').onsubmit = (e) => { e.preventDefault(); if (addSites('sites_block', $('#rlBlockIn').value)) $('#rlBlockIn').value = ''; };
$('#rlStudy').onclick = () => addSites('sites_allow', STUDY_SITES.join(' '));
$('#rlWebtoon').onclick = () => addSites('sites_block', WEBTOON_SITES.join(' '));
const rlRow = (seatId, d) => ({ seat_id: seatId, ...d, updated_at: new Date().toISOString() });
// 모든 제한 풀기: 목록은 남겨 두고 끄기만 한다 (바로 저장)
$('#rlOffAll').onclick = async () => {
  const id = RL.seat;
  if (!confirm(`${seatName(id)}의 프로그램·사이트 제한을 모두 풀까요? (허용 목록은 남아 있어서 나중에 다시 켤 수 있어요)`)) return;
  RL.d.apps_on = false; RL.d.sites_mode = 'off';
  const { data, error } = await sb.from('seat_rules').upsert(rlRow(id, RL.d)).select().single();
  if (error) return toast('저장 실패: ' + error.message);
  S.rules.set(id, data); RL.dirty = false;
  renderRules(); renderSeats(); renderModal();
  toast('🔓 모든 제한을 풀었어요. 몇 초 안에 PC에 적용돼요.');
};
$('#rlSave').onclick = async () => {
  const id = RL.seat, d = RL.d;
  if (d.sites_mode === 'block' && !d.sites_block.length) d.sites_mode = 'off'; // 막을 사이트가 없으면 제한 없음
  if (d.apps_on && !d.apps_allow.length && !confirm('허용한 프로그램이 하나도 없어요. 저장하면 아이 PC의 모든 프로그램이 꺼져요. 저장할까요?')) return;
  if (d.sites_mode === 'allow' && !d.sites_allow.length && !confirm('허용한 사이트가 하나도 없어요. 저장하면 모든 사이트가 막혀요. 저장할까요?')) return;
  const { data, error } = await sb.from('seat_rules').upsert(rlRow(id, d)).select().single();
  if (error) return toast('저장 실패: ' + error.message);
  S.rules.set(id, data); RL.dirty = false;
  renderRules(); renderSeats(); renderModal();
  toast(isOnline(S.seats.get(id)) ? '🛡 저장했어요. 몇 초 안에 PC에 적용돼요.' : '🛡 저장했어요. PC가 켜지면 적용돼요.');
};
$('#rlCopy').onclick = async () => {
  if (RL.dirty) return toast('먼저 저장해 주세요.');
  const others = sortedSeats().filter((s) => s.id !== RL.seat);
  if (!confirm(`이 사용 제한을 다른 PC ${others.length}대(${others.map((s) => s.name).join(', ')})에도 똑같이 적용할까요?`)) return;
  const { data, error } = await sb.from('seat_rules').upsert(others.map((s) => rlRow(s.id, RL.d))).select();
  if (error) return toast('적용 실패: ' + error.message);
  for (const r of data || []) S.rules.set(r.seat_id, r);
  renderSeats(); toast(`🛡 ${others.length}대에 똑같이 적용했어요.`);
};

// ---------- 사용 기록 ----------
// 손님 PC가 1분마다 올리는 기록: use_sessions(실제 사용), power_log(켜짐/꺼짐)
const UG = { seat: '', date: null, sessions: [], powers: [], error: null, loading: false, at: 0, today: new Map() };
const p2 = (n) => String(n).padStart(2, '0');
const hm24 = (t) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const ymdKey = (d) => { d = new Date(d); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
function dur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  if (sec < 60) return `${sec}초`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return [h ? `${h}시간` : '', m ? `${m}분` : ''].filter(Boolean).join(' ') || '0분';
}
const hShort = (sec) => (sec >= 3600 ? `${(sec / 3600).toFixed(sec >= 36000 ? 0 : 1)}h` : `${Math.round(sec / 60)}m`);
const UG_REASON = { time_up: '시간을 다 씀', admin_lock: '관리자가 잠금', admin_end: '관리자가 사용 종료', power: 'PC 끔', sleep: '절전', lost: '갑자기 꺼짐', forced: '강제 종료 → PC 꺼짐', quit: '프로그램 종료', lock: '잠김' };
const UG_OFF = { shutdown: '정상 종료', restart: '다시 시작', sleep: '절전', lost: '갑자기 꺼짐 (전원·강제 종료)', forced: '강제 종료 → PC 꺼짐', quit: '프로그램 종료' };
const fresh = (t) => Date.now() - new Date(t).getTime() < 3 * 60_000; // 1분마다 갱신되므로 3분 안이면 아직 진행 중
const sessLive = (s) => !s.ended_at && fresh(s.last_seen);
const powerOn = (p) => !p.off_at && fresh(p.last_seen);
const sessEnd = (s) => s.ended_at || s.last_seen;
function addApps(into, apps) { for (const [k, v] of Object.entries(apps || {})) into[k] = (into[k] || 0) + v; return into; }

UG.date = dayStart(new Date());
$('#ugDate').value = ymdKey(UG.date);
$('#ugDate').onchange = () => { if ($('#ugDate').value) { UG.date = dayStart($('#ugDate').value + 'T00:00:00'); loadUsage(); } };
$('#ugPrev').onclick = () => { UG.date = addDays(UG.date, -1); $('#ugDate').value = ymdKey(UG.date); loadUsage(); };
$('#ugNext').onclick = () => { UG.date = addDays(UG.date, 1); $('#ugDate').value = ymdKey(UG.date); loadUsage(); };
$('#ugToday').onclick = () => { UG.date = dayStart(new Date()); $('#ugDate').value = ymdKey(UG.date); loadUsage(); };
$('#ugSeat').onchange = () => { UG.seat = $('#ugSeat').value; loadUsage(); };
$('#mUsage').onclick = () => {
  const id = S.openSeat; closeSeat();
  UG.seat = id; UG.date = dayStart(new Date()); $('#ugDate').value = ymdKey(UG.date);
  showTab('usage');
};

// 선택한 날짜까지 7일치를 한 번에 읽는다
async function loadUsage() {
  if (!sb) return;
  const from = addDays(UG.date, -6), to = addDays(UG.date, 1);
  UG.loading = true; renderUsage();
  let q1 = sb.from('use_sessions').select('*').gte('started_at', from.toISOString()).lt('started_at', to.toISOString()).order('started_at', { ascending: false }).limit(3000);
  let q2 = sb.from('power_log').select('*').gte('on_at', addDays(from, -1).toISOString()).lt('on_at', to.toISOString()).order('on_at', { ascending: false }).limit(3000);
  if (UG.seat) { q1 = q1.eq('seat_id', UG.seat); q2 = q2.eq('seat_id', UG.seat); }
  const [a, b] = await Promise.all([q1, q2]);
  UG.error = a.error || b.error || null;
  UG.sessions = a.data || []; UG.powers = b.data || [];
  UG.loading = false; UG.at = Date.now();
  renderUsage();
}
// 기록 탭을 보고 있으면 30초마다 새로 읽는다 (사용 중인 PC는 1분마다 기록을 올림)
setInterval(() => {
  if (!document.hidden && $('#pane-usage').classList.contains('on') && Date.now() - UG.at > 30_000 && !UG.loading) loadUsage();
}, 5000);

function sessionHtml(s, showSeat) {
  const live = sessLive(s);
  const end = live ? '지금' : hm24(sessEnd(s));
  const meta = [
    s.granted_sec != null ? `받은 시간 ${dur(s.granted_sec)}` : '자유 이용',
    s.granted_sec != null && !live && s.granted_sec - s.used_sec >= 60 ? `남긴 시간 ${dur(s.granted_sec - s.used_sec)}` : '',
    live ? '<b style="color:var(--ok)">사용 중</b>' : s.ended_at ? (UG_REASON[s.end_reason] || '') : `<span class="ug-warn">기록 끊김 (마지막 ${hm24(s.last_seen)})</span>`,
  ].filter(Boolean).join(' · ');
  const apps = Object.entries(s.apps || {}).sort((a, b) => b[1] - a[1]).filter(([, v]) => v >= 30).slice(0, 8);
  return `<div class="ug-s ${live ? 'now' : ''}"><div class="h"><span>${showSeat ? `<span class="ug-tag">${esc(s.seat_name || seatName(s.seat_id))}</span>` : ''}🎮 ${hm24(s.started_at)} ~ ${end}</span><span class="used">${dur(s.used_sec)} 사용</span></div>
    <div class="meta">${meta}</div>
    ${apps.length ? `<div class="ug-chips">${apps.map(([k, v]) => `<span class="ug-chip">${esc(k)} <b>${dur(v)}</b></span>`).join('')}</div>` : ''}</div>`;
}
function powerHtml(p, showSeat) {
  const on = powerOn(p);
  const off = on ? '<b style="color:var(--ok)">지금 켜져 있음</b>'
    : p.off_at ? `꺼짐 ${hm24(p.off_at)} · ${UG_OFF[p.off_kind] || '꺼짐'}` : `<span class="ug-warn">꺼짐 ${hm24(p.last_seen)}쯤 (기록 끊김)</span>`;
  const len = (on ? Date.now() : new Date(p.off_at || p.last_seen).getTime()) - new Date(p.on_at).getTime();
  return `<div class="ug-p">${showSeat ? `<span class="ug-tag">${esc(p.seat_name || seatName(p.seat_id))}</span>` : ''}⏻ 켜짐 ${hm24(p.on_at)} → ${off} <span style="opacity:.8">(${dur(len / 1000)})</span></div>`;
}
// 그날 PC가 켜져 있던 시간 (자정을 넘긴 부분은 잘라서)
function powerSecIn(p, from, to) {
  const a = Math.max(new Date(p.on_at).getTime(), from.getTime());
  const b = Math.min(powerOn(p) ? Date.now() : new Date(p.off_at || p.last_seen).getTime(), to.getTime());
  return Math.max(0, (b - a) / 1000);
}

function renderUsage() {
  const keep = UG.seat;
  $('#ugSeat').innerHTML = '<option value="">전체 PC</option>' + seatOptions(keep);
  $('#ugSeat').value = keep;
  const box = $('#ugBody');
  if (UG.error) {
    const missing = /does not exist|schema cache|not find/i.test(UG.error.message || '');
    box.innerHTML = missing
      ? '<p class="empty">사용 기록을 쓰려면 Supabase <b>SQL Editor</b>에서 <b>사용기록 SQL</b>을 한 번 실행해야 합니다.</p>'
      : `<p class="empty">기록을 읽지 못했습니다: ${esc(UG.error.message)}</p>`;
    return;
  }
  if (UG.loading && !UG.at) { box.innerHTML = '<p class="empty">불러오는 중…</p>'; return; }
  const showSeat = !UG.seat;
  const from = UG.date, to = addDays(UG.date, 1);
  const inDay = (t) => { const x = new Date(t); return x >= from && x < to; };
  const daySess = UG.sessions.filter((s) => inDay(s.started_at));
  const dayPow = UG.powers.filter((p) => powerSecIn(p, from, to) > 0 || inDay(p.on_at));

  // 7일 막대
  const week = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(UG.date, i - 6), e = addDays(d, 1);
    const sec = UG.sessions.filter((s) => { const x = new Date(s.started_at); return x >= d && x < e; }).reduce((a, s) => a + (s.used_sec || 0), 0);
    return { d, sec };
  });
  const maxW = Math.max(3600, ...week.map((w) => w.sec));
  const weekHtml = `<div class="ug-card"><h3>최근 7일 실제 사용 시간 <small>${showSeat ? '전체 PC 합계' : esc(seatName(UG.seat))} · 막대를 누르면 그날 기록</small></h3>
    <div class="ug-week">${week.map((w) => `<button class="ug-wd ${ymdKey(w.d) === ymdKey(UG.date) ? 'on' : ''}" data-ugday="${ymdKey(w.d)}">
      <span class="v">${w.sec ? hShort(w.sec) : ''}</span><span class="bar" style="height:${Math.round((w.sec / maxW) * 90)}px"></span>
      <span class="d">${'일월화수목금토'[w.d.getDay()]} ${w.d.getDate()}</span></button>`).join('')}</div></div>`;

  // PC별 그날 요약
  const seatIds = UG.seat ? [UG.seat] : [...new Set([...daySess.map((s) => s.seat_id), ...dayPow.map((p) => p.seat_id)])];
  const d = UG.date;
  const title = `${d.getMonth() + 1}월 ${d.getDate()}일 (${'일월화수목금토'[d.getDay()]})${ymdKey(d) === ymdKey(new Date()) ? ' · 오늘' : ''}`;
  const sumHtml = `<div class="ug-card"><h3>${title} 요약</h3>${seatIds.length ? `<div class="ug-sum">${seatIds.map((id) => {
    const ss = daySess.filter((s) => s.seat_id === id), ps = dayPow.filter((p) => p.seat_id === id);
    const used = ss.reduce((a, s) => a + (s.used_sec || 0), 0), on = ps.reduce((a, p) => a + powerSecIn(p, from, to), 0);
    const name = ss[0]?.seat_name || ps[0]?.seat_name;
    return `<div class="ug-seat"><b>${esc(S.seats.get(id)?.name || name || '(삭제된 PC)')}</b><div class="big">${dur(used)}</div>
      <div class="meta">실제 사용 · ${ss.length}번 이용${on ? ` · PC 켜짐 ${dur(on)}` : ''}</div></div>`;
  }).join('')}</div>` : '<div class="summary">이날은 기록이 없습니다.</div>'}</div>`;

  // 프로그램별
  const apps = Object.entries(daySess.reduce((a, s) => addApps(a, s.apps), {})).sort((a, b) => b[1] - a[1]).filter(([, v]) => v >= 30);
  const maxA = apps[0]?.[1] || 1;
  const appHtml = `<div class="ug-card"><h3>프로그램별 사용 시간 <small>맨 앞에 띄워 놓고 쓴 시간</small></h3>${apps.length
    ? `<div class="ug-apps">${apps.slice(0, 20).map(([k, v]) => `<div class="ug-app"><span class="n" title="${esc(k)}">${esc(k)}</span><span class="track"><span class="fill" style="width:${Math.max(2, Math.round((v / maxA) * 100))}%;display:block"></span></span><span class="t">${dur(v)}</span></div>`).join('')}</div>`
    : '<div class="summary">기록된 프로그램이 없습니다. (손님 PC 프로그램 1.5.0부터 기록됩니다)</div>'}</div>`;

  // 시간순 기록 (최근 것부터)
  const items = [...daySess.map((s) => ({ t: s.started_at, h: sessionHtml(s, showSeat) })), ...dayPow.map((p) => ({ t: p.on_at, h: powerHtml(p, showSeat) }))]
    .sort((a, b) => (a.t < b.t ? 1 : -1));
  const tlHtml = `<div class="ug-card"><h3>이용 기록 <small>🎮 실제 사용 · ⏻ PC 켜짐/꺼짐</small></h3>${items.length ? `<div class="ug-tl">${items.map((x) => x.h).join('')}</div>` : '<div class="summary">이날은 기록이 없습니다.</div>'}</div>`;

  box.innerHTML = weekHtml + sumHtml + appHtml + tlHtml;
  $$('[data-ugday]').forEach((b) => (b.onclick = () => {
    UG.date = dayStart(b.dataset.ugday + 'T00:00:00'); $('#ugDate').value = b.dataset.ugday;
    loadUsage();
  }));
}

// 좌석 창: 오늘 실제 사용 시간 한 줄
async function renderSeatUsageLine(id) {
  const el = $('#mUsageLine');
  const c = UG.today.get(id);
  if (c && Date.now() - c.at < 60_000) { el.textContent = c.text; return; }
  if (c?.busy) return;
  UG.today.set(id, { ...(c || {}), busy: true, at: c?.at || 0, text: c?.text || '사용 기록' });
  const { data, error } = await sb.from('use_sessions').select('used_sec').eq('seat_id', id).gte('started_at', dayStart(new Date()).toISOString()).limit(500);
  const text = error ? '사용 기록 (SQL 설정 필요)' : `오늘 실제 사용 ${dur((data || []).reduce((a, s) => a + (s.used_sec || 0), 0))} · ${(data || []).length}번`;
  UG.today.set(id, { at: Date.now(), text, busy: false });
  if (S.openSeat === id) el.textContent = text;
}

// ---------- 알림 ----------
let audioCtx = null;
function beep(kind) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const tones = kind === 'order' ? [880, 1175] : kind === 'call' ? [988, 740, 988] : [660];
    tones.forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = f; o.connect(g); g.connect(audioCtx.destination);
      const t = audioCtx.currentTime + i * 0.18;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.3, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      o.start(t); o.stop(t + 0.17);
    });
  } catch {}
}
document.addEventListener('pointerdown', () => { try { audioCtx ||= new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {} }, { once: true });

function toast(text, kind = '', onClick) {
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' t-' + kind : ''); el.textContent = text;
  el.onclick = () => { el.remove(); onClick?.(); };
  $('#toasts').prepend(el);
  setTimeout(() => el.remove(), kind ? 8000 : 3500);
}
async function alertUser(kind, text, seatId, onClick) {
  toast(text, kind, onClick || (seatId ? () => openSeat(seatId) : undefined));
  beep(kind);
  navigator.vibrate?.(kind === 'call' ? [200, 100, 200] : 200);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) reg.showNotification('PC방 관리자', { body: text, icon: 'icons/icon-192.png', tag: kind + (seatId || ''), renotify: true });
      else new Notification('PC방 관리자', { body: text });
    } catch {}
  }
}
const inApp = !!window.PCBangApp;
function updateNotifyBtn() {
  if (inApp) {
    const on = window.PCBangApp.hasAlerts();
    $('#notifyBtn').textContent = on ? '🔔' : '🔕';
    $('#notifyBtn').title = on ? '앱 알림 켜짐 (알림 설정 열기)' : '앱 알림 꺼짐';
    return;
  }
  const on = 'Notification' in window && Notification.permission === 'granted';
  $('#notifyBtn').textContent = on ? '🔔' : '🔕';
  $('#notifyBtn').title = on ? '알림 켜짐' : '알림 켜기';
}
$('#notifyBtn').onclick = async () => {
  if (inApp) {
    if (window.PCBangApp.hasAlerts()) return window.PCBangApp.openNotificationSettings();
    return toast('앱 알림을 켜려면 로그아웃(⎋) 후 다시 로그인해 주세요.', 'call');
  }
  if (!('Notification' in window)) return toast('이 브라우저는 알림을 지원하지 않습니다. 핸드폰에서는 홈 화면에 추가한 뒤 사용하세요.');
  const p = await Notification.requestPermission();
  updateNotifyBtn();
  toast(p === 'granted' ? '알림을 켰습니다.' : '알림이 허용되지 않았습니다.');
};

// ---------- 새 버전 자동 반영 ----------
// 화면 파일(app.js, index.html)이 바뀌면 다시 불러온다. 앱/홈 화면 아이콘에서도 저절로 최신이 된다.
let shellSig = null;
async function shellSignature() {
  const texts = await Promise.all(['app.js', 'index.html', 'style.css'].map((f) => fetch(f + '?t=' + Date.now(), { cache: 'no-store' }).then((r) => r.text())));
  let h = 0;
  for (const t of texts) for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
  return h;
}
async function checkNewVersion() {
  try {
    const sig = await shellSignature();
    if (shellSig === null) shellSig = sig;
    else if (sig !== shellSig && !S.openSeat && !S.openChat) location.reload();
  } catch {}
}
checkNewVersion();
setInterval(checkNewVersion, 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkNewVersion(); });

// ---------- 화면 크게 보기 (핀치 줌 / 두 번 탭 / 마우스 휠) ----------
const zoom = { open: false, s: 1, x: 0, y: 0, pts: new Map(), start: null, lastTap: 0 };
function applyZoom() {
  const img = $('#zImg'), box = $('#zoomView');
  zoom.s = Math.min(6, Math.max(1, zoom.s));
  // 이미지가 화면 밖으로 너무 나가지 않게
  const mx = (box.clientWidth * (zoom.s - 1)) / 2, my = (box.clientHeight * (zoom.s - 1)) / 2;
  zoom.x = Math.min(mx, Math.max(-mx, zoom.x)); zoom.y = Math.min(my, Math.max(-my, zoom.y));
  img.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
}
// (cx, cy) 지점을 기준으로 확대 배율을 바꾼다
function zoomAt(ns, cx, cy) {
  const box = $('#zoomView').getBoundingClientRect();
  const px = cx - box.left - box.width / 2, py = cy - box.top - box.height / 2;
  ns = Math.min(6, Math.max(1, ns));
  zoom.x = px - ((px - zoom.x) * ns) / zoom.s; zoom.y = py - ((py - zoom.y) * ns) / zoom.s; zoom.s = ns;
  applyZoom();
}
function openZoom() {
  if (!$('#mFrame').getAttribute('src')) return;
  zoom.open = true; zoom.s = 1; zoom.x = 0; zoom.y = 0;
  $('#zImg').src = $('#mFrame').src;
  $('#zName').textContent = $('#mName').textContent;
  $('#zoomView').classList.remove('hidden'); applyZoom();
}
function closeZoom() { zoom.open = false; zoom.pts.clear(); $('#zoomView').classList.add('hidden'); }
$('#mLive').onclick = openZoom;
$('#zClose').onclick = closeZoom;
const zCenter = () => { const r = $('#zoomView').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
$('#zIn').onclick = () => zoomAt(zoom.s * 1.5, ...zCenter());
$('#zOut').onclick = () => zoomAt(zoom.s / 1.5, ...zCenter());
{
  const v = $('#zoomView');
  v.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.zbar')) return;
    v.setPointerCapture(e.pointerId);
    zoom.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    zoom.start = null;
    if (zoom.pts.size === 1) {
      const now = Date.now();
      if (now - zoom.lastTap < 300) { zoomAt(zoom.s > 1.2 ? 1 : 2.5, e.clientX, e.clientY); zoom.lastTap = 0; }
      else zoom.lastTap = now;
    }
  });
  v.addEventListener('pointermove', (e) => {
    const p = zoom.pts.get(e.pointerId); if (!p) return;
    const pts = [...zoom.pts.values()];
    if (zoom.pts.size === 1) {
      zoom.x += e.clientX - p.x; zoom.y += e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY; applyZoom();
    } else if (zoom.pts.size === 2) {
      p.x = e.clientX; p.y = e.clientY;
      const [a, b] = pts, dist = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (!zoom.start) zoom.start = { dist, s: zoom.s, cx, cy };
      else {
        zoom.x += cx - zoom.start.cx; zoom.y += cy - zoom.start.cy; zoom.start.cx = cx; zoom.start.cy = cy;
        zoomAt((zoom.start.s * dist) / zoom.start.dist, cx, cy);
      }
    }
  });
  const up = (e) => { zoom.pts.delete(e.pointerId); zoom.start = null; };
  v.addEventListener('pointerup', up); v.addEventListener('pointercancel', up);
  v.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(zoom.s * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY); }, { passive: false });
  window.addEventListener('resize', () => { if (zoom.open) applyZoom(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && zoom.open) closeZoom(); });
}

// 손님 PC 프로그램 버전 (켜져 있는 PC가 알려 준 값)과 최신 버전 비교
let latestGuest = null;
async function loadLatestGuest() {
  try { latestGuest = await (await fetch('guest-update/version.json', { cache: 'no-store' })).json(); } catch {}
}
loadLatestGuest(); setInterval(loadLatestGuest, 10 * 60 * 1000);
function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso), p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function guestVerText(id, s) {
  if (!isOnline(s)) return '손님 PC 프로그램: PC가 꺼져 있어 확인 불가';
  const m = S.agentVer?.get(id);
  if (!m) return '손님 PC 프로그램: v1.2.3 이하 (다음 업데이트 후 표시)';
  let t = `손님 PC 프로그램 v${m.version}${m.updated ? ' · ' + shortDate(m.updated) + ' 업데이트' : ''}`;
  if (latestGuest?.version) t += latestGuest.version === m.version ? ' ✅ 최신' : ` ⏳ 최신 v${latestGuest.version} (PC가 잠기면 자동 적용)`;
  return t;
}

function showVersion() {
  const appVer = window.PCBangApp ? ` · 앱 #${window.PCBangApp.version()}` : '';
  const text = `화면 v${APP_VERSION} · ${APP_UPDATED.slice(5).replace('-', '/')} 업데이트${appVer}`;
  $('#verLine').textContent = text;
  $('#verLogin').textContent = text;
}
showVersion();

// ---------- 시작 ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
updateNotifyBtn();
(async () => {
  const c = getCfg();
  if (!c.url || !c.key) return showLogin();
  sb = createClient(c.url, c.key);
  const { data } = await sb.auth.getSession();
  if (!data.session) return showLogin();
  try { await enter(); } catch (e) { return showLogin(String(e.message || e)); }
  if (inApp && !window.PCBangApp.hasAlerts()) toast('앱을 닫아도 알림을 받으려면 로그아웃(⎋) 후 다시 로그인해 주세요.', 'call');
})();
