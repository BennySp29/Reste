import {
  DEFAULT_EXPENSE_CATEGORIES,
  DEFAULT_INCOME_CATEGORIES,
  FREQUENCY_OPTIONS,
  buildArchiveAndInsights,
  buildPotSpendSeries,
  clampPayday,
  computeBudgetModel,
  computeMonthlyAmount,
  computeNextMonthModel,
  computePrepaymentTarget,
  getCurrentCycleKey,
  getCycleKeyForDate,
  getCycleRange,
  getNextCycleKey,
  hasNextSplitOverride,
} from './budget-engine.js?v=25';

const APP_VERSION = '3.0';

const SUPABASE_URL = 'https://rpegjcnwtsjdbqrxxzrm.supabase.co';
const SUPABASE_KEY = 'sb_publishable_3QFbL-uHbTadq5eQpUdDiA_hTicgtOL';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    storageKey: 'reste_supabase_auth',
  },
});

function loadCollapsedSections() {
  try {
    const raw = localStorage.getItem('reste_collapsed_v1');
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore storage errors
  }
  return { 'joint:income': true, 'joint:prepayment': true, 'joint:debt': true };
}

const state = {
  user: null,
  profile: null,
  household: null,
  members: [],
  items: [],
  spendLogs: [],
  snapshots: [],
  cycleNotices: [],
  activeTab: 'overview',
  viewCycle: 'current',
  personalScope: 'partner_a',
  jointFilterCat: 'All',
  personalFilterCat: 'All',
  jointSearch: '',
  selectedPieCat: null,
  spendChartPot: 'ALL',
  spendChartCycle: null,
  splitUnlocked: false,
  expandedNotices: {},
  collapsedSections: loadCollapsedSections(),
  showShareCode: false,
  rollingOver: false,
  loadingSession: false,
  authMode: 'login',
  passwordRecovery: false,
  darkMode: localStorage.getItem('reste_dark') === '1',
  online: navigator.onLine,
  channel: null,
  presenceNames: [],
  offlineQueue: [],
  flushing: false,
  selectedLogPot: '',
  selectedSpendPaidBy: 'joint',
};

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtMoney(val, currencyOverride) {
  const cur = currencyOverride || state.household?.currency || '£';
  const num = Number(val || 0);
  const abs = Math.abs(num).toLocaleString('en-GB', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < -0.004 ? `-${cur}${abs}` : `${cur}${abs}`;
}

function fmtPct(ratio) {
  return `${(Number(ratio || 0) * 100).toFixed(1)}%`;
}

function todayISO() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function fmtOrdinal(n) {
  const num = Number(n) || 1;
  const mod100 = num % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${num}th`;
  switch (num % 10) {
    case 1:
      return `${num}st`;
    case 2:
      return `${num}nd`;
    case 3:
      return `${num}rd`;
    default:
      return `${num}th`;
  }
}

function buildPaydayOptionsHtml(selectedDay) {
  const sel = clampPayday(selectedDay);
  return Array.from({ length: 31 }, (_, idx) => {
    const d = idx + 1;
    const label = d === 1 ? '1st (Calendar month)' : `${fmtOrdinal(d)} (to ${fmtOrdinal(d - 1)})`;
    return `<option value="${d}" ${d === sel ? 'selected' : ''}>${label}</option>`;
  }).join('');
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function setBanner(elId, msg, type = 'err') {
  const el = $(elId);
  if (!el) return;
  if (!msg) {
    el.className = 'hidden';
    el.textContent = '';
    return;
  }
  el.className = type === 'ok' ? 'ok-banner' : 'err-banner';
  el.textContent = msg;
}

function toAuthEmail(identifier) {
  const clean = String(identifier || '').trim().toLowerCase();
  if (!clean) return '';
  if (clean.includes('@')) return clean;
  const slug = clean.replace(/[^a-z0-9._-]/g, '');
  return slug ? `${slug}@users.reste.app` : '';
}

function hasStoredAuthSession() {
  try {
    const raw = localStorage.getItem('reste_supabase_auth');
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed.refresh_token === 'string' && parsed.refresh_token.length > 0);
  } catch {
    return false;
  }
}

function isTransientAuthError(err) {
  if (!navigator.onLine) return true;
  if (!err) return false;
  if (err.name === 'AuthRetryableFetchError') return true;
  if (typeof err.status === 'number' && (err.status === 0 || err.status >= 500)) return true;
  const msg = String(err.message || '');
  return /failed to fetch|networkerror|network request failed|load failed|timeout|abort|unexpected token|50[0-9]|52[0-9]/i.test(msg);
}

function formatAuthError(err, mode) {
  if (isTransientAuthError(err)) {
    return !navigator.onLine
      ? 'You appear to be offline. Reconnect and try again.'
      : 'Temporary server connection issue — your account is safe. Please wait a moment and try again.';
  }
  const msg = String(err?.message || '');
  if (mode === 'login') {
    if (err?.status === 400 || /invalid login credentials|invalid_credentials/i.test(msg)) {
      return 'Invalid username/email or password.';
    }
    return msg || 'Sign in failed. Please try again.';
  }
  if (mode === 'reset') {
    if (err?.status === 429 || /rate limit/i.test(msg)) {
      return 'Too many reset requests — please wait a minute and try again.';
    }
    return msg || 'Could not send reset link. Please try again.';
  }
  return msg || 'Authentication failed.';
}

function showReconnectGate(customMsg) {
  const el = $('reconnect-msg');
  if (el) {
    el.textContent =
      customMsg ||
      (!navigator.onLine
        ? 'You appear to be offline — you are still signed in.'
        : 'Having trouble reaching the server right now — you are still signed in.');
  }
  teardownRealtime();
  showView('reconnect');
}

async function checkPasswordPwned(password) {
  if (!password || !window.crypto?.subtle || !navigator.onLine) {
    return { pwned: false, skipped: true };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const buf = await window.crypto.subtle.digest('SHA-1', new TextEncoder().encode(password));
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
    const prefix = hex.slice(0, 5);
    const suffix = hex.slice(5);
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { 'Add-Padding': 'true' },
      signal: ctrl.signal,
    });
    if (!res.ok) return { pwned: false, skipped: true };
    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      const [hashSuffix, countStr] = line.split(':');
      if (hashSuffix === suffix) {
        const count = parseInt(countStr, 10) || 0;
        return { pwned: count > 0, count };
      }
    }
    return { pwned: false, count: 0 };
  } catch {
    return { pwned: false, skipped: true };
  } finally {
    clearTimeout(timer);
  }
}

async function assertPasswordSafe(password) {
  const res = await checkPasswordPwned(password);
  if (res.pwned) {
    throw new Error('This password appeared in a known data breach. Please choose a different password.');
  }
}

function queueStorageKey() {
  return state.user ? `reste_queue_${state.user.id}` : 'reste_queue_anon';
}

function loadOfflineQueue() {
  try {
    const raw = localStorage.getItem(queueStorageKey());
    state.offlineQueue = raw ? JSON.parse(raw) : [];
  } catch {
    state.offlineQueue = [];
  }
}

function saveOfflineQueue() {
  try {
    localStorage.setItem(queueStorageKey(), JSON.stringify(state.offlineQueue));
  } catch {
    // ignore quota errors
  }
}

function isSectionCollapsed(key, defaultCollapsed = false) {
  if (Object.prototype.hasOwnProperty.call(state.collapsedSections, key)) {
    return Boolean(state.collapsedSections[key]);
  }
  return defaultCollapsed;
}

function toggleSectionCollapsed(key, defaultCollapsed = false) {
  state.collapsedSections[key] = !isSectionCollapsed(key, defaultCollapsed);
  try {
    localStorage.setItem('reste_collapsed_v1', JSON.stringify(state.collapsedSections));
  } catch {
    // ignore storage errors
  }
  renderAll();
}

function bindSectionToggles(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-toggle-sec]').forEach((hdr) => {
    hdr.addEventListener('click', (e) => {
      if (e.target.closest('button, input, select, a')) return;
      const key = hdr.dataset.toggleSec;
      const def = hdr.dataset.secDef === '1';
      toggleSectionCollapsed(key, def);
    });
  });
}

function updateSyncBar() {
  const bar = $('sync-bar');
  const txt = $('sync-txt');
  const dot = $('topbar-live-dot');
  const pill = $('presence-pill');

  if (!state.household) {
    bar?.classList.add('hidden');
    dot?.classList.add('hidden');
    pill?.classList.add('hidden');
    return;
  }

  const isDegraded = !state.online || state.offlineQueue.length > 0;

  if (dot) {
    dot.classList.remove('hidden');
    dot.classList.toggle('off', isDegraded);
    dot.title = isDegraded ? 'Offline / queued changes' : 'Live sync active';
  }

  if (pill) {
    const others = state.presenceNames.filter(
      (n) => n && n !== (state.profile?.display_name || state.profile?.username)
    );
    if (others.length > 0) {
      pill.textContent = `${others.join(', ')} live`;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
  }

  if (bar && txt) {
    if (isDegraded) {
      bar.className = 'sync-bar off';
      const q = state.offlineQueue.length;
      txt.textContent = !state.online
        ? `Offline — ${q ? `${q} change(s) queued to save` : 'viewing saved snapshot'}`
        : `Syncing ${q} queued change(s)…`;
    } else {
      bar.classList.add('hidden');
    }
  }
}

// ─── DARK MODE & SERVICE WORKER ───────────────────────────────────────────────
function applyDarkMode() {
  document.body.classList.toggle('dark', state.darkMode);
  const btn = $('dark-toggle');
  if (btn) btn.textContent = state.darkMode ? '☀️' : '🌙';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', state.darkMode ? '#091210' : '#132a26');
}

let swRefreshing = false;
let lastSwCheck = 0;

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || swRefreshing) return;
    swRefreshing = true;
    window.location.reload();
  });

  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event?.data?.type === 'SW_UPDATED' && !swRefreshing) {
      swRefreshing = true;
      window.location.reload();
    }
  });

  navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      const checkUpdate = () => {
        const now = Date.now();
        if (now - lastSwCheck < 15000) return;
        lastSwCheck = now;
        reg.update().catch(() => {});
      };

      if (reg.waiting) {
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      }

      reg.addEventListener('updatefound', () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener('statechange', () => {
          if (nextWorker.state === 'installed' && navigator.serviceWorker.controller) {
            nextWorker.postMessage({ type: 'SKIP_WAITING' });
          }
        });
      });

      checkUpdate();
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkUpdate();
      });
      window.addEventListener('focus', checkUpdate);
      window.addEventListener('online', checkUpdate);
    })
    .catch(() => {});
}

// ─── MODAL SYSTEM ─────────────────────────────────────────────────────────────
function openModal(title, htmlBuilder) {
  $('modal-title').textContent = title;
  const body = $('modal-body');
  body.innerHTML = '';
  htmlBuilder(body);
  $('modal-overlay').classList.add('open');
}

function closeModal() {
  $('modal-overlay').classList.remove('open');
}

// ─── DATA LOADING & REALTIME SYNC ─────────────────────────────────────────────
async function loadProfileAndHousehold() {
  if (state.loadingSession) return;
  state.loadingSession = true;
  try {
    const { data: sessData, error: sessErr } = await sb.auth.getSession();
    const session = sessData?.session;

    if (state.passwordRecovery) {
      state.user = session?.user || null;
      teardownRealtime();
      showView('recovery');
      return;
    }

    if (!session?.user) {
      if (isTransientAuthError(sessErr) || hasStoredAuthSession()) {
        showReconnectGate();
        return;
      }
      state.user = null;
      state.profile = null;
      state.household = null;
      teardownRealtime();
      showView('auth');
      return;
    }

    state.user = session.user;
    loadOfflineQueue();

    let { data: prof, error: profErr } = await sb
      .from('profiles')
      .select('*')
      .eq('id', session.user.id)
      .maybeSingle();

    if (profErr && isTransientAuthError(profErr)) throw profErr;

    if (!prof) {
      const meta = session.user.user_metadata || {};
      const uname = String(meta.username || session.user.email?.split('@')[0] || 'member')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '');
      const { data: created, error: createErr } = await sb
        .from('profiles')
        .upsert({
          id: session.user.id,
          username: uname || `user_${session.user.id.slice(0, 6)}`,
          display_name: meta.display_name || uname || 'Member',
          email: meta.contact_email || '',
        })
        .select()
        .single();
      if (createErr && isTransientAuthError(createErr)) throw createErr;
      prof = created;
    }

    state.profile = prof;
    $('setup-user-name').textContent = prof?.display_name || prof?.username || 'friend';

    let householdId = prof?.active_household_id || null;
    if (!householdId) {
      const { data: memberships, error: memErr } = await sb
        .from('household_members')
        .select('household_id')
        .eq('user_id', session.user.id)
        .limit(1);
      if (memErr && isTransientAuthError(memErr)) throw memErr;
      if (memberships?.length) {
        householdId = memberships[0].household_id;
        await sb.from('profiles').update({ active_household_id: householdId }).eq('id', session.user.id);
      }
    }

    if (!householdId) {
      state.household = null;
      teardownRealtime();
      showView('household-setup');
      return;
    }

    const ok = await fetchHouseholdData(householdId);
    if (!ok) return;
    await maybeRunCycleRollover();
    if (session?.access_token) {
      await sb.realtime.setAuth(session.access_token);
    }
    setupRealtime(householdId);
    await flushOfflineQueue();
    showView('app');
    renderAll();
  } catch (err) {
    if (isTransientAuthError(err) || hasStoredAuthSession()) {
      showReconnectGate();
    } else {
      state.user = null;
      state.profile = null;
      state.household = null;
      teardownRealtime();
      showView('auth');
    }
  } finally {
    state.loadingSession = false;
  }
}

async function maybeRunCycleRollover() {
  const h = state.household;
  if (!h || state.rollingOver || !navigator.onLine) return;
  const curKey = getCurrentCycleKey(h.payday_day);
  if (h.last_rollover_cycle && h.last_rollover_cycle >= curKey) return;

  state.rollingOver = true;
  try {
    const prevLabel = h.last_rollover_cycle ? getCycleRange(h.last_rollover_cycle, h.payday_day).fullLabel : '';
    const { data } = await sb.rpc('perform_cycle_rollover_rpc', {
      p_household_id: h.id,
      p_current_cycle: curKey,
      p_prev_label: prevLabel,
    });
    if (data?.rolled_over) {
      await fetchHouseholdData(h.id);
      renderAll();
      broadcastChange('New monthly cycle started — pots reset to £0');
      showToast('New monthly cycle started — pots archived & reset');
    } else if (data?.initialized) {
      await fetchHouseholdData(h.id);
    }
  } catch {
    // ignore transient offline rollover error
  } finally {
    state.rollingOver = false;
  }
}

function getMyPartnerSlot() {
  const myMembership = state.members.find((m) => m.user_id === state.user?.id);
  if (myMembership?.partner_slot === 'b') return 'b';
  if (myMembership?.partner_slot === 'a') return 'a';
  if (state.items.some((i) => i.scope === 'partner_b') && !state.items.some((i) => i.scope === 'partner_a')) {
    return 'b';
  }
  const myName = (state.profile?.display_name || '').trim().toLowerCase();
  const pbName = (state.household?.partner_b_name || '').trim().toLowerCase();
  if (myName && pbName && myName === pbName) return 'b';
  return 'a';
}

function getMyPersonalScope() {
  return getMyPartnerSlot() === 'b' ? 'partner_b' : 'partner_a';
}

async function fetchHouseholdData(householdId) {
  const [hhRes, memRes, profsRes, itemsRes, logsRes, snapRes, noticeRes] = await Promise.all([
    sb.from('households').select('*').eq('id', householdId).single(),
    sb.from('household_members').select('*').eq('household_id', householdId),
    sb.from('profiles').select('id, username, display_name, avatar_color'),
    sb.from('budget_items').select('*').eq('household_id', householdId).eq('archived_cycle', '').order('sort_order', { ascending: true }).order('created_at', { ascending: true }),
    sb.from('spend_logs').select('*').eq('household_id', householdId).order('spend_date', { ascending: false }).order('created_at', { ascending: false }),
    sb.from('monthly_snapshots').select('*').eq('household_id', householdId).order('month_key', { ascending: true }),
    sb.from('cycle_notices').select('*').eq('household_id', householdId).eq('dismissed', false).order('created_at', { ascending: false }),
  ]);

  if (hhRes.error || !hhRes.data) {
    if (hhRes.error && isTransientAuthError(hhRes.error)) {
      if (state.household) return false;
      throw hhRes.error;
    }
    state.household = null;
    showView('household-setup');
    return false;
  }

  const profMap = Object.fromEntries((profsRes.data || []).map((p) => [p.id, p]));
  state.household = hhRes.data;
  state.members = (memRes.data || []).map((m) => ({
    ...m,
    profiles: profMap[m.user_id] || null,
  }));
  state.items = itemsRes.data || [];
  state.spendLogs = logsRes.data || [];
  state.snapshots = snapRes.data || [];
  state.cycleNotices = noticeRes.data || [];

  // Always lock personal view strictly to the authenticated user's own partner slot
  state.personalScope = getMyPersonalScope();

  $('topbar-sub').textContent = state.household.name;
  updateSyncBar();
  return true;
}

let refreshDebounce = null;
function scheduleRefresh(summaryText) {
  if (!state.household) return;
  clearTimeout(refreshDebounce);
  refreshDebounce = setTimeout(async () => {
    await fetchHouseholdData(state.household.id);
    renderAll();
    if (summaryText) showToast(summaryText);
  }, 120);
}

function teardownRealtime() {
  if (state.channel) {
    sb.removeChannel(state.channel);
    state.channel = null;
  }
  state.presenceNames = [];
  updateSyncBar();
}

function setupRealtime(householdId) {
  if (state.channel) sb.removeChannel(state.channel);
  const myName = state.profile?.display_name || state.profile?.username || 'Partner';

  const ch = sb.channel(`household:${householdId}`, {
    config: { presence: { key: state.user?.id || myName } },
  });

  ch.on(
    'postgres_changes',
    { event: '*', schema: 'public', table: 'households', filter: `id=eq.${householdId}` },
    () => scheduleRefresh()
  )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'budget_items', filter: `household_id=eq.${householdId}` },
      () => scheduleRefresh()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'spend_logs', filter: `household_id=eq.${householdId}` },
      () => scheduleRefresh()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'monthly_snapshots', filter: `household_id=eq.${householdId}` },
      () => scheduleRefresh()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'household_members', filter: `household_id=eq.${householdId}` },
      () => scheduleRefresh()
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'cycle_notices', filter: `household_id=eq.${householdId}` },
      () => scheduleRefresh()
    )
    .on('broadcast', { event: 'sync_ping' }, ({ payload }) => {
      if (!payload || payload.senderId === state.user?.id) return;
      scheduleRefresh(payload.message || `${payload.actor || 'Partner'} updated the planner`);
    })
    .on('presence', { event: 'sync' }, () => {
      const pres = ch.presenceState();
      const names = [];
      Object.values(pres).forEach((entries) => {
        entries.forEach((e) => {
          if (e.name && !names.includes(e.name)) names.push(e.name);
        });
      });
      state.presenceNames = names;
      updateSyncBar();
    })
    .subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        await ch.track({ user_id: state.user?.id, name: myName });
      }
    });

  state.channel = ch;
}

function ensureRealtimeConnected() {
  if (!state.household || !navigator.onLine) return;
  const chState = state.channel?.state;
  if (!state.channel || chState === 'closed' || chState === 'errored') {
    setupRealtime(state.household.id);
  }
}

async function broadcastChange(message) {
  if (!state.channel || !state.user) return;
  try {
    await state.channel.send({
      type: 'broadcast',
      event: 'sync_ping',
      payload: {
        senderId: state.user.id,
        actor: state.profile?.display_name || state.profile?.username || 'Partner',
        message,
      },
    });
  } catch {
    // ignore transient broadcast error
  }
}

// ─── PERSISTENT CLOUD MUTATIONS + OFFLINE QUEUE ───────────────────────────────
function applyOptimisticState(op) {
  if (!op) return;
  if (op.table === 'households' && state.household && op.id === state.household.id) {
    state.household = { ...state.household, ...op.payload };
  } else if (op.table === 'budget_items') {
    if (op.action === 'update') {
      state.items = state.items.map((it) => (it.id === op.id ? { ...it, ...op.payload } : it));
    } else if (op.action === 'delete') {
      state.items = state.items.filter((it) => it.id !== op.id);
    } else if (op.action === 'insert') {
      state.items = [...state.items, { id: `tmp_${Date.now()}`, ...op.payload }];
    }
  } else if (op.table === 'spend_logs') {
    if (op.action === 'update') {
      state.spendLogs = state.spendLogs.map((l) => (l.id === op.id ? { ...l, ...op.payload } : l));
    } else if (op.action === 'delete') {
      state.spendLogs = state.spendLogs.filter((l) => l.id !== op.id);
    } else if (op.action === 'insert') {
      state.spendLogs = [{ id: `tmp_${Date.now()}`, ...op.payload }, ...state.spendLogs];
    }
  } else if (op.table === 'cycle_notices') {
    if (op.action === 'update') {
      if (op.payload?.dismissed) {
        state.cycleNotices = state.cycleNotices.filter((n) => n.id !== op.id);
      } else {
        state.cycleNotices = state.cycleNotices.map((n) => (n.id === op.id ? { ...n, ...op.payload } : n));
      }
    } else if (op.action === 'delete') {
      state.cycleNotices = state.cycleNotices.filter((n) => n.id !== op.id);
    }
  }
}

async function runMutation(op, toastMsg) {
  const actorName = state.profile?.display_name || state.profile?.username || '';
  const executeOp = async (entry) => {
    if (entry.table === 'budget_items') {
      if (entry.action === 'insert') {
        const { error } = await sb.from('budget_items').insert({ ...entry.payload, updated_by_name: actorName });
        if (error) throw error;
      } else if (entry.action === 'update') {
        const { error } = await sb.from('budget_items').update({ ...entry.payload, updated_by_name: actorName }).eq('id', entry.id);
        if (error) throw error;
      } else if (entry.action === 'delete') {
        const { error } = await sb.from('budget_items').delete().eq('id', entry.id);
        if (error) throw error;
      }
    } else if (entry.table === 'spend_logs') {
      if (entry.action === 'insert') {
        const { error } = await sb.from('spend_logs').insert({ ...entry.payload, created_by_name: actorName });
        if (error) throw error;
      } else if (entry.action === 'update') {
        const { error } = await sb.from('spend_logs').update(entry.payload).eq('id', entry.id);
        if (error) throw error;
      } else if (entry.action === 'delete') {
        const { error } = await sb.from('spend_logs').delete().eq('id', entry.id);
        if (error) throw error;
      }
    } else if (entry.table === 'households') {
      const { error } = await sb.from('households').update({ ...entry.payload, updated_by_name: actorName }).eq('id', entry.id);
      if (error) throw error;
    } else if (entry.table === 'monthly_snapshots') {
      const { error } = await sb
        .from('monthly_snapshots')
        .upsert(entry.payload, { onConflict: 'household_id,month_key' });
      if (error) throw error;
    } else if (entry.table === 'cycle_notices') {
      if (entry.action === 'update') {
        const { error } = await sb.from('cycle_notices').update(entry.payload).eq('id', entry.id);
        if (error) throw error;
      } else if (entry.action === 'delete') {
        const { error } = await sb.from('cycle_notices').delete().eq('id', entry.id);
        if (error) throw error;
      }
    }
  };

  const targetScope =
    op.table === 'budget_items'
      ? op.payload?.scope || state.items.find((i) => i.id === op.id)?.scope
      : op.table === 'cycle_notices'
        ? state.cycleNotices.find((n) => n.id === op.id)?.scope
        : 'joint';
  const isPrivateOp = targetScope === 'partner_a' || targetScope === 'partner_b';

  applyOptimisticState(op);
  renderAll();

  if (!navigator.onLine) {
    state.offlineQueue.push(op);
    saveOfflineQueue();
    updateSyncBar();
    showToast('Saved offline — will sync automatically');
    return;
  }

  try {
    await executeOp(op);
    await fetchHouseholdData(state.household.id);
    renderAll();
    if (toastMsg) showToast(toastMsg);
    if (!isPrivateOp) {
      broadcastChange(toastMsg ? `${actorName || 'Partner'}: ${toastMsg}` : `${actorName || 'Partner'} updated the budget`);
    }
  } catch (err) {
    if (!navigator.onLine || String(err?.message || '').toLowerCase().includes('fetch')) {
      state.offlineQueue.push(op);
      saveOfflineQueue();
      updateSyncBar();
      showToast('Connection lost — change queued safely');
    } else {
      await fetchHouseholdData(state.household.id);
      renderAll();
      showToast(`Save error: ${err?.message || 'Please retry'}`);
    }
  }
}

async function flushOfflineQueue() {
  if (state.flushing || !navigator.onLine || !state.offlineQueue.length || !state.household) return;
  state.flushing = true;
  updateSyncBar();
  const remaining = [];
  for (const op of state.offlineQueue) {
    try {
      await runMutationDirect(op);
    } catch {
      remaining.push(op);
    }
  }
  state.offlineQueue = remaining;
  saveOfflineQueue();
  state.flushing = false;
  if (remaining.length === 0) {
    await fetchHouseholdData(state.household.id);
    renderAll();
    showToast('Offline changes synced to cloud');
  }
  updateSyncBar();
}

async function runMutationDirect(entry) {
  if (entry.table === 'budget_items') {
    if (entry.action === 'insert') return sb.from('budget_items').insert(entry.payload).throwOnError();
    if (entry.action === 'update') return sb.from('budget_items').update(entry.payload).eq('id', entry.id).throwOnError();
    if (entry.action === 'delete') return sb.from('budget_items').delete().eq('id', entry.id).throwOnError();
  } else if (entry.table === 'spend_logs') {
    if (entry.action === 'insert') return sb.from('spend_logs').insert(entry.payload).throwOnError();
    if (entry.action === 'update') return sb.from('spend_logs').update(entry.payload).eq('id', entry.id).throwOnError();
    if (entry.action === 'delete') return sb.from('spend_logs').delete().eq('id', entry.id).throwOnError();
  } else if (entry.table === 'households') {
    return sb.from('households').update(entry.payload).eq('id', entry.id).throwOnError();
  } else if (entry.table === 'monthly_snapshots') {
    return sb.from('monthly_snapshots').upsert(entry.payload, { onConflict: 'household_id,month_key' }).throwOnError();
  } else if (entry.table === 'cycle_notices') {
    if (entry.action === 'update') return sb.from('cycle_notices').update(entry.payload).eq('id', entry.id).throwOnError();
    if (entry.action === 'delete') return sb.from('cycle_notices').delete().eq('id', entry.id).throwOnError();
  }
}

// ─── JSON BACKUP IMPORT ───────────────────────────────────────────────────────
async function importJSONBackup(file) {
  const raw = await file.text();
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('Invalid Reste backup JSON file.');
  }
  const h = state.household;
  const myScope = getMyPersonalScope();
  const actorName = state.profile?.display_name || state.profile?.username || '';
  const importable = parsed.items.filter((it) => it.scope === 'joint' || it.scope === myScope);
  if (!confirm(`Import ${importable.length} budget item(s) into "${h.name}"? This replaces joint and your personal items.`)) {
    return;
  }

  await sb.from('budget_items').delete().eq('household_id', h.id).in('scope', ['joint', myScope]).throwOnError();
  if (Array.isArray(parsed.spend_logs)) {
    await sb.from('spend_logs').delete().eq('household_id', h.id).throwOnError();
  }
  if (Array.isArray(parsed.snapshots)) {
    await sb.from('monthly_snapshots').delete().eq('household_id', h.id).throwOnError();
  }

  if (parsed.household && typeof parsed.household === 'object') {
    const src = parsed.household;
    await sb
      .from('households')
      .update({
        currency: src.currency || h.currency,
        active_month: src.active_month || h.active_month,
        payday_day: clampPayday(src.payday_day ?? h.payday_day ?? 1),
        partner_a_name: src.partner_a_name || h.partner_a_name,
        partner_b_name: src.partner_b_name || h.partner_b_name,
        split_mode: src.split_mode || h.split_mode,
        next_split_mode: src.next_split_mode || null,
        partner_a_split: Number(src.partner_a_split ?? h.partner_a_split),
        next_partner_a_split:
          src.next_partner_a_split !== null && src.next_partner_a_split !== undefined
            ? Number(src.next_partner_a_split)
            : null,
        partner_a_joint_transfer: Number(src.partner_a_joint_transfer ?? h.partner_a_joint_transfer ?? 0),
        next_partner_a_joint_transfer:
          src.next_partner_a_joint_transfer !== null && src.next_partner_a_joint_transfer !== undefined
            ? Number(src.next_partner_a_joint_transfer)
            : null,
        partner_b_joint_transfer: Number(src.partner_b_joint_transfer ?? h.partner_b_joint_transfer ?? 0),
        next_partner_b_joint_transfer:
          src.next_partner_b_joint_transfer !== null && src.next_partner_b_joint_transfer !== undefined
            ? Number(src.next_partner_b_joint_transfer)
            : null,
        partner_a_joint_optional: Number(src.partner_a_joint_optional ?? 0),
        next_partner_a_joint_optional:
          src.next_partner_a_joint_optional !== null && src.next_partner_a_joint_optional !== undefined
            ? Number(src.next_partner_a_joint_optional)
            : null,
        partner_b_joint_optional: Number(src.partner_b_joint_optional ?? 0),
        next_partner_b_joint_optional:
          src.next_partner_b_joint_optional !== null && src.next_partner_b_joint_optional !== undefined
            ? Number(src.next_partner_b_joint_optional)
            : null,
        expense_categories: Array.isArray(src.expense_categories) ? src.expense_categories : h.expense_categories,
        income_categories: Array.isArray(src.income_categories) ? src.income_categories : h.income_categories,
        updated_by_name: actorName,
      })
      .eq('id', h.id)
      .throwOnError();
  }

  const itemsPayload = importable.map((it) => ({
    household_id: h.id,
    scope: it.scope,
    section: it.section,
    name: it.name,
    category: it.category || 'Others/Irregular',
    amount: Number(it.amount || 0),
    next_amount: it.next_amount !== null && it.next_amount !== undefined ? Number(it.next_amount) : null,
    partner_a_amount: Number(it.partner_a_amount || 0),
    next_partner_a_amount:
      it.next_partner_a_amount !== null && it.next_partner_a_amount !== undefined
        ? Number(it.next_partner_a_amount)
        : null,
    partner_b_amount: Number(it.partner_b_amount || 0),
    next_partner_b_amount:
      it.next_partner_b_amount !== null && it.next_partner_b_amount !== undefined
        ? Number(it.next_partner_b_amount)
        : null,
    actual_amount: it.actual_amount !== null && it.actual_amount !== undefined ? Number(it.actual_amount) : null,
    raw_cost: it.raw_cost !== null && it.raw_cost !== undefined ? Number(it.raw_cost) : null,
    frequency: it.frequency || 'monthly',
    custom_split_a: it.custom_split_a !== null && it.custom_split_a !== undefined ? Number(it.custom_split_a) : null,
    paid_by: it.paid_by || '',
    is_paid: Boolean(it.is_paid),
    is_one_off: Boolean(it.is_one_off),
    is_auto_paid: Boolean(it.is_auto_paid),
    due_date: it.due_date || null,
    archived_cycle: it.archived_cycle || '',
    notes: it.notes || '',
    start_cycle: it.start_cycle || '',
    end_cycle: it.end_cycle || '',
    sort_order: Number(it.sort_order || 0),
    updated_by_name: actorName,
  }));

  let insertedItems = [];
  if (itemsPayload.length) {
    const { data } = await sb.from('budget_items').insert(itemsPayload).select().throwOnError();
    insertedItems = data || [];
  }
  const potByName = {};
  (insertedItems || [])
    .filter((i) => i.scope === 'joint' && i.section === 'budgeted_expense')
    .forEach((p) => {
      potByName[p.name] = p.id;
    });

  if (Array.isArray(parsed.spend_logs) && parsed.spend_logs.length) {
    const logsPayload = parsed.spend_logs.map((l) => ({
      household_id: h.id,
      budget_item_id: potByName[l.pot_name] || null,
      pot_name: l.pot_name,
      month_key: l.month_key,
      spend_date: l.spend_date,
      amount: Number(l.amount || 0),
      paid_by: l.paid_by || 'joint',
      note: l.note || '',
      created_by_name: actorName,
    }));
    await sb.from('spend_logs').insert(logsPayload).throwOnError();
  }

  if (Array.isArray(parsed.snapshots) && parsed.snapshots.length) {
    const snapsPayload = parsed.snapshots.map((s) => ({
      household_id: h.id,
      month_key: s.month_key,
      label: s.label || s.month_key,
      pot_totals: s.pot_totals || {},
      summary_json: s.summary_json || {},
    }));
    await sb.from('monthly_snapshots').upsert(snapsPayload, { onConflict: 'household_id,month_key' }).throwOnError();
  }

  await fetchHouseholdData(h.id);
  renderAll();
  broadcastChange(`${actorName || 'Partner'} imported a backup`);
  showToast('Backup restored permanently');
}

// ─── VIEW SWITCHING ───────────────────────────────────────────────────────────
function showView(view) {
  ['view-loading', 'view-reconnect', 'view-auth', 'view-recovery', 'view-household-setup'].forEach((id) =>
    $(id)?.classList.add('hidden')
  );
  ['panel-overview', 'panel-joint', 'panel-spend', 'panel-personal', 'panel-household'].forEach((id) =>
    $(id).classList.remove('active')
  );

  const isApp = view === 'app';
  $('bottom-nav').classList.toggle('hidden', !isApp);
  if (!isApp) $('cycle-switcher-bar')?.classList.add('hidden');
  updateSyncBar();

  if (view === 'loading') $('view-loading').classList.remove('hidden');
  else if (view === 'reconnect') {
    $('topbar-sub').textContent = 'Reconnecting…';
    $('view-reconnect')?.classList.remove('hidden');
  } else if (view === 'auth') {
    $('topbar-sub').textContent = 'Household Budget Planner';
    $('view-auth').classList.remove('hidden');
  } else if (view === 'recovery') {
    $('topbar-sub').textContent = 'Reset Password';
    $('view-recovery').classList.remove('hidden');
  } else if (view === 'household-setup') {
    $('topbar-sub').textContent = 'Set up your household';
    $('view-household-setup').classList.remove('hidden');
  } else if (isApp) {
    setActiveTab(state.activeTab);
  }
}

function setActiveTab(tab) {
  state.activeTab = tab;
  state.splitUnlocked = false;
  state.showShareCode = false;
  document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.remove('active'));
  const panel = $(`panel-${tab}`);
  const navBtn = document.querySelector(`.nav-item[data-tab="${tab}"]`);
  if (panel) panel.classList.add('active');
  if (navBtn) navBtn.classList.add('active');
  $('main-content').scrollTop = 0;
  renderAll();
}

// ─── RENDERING ────────────────────────────────────────────────────────────────
function getExpenseCategories() {
  const custom = state.household?.expense_categories;
  return Array.isArray(custom) && custom.length ? custom : DEFAULT_EXPENSE_CATEGORIES;
}

function getIncomeCategories() {
  const custom = state.household?.income_categories;
  return Array.isArray(custom) && custom.length ? custom : DEFAULT_INCOME_CATEGORIES;
}

async function addCustomCategory(name, isIncome = false) {
  const h = state.household;
  const clean = String(name || '').trim();
  if (!h || !clean) return null;
  const current = isIncome ? getIncomeCategories() : getExpenseCategories();
  const existing = current.find((c) => c.toLowerCase() === clean.toLowerCase());
  if (existing) return existing;
  const nextCats = [...current, clean].sort((a, b) => a.localeCompare(b));
  const field = isIncome ? 'income_categories' : 'expense_categories';
  await runMutation(
    { table: 'households', action: 'update', id: h.id, payload: { [field]: nextCats } },
    `Added category "${clean}"`
  );
  return clean;
}

function fmtChartTick(val, currency) {
  const n = Math.round(Number(val || 0));
  if (n >= 1000) {
    const k = n / 1000;
    return `${currency}${k >= 10 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return `${currency}${n}`;
}

function renderPotSpendChartHtml(series, selectedCycleKey, prefix = 'spchart') {
  const currency = state.household?.currency || '£';
  const pts = series?.points || [];
  const pots = series?.potNames || [];
  if (!pts.length) {
    return '<div class="empty-note">Add a budgeted pot and log receipts to track monthly trends.</div>';
  }

  const activeCycle =
    pts.find((p) => p.cycleKey === selectedCycleKey) || pts[pts.length - 1];
  const W = 340;
  const H = 165;
  const padL = 44;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(10, Number(series.maxVal || 10) * 1.12);
  const yOf = (v) => padT + plotH - (Math.max(0, Number(v || 0)) / maxVal) * plotH;

  const gridTicks = [0, maxVal / 2, maxVal];
  const gridHtml = gridTicks
    .map((tick) => {
      const y = yOf(tick).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="chart-grid-line" />
        <text x="${padL - 5}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end" class="chart-axis-lbl">${esc(fmtChartTick(tick, currency))}</text>`;
    })
    .join('');

  const slotW = plotW / Math.max(1, pts.length);
  const barW = Math.min(34, Math.max(12, slotW * 0.56));
  const barsHtml = pts
    .map((pt, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const bx = cx - barW / 2;
      const by = yOf(pt.spent);
      const bh = Math.max(pt.spent > 0 ? 3 : 1.5, padT + plotH - by);
      const isSelected = pt.cycleKey === activeCycle.cycleKey;
      const dim = pts.length > 1 && !isSelected;
      const fill = pt.over ? 'var(--red)' : pt.isCurrent ? '#2b8a74' : 'var(--emerald)';
      return `
        <g class="chart-bar-group${dim ? ' dim' : ''}" data-${prefix}-cycle="${esc(pt.cycleKey)}">
          <rect x="${(padL + slotW * idx).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH + padB}" fill="transparent" />
          <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" fill="${fill}" />
          <text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" class="chart-axis-lbl${isSelected ? ' active' : ''}">${esc(pt.axisLabel)}</text>
        </g>`;
    })
    .join('');

  const budgetPts = pts
    .map((pt, idx) => {
      if (pt.budget <= 0) return null;
      const cx = padL + slotW * idx + slotW / 2;
      const y = yOf(pt.budget);
      return { cx, y };
    })
    .filter(Boolean);

  const budgetLineHtml =
    budgetPts.length === 1
      ? `<line x1="${padL}" y1="${budgetPts[0].y.toFixed(1)}" x2="${W - padR}" y2="${budgetPts[0].y.toFixed(1)}" class="chart-budget-line" />`
      : budgetPts.length > 1
        ? `<polyline points="${budgetPts.map((p) => `${p.cx.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" class="chart-budget-line" />`
        : '';

  const diff = activeCycle.budget - activeCycle.spent;
  const statusTxt =
    activeCycle.budget > 0
      ? diff >= 0
        ? `${fmtMoney(diff)} left`
        : `<span class="over-txt">${fmtMoney(Math.abs(diff))} over</span>`
      : '';

  const potChipsHtml = pots.length
    ? `<div class="chip-strip" style="margin-bottom:8px;">
         <button type="button" class="chip chip-sm ${series.selectedPot === 'ALL' ? 'on' : ''}" data-${prefix}-pot="ALL">All Pots</button>
         ${pots
           .map(
             (pn) =>
               `<button type="button" class="chip chip-sm ${series.selectedPot === pn ? 'on' : ''}" data-${prefix}-pot="${esc(pn)}">${esc(pn)}</button>`
           )
           .join('')}
       </div>`
    : '';

  return `
    ${potChipsHtml}
    <div class="spend-chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" class="spend-chart-svg" role="img" aria-label="Budgeted spending trend chart">
        ${gridHtml}
        ${barsHtml}
        ${budgetLineHtml}
      </svg>
      <div class="spend-chart-callout">
        <span><strong>${esc(activeCycle.fullLabel)}</strong>${activeCycle.isCurrent ? ' (live)' : ''}</span>
        <span class="num"><strong>${fmtMoney(activeCycle.spent)}</strong>${activeCycle.budget > 0 ? ` / ${fmtMoney(activeCycle.budget)}` : ''}${statusTxt ? ` · ${statusTxt}` : ''}</span>
      </div>
      <div class="spend-chart-legend">
        <span class="chart-legend-item"><span class="chart-legend-swatch" style="background:var(--emerald);"></span>Spent</span>
        <span class="chart-legend-item"><span class="chart-legend-swatch" style="background:var(--red);"></span>Over</span>
        <span class="chart-legend-item"><span class="chart-legend-dash"></span>Budget</span>
      </div>
    </div>`;
}

function bindPotSpendChart(rootEl, prefix, { onSelectPot, onSelectCycle }) {
  if (!rootEl) return;
  rootEl.querySelectorAll(`[data-${prefix}-pot]`).forEach((btn) =>
    btn.addEventListener('click', () => onSelectPot?.(btn.getAttribute(`data-${prefix}-pot`)))
  );
  rootEl.querySelectorAll(`[data-${prefix}-cycle]`).forEach((g) =>
    g.addEventListener('click', () => onSelectCycle?.(g.getAttribute(`data-${prefix}-cycle`)))
  );
}

function renderEndedNextCard(endedList, scopeFilter) {
  const list = (Array.isArray(endedList) ? endedList : []).filter((i) => i.scope === scopeFilter);
  if (!list.length) return '';
  const rowsHtml = list
    .map((item) => {
      const displayAmt =
        item.section === 'income'
          ? Number(item.amount || 0) + Number(item.partner_a_amount || 0) + Number(item.partner_b_amount || 0)
          : item.section === 'prepayment'
            ? computeMonthlyAmount(item.raw_cost ?? item.amount, item.frequency || 'monthly')
            : Number(item.amount || 0);
      return `
        <div class="ended-next-row">
          <div class="item-main">
            <div class="item-name">
              <span>${esc(item.name)}</span>
              <span class="badge">${esc(SECTION_LABELS[item.section] || 'Item')}</span>
            </div>
            <div class="item-sub"><span>${fmtMoney(displayAmt)}/mo · Ends after this month</span></div>
          </div>
          <button type="button" class="btn btn-sm" data-restore-next-item="${item.id}">Restore</button>
        </div>`;
    })
    .join('');

  return `
    <div class="card ended-next-card">
      <div class="sec-hdr" style="margin-bottom:4px;">
        <div>
          <div class="sec-title">Removed from Next Month (${list.length})</div>
          <div class="sec-sub">Still active this month · won't carry into next month</div>
        </div>
      </div>
      ${rowsHtml}
    </div>`;
}

function bindEndedNextActions(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-restore-next-item]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const id = btn.dataset.restoreNextItem;
      const item = state.items.find((i) => i.id === id);
      if (!item) return;
      await runMutation(
        { table: 'budget_items', action: 'update', id, payload: { end_cycle: '' } },
        `Restored ${item.name} for next month`
      );
    })
  );
}

function updateCycleSwitcher(curModel) {
  const bar = $('cycle-switcher-bar');
  if (!bar) return;
  const show = Boolean(state.household && ['overview', 'joint', 'personal'].includes(state.activeTab));
  bar.classList.toggle('hidden', !show);
  if (!show || !curModel) return;

  const isNext = state.viewCycle === 'next';
  const curBtn = $('cycle-btn-current');
  const nextBtn = $('cycle-btn-next');
  curBtn?.classList.toggle('on', !isNext);
  curBtn?.setAttribute('aria-selected', isNext ? 'false' : 'true');
  nextBtn?.classList.toggle('on', isNext);
  nextBtn?.setAttribute('aria-selected', isNext ? 'true' : 'false');

  if ($('cycle-lbl-current')) $('cycle-lbl-current').textContent = curModel.cycleRange.shortLabel;
  if ($('cycle-lbl-next')) $('cycle-lbl-next').textContent = curModel.nextCycleRange.shortLabel;

  const isMeB = getMyPersonalScope() === 'partner_b';
  const myUpcoming = isMeB ? curModel.partnerB.upcomingItems.length : curModel.partnerA.upcomingItems.length;
  const myChanged =
    (curModel.nextMonthPreview?.changedJoint?.length || 0) +
    ((isMeB ? curModel.nextMonthPreview?.changedPersonalB?.length : curModel.nextMonthPreview?.changedPersonalA?.length) || 0) +
    (curModel.nextMonthPreview?.endingJoint?.length || 0) +
    ((isMeB ? curModel.nextMonthPreview?.endingPersonalB?.length : curModel.nextMonthPreview?.endingPersonalA?.length) || 0) +
    (curModel.nextMonthPreview?.splitChangedNext ? 1 : 0);
  const plannedCount = (curModel.upcomingJointItems?.length || 0) + myUpcoming + myChanged;

  const badge = $('cycle-next-badge');
  if (badge) {
    badge.textContent = String(plannedCount);
    badge.classList.toggle('hidden', plannedCount === 0);
  }
}

function renderAll() {
  if (!state.household) return;
  const mc = $('main-content');
  const prevScroll = mc ? mc.scrollTop : 0;
  const activeMonth = getCurrentCycleKey(state.household?.payday_day);
  const curModel = computeBudgetModel(state.household, state.items, state.spendLogs, activeMonth);
  updateCycleSwitcher(curModel);

  const needsNext = state.viewCycle === 'next' && ['overview', 'joint', 'personal'].includes(state.activeTab);
  const model = needsNext ? computeNextMonthModel(state.household, state.items, activeMonth) : curModel;

  if (state.activeTab === 'overview') renderOverview(model, activeMonth);
  else if (state.activeTab === 'joint') renderJoint(model);
  else if (state.activeTab === 'spend') renderSpend(curModel, activeMonth);
  else if (state.activeTab === 'personal') renderPersonal(model);
  else if (state.activeTab === 'household') renderHouseholdTab(curModel);

  if (mc) mc.scrollTop = prevScroll;
}

// ─── UNIVERSAL INLINE CLICK-TO-AMEND & SPLIT SLIDER ───────────────────────────
function signedAmtInputHtml({ id, val = '', required = false, placeholder = '0.00' }) {
  const hasVal = val !== '' && val !== null && val !== undefined;
  const numVal = hasVal ? Number(val) : 0;
  const isNeg = hasVal && numVal < 0;
  const absDisplay = hasVal ? String(Math.abs(numVal)) : '';
  return `
    <div class="amt-input-group">
      <button type="button" class="amt-sign-btn${isNeg ? ' neg' : ''}" data-sign-for="${esc(id)}" data-neg="${isNeg ? '1' : '0'}" title="Toggle positive / negative">${isNeg ? '−' : '+'}</button>
      <input class="fi num" id="${esc(id)}" type="number" step="0.01" inputmode="decimal" value="${esc(absDisplay)}" placeholder="${esc(placeholder)}" ${required ? 'required' : ''} />
    </div>`;
}

function bindSignedAmtInputs(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-sign-for]').forEach((btn) => {
    const flip = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const nextNeg = btn.dataset.neg !== '1';
      btn.dataset.neg = nextNeg ? '1' : '0';
      btn.textContent = nextNeg ? '−' : '+';
      btn.classList.toggle('neg', nextNeg);
      $(btn.dataset.signFor)?.focus();
    };
    btn.addEventListener('pointerdown', (ev) => ev.preventDefault());
    btn.addEventListener('mousedown', (ev) => ev.preventDefault());
    btn.addEventListener('click', flip);
  });
}

function readSignedAmt(id, fallback = 0) {
  const inp = $(id);
  if (!inp) return fallback;
  const raw = inp.value.trim();
  if (raw === '') return fallback;
  const parsed = Number(raw);
  if (Number.isNaN(parsed)) return fallback;
  if (raw.startsWith('-')) return parsed;
  const signBtn = document.querySelector(`[data-sign-for="${id}"]`);
  const isNeg = signBtn?.dataset.neg === '1';
  return isNeg ? -Math.abs(parsed) : Math.abs(parsed);
}

function valPillHtml({ kind, id = '', val = 0, label = '', allowNeg = false, small = false, credit = false }) {
  const numVal = Number(val || 0);
  const display = label || fmtMoney(numVal);
  const cls = `val-pill num${small ? ' val-pill-sm' : ''}${credit || numVal < 0 ? ' credit' : ''}`;
  return `<button type="button" class="${cls}" data-inline-edit="${esc(kind)}" data-id="${esc(id)}" data-val="${numVal}" data-allow-neg="${allowNeg ? '1' : '0'}" title="Tap to amend value">${esc(display)}</button>`;
}

function attachInlineEditors(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-inline-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.dataset.editing === '1') return;
      btn.dataset.editing = '1';

      const kind = btn.dataset.inlineEdit;
      const id = btn.dataset.id;
      const origVal = Number(btn.dataset.val || 0);
      const allowNeg = btn.dataset.allowNeg === '1';
      let isNeg = allowNeg && origVal < 0;
      let ignoreBlur = false;

      const wrap = document.createElement('span');
      wrap.className = 'inline-edit-wrap';
      wrap.addEventListener('click', (ev) => ev.stopPropagation());

      const input = document.createElement('input');
      input.type = 'number';
      input.step = '0.01';
      input.inputMode = 'decimal';
      input.className = 'inline-num-input';
      input.placeholder = '0.00';
      input.value = origVal === 0 ? '' : String(allowNeg ? Math.abs(origVal) : origVal);

      if (allowNeg) {
        const signBtn = document.createElement('button');
        signBtn.type = 'button';
        signBtn.className = `inline-sign-btn${isNeg ? ' neg' : ''}`;
        signBtn.textContent = isNeg ? '−' : '+';
        signBtn.title = 'Toggle positive / negative';
        const toggleSign = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          ignoreBlur = true;
          isNeg = !isNeg;
          signBtn.textContent = isNeg ? '−' : '+';
          signBtn.classList.toggle('neg', isNeg);
          input.focus();
          setTimeout(() => {
            ignoreBlur = false;
          }, 80);
        };
        signBtn.addEventListener('pointerdown', (ev) => {
          ignoreBlur = true;
          ev.preventDefault();
        });
        signBtn.addEventListener('mousedown', (ev) => {
          ignoreBlur = true;
          ev.preventDefault();
        });
        signBtn.addEventListener('touchstart', () => {
          ignoreBlur = true;
        }, { passive: true });
        signBtn.addEventListener('click', toggleSign);
        wrap.appendChild(signBtn);
      }

      wrap.appendChild(input);

      btn.replaceWith(wrap);
      input.focus();
      input.select();

      let done = false;
      const cancel = () => {
        if (done) return;
        done = true;
        renderAll();
      };

      const commit = async () => {
        if (done || ignoreBlur) return;
        done = true;
        const raw = input.value.trim();
        const parsed = raw === '' ? 0 : Number(raw);
        if (Number.isNaN(parsed)) {
          renderAll();
          return;
        }
        const nextVal = raw.startsWith('-')
          ? parsed
          : allowNeg
            ? (isNeg ? -Math.abs(parsed) : Math.abs(parsed))
            : parsed;
        if (Math.abs(nextVal - origVal) < 0.0001) {
          renderAll();
          return;
        }
        await commitInlineValue(kind, id, nextVal);
      };

      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ignoreBlur = false;
          commit();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ignoreBlur = false;
          cancel();
        }
      });
      input.addEventListener('blur', () => {
        setTimeout(() => commit(), 60);
      });
    });
  });
}

async function commitInlineValue(kind, id, nextVal) {
  const h = state.household;
  if (!h) return;

  if (kind === 'hh-opt-a' || kind === 'hh-opt-b') {
    const isA = kind === 'hh-opt-a';
    const partnerName = isA ? h.partner_a_name : h.partner_b_name;
    const curField = isA ? 'partner_a_joint_optional' : 'partner_b_joint_optional';
    if (state.viewCycle === 'next') {
      const nextField = isA ? 'next_partner_a_joint_optional' : 'next_partner_b_joint_optional';
      const matchesCur = Math.abs(nextVal - Number(h[curField] || 0)) < 0.0001;
      await runMutation(
        { table: 'households', action: 'update', id: h.id, payload: { [nextField]: matchesCur ? null : nextVal } },
        matchesCur
          ? `${partnerName} next month optional reset to ${fmtMoney(nextVal)}`
          : `${partnerName} next month optional: ${fmtMoney(nextVal)}`
      );
      return;
    }
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { [curField]: nextVal } },
      `Updated ${partnerName} optional to ${fmtMoney(nextVal)}`
    );
    return;
  }
  if (kind === 'hh-fixed-a' || kind === 'hh-fixed-b') {
    const isA = kind === 'hh-fixed-a';
    const partnerName = isA ? h.partner_a_name : h.partner_b_name;
    const curField = isA ? 'partner_a_joint_transfer' : 'partner_b_joint_transfer';
    const cleanVal = Math.max(0, nextVal);
    if (state.viewCycle === 'next') {
      const nextField = isA ? 'next_partner_a_joint_transfer' : 'next_partner_b_joint_transfer';
      const matchesCur =
        (h.split_mode || 'custom') === 'fixed' && Math.abs(cleanVal - Number(h[curField] || 0)) < 0.0001;
      await runMutation(
        { table: 'households', action: 'update', id: h.id, payload: { [nextField]: matchesCur ? null : cleanVal } },
        matchesCur
          ? `${partnerName} next month fixed transfer reset to ${fmtMoney(cleanVal)}`
          : `${partnerName} next month fixed transfer: ${fmtMoney(cleanVal)}`
      );
      return;
    }
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { [curField]: cleanVal } },
      `Updated ${partnerName} fixed transfer to ${fmtMoney(cleanVal)}`
    );
    return;
  }
  if (kind === 'spend-amount') {
    const log = state.spendLogs.find((l) => l.id === id);
    await runMutation(
      { table: 'spend_logs', action: 'update', id, payload: { amount: nextVal } },
      `Updated ${log?.pot_name || 'receipt'} to ${fmtMoney(nextVal)}`
    );
    return;
  }

  const item = state.items.find((i) => i.id === id);
  if (!item) return;

  const curCycleKey = getCurrentCycleKey(h.payday_day);
  const isFutureItem = Boolean(item.start_cycle && item.start_cycle > curCycleKey);

  if (state.viewCycle === 'next' && !isFutureItem) {
    const nextMap = {
      'item-amount': { field: 'next_amount', cur: Number(item.amount || 0), label: item.name },
      'item-pa': { field: 'next_partner_a_amount', cur: Number(item.partner_a_amount || 0), label: `${item.name} (${h.partner_a_name})` },
      'item-pb': { field: 'next_partner_b_amount', cur: Number(item.partner_b_amount || 0), label: `${item.name} (${h.partner_b_name})` },
    };
    if (nextMap[kind]) {
      const cfg = nextMap[kind];
      const matchesCur = Math.abs(nextVal - cfg.cur) < 0.0001;
      await runMutation(
        { table: 'budget_items', action: 'update', id, payload: { [cfg.field]: matchesCur ? null : nextVal } },
        matchesCur ? `${cfg.label} next month reset to ${fmtMoney(nextVal)}` : `${cfg.label} next month: ${fmtMoney(nextVal)}`
      );
      return;
    }
    if (kind === 'item-prepay-raw') {
      const curRaw = Number(item.raw_cost !== null && item.raw_cost !== undefined ? item.raw_cost : item.amount || 0);
      const matchesCur = Math.abs(nextVal - curRaw) < 0.0001;
      const monthly = Number(computeMonthlyAmount(nextVal, item.frequency || 'monthly').toFixed(2));
      await runMutation(
        { table: 'budget_items', action: 'update', id, payload: { next_amount: matchesCur ? null : nextVal } },
        matchesCur
          ? `${item.name} next month reset to ${fmtMoney(nextVal)}`
          : `${item.name} next month: ${fmtMoney(nextVal)} (${fmtMoney(monthly)}/mo)`
      );
      return;
    }
  }

  if (kind === 'item-amount') {
    await runMutation(
      { table: 'budget_items', action: 'update', id, payload: { amount: nextVal } },
      `${item.name}: ${fmtMoney(nextVal)}`
    );
  } else if (kind === 'item-actual') {
    await runMutation(
      { table: 'budget_items', action: 'update', id, payload: { actual_amount: nextVal } },
      `${item.name} actual: ${fmtMoney(nextVal)}`
    );
  } else if (kind === 'item-pa') {
    await runMutation(
      { table: 'budget_items', action: 'update', id, payload: { partner_a_amount: nextVal } },
      `${item.name} (${h.partner_a_name}): ${fmtMoney(nextVal)}`
    );
  } else if (kind === 'item-pb') {
    await runMutation(
      { table: 'budget_items', action: 'update', id, payload: { partner_b_amount: nextVal } },
      `${item.name} (${h.partner_b_name}): ${fmtMoney(nextVal)}`
    );
  } else if (kind === 'item-prepay-raw') {
    const monthly = Number(computeMonthlyAmount(nextVal, item.frequency || 'monthly').toFixed(2));
    await runMutation(
      { table: 'budget_items', action: 'update', id, payload: { raw_cost: nextVal, amount: monthly } },
      `${item.name}: ${fmtMoney(nextVal)} (${fmtMoney(monthly)}/mo)`
    );
  }
}

function renderSplitSliderCard(m, compact = false) {
  const h = state.household;
  const pA = h.partner_a_name || 'Partner 1';
  const pB = h.partner_b_name || 'Partner 2';
  const isNext = Boolean(m.isNextMonth);
  const isFixed = Boolean(m.isFixedTransfer);
  const pctNum = Math.round(m.split.activeA * 100);
  const pctFill = (m.split.activeA * 100).toFixed(1);
  const unlocked = Boolean(state.splitUnlocked);
  const effectiveMode = isNext && h.next_split_mode ? h.next_split_mode : h.split_mode;
  const splitHasNextBadge = isNext ? Boolean(m.hasNextSplitOverride) : Boolean(m.nextMonthPreview?.splitChangedNext);
  const nextTransfersNote =
    !isNext && m.nextMonthPreview?.splitChangedNext
      ? ` · Next: ${fmtMoney(m.nextMonthPreview.transferA)} / ${fmtMoney(m.nextMonthPreview.transferB)}`
      : '';
  const subText = isFixed
    ? isNext
      ? `Fixed next month transfers (${fmtPct(m.split.activeA)} / ${fmtPct(m.split.activeB)} effective)`
      : `Fixed monthly transfers (${fmtPct(m.split.activeA)} / ${fmtPct(m.split.activeB)} effective)${nextTransfersNote}`
    : isNext
      ? unlocked
        ? `Slide to adjust next month only (${fmtPct(m.split.suggestedA)} suggested), then tap Done`
        : `Suggested by next month income: ${fmtPct(m.split.suggestedA)} / ${fmtPct(m.split.suggestedB)}`
      : unlocked
        ? `Slide to adjust (${fmtPct(m.split.suggestedA)} suggested), then tap Done`
        : `Suggested by income: ${fmtPct(m.split.suggestedA)} / ${fmtPct(m.split.suggestedB)}${nextTransfersNote}`;

  const renderPartnerBox = (name, cls, pObj, bills, netTransfer, optKind, fixedKind, cardCredit) => {
    const slot = cls === 'emerald' ? 'a' : 'b';
    if (isFixed) {
      return `
        <div class="contrib-box">
          <div class="contrib-hdr"><span>${esc(name)}</span><span class="badge ${cls}">Fixed £</span></div>
          <div class="contrib-line"><span>Fixed</span>${valPillHtml({ kind: fixedKind, val: pObj.transfer, small: true })}</div>
          <div class="contrib-line"><span>Bills share</span><span class="num" data-live-bills-${slot}-box>${fmtMoney(bills)}</span></div>
          ${cardCredit ? `<div class="contrib-line"><span>Personal card credit</span><span class="num" style="color:var(--emerald);">${fmtMoney(-cardCredit)}</span></div>` : ''}
          <div class="contrib-line total"><span>Joint Transfer</span><span class="num" data-live-transfer-${slot}>${fmtMoney(netTransfer)}</span></div>
        </div>`;
    }
    return `
      <div class="contrib-box">
        <div class="contrib-hdr"><span>${esc(name)}</span><span class="badge ${cls}">Auto £50</span></div>
        <div class="contrib-line"><span>Bills share</span><span class="num" data-live-bills-${slot}-box>${fmtMoney(bills)}</span></div>
        <div class="contrib-line"><span>Round-up extra</span><span class="num" data-live-extra-${slot}>${fmtMoney(pObj.jointExtra)}</span></div>
        <div class="contrib-line"><span>Optional (+/-)</span>${valPillHtml({ kind: optKind, val: pObj.jointOptional, allowNeg: true, small: true })}</div>
        ${cardCredit ? `<div class="contrib-line"><span>Personal card credit</span><span class="num" style="color:var(--emerald);">${fmtMoney(-cardCredit)}</span></div>` : ''}
        <div class="contrib-line total"><span>Joint Transfer</span><span class="num" data-live-transfer-${slot}>${fmtMoney(netTransfer)}</span></div>
      </div>`;
  };

  return `
    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Bill Split &amp; Auto Transfers${splitHasNextBadge ? ' <span class="badge gold" style="margin-left:4px;vertical-align:middle;">Next</span>' : ''}</div>
          <div class="sec-sub">${subText}</div>
        </div>
        ${
          unlocked
            ? '<button class="btn btn-sm" data-lock-split="1" type="button">Done</button>'
            : '<button class="btn btn-primary btn-sm" data-unlock-split="1" type="button">Adjust Split</button>'
        }
      </div>

      <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:4px 8px;font-size:13px;font-weight:700;">
        <span style="color:var(--emerald);">${esc(pA)}: <span class="num" data-live-split-a>${fmtPct(m.split.activeA)}</span> (<span class="num" data-live-bills-a>${isFixed ? fmtMoney(m.transferA) : fmtMoney(m.jointBillsA)}</span>)</span>
        <span style="color:var(--gold);">${esc(pB)}: <span class="num" data-live-split-b>${fmtPct(m.split.activeB)}</span> (<span class="num" data-live-bills-b>${isFixed ? fmtMoney(m.transferB) : fmtMoney(m.jointBillsB)}</span>)</span>
      </div>

      ${
        unlocked
          ? `${
              isFixed
                ? `<div class="split-static-track" aria-hidden="true"><div class="split-static-fill" style="width:${pctFill}%"></div></div>`
                : `<div class="split-slider-wrap">
                     <input type="range" min="0" max="100" step="1" value="${pctNum}" class="split-slider" id="bill-split-slider"
                       style="background:linear-gradient(to right, var(--emerald) 0%, var(--emerald) ${pctFill}%, var(--gold) ${pctFill}%, var(--gold) 100%);"
                       aria-label="Percentage split slider" />
                   </div>`
            }
             <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
               ${isFixed ? '<button class="chip" id="split-preset-custom" type="button">Custom %</button>' : ''}
               <button class="chip ${effectiveMode === 'equal' ? 'on' : ''}" id="split-preset-eq" type="button">50 / 50 Equal</button>
               <button class="chip ${effectiveMode === 'suggested' ? 'on' : ''}" id="split-preset-sug-chip" type="button">Income Match (${fmtPct(m.split.suggestedA)})</button>
               <button class="chip ${effectiveMode === 'fixed' ? 'on' : ''}" id="split-preset-fixed" type="button">Fixed £</button>
               ${isNext && m.hasNextSplitOverride ? '<button class="chip" id="split-preset-reset-next" type="button">Reset to This Month</button>' : ''}
             </div>`
          : `<div class="split-static-track" aria-hidden="true"><div class="split-static-fill" style="width:${pctFill}%"></div></div>`
      }

      ${compact
      ? isFixed
        ? `<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;font-size:12px;color:var(--ink2);margin-top:8px;padding-top:8px;border-top:1px dashed var(--paper3);">
             <span style="display:inline-flex;align-items:center;gap:5px;">${esc(pA)} Transfer: ${valPillHtml({ kind: 'hh-fixed-a', val: m.transferA, small: true })}</span>
             <span style="display:inline-flex;align-items:center;gap:5px;">${esc(pB)} Transfer: ${valPillHtml({ kind: 'hh-fixed-b', val: m.transferB, small: true })}</span>
           </div>`
        : `<div style="display:flex;justify-content:space-between;font-size:12px;color:var(--ink2);margin-top:8px;padding-top:8px;border-top:1px dashed var(--paper3);">
             <span>${esc(pA)} Transfer: <strong class="num" data-live-transfer-a>${fmtMoney(m.netTransferA)}</strong></span>
             <span>${esc(pB)} Transfer: <strong class="num" data-live-transfer-b>${fmtMoney(m.netTransferB)}</strong></span>
           </div>`
      : `<div class="contrib-grid">
            ${renderPartnerBox(pA, 'emerald', m.partnerA, m.jointBillsA, m.netTransferA, 'hh-opt-a', 'hh-fixed-a', m.personalCardCreditA)}
            ${renderPartnerBox(pB, 'gold', m.partnerB, m.jointBillsB, m.netTransferB, 'hh-opt-b', 'hh-fixed-b', m.personalCardCreditB)}
          </div>`
    }
    </div>
  `;
}

function bindSplitSlider(rootEl) {
  if (!rootEl) return;
  const h = state.household;
  if (!h) return;
  const isNext = state.viewCycle === 'next';
  const getLiveModel = () => {
    const activeMonth = getCurrentCycleKey(h.payday_day);
    return isNext
      ? computeNextMonthModel(h, state.items, activeMonth)
      : computeBudgetModel(h, state.items, state.spendLogs, activeMonth);
  };

  rootEl.querySelector('[data-unlock-split]')?.addEventListener('click', () => {
    state.splitUnlocked = true;
    renderAll();
  });
  rootEl.querySelector('[data-lock-split]')?.addEventListener('click', () => {
    state.splitUnlocked = false;
    renderAll();
  });

  const slider = rootEl.querySelector('#bill-split-slider');
  const updateLiveDom = () => {
    const live = getLiveModel();
    const pctStr = (live.split.activeA * 100).toFixed(1);
    if (slider) {
      slider.style.background = `linear-gradient(to right, var(--emerald) 0%, var(--emerald) ${pctStr}%, var(--gold) ${pctStr}%, var(--gold) 100%)`;
    }
    const setAll = (sel, txt) => document.querySelectorAll(sel).forEach((el) => (el.textContent = txt));
    setAll('[data-live-split-a]', fmtPct(live.split.activeA));
    setAll('[data-live-split-b]', fmtPct(live.split.activeB));
    setAll('[data-live-bills-a], [data-live-bills-a-box]', fmtMoney(live.jointBillsA));
    setAll('[data-live-bills-b], [data-live-bills-b-box]', fmtMoney(live.jointBillsB));
    setAll('[data-live-extra-a]', fmtMoney(live.partnerA.jointExtra));
    setAll('[data-live-extra-b]', fmtMoney(live.partnerB.jointExtra));
    setAll('[data-live-transfer-a]', fmtMoney(live.netTransferA));
    setAll('[data-live-transfer-b]', fmtMoney(live.netTransferB));
    setAll('[data-live-joint-reste], [data-live-joint-reste-hero]', fmtMoney(live.jointDisposable));
    const myPartner = getMyPersonalScope() === 'partner_b' ? live.partnerB : live.partnerA;
    setAll('[data-live-my-reste]', fmtMoney(myPartner.disposable));
  };

  slider?.addEventListener('input', (e) => {
    const val = Math.min(100, Math.max(0, Number(e.target.value || 50)));
    if (isNext) {
      h.next_split_mode = 'custom';
      h.next_partner_a_split = val / 100;
    } else {
      h.split_mode = 'custom';
      h.partner_a_split = val / 100;
    }
    rootEl.querySelector('#split-preset-eq')?.classList.remove('on');
    rootEl.querySelector('#split-preset-sug-chip')?.classList.remove('on');
    rootEl.querySelector('#split-preset-fixed')?.classList.remove('on');
    updateLiveDom();
  });

  slider?.addEventListener('change', async (e) => {
    const val = Math.min(100, Math.max(0, Number(e.target.value || 50)));
    const nextSplit = val / 100;
    if (isNext) {
      const matchesCur =
        h.split_mode === 'custom' && Math.abs(nextSplit - Number(h.partner_a_split ?? 0.5)) < 0.0004;
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: h.id,
          payload: matchesCur
            ? { next_split_mode: null, next_partner_a_split: null, next_partner_a_joint_transfer: null, next_partner_b_joint_transfer: null }
            : { next_split_mode: 'custom', next_partner_a_split: nextSplit, next_partner_a_joint_transfer: null, next_partner_b_joint_transfer: null },
        },
        matchesCur ? `Next month split reset to ${val}% / ${100 - val}%` : `Next month split updated to ${val}% / ${100 - val}%`
      );
      return;
    }
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { split_mode: 'custom', partner_a_split: nextSplit } },
      `Split updated to ${val}% / ${100 - val}%`
    );
  });

  const applyPreset = async (mode) => {
    state.splitUnlocked = false;
    if (isNext) {
      const matchesCur = mode === (h.split_mode || 'custom');
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: h.id,
          payload: matchesCur
            ? { next_split_mode: null, next_partner_a_split: null, next_partner_a_joint_transfer: null, next_partner_b_joint_transfer: null }
            : { next_split_mode: mode, next_partner_a_split: null, next_partner_a_joint_transfer: null, next_partner_b_joint_transfer: null },
        },
        mode === 'equal' ? 'Next month split set to 50% / 50%' : 'Next month split matched to income'
      );
      return;
    }
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { split_mode: mode } },
      mode === 'equal' ? 'Split set to 50% / 50%' : 'Split matched to income'
    );
  };

  rootEl.querySelector('#split-preset-eq')?.addEventListener('click', () => applyPreset('equal'));
  rootEl.querySelector('#split-preset-sug-chip')?.addEventListener('click', () => applyPreset('suggested'));

  rootEl.querySelector('#split-preset-custom')?.addEventListener('click', async () => {
    const live = getLiveModel();
    const pct = Math.round(live.split.activeA * 100) / 100;
    state.splitUnlocked = true;
    if (isNext) {
      const matchesCur =
        (h.split_mode || 'custom') === 'custom' && Math.abs(pct - Number(h.partner_a_split ?? 0.5)) < 0.0004;
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: h.id,
          payload: matchesCur
            ? {
                next_split_mode: null,
                next_partner_a_split: null,
                next_partner_a_joint_transfer: null,
                next_partner_b_joint_transfer: null,
              }
            : {
                next_split_mode: 'custom',
                next_partner_a_split: pct,
                next_partner_a_joint_transfer: null,
                next_partner_b_joint_transfer: null,
              },
        },
        matchesCur
          ? `Next month split reset to ${Math.round(pct * 100)}% / ${Math.round((1 - pct) * 100)}%`
          : `Next month split set to ${Math.round(pct * 100)}% / ${Math.round((1 - pct) * 100)}%`
      );
      return;
    }
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { split_mode: 'custom', partner_a_split: pct } },
      `Split set to ${Math.round(pct * 100)}% / ${Math.round((1 - pct) * 100)}%`
    );
  });

  rootEl.querySelector('#split-preset-fixed')?.addEventListener('click', async () => {
    const effectiveMode = isNext && h.next_split_mode ? h.next_split_mode : h.split_mode;
    if (effectiveMode === 'fixed') {
      state.splitUnlocked = false;
      renderAll();
      return;
    }
    const live = getLiveModel();
    const seedA = Number(live.transferA.toFixed(2));
    const seedB = Number(live.transferB.toFixed(2));
    state.splitUnlocked = false;
    if (isNext) {
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: h.id,
          payload: {
            next_split_mode: 'fixed',
            next_partner_a_split: null,
            next_partner_a_joint_transfer: seedA,
            next_partner_b_joint_transfer: seedB,
          },
        },
        'Next month set to fixed transfers'
      );
      return;
    }
    await runMutation(
      {
        table: 'households',
        action: 'update',
        id: h.id,
        payload: {
          split_mode: 'fixed',
          partner_a_joint_transfer: seedA,
          partner_b_joint_transfer: seedB,
        },
      },
      'Switched to fixed transfers — tap amounts to adjust'
    );
  });

  rootEl.querySelector('#split-preset-reset-next')?.addEventListener('click', async () => {
    state.splitUnlocked = false;
    await runMutation(
      {
        table: 'households',
        action: 'update',
        id: h.id,
        payload: {
          next_split_mode: null,
          next_partner_a_split: null,
          next_partner_a_joint_optional: null,
          next_partner_b_joint_optional: null,
          next_partner_a_joint_transfer: null,
          next_partner_b_joint_transfer: null,
        },
      },
      'Next month split reset to match this month'
    );
  });
}

function renderUnpaidNoticesHtml(scopes) {
  const notices = state.cycleNotices.filter((n) => !n.dismissed && scopes.includes(n.scope));
  if (!notices.length) return '';
  return notices
    .map((n) => {
      const items = Array.isArray(n.unpaid_items) ? n.unpaid_items : [];
      const expanded = Boolean(state.expandedNotices[n.id]);
      const kindLbl = n.scope === 'joint' ? 'joint bill(s)' : 'personal item(s)';
      return `
        <div class="notice-banner" role="region" aria-label="Last month unpaid notice">
          <div class="notice-top">
            <div>
              <div class="notice-title">Last month (${esc(n.cycle_label)}): ${items.length} ${kindLbl} weren't ticked</div>
              <div class="notice-sub">Review &amp; clear once you're happy everything is settled</div>
            </div>
            <div class="notice-actions">
              <button type="button" class="btn btn-sm" data-toggle-notice="${esc(n.id)}">${expanded ? 'Hide' : 'Details'}</button>
              <button type="button" class="btn btn-sm btn-primary" data-dismiss-notice="${esc(n.id)}">Clear</button>
            </div>
          </div>
          ${
            expanded
              ? `<div class="notice-items">
                   ${items
                     .map(
                       (it) =>
                         `<div class="notice-item-row"><span>${esc(it.name)}</span><span class="num">${fmtMoney(it.amount)}</span></div>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
        </div>`;
    })
    .join('');
}

function bindUnpaidNotices(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-toggle-notice]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleNotice;
      state.expandedNotices[id] = !state.expandedNotices[id];
      renderAll();
    })
  );
  rootEl.querySelectorAll('[data-dismiss-notice]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const id = btn.dataset.dismissNotice;
      await runMutation({ table: 'cycle_notices', action: 'update', id, payload: { dismissed: true } }, 'Reminder cleared');
    })
  );
}

const PIE_COLORS = ['#1b6b5a', '#c89a3e', '#2b7a9b', '#d46a43', '#6b5ca5', '#3d9970', '#b85468', '#546e7a', '#8c9f4b', '#9c6ade'];

function renderCategoryPieHtml(m) {
  const cats = m.categoriesSorted.filter((c) => c.total > 0);
  if (!cats.length) {
    return '<div class="empty-note">Add joint expenses to see category totals.</div>';
  }
  const total = cats.reduce((s, c) => s + c.total, 0) || 1;
  const selIdx = cats.findIndex((c) => c.name === state.selectedPieCat);
  const cx = 110;
  const cy = 110;
  const r = 94;
  let angle = -Math.PI / 2;

  const slicesHtml = cats
    .map((c, idx) => {
      const pct = c.total / total;
      const color = PIE_COLORS[idx % PIE_COLORS.length];
      const isSelected = selIdx === idx;
      const isDim = selIdx >= 0 && !isSelected;
      if (cats.length === 1 || pct >= 0.9999) {
        return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" class="pie-slice${isSelected ? ' active' : ''}" data-pie-idx="${idx}" />`;
      }
      const span = pct * Math.PI * 2;
      const a1 = angle;
      const a2 = angle + span;
      angle = a2;
      const mid = (a1 + a2) / 2;
      const ox = isSelected ? Math.cos(mid) * 6 : 0;
      const oy = isSelected ? Math.sin(mid) * 6 : 0;
      const x1 = cx + Math.cos(a1) * r;
      const y1 = cy + Math.sin(a1) * r;
      const x2 = cx + Math.cos(a2) * r;
      const y2 = cy + Math.sin(a2) * r;
      const largeArc = span > Math.PI ? 1 : 0;
      return `<path class="pie-slice${isSelected ? ' active' : ''}${isDim ? ' dim' : ''}" data-pie-idx="${idx}" d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" style="transform:translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px)" />`;
    })
    .join('');

  const calloutHtml =
    selIdx >= 0
      ? `<span>${esc(cats[selIdx].name)}</span><span class="num">${fmtMoney(cats[selIdx].total)} (${((cats[selIdx].total / total) * 100).toFixed(1)}%)</span>`
      : `<span>All Categories</span><span class="num">${fmtMoney(total)} (100%)</span>`;

  const legendHtml = cats
    .map((c, idx) => {
      const color = PIE_COLORS[idx % PIE_COLORS.length];
      const pctTxt = ((c.total / total) * 100).toFixed(1);
      return `
        <button type="button" class="pie-legend-row${selIdx === idx ? ' on' : ''}" data-pie-idx="${idx}">
          <span class="pie-legend-left"><span class="pie-dot" style="background:${color};"></span><span>${esc(c.name)}</span></span>
          <span class="pie-legend-right"><span class="pie-legend-pct num">${pctTxt}%</span><span class="num" style="font-weight:600;">${fmtMoney(c.total)}</span></span>
        </button>`;
    })
    .join('');

  return `
    <div class="pie-wrap">
      <svg viewBox="0 0 220 220" class="pie-svg" role="img" aria-label="Joint spend by category pie chart">
        ${slicesHtml}
      </svg>
      <div class="pie-callout">${calloutHtml}</div>
      <div class="pie-legend">${legendHtml}</div>
    </div>`;
}

function bindCategoryPie(rootEl, m) {
  const container = rootEl?.querySelector('#ov-pie-container');
  if (!container) return;
  const cats = m.categoriesSorted.filter((c) => c.total > 0);
  container.querySelectorAll('[data-pie-idx]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset.pieIdx);
      const chosen = cats[idx];
      if (!chosen) return;
      state.selectedPieCat = state.selectedPieCat === chosen.name ? null : chosen.name;
      container.innerHTML = renderCategoryPieHtml(m);
      bindCategoryPie(rootEl, m);
    });
  });
}

function renderOverview(m, activeMonth) {
  const h = state.household;
  const pA = h.partner_a_name || 'Partner 1';
  const pB = h.partner_b_name || 'Partner 2';
  const myScope = getMyPersonalScope();
  const isMeB = myScope === 'partner_b';
  const myName = isMeB ? pB : pA;
  const myPartner = isMeB ? m.partnerB : m.partnerA;
  const isNext = Boolean(m.isNextMonth);
  const jointOutNeg = -Math.abs(m.jointExpenseSubtotal);

  const potHtml = m.potTrackers.length
    ? m.potTrackers
      .map((p) => {
        if (isNext) {
          return `
          <div class="pot-row">
            <div class="pot-top">
              <div>
                <div class="pot-name">${esc(p.name)}</div>
                <div class="pot-foot" style="margin-top:2px;"><span>${esc(p.category)}</span></div>
              </div>
              ${valPillHtml({ kind: 'item-amount', id: p.id, val: p.budget, small: true })}
            </div>
          </div>`;
        }
        const barCls = p.over ? 'over' : p.pct >= 80 ? 'warn' : '';
        const remTxt =
          p.remaining >= 0
            ? `${fmtMoney(p.remaining)} left`
            : `<span class="over-txt">${fmtMoney(Math.abs(p.remaining))} over</span>`;
        return `
          <div class="pot-row">
            <div class="pot-top">
              <span class="pot-name">${esc(p.name)}</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span class="pot-nums num">${fmtMoney(p.actual)} /</span>
                ${valPillHtml({ kind: 'item-amount', id: p.id, val: p.budget, small: true })}
                <button class="btn btn-sm" data-log-pot="${esc(p.name)}" type="button" style="padding:3px 8px;font-size:11px;">+ Spend</button>
              </div>
            </div>
            <div class="bar-track">
              <div class="bar-fill ${barCls}" style="width:${p.pct.toFixed(1)}%"></div>
              <div class="bar-pace-marker" style="left:${m.cyclePace.pacePct.toFixed(1)}%" title="Cycle pace: Day ${m.cyclePace.elapsedDays} of ${m.cyclePace.totalDays}"></div>
            </div>
            <div class="pot-foot">
              <span>${esc(p.category)}</span>
              <span>${remTxt}</span>
            </div>
          </div>`;
      })
      .join('')
    : `<div class="empty-note">No budgeted pots ${isNext ? 'for next month' : 'yet'}. Add one in the Joint tab.</div>`;

  $('panel-overview').innerHTML = `
    ${isNext ? '' : renderUnpaidNoticesHtml(['joint', myScope])}
    <div class="hero-card ${isNext ? 'next-mode' : ''}">
      <div class="hero-top">
        <div>
          <div class="hero-kicker">${isNext ? `Next Month · ${esc(m.cycleRange.shortLabel)}` : 'Monthly Joint Reste'}</div>
          <div class="hero-amount ${m.jointDisposable < 0 ? 'neg' : ''}" data-live-joint-reste-hero>${fmtMoney(m.jointDisposable)}</div>
        </div>
        ${
          isNext
            ? ''
            : '<button class="btn btn-sm" id="ov-log-spend-btn" style="background:rgba(255,255,255,0.14);border-color:rgba(255,255,255,0.22);color:#faf7f0;">+ Log Spend</button>'
        }
      </div>
      <div class="hero-meta-row">
        <span>Household Income <strong class="num">${fmtMoney(m.totalHouseholdIncome)}</strong></span>
        <span>Joint Inflow <strong class="num">${fmtMoney(m.jointAccountInflow)}</strong></span>
        <span>Joint Out <strong class="num">${fmtMoney(jointOutNeg)}</strong></span>
      </div>
      <div class="hero-pills">
        <button class="hero-pill" data-jump-tab="joint" type="button">
          <span class="hero-pill-lbl">Joint Reste</span>
          <span class="hero-pill-val" data-live-joint-reste>${fmtMoney(m.jointDisposable)}</span>
        </button>
        <button class="hero-pill" data-jump-tab="personal" type="button">
          <span class="hero-pill-lbl">${esc(myName)}'s Reste (Private)</span>
          <span class="hero-pill-val" data-live-my-reste>${fmtMoney(myPartner.disposable)}</span>
        </button>
      </div>
    </div>

    ${renderSplitSliderCard(m, false)}

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Budgeted Pots · ${esc(m.cycleRange.shortLabel)}</div>
          <div class="sec-sub">${
            isNext
              ? 'Planned monthly allowances · Tap budget to amend for next month'
              : `Day ${m.cyclePace.elapsedDays} of ${m.cyclePace.totalDays} (${m.cyclePace.daysLeft}d left) · Line shows cycle pace`
          }</div>
        </div>
      </div>
      ${potHtml}
    </div>

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Joint Spend by Category</div>
          <div class="sec-sub">${isNext ? 'Next month projected' : 'Monthly committed'} total: ${fmtMoney(m.jointExpenseSubtotal)} · Tap a slice</div>
        </div>
      </div>
      <div id="ov-pie-container">${renderCategoryPieHtml(m)}</div>
    </div>
  `;

  $('ov-log-spend-btn')?.addEventListener('click', () => openSpendModal());
  $('panel-overview').querySelectorAll('[data-jump-tab]').forEach((b) =>
    b.addEventListener('click', () => setActiveTab(b.dataset.jumpTab))
  );
  $('panel-overview').querySelectorAll('[data-log-pot]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openSpendModal(null, btn.dataset.logPot);
    })
  );
  bindUnpaidNotices($('panel-overview'));
  bindCategoryPie($('panel-overview'), m);
  bindSplitSlider($('panel-overview'));
  attachInlineEditors($('panel-overview'));
}

const SECTION_LABELS = {
  income: 'Income',
  regular_expense: 'Joint Bill',
  budgeted_expense: 'Pot',
  prepayment: 'Prepayment',
  debt: 'Debt',
  personal_bill: 'Bill',
  savings: 'Savings',
  personal_budgeted: 'Budgeted',
};

function renderJoint(m) {
  const h = state.household;
  const pA = h.partner_a_name || 'Partner A';
  const pB = h.partner_b_name || 'Partner B';
  const isNext = Boolean(m.isNextMonth);

  const usedCats = new Set(['All']);
  [...m.regularExpenses, ...m.budgetedExpenses, ...m.prepayments].forEach((i) => {
    if (i.category) usedCats.add(i.category);
  });

  const q = state.jointSearch.trim().toLowerCase();
  const matchesFilter = (item) => {
    if (state.jointFilterCat !== 'All' && item.category !== state.jointFilterCat) return false;
    if (q && !item.name.toLowerCase().includes(q) && !item.category.toLowerCase().includes(q)) return false;
    return true;
  };

  const renderJointRows = (list, isPrepayment = false) => {
    const filtered = list.filter(matchesFilter);
    if (!filtered.length) return '<div class="empty-note">No items match this filter.</div>';
    return filtered
      .map((item) => {
        const monthly = isPrepayment
          ? computeMonthlyAmount(item.raw_cost ?? item.amount, item.frequency)
          : Number(item.amount || 0);
        const sA =
          item.custom_split_a !== null && item.custom_split_a !== undefined && item.custom_split_a !== ''
            ? Number(item.custom_split_a)
            : m.split.activeA;
        const shareA = monthly * sA;
        const shareB = monthly * (1 - sA);
        const freqLbl = isPrepayment
          ? FREQUENCY_OPTIONS.find((f) => f.value === item.frequency)?.label || item.frequency
          : '';
        const prepTarget = !isNext && isPrepayment ? computePrepaymentTarget(item) : null;
        const isAutoPaid = Boolean(item.is_auto_paid);
        const curCycleKey = m.activeCycleKey || getCurrentCycleKey(h.payday_day);
        const isEndingNext = !isNext && Boolean(item.end_cycle && item.end_cycle <= curCycleKey);
        const curRawVal = isPrepayment
          ? Number(item.raw_cost !== null && item.raw_cost !== undefined ? item.raw_cost : item.amount || 0)
          : Number(item.amount || 0);
        const hasNextAmt =
          !isEndingNext &&
          item.next_amount !== null &&
          item.next_amount !== undefined &&
          item.next_amount !== '' &&
          Math.abs(Number(item.next_amount) - curRawVal) > 0.004;
        const nextBadgeAmt = hasNextAmt
          ? (isPrepayment ? computeMonthlyAmount(item.next_amount, item.frequency) : Number(item.next_amount))
          : 0;
        const curComparison = isNext && item._isNextOverride
          ? `<span>This month: ${fmtMoney(isPrepayment ? item._currentRawCost : item._currentAmount)}</span>`
          : '';
        return `
        <div class="item-row" style="cursor:default;">
          ${isNext
            ? ''
            : isAutoPaid
              ? '<div class="item-chk on auto" data-auto-paid="1" title="Auto-paid Direct Debit">DD</div>'
              : `<div class="item-chk ${item.is_paid ? 'on' : ''}" data-toggle-paid="${item.id}" title="Mark paid">✓</div>`
          }
          <div class="item-main clickable" data-edit-item="${item.id}" title="Tap to edit details">
            <div class="item-name">
              <span>${esc(item.name)}</span>
              <span class="badge">${esc(item.category)}</span>
              ${isPrepayment ? `<span class="badge gold">${esc(freqLbl)}</span>` : ''}
              ${isNext
                ? `${item._isFutureNew ? '<span class="badge gold">New</span>' : ''}`
                : `${isAutoPaid ? '<span class="badge emerald">Auto</span>' : ''}${isEndingNext ? '<span class="badge red">Ends this month</span>' : hasNextAmt ? `<span class="badge gold">Next: ${fmtMoney(nextBadgeAmt)}</span>` : ''}`
              }
            </div>
            <div class="item-sub">
              <span>${esc(pA)}: ${fmtMoney(shareA)}</span>
              <span>${esc(pB)}: ${fmtMoney(shareB)}</span>
              ${isPrepayment ? `<span>Bill:</span> ${valPillHtml({ kind: 'item-prepay-raw', id: item.id, val: item.raw_cost ?? item.amount, small: true })}` : ''}
              ${curComparison}
              ${prepTarget ? (prepTarget.isOverdue ? `<span class="prep-overdue">Renewal due (${esc(prepTarget.dueLabel)})</span>` : `<span>Due ${esc(prepTarget.dueLabel)} (${esc(prepTarget.countdownLabel)})</span><span class="prep-target">Target saved: ${fmtMoney(prepTarget.targetSaved)}</span>`) : ''}
              ${item.paid_by ? `<span>Paid by ${esc(item.paid_by)}</span>` : ''}
            </div>
          </div>
          <div class="item-right">
            ${isPrepayment
          ? `<div class="item-amt">${fmtMoney(monthly)}</div><div class="item-split">/ month</div>`
          : `${valPillHtml({ kind: 'item-amount', id: item.id, val: monthly })}<div class="item-split">${fmtPct(sA)}</div>`
        }
          </div>
        </div>`;
      })
      .join('');
  };

  const incomeHtml = m.incomeItems.length
    ? m.incomeItems
      .map((item) => {
        const curJ = Number(item.amount || 0);
        const curA = Number(item.partner_a_amount || 0);
        const curB = Number(item.partner_b_amount || 0);
        const rowTotal = curJ + curA + curB;
        const hasVal = (v) => v !== null && v !== undefined && v !== '';
        const nextJ = hasVal(item.next_amount) ? Number(item.next_amount) : curJ;
        const nextA = hasVal(item.next_partner_a_amount) ? Number(item.next_partner_a_amount) : curA;
        const nextB = hasVal(item.next_partner_b_amount) ? Number(item.next_partner_b_amount) : curB;
        const curCycleKey = m.activeCycleKey || getCurrentCycleKey(h.payday_day);
        const isEndingNext = !isNext && Boolean(item.end_cycle && item.end_cycle <= curCycleKey);
        const hasNextIncome =
          !isNext &&
          !isEndingNext &&
          ((hasVal(item.next_amount) && Math.abs(nextJ - curJ) > 0.004) ||
            (hasVal(item.next_partner_a_amount) && Math.abs(nextA - curA) > 0.004) ||
            (hasVal(item.next_partner_b_amount) && Math.abs(nextB - curB) > 0.004));
        const nextRowTotal = nextJ + nextA + nextB;
        const curIncomeNote =
          isNext && item._isNextOverride
            ? `<span class="next-diff">This month: ${fmtMoney(item._currentRowTotal ?? 0)}</span>`
            : '';
        return `
          <div class="item-row" style="cursor:default;">
            <div class="item-main clickable" data-edit-item="${item.id}" title="Tap to edit income">
              <div class="item-name">
                <span>${esc(item.name)}</span>
                <span class="badge emerald">${esc(item.category)}</span>
                ${isNext && item._isFutureNew ? '<span class="badge gold">New</span>' : ''}
                ${isNext && item._isNextOverride ? '<span class="badge gold">Next</span>' : ''}
                ${isEndingNext ? '<span class="badge red">Ends this month</span>' : hasNextIncome ? `<span class="badge gold">Next: ${fmtMoney(nextRowTotal)}</span>` : ''}
              </div>
              <div class="item-sub" style="align-items:center;margin-top:4px;">
                <span>Joint</span> ${valPillHtml({ kind: 'item-amount', id: item.id, val: item.amount || 0, small: true })}
                <span>${esc(pA)}</span> ${valPillHtml({ kind: 'item-pa', id: item.id, val: item.partner_a_amount || 0, small: true })}
                <span>${esc(pB)}</span> ${valPillHtml({ kind: 'item-pb', id: item.id, val: item.partner_b_amount || 0, small: true })}
                ${curIncomeNote}
              </div>
            </div>
            <div class="item-right">
              <div class="item-amt credit">${fmtMoney(rowTotal)}</div>
            </div>
          </div>`;
      })
      .join('')
    : '<div class="empty-note">No income rows added yet.</div>';

  const debtTrackerHtml = !isNext && m.jointDebtItems.length
    ? m.jointDebtItems
      .map(
        (d) => `
        <div class="item-row" style="cursor:default;">
          <div class="item-main clickable" data-edit-item="${d.id}" title="Tap to edit details">
            <div class="item-name">${esc(d.name)}</div>
            <div class="item-sub" style="align-items:center;margin-top:4px;">
              <span>Expected</span> ${valPillHtml({ kind: 'item-amount', id: d.id, val: d.amount || 0, small: true })}
              <span>Actual</span> ${valPillHtml({ kind: 'item-actual', id: d.id, val: d.actual_amount ?? 0, small: true })}
            </div>
          </div>
        </div>`
      )
      .join('')
    : '';

  const hasFilterTargets = m.regularExpenses.length + m.budgetedExpenses.length + m.prepayments.length > 0;
  const filteringActive = state.jointFilterCat !== 'All' || q.length > 0;
  const incCol = isSectionCollapsed('joint:income', true);
  const regCol = !filteringActive && isSectionCollapsed('joint:regular_expense', false);
  const potCol = !filteringActive && isSectionCollapsed('joint:budgeted_expense', false);
  const prepCol = !filteringActive && isSectionCollapsed('joint:prepayment', true);
  const debtCol = isSectionCollapsed('joint:debt', true);

  $('panel-joint').innerHTML = `
    ${isNext ? '' : renderUnpaidNoticesHtml(['joint'])}
    ${renderSplitSliderCard(m, true)}

    ${
      hasFilterTargets
        ? `<div class="fg" style="margin-bottom:10px;">
             <input class="fi" id="joint-search-input" type="search" placeholder="Search bills, income, pots…" value="${esc(state.jointSearch)}" />
           </div>`
        : ''
    }
    <div class="chip-strip">
      ${[...usedCats]
        .map((c) => `<button class="chip ${state.jointFilterCat === c ? 'on' : ''}" data-cat-chip="${esc(c)}" type="button">${esc(c)}</button>`)
        .join('')}
      <button class="chip chip-action" id="joint-add-cat-chip" type="button">+ Category</button>
    </div>

    <div class="card">
      <div class="sec-hdr sec-hdr-toggle ${incCol ? 'collapsed' : ''}" data-toggle-sec="joint:income" data-sec-def="1">
        <div>
          <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Household Income</span></div>
          <div class="sec-sub">${incCol ? `${m.incomeItems.length} sources · Total ${fmtMoney(m.totalHouseholdIncome)}` : `Joint + ${esc(pA)} + ${esc(pB)}`}</div>
        </div>
        <button class="btn btn-primary btn-sm" data-add-section="joint|income" type="button">+ Add</button>
      </div>
      ${incCol ? '' : `<div class="item-list">${incomeHtml}</div><div class="sec-total-bar"><span>Total Monthly Income</span><span class="num">${fmtMoney(m.totalHouseholdIncome)}</span></div>`}
    </div>

    <div class="card">
      <div class="sec-hdr sec-hdr-toggle ${regCol ? 'collapsed' : ''}" data-toggle-sec="joint:regular_expense" data-sec-def="0">
        <div>
          <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Regular Joint Expenses</span></div>
          <div class="sec-sub">${regCol ? `${m.regularExpenses.length} items · Subtotal ${fmtMoney(m.regularTotal)}` : `${m.regularExpenses.length} recurring items · Tap name to edit`}</div>
        </div>
        <button class="btn btn-primary btn-sm" data-add-section="joint|regular_expense" type="button">+ Add</button>
      </div>
      ${regCol ? '' : `<div class="item-list">${renderJointRows(m.regularExpenses)}</div><div class="sec-total-bar"><span>Regular Subtotal</span><span class="num">${fmtMoney(m.regularTotal)}</span></div>`}
    </div>

    <div class="card">
      <div class="sec-hdr sec-hdr-toggle ${potCol ? 'collapsed' : ''}" data-toggle-sec="joint:budgeted_expense" data-sec-def="0">
        <div>
          <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Budgeted Expense Pots</span></div>
          <div class="sec-sub">${potCol ? `${m.budgetedExpenses.length} pots · Subtotal ${fmtMoney(m.budgetedTotal)}` : 'Monthly spending allowances · Tap name to edit'}</div>
        </div>
        <button class="btn btn-primary btn-sm" data-add-section="joint|budgeted_expense" type="button">+ Add</button>
      </div>
      ${potCol ? '' : `<div class="item-list">${renderJointRows(m.budgetedExpenses)}</div><div class="sec-total-bar"><span>Pots Subtotal</span><span class="num">${fmtMoney(m.budgetedTotal)}</span></div>`}
    </div>

    <div class="card">
      <div class="sec-hdr sec-hdr-toggle ${prepCol ? 'collapsed' : ''}" data-toggle-sec="joint:prepayment" data-sec-def="1">
        <div>
          <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Prepayment Expenses</span></div>
          <div class="sec-sub">${prepCol ? `${m.prepayments.length} items · Monthly ${fmtMoney(m.prepaymentTotal)}` : 'Auto-converted to monthly equivalent'}</div>
        </div>
        <button class="btn btn-primary btn-sm" data-add-section="joint|prepayment" type="button">+ Add</button>
      </div>
      ${prepCol ? '' : `<div class="item-list">${renderJointRows(m.prepayments, true)}</div><div class="sec-total-bar"><span>Monthly Equivalent Subtotal</span><span class="num">${fmtMoney(m.prepaymentTotal)}</span></div>`}
    </div>

    ${debtTrackerHtml
      ? `<div class="card">
            <div class="sec-hdr sec-hdr-toggle ${debtCol ? 'collapsed' : ''}" data-toggle-sec="joint:debt" data-sec-def="1">
              <div>
                <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Joint Debt Repayment</span></div>
                <div class="sec-sub">${debtCol ? `Expected ${fmtMoney(m.jointDebtExpected)} · Actual ${fmtMoney(m.jointDebtActual)}` : 'Expected vs Actual paid'}</div>
              </div>
            </div>
            ${debtCol ? '' : `<div class="item-list">${debtTrackerHtml}</div><div class="sec-total-bar"><span>Expected ${fmtMoney(m.jointDebtExpected)}</span><span class="num">Actual ${fmtMoney(m.jointDebtActual)}</span></div>`}
          </div>`
      : ''
    }

    <div class="card" style="background:var(--emerald-p);border-color:var(--emerald);">
      <div style="display:flex;justify-content:space-between;align-items:center;font-weight:700;">
        <span>Total Joint Expenditure</span>
        <span class="num">${fmtMoney(m.jointExpenseSubtotal)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:12.5px;color:var(--ink2);margin-top:6px;">
        <span>${esc(pA)}'s share (<span data-live-split-a>${fmtPct(m.split.activeA)}</span>): <strong class="num" data-live-bills-a>${fmtMoney(m.jointBillsA)}</strong></span>
        <span>${esc(pB)}'s share (<span data-live-split-b>${fmtPct(m.split.activeB)}</span>): <strong class="num" data-live-bills-b>${fmtMoney(m.jointBillsB)}</strong></span>
      </div>
    </div>

    ${isNext ? renderEndedNextCard(m.endedNextItems, 'joint') : ''}
  `;

  $('joint-search-input')?.addEventListener('input', (e) => {
    state.jointSearch = e.target.value;
    renderJoint(m);
    const inp = $('joint-search-input');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
  });
  $('panel-joint').querySelectorAll('[data-cat-chip]').forEach((b) =>
    b.addEventListener('click', () => {
      state.jointFilterCat = b.dataset.catChip;
      renderJoint(m);
    })
  );
  $('joint-add-cat-chip')?.addEventListener('click', () => openCategoriesModal());
  bindEndedNextActions($('panel-joint'));
  bindSectionToggles($('panel-joint'));
  bindUnpaidNotices($('panel-joint'));
  bindSplitSlider($('panel-joint'));
  bindItemActions('panel-joint');
  attachInlineEditors($('panel-joint'));
}

const DEFAULT_SPEND_NOTES = ['Weekly Shop', 'Supermarket', 'Fuel', 'Chemist', 'Takeaway', 'Coffee'];

function getSpendNotePresets(potName) {
  const counts = new Map();
  const display = new Map();
  const bump = (note, weight) => {
    const clean = String(note || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + weight);
    if (!display.has(key)) display.set(key, clean);
  };
  state.spendLogs.forEach((l) => {
    bump(l.note, l.pot_name === potName ? 3 : 1);
  });
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key]) => display.get(key));
  DEFAULT_SPEND_NOTES.forEach((d) => {
    if (!counts.has(d.toLowerCase())) ranked.push(d);
  });
  return ranked.slice(0, 6);
}

function renderSpend(m, activeMonth) {
  const h = state.household;
  const pA = h.partner_a_name || 'Partner 1';
  const pB = h.partner_b_name || 'Partner 2';
  const pots = m.budgetedExpenses;
  if (!state.selectedLogPot && pots.length) state.selectedLogPot = pots[0].name;

  const paydayDay = m.paydayDay;
  const totalSpentMonth = m.monthLogs.reduce((s, l) => s + Number(l.amount || 0), 0);
  const totalBudgetMonth = pots.reduce((s, p) => s + Number(p.amount || 0), 0);
  const currentCycleKey = getCurrentCycleKey(paydayDay);
  const notePresets = getSpendNotePresets(state.selectedLogPot || pots[0]?.name || '');
  const paidBy = state.selectedSpendPaidBy || 'joint';

  const potBalancesHtml = m.potTrackers
    .map((p) => {
      const barCls = p.over ? 'over' : p.pct >= 80 ? 'warn' : '';
      const dailyNote = p.remaining > 0 && m.cyclePace.daysLeft > 0
        ? ` · ${fmtMoney(p.remaining / m.cyclePace.daysLeft)}/day`
        : '';
      return `
        <div class="pot-row">
          <div class="pot-top">
            <span class="pot-name">${esc(p.name)}</span>
            <span class="pot-nums num">${fmtMoney(p.actual)} / ${fmtMoney(p.budget)}</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill ${barCls}" style="width:${p.pct.toFixed(1)}%"></div>
            <div class="bar-pace-marker" style="left:${m.cyclePace.pacePct.toFixed(1)}%" title="Cycle pace: Day ${m.cyclePace.elapsedDays} of ${m.cyclePace.totalDays}"></div>
          </div>
          <div class="pot-foot">
            <span>${p.pct.toFixed(0)}% used</span>
            <span>${p.remaining >= 0 ? `${fmtMoney(p.remaining)} left${dailyNote}` : `<span class="over-txt">${fmtMoney(Math.abs(p.remaining))} over</span>`}</span>
          </div>
        </div>`;
    })
    .join('') || '<div class="empty-note">No pots configured.</div>';

  $('panel-spend').innerHTML = `
    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">This Month's Pots · ${esc(m.cycleRange.shortLabel)}</div>
          <div class="sec-sub">Day ${m.cyclePace.elapsedDays} of ${m.cyclePace.totalDays} (${m.cyclePace.daysLeft}d left) · Resets on ${fmtOrdinal(paydayDay)}</div>
        </div>
        <div class="num" style="font-size:15px;font-weight:700;text-align:right;">
          ${fmtMoney(totalSpentMonth)}
          <div style="font-size:11px;font-weight:500;color:var(--ink3);">of ${fmtMoney(totalBudgetMonth)}</div>
        </div>
      </div>
      ${potBalancesHtml}
    </div>

    <div class="card">
      <div class="sec-hdr">
        <div class="sec-title">Quick Log Receipt</div>
      </div>
      <form id="inline-spend-form">
        <div class="chip-strip" style="margin-bottom:10px;">
          ${pots.length
      ? pots
        .map(
          (p) =>
            `<button class="chip ${state.selectedLogPot === p.name ? 'on' : ''}" data-select-pot="${esc(p.name)}" type="button">${esc(p.name)}</button>`
        )
        .join('')
      : '<span class="sec-sub">Add a budgeted pot in Joint first</span>'}
        </div>
        <div class="frow">
          <div class="fg">
            <label class="fl" for="inline-spend-amt">Amount (${esc(h.currency)})</label>
            ${signedAmtInputHtml({ id: 'inline-spend-amt', required: true })}
          </div>
          <div class="fg">
            <label class="fl" for="inline-spend-date">Date</label>
            <input class="fi" id="inline-spend-date" type="date" value="${todayISO()}" required />
          </div>
        </div>
        <div class="fg">
          <div class="fl">Paid From</div>
          <div class="seg-tabs" style="margin-bottom:0;padding:3px;">
            <button type="button" class="seg-tab ${paidBy === 'joint' ? 'on' : ''}" data-spend-paidby="joint" style="padding:6px 8px;font-size:12px;">Joint Card</button>
            <button type="button" class="seg-tab ${paidBy === 'partner_a' ? 'on' : ''}" data-spend-paidby="partner_a" style="padding:6px 8px;font-size:12px;">${esc(pA)}</button>
            <button type="button" class="seg-tab ${paidBy === 'partner_b' ? 'on' : ''}" data-spend-paidby="partner_b" style="padding:6px 8px;font-size:12px;">${esc(pB)}</button>
          </div>
        </div>
        <div class="fg">
          <label class="fl" for="inline-spend-note">Note (optional)</label>
          <input class="fi" id="inline-spend-note" type="text" placeholder="e.g. Weekly shop" />
          <div class="chip-strip note-chips">
            ${notePresets.map((n) => `<button type="button" class="chip chip-sm" data-note-chip="${esc(n)}">${esc(n)}</button>`).join('')}
          </div>
        </div>
        <button class="btn btn-primary btn-full" type="submit" ${pots.length ? '' : 'disabled'}>Save Spend</button>
      </form>
    </div>

    ${(() => {
      const series = buildPotSpendSeries(h, state.items, state.spendLogs, state.snapshots, currentCycleKey, state.spendChartPot, 6);
      if (state.spendChartPot !== 'ALL' && !series.potNames.includes(state.spendChartPot)) {
        state.spendChartPot = 'ALL';
      }
      const trendCol = isSectionCollapsed('spend:trend', false);
      return `
      <div class="card">
        <div class="sec-hdr sec-hdr-toggle ${trendCol ? 'collapsed' : ''}" data-toggle-sec="spend:trend" data-sec-def="0">
          <div>
            <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">Budgeted Spend Trend</span></div>
            <div class="sec-sub">${trendCol ? `Avg ${fmtMoney(series.avgSpent)}/mo across ${series.points.length} month(s)` : 'Compare monthly spending against your budget'}</div>
          </div>
        </div>
        ${trendCol ? '' : `<div id="spend-trend-chart">${renderPotSpendChartHtml(series, state.spendChartCycle, 'spchart')}</div>`}
      </div>`;
    })()}

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">This Month's Receipts (${m.monthLogs.length})</div>
          <div class="sec-sub">Tap amount to amend, or tap receipt to edit</div>
        </div>
      </div>
      <div class="item-list">
        ${m.monthLogs.length
      ? m.monthLogs
        .map((l) => {
          const payerBadge =
            l.paid_by === 'partner_a'
              ? `<span class="badge gold">Paid by ${esc(pA)}</span>`
              : l.paid_by === 'partner_b'
                ? `<span class="badge gold">Paid by ${esc(pB)}</span>`
                : '';
          return `
              <div class="item-row" style="cursor:default;">
                <div class="item-main clickable" data-edit-log="${l.id}" title="Tap to edit receipt">
                  <div class="item-name">
                    <span>${esc(l.pot_name)}</span>
                    <span class="badge">${esc(l.spend_date)}</span>
                    ${payerBadge}
                  </div>
                  <div class="item-sub">
                    ${l.note ? `<span>${esc(l.note)}</span>` : '<span>Receipt</span>'}
                    ${l.created_by_name ? `<span>· ${esc(l.created_by_name)}</span>` : ''}
                  </div>
                </div>
                <div class="item-right">
                  ${valPillHtml({ kind: 'spend-amount', id: l.id, val: l.amount, allowNeg: true })}
                </div>
              </div>`;
        })
        .join('')
      : '<div class="empty-note">No receipts logged in this cycle yet.</div>'}
      </div>
    </div>
  `;

  bindSignedAmtInputs($('panel-spend'));
  $('panel-spend').querySelectorAll('[data-select-pot]').forEach((b) =>
    b.addEventListener('click', () => {
      state.selectedLogPot = b.dataset.selectPot;
      renderSpend(m, activeMonth);
    })
  );
  $('panel-spend').querySelectorAll('[data-spend-paidby]').forEach((b) =>
    b.addEventListener('click', () => {
      state.selectedSpendPaidBy = b.dataset.spendPaidby;
      $('panel-spend').querySelectorAll('[data-spend-paidby]').forEach((other) => other.classList.toggle('on', other === b));
    })
  );
  $('panel-spend').querySelectorAll('[data-note-chip]').forEach((b) =>
    b.addEventListener('click', () => {
      const inp = $('inline-spend-note');
      if (!inp) return;
      const val = b.dataset.noteChip;
      inp.value = inp.value.trim().toLowerCase() === val.toLowerCase() ? '' : val;
      $('panel-spend').querySelectorAll('[data-note-chip]').forEach((other) =>
        other.classList.toggle('on', inp.value.trim().toLowerCase() === other.dataset.noteChip.toLowerCase())
      );
    })
  );
  $('inline-spend-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const amt = readSignedAmt('inline-spend-amt', NaN);
    const spendDate = $('inline-spend-date').value || todayISO();
    const note = $('inline-spend-note').value.trim();
    const potName = state.selectedLogPot || pots[0]?.name;
    if (!potName || Number.isNaN(amt)) return;
    const potObj = pots.find((p) => p.name === potName);
    const monthKey = getCycleKeyForDate(spendDate, paydayDay);
    const selectedPaidBy = state.selectedSpendPaidBy || 'joint';
    state.selectedSpendPaidBy = 'joint';
    const msg =
      monthKey < currentCycleKey
        ? `Saved ${fmtMoney(amt)} to archived cycle (${getCycleRange(monthKey, paydayDay).shortLabel})`
        : `Logged ${fmtMoney(amt)} to ${potName}`;
    await runMutation(
      {
        table: 'spend_logs',
        action: 'insert',
        payload: {
          household_id: h.id,
          budget_item_id: potObj?.id || null,
          pot_name: potName,
          month_key: monthKey,
          spend_date: spendDate,
          amount: amt,
          paid_by: selectedPaidBy,
          note,
        },
      },
      msg
    );
  });

  $('panel-spend').querySelectorAll('[data-edit-log]').forEach((el) =>
    el.addEventListener('click', (e) => {
      if (e.target.closest('.val-pill, .inline-edit-wrap, button, input')) return;
      e.stopPropagation();
      const log = state.spendLogs.find((l) => l.id === el.dataset.editLog);
      if (log) openSpendModal(log);
    })
  );
  bindSectionToggles($('panel-spend'));
  bindPotSpendChart($('panel-spend'), 'spchart', {
    onSelectPot: (potVal) => {
      state.spendChartPot = potVal || 'ALL';
      renderSpend(m, activeMonth);
    },
    onSelectCycle: (cycleVal) => {
      state.spendChartCycle = cycleVal;
      renderSpend(m, activeMonth);
    },
  });
  attachInlineEditors($('panel-spend'));
}

function renderPersonal(m) {
  const h = state.household;
  const pAName = h.partner_a_name || 'Partner 1';
  const pBName = h.partner_b_name || 'Partner 2';
  const scope = getMyPersonalScope();
  state.personalScope = scope;
  const isA = scope === 'partner_a';
  const partnerName = isA ? pAName : pBName;
  const p = isA ? m.partnerA : m.partnerB;
  const optKind = isA ? 'hh-opt-a' : 'hh-opt-b';

  const isNext = Boolean(m.isNextMonth);
  const curCycleKey = m.activeCycleKey || getCurrentCycleKey(h.payday_day);
  const allPersonalItems = [...p.budgeted, ...p.debts, ...p.bills, ...p.savings];
  const usedPersonalCats = new Set(['All']);
  allPersonalItems.forEach((i) => {
    if (i.category) usedPersonalCats.add(i.category);
  });
  if (!usedPersonalCats.has(state.personalFilterCat)) {
    state.personalFilterCat = 'All';
  }
  const personalFiltering = state.personalFilterCat !== 'All';

  const renderSection = (title, sub, sectionKey, items, showActual = false) => {
    const filteredItems = personalFiltering
      ? items.filter((i) => i.category === state.personalFilterCat)
      : items;
    const showAct = !isNext && showActual;
    const subtotal = items.reduce((s, i) => s + Number(i.amount || 0), 0);
    const actualSum = items.reduce((s, i) => s + Number(i.actual_amount || 0), 0);
    const allowNeg = sectionKey === 'personal_bill' || sectionKey === 'personal_budgeted';
    const remainingUnpaid = items
      .filter((i) => !i.is_paid && Number(i.amount || 0) > 0)
      .reduce((s, i) => s + Number(i.amount || 0), 0);
    const finishedCount = items.filter((i) => i.is_paid).length;
    const isPB = sectionKey === 'personal_budgeted';
    const secKey = `personal:${sectionKey}`;
    const defCol = items.length === 0 && !isPB;
    const isCollapsed = !personalFiltering && isSectionCollapsed(secKey, defCol);

    return `
    <div class="card">
      <div class="sec-hdr sec-hdr-toggle ${isCollapsed ? 'collapsed' : ''}" data-toggle-sec="${secKey}" data-sec-def="${defCol ? '1' : '0'}">
        <div>
          <div class="sec-title-row"><span class="sec-chevron">▾</span><span class="sec-title">${esc(title)}</span></div>
          <div class="sec-sub">${isCollapsed ? `${items.length} item(s) · Subtotal ${fmtMoney(subtotal)}` : esc(sub)}</div>
        </div>
        <button class="btn btn-primary btn-sm" data-add-section="${scope}|${sectionKey}" type="button">+ Add</button>
      </div>
      ${isCollapsed
        ? ''
        : `${isPB
            ? `${isNext
                ? ''
                : `<div class="summary-strip-3">
                    <div class="mini-stat">
                      <div class="mini-stat-lbl">Planned Net</div>
                      <div class="mini-stat-val">${fmtMoney(subtotal)}</div>
                    </div>
                    <div class="mini-stat">
                      <div class="mini-stat-lbl">Still To Pay</div>
                      <div class="mini-stat-val">${fmtMoney(remainingUnpaid)}</div>
                    </div>
                    <div class="mini-stat">
                      <div class="mini-stat-lbl">Actual Paid</div>
                      <div class="mini-stat-val">${fmtMoney(actualSum)}</div>
                    </div>
                  </div>`
              }
              <form class="quick-add-box" id="pb-quick-add-form">
                <div class="seg-tabs" style="margin-bottom:6px;padding:3px;">
                  <button type="button" class="seg-tab on" data-pb-mode="expense" style="padding:6px 8px;font-size:12px;">Expense (+)</button>
                  <button type="button" class="seg-tab" data-pb-mode="credit" style="padding:6px 8px;font-size:12px;">Credit / From Pot (−)</button>
                </div>
                <div class="quick-add-row">
                  <input class="fi" id="pb-qa-name" type="text" placeholder="${isNext ? 'Add item for next month…' : 'Item name…'}" required style="flex:1;padding:8px 10px;font-size:13.5px;" />
                  <input class="fi num" id="pb-qa-amt" type="number" step="0.01" inputmode="decimal" placeholder="0.00" required style="width:94px;padding:8px 10px;font-size:13.5px;" />
                  <button class="btn btn-primary btn-sm" type="submit" style="padding:8px 12px;">Add</button>
                </div>
              </form>`
            : ''
          }
          <div class="item-list">
            ${filteredItems.length
            ? filteredItems
              .map((item) => {
                const amt = Number(item.amount || 0);
                const isCredit = amt < 0;
                const isAutoPaid = Boolean(item.is_auto_paid);
                const isEndingNext = !isNext && Boolean(item.end_cycle && item.end_cycle <= curCycleKey);
                const hasNextAmt =
                  !isEndingNext &&
                  item.next_amount !== null &&
                  item.next_amount !== undefined &&
                  item.next_amount !== '' &&
                  Math.abs(Number(item.next_amount) - amt) > 0.004;
                return `
                      <div class="item-row" style="cursor:default;">
                        ${isNext
                          ? ''
                          : isAutoPaid
                            ? '<div class="item-chk on auto" data-auto-paid="1" title="Auto-paid Direct Debit">DD</div>'
                            : `<div class="item-chk ${item.is_paid ? 'on' : ''}" data-toggle-paid="${item.id}" title="Toggle done">✓</div>`
                        }
                        <div class="item-main clickable" data-edit-item="${item.id}" title="Tap to edit details">
                          <div class="item-name">
                            <span>${esc(item.name)}</span>
                            <span class="badge">${esc(item.category)}</span>
                            ${isCredit ? '<span class="badge emerald">Credit / Pot</span>' : ''}
                            ${isNext
                              ? `${item._isFutureNew ? '<span class="badge gold">New</span>' : ''}`
                              : `${isAutoPaid ? '<span class="badge emerald">Auto</span>' : item.is_paid ? '<span class="badge emerald">Finished</span>' : ''}${isEndingNext ? '<span class="badge red">Ends this month</span>' : hasNextAmt ? `<span class="badge gold">Next: ${fmtMoney(item.next_amount)}</span>` : ''}`
                            }
                          </div>
                          ${showAct
                    ? `<div class="item-sub" style="align-items:center;margin-top:4px;">
                        <span>Plan</span> ${valPillHtml({ kind: 'item-amount', id: item.id, val: amt, allowNeg, small: true, credit: isCredit })}
                        <span>Actual</span> ${valPillHtml({ kind: 'item-actual', id: item.id, val: item.actual_amount ?? 0, allowNeg, small: true })}
                      </div>`
                    : isNext && item._isNextOverride
                      ? `<div class="item-sub"><span>This month: ${fmtMoney(item._currentAmount)}</span>${item.notes ? `<span>· ${esc(item.notes)}</span>` : ''}</div>`
                      : item.notes
                        ? `<div class="item-sub">${esc(item.notes)}</div>`
                        : ''
                  }
                        </div>
                        ${!showAct ? `<div class="item-right">${valPillHtml({ kind: 'item-amount', id: item.id, val: amt, allowNeg, credit: isCredit })}</div>` : ''}
                      </div>`;
              })
              .join('')
            : `<div class="empty-note">${isNext && isPB ? 'Nothing planned for next month yet.' : 'Nothing added yet.'}</div>`
          }
          </div>
          <div class="sec-total-bar">
            <span>Subtotal${showAct ? ` (Actual ${fmtMoney(actualSum)})` : ''}</span>
            <div style="display:flex;align-items:center;gap:8px;">
              ${!isNext && isPB && finishedCount > 0 ? `<button type="button" class="btn btn-sm" id="clear-finished-pb-btn">Clear Finished (${finishedCount})</button>` : ''}
              <span class="num">${fmtMoney(subtotal)}</span>
            </div>
          </div>`
      }
    </div>`;
  };

  $('panel-personal').innerHTML = `
    ${isNext ? '' : renderUnpaidNoticesHtml([scope])}
    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">${esc(partnerName)}'s ${isNext ? `Next Month · ${esc(m.cycleRange.shortLabel)}` : 'Monthly Reste'}</div>
          <div class="sec-sub">Private to you · Transfer rounds bills up to £50 + Optional</div>
        </div>
        <span class="badge ${isNext ? 'gold' : 'emerald'}">${isNext ? 'Next Month' : 'Private'}</span>
      </div>
      <div style="font-size:28px;font-weight:700;margin:4px 0 10px;" class="num">${fmtMoney(p.disposable)}</div>
      <div class="kv-grid">
        <div class="kv-box">
          <div class="kv-lbl">${esc(partnerName)}'s Income</div>
          <div class="kv-val">${fmtMoney(p.income)}</div>
        </div>
        <div class="kv-box">
          <div class="kv-lbl">Total Expenses</div>
          <div class="kv-val">${fmtMoney(p.totalExpenditure)}</div>
        </div>
        <div class="kv-box">
          <div class="kv-lbl">Joint Transfer (Auto)</div>
          <div class="kv-val" data-live-transfer-${isA ? 'a' : 'b'}>${fmtMoney(p.netTransfer)}</div>
          ${p.personalCardCredit ? `<div style="font-size:10.5px;color:var(--emerald);margin-top:2px;">incl. ${fmtMoney(-p.personalCardCredit)} card credit</div>` : ''}
        </div>
        <div class="kv-box">
          <div class="kv-lbl">Joint Bills Share</div>
          <div class="kv-val">${fmtMoney(p.billsShare)}</div>
        </div>
        <div class="kv-box">
          <div class="kv-lbl">£50 Round-Up Extra</div>
          <div class="kv-val">${fmtMoney(p.jointExtra)}</div>
        </div>
        <div class="kv-box">
          <div class="kv-lbl">Joint Optional (+/-)</div>
          ${isNext ? `<div class="kv-val">${fmtMoney(p.jointOptional)}</div>` : `<div style="margin-top:4px;">${valPillHtml({ kind: optKind, val: p.jointOptional, allowNeg: true })}</div>`}
        </div>
      </div>
    </div>

    <div class="chip-strip">
      ${[...usedPersonalCats]
        .map((c) => `<button class="chip ${state.personalFilterCat === c ? 'on' : ''}" data-personal-cat-chip="${esc(c)}" type="button">${esc(c)}</button>`)
        .join('')}
      <button class="chip chip-action" id="personal-add-cat-chip" type="button">+ Category</button>
    </div>

    ${renderSection('Personal Budgeted Items', isNext ? 'Scheduled for next month · Clears monthly after payday' : 'Auto-clears each month · Use Credit (−) for pots/reimbursements', 'personal_budgeted', p.budgeted, true)}
    ${renderSection('Debt Repayment', 'Personal credit cards & loans', 'debt', p.debts, true)}
    ${renderSection('Personal Bills', 'Direct debits, phone & subscriptions', 'personal_bill', p.bills, false)}
    ${renderSection('Savings & Investments', 'Monthly transfers & pots', 'savings', p.savings, false)}
    ${isNext ? renderEndedNextCard(m.endedNextItems, scope) : ''}
  `;

  // Quick-add form inside Personal Budgeted Items
  let pbQuickMode = 'expense';
  $('panel-personal').querySelectorAll('[data-pb-mode]').forEach((btn) =>
    btn.addEventListener('click', () => {
      pbQuickMode = btn.dataset.pbMode;
      $('panel-personal').querySelectorAll('[data-pb-mode]').forEach((b) => b.classList.toggle('on', b === btn));
    })
  );
  $('pb-quick-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('pb-qa-name').value.trim();
    let amt = Math.abs(Number($('pb-qa-amt').value || 0));
    if (!name || Number.isNaN(amt)) return;
    if (pbQuickMode === 'credit') amt = -amt;
    const sortOrder = state.items.filter((i) => i.scope === scope && i.section === 'personal_budgeted').length + 1;
    const startCycle = isNext ? m.nextCycleKey : '';
    await runMutation(
      {
        table: 'budget_items',
        action: 'insert',
        payload: {
          household_id: h.id,
          scope,
          section: 'personal_budgeted',
          name,
          category: pbQuickMode === 'credit' ? 'Savings' : 'Others/Irregular',
          amount: amt,
          sort_order: sortOrder,
          is_paid: false,
          notes: '',
          start_cycle: startCycle,
        },
      },
      startCycle ? `Planned ${name} for next month (${fmtMoney(amt)})` : `Added ${name} (${fmtMoney(amt)})`
    );
  });

  $('clear-finished-pb-btn')?.addEventListener('click', async () => {
    const finished = p.budgeted.filter((i) => i.is_paid);
    if (!finished.length) return;
    if (!confirm(`Remove ${finished.length} finished personal budgeted item(s)?`)) return;
    const ids = finished.map((i) => i.id);
    state.items = state.items.filter((i) => !ids.includes(i.id));
    renderAll();
    const { error } = await sb.from('budget_items').delete().in('id', ids);
    if (error) {
      showToast(error.message);
      await fetchHouseholdData(h.id);
      renderAll();
      return;
    }
    await fetchHouseholdData(h.id);
    renderAll();
    showToast(`Cleared ${finished.length} finished item(s)`);
  });

  $('panel-personal').querySelectorAll('[data-personal-cat-chip]').forEach((b) =>
    b.addEventListener('click', () => {
      state.personalFilterCat = b.dataset.personalCatChip;
      renderPersonal(m);
    })
  );
  $('personal-add-cat-chip')?.addEventListener('click', () => openCategoriesModal());
  bindEndedNextActions($('panel-personal'));
  bindSectionToggles($('panel-personal'));
  bindUnpaidNotices($('panel-personal'));
  bindItemActions('panel-personal');
  attachInlineEditors($('panel-personal'));
}

function renderHouseholdTab(m) {
  const h = state.household;
  const myMem = state.members.find((mem) => mem.user_id === state.user?.id);
  const paydayDay = clampPayday(h.payday_day);
  const curCycleKey = getCurrentCycleKey(paydayDay);
  const archive = buildArchiveAndInsights(h, state.items, state.spendLogs, state.snapshots, curCycleKey);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const showFullInvite = !h.joins_locked || state.showShareCode;

  const membersHtml = state.members
    .map((mem) => {
      const prof = mem.profiles || {};
      const slotName = mem.partner_slot === 'b' ? h.partner_b_name : h.partner_a_name;
      const isMe = mem.user_id === state.user?.id;
      return `
      <div class="item-row" style="cursor:default;">
        <div class="item-main">
          <div class="item-name">
            <span>${esc(prof.display_name || prof.username || 'Member')}</span>
            ${isMe ? '<span class="badge emerald">You</span>' : ''}
            <span class="badge gold">${esc(slotName)}</span>
          </div>
          <div class="item-sub">@${esc(prof.username || 'member')} · ${esc(mem.role)}</div>
        </div>
      </div>`;
    })
    .join('');

  $('panel-household').innerHTML = `
    ${
      showFullInvite
        ? `<div class="card">
            <div class="sec-hdr">
              <div>
                <div class="sec-title">Share Code</div>
                <div class="sec-sub">Share this code with your partner so you both edit the exact same live budget</div>
              </div>
              ${h.joins_locked ? '<button class="btn btn-sm" id="toggle-share-code-btn" type="button">Hide</button>' : ''}
            </div>
            <div class="code-box">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#a9c7be;">Household Invite Code</div>
              <div class="code-value" id="hh-invite-code">${esc(h.invite_code)}</div>
              <div style="font-size:11.5px;color:#cde0da;">${h.joins_locked ? 'Joins locked · Existing members stay synced' : 'Permanent cloud storage · Real-time sync active'}</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-primary" style="flex:1;" id="copy-code-btn" type="button">Copy Code</button>
              <button class="btn" style="flex:1;" id="share-code-btn" type="button">Share Invite</button>
              <button class="btn btn-sm" id="regen-code-btn" type="button">New Code</button>
            </div>
            <button class="btn btn-full btn-sm ${h.joins_locked ? 'btn-gold' : ''}" id="toggle-lock-joins-btn" type="button" style="margin-top:8px;">
              ${h.joins_locked ? '🔒 Joins Locked (tap to allow new member)' : '🔓 Joins Open (tap to lock new member joins)'}
            </button>
          </div>`
        : `<div class="card">
            <div class="sec-hdr" style="margin-bottom:0;">
              <div>
                <div class="sec-title">Invite Code · 🔒 Locked</div>
                <div class="sec-sub">Both partners connected · New joins blocked</div>
              </div>
              <button class="btn btn-sm" id="toggle-share-code-btn" type="button">Manage</button>
            </div>
          </div>`
    }

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Household &amp; Partners</div>
          <div class="sec-sub">Connected accounts (${state.members.length})</div>
        </div>
        <button class="btn btn-sm" id="edit-hh-settings-btn" type="button">Edit Settings</button>
      </div>
      <div class="item-list">${membersHtml}</div>
      ${myMem
      ? (() => {
          const otherSlot = myMem.partner_slot === 'b' ? 'a' : 'b';
          const otherTaken = state.members.some((mem) => mem.partner_slot === otherSlot && mem.user_id !== state.user?.id);
          const mySlotName = myMem.partner_slot === 'b' ? h.partner_b_name : h.partner_a_name;
          if (otherTaken) {
            return `<div style="margin-top:12px;display:flex;gap:8px;align-items:center;justify-content:space-between;">
              <span style="font-size:12.5px;color:var(--ink2);">Your private personal profile:</span>
              <span class="badge emerald">${esc(mySlotName)} (locked)</span>
            </div>`;
          }
          return `<div style="margin-top:12px;display:flex;gap:8px;align-items:center;justify-content:space-between;">
            <span style="font-size:12.5px;color:var(--ink2);">Your private personal profile:</span>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm ${myMem.partner_slot === 'a' ? 'btn-primary' : ''}" data-set-slot="a" type="button">${esc(h.partner_a_name)}</button>
              <button class="btn btn-sm ${myMem.partner_slot === 'b' ? 'btn-primary' : ''}" data-set-slot="b" type="button">${esc(h.partner_b_name)}</button>
            </div>
          </div>`;
        })()
      : ''
    }
    </div>

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Previous Months &amp; Insights</div>
          <div class="sec-sub">Pots reset to £0 on the ${fmtOrdinal(paydayDay)} · ${archive.count} archived month(s)</div>
        </div>
      </div>
      <button class="btn btn-full" id="open-archive-btn" type="button">Previous Months &amp; Spending Insights →</button>
    </div>

    ${
      isStandalone
        ? ''
        : `<div class="card">
            <div class="sec-hdr">
              <div>
                <div class="sec-title">Install Reste on Phone</div>
                <div class="sec-sub">Shows the Reste name &amp; emerald-gold logo on iOS &amp; Android</div>
              </div>
            </div>
            <div style="font-size:13px;color:var(--ink2);line-height:1.55;">
              <p style="margin-bottom:8px;"><strong>iPhone / iPad (Safari):</strong> Tap the <strong>Share</strong> icon, scroll down, and tap <strong>Add to Home Screen</strong>. It will install as <strong>Reste</strong>.</p>
              <p><strong>Android (Chrome):</strong> Tap the <strong>⋮ Menu</strong> (or the install prompt) and choose <strong>Add to Home screen / Install app</strong>.</p>
            </div>
          </div>`
    }

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Categories &amp; Backups</div>
          <div class="sec-sub">Future-proof custom categories &amp; full exports</div>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <button class="btn btn-full" id="manage-cats-btn" type="button">Manage Expense &amp; Income Categories</button>
        <div class="frow">
          <button class="btn" id="export-json-btn" type="button">Export JSON Backup</button>
          <button class="btn" id="export-csv-btn" type="button">Export CSV Sheet</button>
        </div>
        <button class="btn btn-full" id="import-json-btn" type="button">Import JSON Backup</button>
        <input type="file" id="import-json-file" accept=".json,application/json" class="hidden" />
      </div>
    </div>

    <div class="card">
      <div class="sec-hdr">
        <div>
          <div class="sec-title">Account &amp; Security</div>
          <div class="sec-sub">Signed in as @${esc(state.profile?.username || '')} · ${
            state.user?.email && !state.user.email.endsWith('@users.reste.app')
              ? esc(state.user.email)
              : 'No recovery email set'
          }</div>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        <button class="btn btn-full" id="force-update-btn" type="button">Check for App Update (v${APP_VERSION})</button>
        <button class="btn btn-full" id="join-other-hh-btn" type="button">Join Another Household with Code</button>
        <button class="btn btn-full ${state.user?.email && !state.user.email.endsWith('@users.reste.app') ? '' : 'btn-gold'}" id="recovery-email-btn" type="button">${
          state.user?.email && !state.user.email.endsWith('@users.reste.app')
            ? 'Update Recovery Email'
            : 'Add Recovery Email (for Password Reset)'
        }</button>
        <button class="btn btn-full" id="change-pw-btn" type="button">Change Password</button>
        <button class="btn btn-danger btn-full" id="signout-btn" type="button">Sign Out</button>
      </div>
    </div>
  `;

  $('copy-code-btn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(h.invite_code);
      showToast(`Copied ${h.invite_code}`);
    } catch {
      showToast(`Code: ${h.invite_code}`);
    }
  });

  $('share-code-btn')?.addEventListener('click', async () => {
    const shareText = `Join our Reste household budget! Open Reste, create your account, and enter share code: ${h.invite_code}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Reste Household Invite', text: shareText, url: window.location.href });
        return;
      } catch {
        // user cancelled or unavailable
      }
    }
    try {
      await navigator.clipboard.writeText(shareText);
      showToast('Invite message copied');
    } catch {
      showToast(`Share code: ${h.invite_code}`);
    }
  });

  $('regen-code-btn')?.addEventListener('click', async () => {
    if (!confirm('Generate a new share code? The old code will stop working for new joins.')) return;
    const { data, error } = await sb.rpc('regenerate_invite_code_rpc', { p_household_id: h.id });
    if (error) return showToast(error.message);
    await fetchHouseholdData(h.id);
    renderAll();
    showToast(`New code: ${data}`);
  });

  $('panel-household').querySelectorAll('[data-set-slot]').forEach((b) =>
    b.addEventListener('click', async () => {
      const slot = b.dataset.setSlot;
      const { error } = await sb
        .from('household_members')
        .update({ partner_slot: slot })
        .eq('household_id', h.id)
        .eq('user_id', state.user.id);
      if (error) return showToast(error.message);
      state.personalScope = slot === 'b' ? 'partner_b' : 'partner_a';
      await fetchHouseholdData(h.id);
      renderAll();
      showToast('Partner slot updated');
    })
  );

  $('edit-hh-settings-btn')?.addEventListener('click', () => openHouseholdSettingsModal());
  $('toggle-share-code-btn')?.addEventListener('click', () => {
    state.showShareCode = !state.showShareCode;
    renderAll();
  });
  $('open-archive-btn')?.addEventListener('click', () => openPreviousMonthsModal());
  $('toggle-lock-joins-btn')?.addEventListener('click', async () => {
    const nextLocked = !h.joins_locked;
    await runMutation(
      { table: 'households', action: 'update', id: h.id, payload: { joins_locked: nextLocked } },
      nextLocked ? 'New member joins locked' : 'New member joins unlocked'
    );
  });
  $('manage-cats-btn')?.addEventListener('click', () => openCategoriesModal());
  $('export-json-btn')?.addEventListener('click', () => exportJSON(m));
  $('export-csv-btn')?.addEventListener('click', () => exportCSV(m));
  $('import-json-btn')?.addEventListener('click', () => $('import-json-file')?.click());
  $('import-json-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      await importJSONBackup(file);
    } catch (err) {
      showToast(err?.message || 'Could not import backup');
    }
  });
  $('force-update-btn')?.addEventListener('click', async () => {
    showToast('Checking for latest Reste update…');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
    } catch (_) {
      // ignore and force reload
    }
    window.location.reload();
  });
  $('join-other-hh-btn')?.addEventListener('click', () => openJoinOtherModal());
  $('recovery-email-btn')?.addEventListener('click', () => openRecoveryEmailModal());
  $('change-pw-btn')?.addEventListener('click', () => openChangePasswordModal());
  $('signout-btn')?.addEventListener('click', async () => {
    teardownRealtime();
    await sb.auth.signOut();
    await loadProfileAndHousehold();
  });
}

// ─── ITEM ACTIONS & MODALS ────────────────────────────────────────────────────
function bindItemActions(containerId) {
  const root = $(containerId);
  if (!root) return;

  root.querySelectorAll('[data-add-section]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const [scope, section] = btn.dataset.addSection.split('|');
      openItemModal({ scope, section });
    })
  );

  root.querySelectorAll('[data-auto-paid]').forEach((chk) =>
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      showToast('Auto-paid direct debit — tap item name to change');
    })
  );

  root.querySelectorAll('[data-toggle-paid]').forEach((chk) =>
    chk.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = chk.dataset.togglePaid;
      const item = state.items.find((i) => i.id === id);
      if (!item) return;
      const nextPaid = !item.is_paid;
      const payload = { is_paid: nextPaid };
      if (item.section === 'personal_budgeted' || item.section === 'debt') {
        if (nextPaid && (item.actual_amount === null || item.actual_amount === undefined || Number(item.actual_amount) === 0)) {
          payload.actual_amount = Number(item.amount || 0);
        } else if (!nextPaid && Number(item.actual_amount) === Number(item.amount || 0)) {
          payload.actual_amount = null;
        }
      }
      await runMutation(
        { table: 'budget_items', action: 'update', id, payload },
        `${item.name} marked ${nextPaid ? 'finished' : 'open'}`
      );
    })
  );

  root.querySelectorAll('[data-edit-item]').forEach((el) =>
    el.addEventListener('click', (e) => {
      if (e.target.closest('.val-pill, .inline-edit-wrap, .item-chk, button, input')) return;
      e.stopPropagation();
      const item = state.items.find((i) => i.id === el.dataset.editItem);
      if (item) openItemModal(item);
    })
  );
}

function openItemModal(itemOrTemplate) {
  const isNew = !itemOrTemplate.id;
  const scope = itemOrTemplate.scope || 'joint';
  const section = itemOrTemplate.section || 'regular_expense';
  const h = state.household;
  const pA = h.partner_a_name || 'Partner A';
  const pB = h.partner_b_name || 'Partner B';
  const isIncome = section === 'income';
  const isPrep = section === 'prepayment';
  const hasActual = ['debt', 'personal_budgeted', 'regular_expense'].includes(section);
  const supportsAutoPaid = ['regular_expense', 'prepayment', 'debt', 'personal_bill', 'savings'].includes(section);
  const cats = isIncome ? getIncomeCategories() : getExpenseCategories();

  const titles = {
    income: 'Income Item',
    regular_expense: 'Regular Joint Bill',
    budgeted_expense: 'Budgeted Expense Pot',
    prepayment: 'Prepayment Expense',
    debt: 'Debt Repayment',
    personal_bill: 'Personal Bill',
    savings: 'Savings & Investment',
    personal_budgeted: 'Personal Budgeted Item',
  };

  const curCycleKey = getCurrentCycleKey(h.payday_day);
  const nextCycleKey = getNextCycleKey(curCycleKey);
  const curRange = getCycleRange(curCycleKey, h.payday_day);
  const nextRange = getCycleRange(nextCycleKey, h.payday_day);
  const isFutureItem = Boolean(itemOrTemplate.start_cycle && itemOrTemplate.start_cycle > curCycleKey);
  const isNextEditModal =
    !isNew &&
    !isFutureItem &&
    state.viewCycle === 'next' &&
    ['income', 'regular_expense', 'budgeted_expense', 'prepayment', 'debt', 'personal_bill', 'savings'].includes(section);

  const modalTitle = isNextEditModal
    ? `Next Month · ${itemOrTemplate.name}`
    : `${isNew ? 'Add' : 'Edit'} ${titles[section] || 'Item'}`;

  openModal(modalTitle, (body) => {
    const curCat = itemOrTemplate.category || (isIncome ? 'Main Income' : cats[0] || 'Others/Irregular');
    const allCats = cats.includes(curCat) ? cats : [curCat, ...cats];

    if (isNextEditModal && isIncome) {
      const hasVal = (v) => v !== null && v !== undefined && v !== '';
      const curJ = Number(itemOrTemplate._currentAmount ?? itemOrTemplate.amount ?? 0);
      const curA = Number(itemOrTemplate._currentPartnerAAmount ?? itemOrTemplate.partner_a_amount ?? 0);
      const curB = Number(itemOrTemplate._currentPartnerBAmount ?? itemOrTemplate.partner_b_amount ?? 0);
      const curTotal = curJ + curA + curB;
      const hasAnyOverride =
        hasVal(itemOrTemplate.next_amount) ||
        hasVal(itemOrTemplate.next_partner_a_amount) ||
        hasVal(itemOrTemplate.next_partner_b_amount);
      const initJ = hasVal(itemOrTemplate.next_amount) ? Number(itemOrTemplate.next_amount) : curJ;
      const initA = hasVal(itemOrTemplate.next_partner_a_amount) ? Number(itemOrTemplate.next_partner_a_amount) : curA;
      const initB = hasVal(itemOrTemplate.next_partner_b_amount) ? Number(itemOrTemplate.next_partner_b_amount) : curB;

      body.innerHTML = `
        <form id="next-item-modal-form">
          <div class="sec-sub" style="margin-bottom:12px;">
            This month stays <strong>${fmtMoney(curTotal)}</strong> · Updates automatically on the ${fmtOrdinal(h.payday_day)}
          </div>
          <div class="fg">
            <label class="fl" for="nim-j">Next Month Joint Amount (${esc(h.currency)})</label>
            <input class="fi num" id="nim-j" type="number" step="0.01" inputmode="decimal" value="${initJ}" required />
          </div>
          <div class="frow">
            <div class="fg">
              <label class="fl" for="nim-pa">Next Month ${esc(pA)}</label>
              <input class="fi num" id="nim-pa" type="number" step="0.01" inputmode="decimal" value="${initA}" required />
            </div>
            <div class="fg">
              <label class="fl" for="nim-pb">Next Month ${esc(pB)}</label>
              <input class="fi num" id="nim-pb" type="number" step="0.01" inputmode="decimal" value="${initB}" required />
            </div>
          </div>
          <div class="sheet-actions" style="flex-wrap:wrap;">
            <button class="btn btn-danger" id="nim-remove-next-btn" type="button" style="margin-right:auto;">Remove for Next Month</button>
            ${hasAnyOverride ? '<button class="btn" id="nim-reset-btn" type="button">Reset</button>' : ''}
            <button class="btn" id="nim-cancel-btn" type="button">Cancel</button>
            <button class="btn btn-primary" type="submit">Save Next Month</button>
          </div>
        </form>
      `;

      $('nim-cancel-btn').addEventListener('click', closeModal);
      $('nim-remove-next-btn')?.addEventListener('click', async () => {
        closeModal();
        await runMutation(
          {
            table: 'budget_items',
            action: 'update',
            id: itemOrTemplate.id,
            payload: { end_cycle: curCycleKey, next_amount: null, next_partner_a_amount: null, next_partner_b_amount: null },
          },
          `Removed ${itemOrTemplate.name} from next month (stays in this month)`
        );
      });
      $('nim-reset-btn')?.addEventListener('click', async () => {
        closeModal();
        await runMutation(
          {
            table: 'budget_items',
            action: 'update',
            id: itemOrTemplate.id,
            payload: { next_amount: null, next_partner_a_amount: null, next_partner_b_amount: null },
          },
          `${itemOrTemplate.name} next month reset to ${fmtMoney(curTotal)}`
        );
      });
      $('next-item-modal-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const nj = Number($('nim-j').value || 0);
        const na = Number($('nim-pa').value || 0);
        const nb = Number($('nim-pb').value || 0);
        const next_amount = Math.abs(nj - curJ) < 0.004 ? null : nj;
        const next_partner_a_amount = Math.abs(na - curA) < 0.004 ? null : na;
        const next_partner_b_amount = Math.abs(nb - curB) < 0.004 ? null : nb;
        const allReset = next_amount === null && next_partner_a_amount === null && next_partner_b_amount === null;
        closeModal();
        await runMutation(
          {
            table: 'budget_items',
            action: 'update',
            id: itemOrTemplate.id,
            payload: { next_amount, next_partner_a_amount, next_partner_b_amount },
          },
          allReset
            ? `${itemOrTemplate.name} next month reset to ${fmtMoney(curTotal)}`
            : `${itemOrTemplate.name} next month: ${fmtMoney(nj + na + nb)}`
        );
      });
      return;
    }

    if (isNextEditModal) {
      const curVal = isPrep
        ? Number(itemOrTemplate._currentRawCost ?? itemOrTemplate.raw_cost ?? itemOrTemplate.amount ?? 0)
        : Number(itemOrTemplate._currentAmount ?? itemOrTemplate.amount ?? 0);
      const hasOverride =
        itemOrTemplate.next_amount !== null &&
        itemOrTemplate.next_amount !== undefined &&
        itemOrTemplate.next_amount !== '';
      const initVal = hasOverride ? Number(itemOrTemplate.next_amount) : curVal;

      body.innerHTML = `
        <form id="next-item-modal-form">
          <div class="sec-sub" style="margin-bottom:12px;">
            This month stays <strong>${fmtMoney(curVal)}</strong> · Updates automatically on the ${fmtOrdinal(h.payday_day)}
          </div>
          <div class="fg">
            <label class="fl" for="nim-amt">${isPrep ? 'Next Month Bill Cost' : 'Next Month Amount'} (${esc(h.currency)})</label>
            ${signedAmtInputHtml({ id: 'nim-amt', val: initVal, required: true })}
          </div>
          ${isPrep ? '<div class="sec-sub" id="nim-prep-preview" style="margin-bottom:12px;"></div>' : ''}
          <div class="sheet-actions" style="flex-wrap:wrap;">
            <button class="btn btn-danger" id="nim-remove-next-btn" type="button" style="margin-right:auto;">Remove for Next Month</button>
            ${hasOverride ? `<button class="btn" id="nim-reset-btn" type="button">Reset</button>` : ''}
            <button class="btn" id="nim-cancel-btn" type="button">Cancel</button>
            <button class="btn btn-primary" type="submit">Save Next Month</button>
          </div>
        </form>
      `;

      bindSignedAmtInputs(body);
      const updateNimPreview = () => {
        const prev = $('nim-prep-preview');
        if (!prev) return;
        const nextMonthly = computeMonthlyAmount(readSignedAmt('nim-amt', curVal), itemOrTemplate.frequency || 'monthly');
        prev.textContent = `Monthly equivalent: ${fmtMoney(nextMonthly)} / month`;
      };
      if (isPrep) {
        updateNimPreview();
        $('nim-amt')?.addEventListener('input', updateNimPreview);
      }

      $('nim-cancel-btn').addEventListener('click', closeModal);
      $('nim-remove-next-btn')?.addEventListener('click', async () => {
        closeModal();
        await runMutation(
          {
            table: 'budget_items',
            action: 'update',
            id: itemOrTemplate.id,
            payload: { end_cycle: curCycleKey, next_amount: null, next_partner_a_amount: null, next_partner_b_amount: null },
          },
          `Removed ${itemOrTemplate.name} from next month (stays in this month)`
        );
      });
      $('nim-reset-btn')?.addEventListener('click', async () => {
        closeModal();
        await runMutation(
          { table: 'budget_items', action: 'update', id: itemOrTemplate.id, payload: { next_amount: null } },
          `${itemOrTemplate.name} next month reset to ${fmtMoney(curVal)}`
        );
      });
      $('next-item-modal-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const nextVal = readSignedAmt('nim-amt', curVal);
        const matchesCur = Math.abs(nextVal - curVal) < 0.0001;
        closeModal();
        await runMutation(
          { table: 'budget_items', action: 'update', id: itemOrTemplate.id, payload: { next_amount: matchesCur ? null : nextVal } },
          matchesCur
            ? `${itemOrTemplate.name} next month reset to ${fmtMoney(curVal)}`
            : `${itemOrTemplate.name} next month: ${fmtMoney(nextVal)}`
        );
      });
      return;
    }

    const showAppliesFrom = isNew || isFutureItem;
    const supportsNextAmount =
      !isNew &&
      !isFutureItem &&
      ['income', 'regular_expense', 'budgeted_expense', 'prepayment', 'debt', 'personal_bill', 'savings'].includes(section);
    let selectedStartCycle = isNew ? (state.viewCycle === 'next' ? nextCycleKey : '') : (isFutureItem ? nextCycleKey : '');

    body.innerHTML = `
      <form id="item-modal-form">
        ${showAppliesFrom
          ? `<div class="fg">
              <div class="fl">Applies From</div>
              <div class="seg-tabs" style="margin-bottom:0;padding:3px;">
                <button type="button" class="seg-tab ${selectedStartCycle === '' ? 'on' : ''}" data-im-when="" style="padding:7px 8px;font-size:12px;">This Month (${esc(curRange.shortLabel)})</button>
                <button type="button" class="seg-tab ${selectedStartCycle !== '' ? 'on' : ''}" data-im-when="${esc(nextCycleKey)}" style="padding:7px 8px;font-size:12px;">Next Month (${esc(nextRange.shortLabel)})</button>
              </div>
            </div>`
          : ''
        }
        <div class="fg">
          <label class="fl" for="im-name">Name</label>
          <input class="fi" id="im-name" type="text" value="${esc(itemOrTemplate.name || '')}" required placeholder="e.g. Mortgage, Groceries, Phone" />
        </div>
        <div class="fg">
          <label class="fl" for="im-cat">Category</label>
          <div class="cat-select-row">
            <select class="fi" id="im-cat">
              ${allCats.map((c) => `<option value="${esc(c)}" ${c === curCat ? 'selected' : ''}>${esc(c)}</option>`).join('')}
            </select>
            <button class="btn btn-sm" id="im-add-cat-toggle" type="button">+ New</button>
          </div>
          <div class="cat-inline-add hidden" id="im-new-cat-row">
            <input class="fi" id="im-new-cat-input" type="text" placeholder="e.g. Misc" />
            <button class="btn btn-primary btn-sm" id="im-new-cat-save" type="button">Add</button>
          </div>
        </div>
        ${isIncome
        ? `<div class="fg">
                <label class="fl" for="im-amt">Joint Amount (${esc(h.currency)})</label>
                <input class="fi num" id="im-amt" type="number" step="0.01" inputmode="decimal" value="${Number(itemOrTemplate.amount || 0)}" />
              </div>
              <div class="frow">
                <div class="fg">
                  <label class="fl" for="im-pa">${esc(pA)} Amount</label>
                  <input class="fi num" id="im-pa" type="number" step="0.01" inputmode="decimal" value="${Number(itemOrTemplate.partner_a_amount || 0)}" />
                </div>
                <div class="fg">
                  <label class="fl" for="im-pb">${esc(pB)} Amount</label>
                  <input class="fi num" id="im-pb" type="number" step="0.01" inputmode="decimal" value="${Number(itemOrTemplate.partner_b_amount || 0)}" />
                </div>
              </div>`
        : isPrep
          ? `<div class="frow">
                <div class="fg">
                  <label class="fl" for="im-raw">Bill Cost (${esc(h.currency)})</label>
                  <input class="fi num" id="im-raw" type="number" step="0.01" inputmode="decimal" value="${Number(itemOrTemplate.raw_cost ?? itemOrTemplate.amount ?? 0)}" required />
                </div>
                <div class="fg">
                  <label class="fl" for="im-freq">Payment Period</label>
                  <select class="fi" id="im-freq">
                    ${FREQUENCY_OPTIONS.map(
            (f) => `<option value="${f.value}" ${(itemOrTemplate.frequency || 'quarterly') === f.value ? 'selected' : ''}>${f.label}</option>`
          ).join('')}
                  </select>
                </div>
              </div>
              <div class="sec-sub" id="im-prep-preview" style="margin-bottom:12px;"></div>
              <div class="fg">
                <label class="fl" for="im-due-date">Next Renewal / Due Date (optional)</label>
                <input class="fi" id="im-due-date" type="date" value="${esc(itemOrTemplate.due_date || '')}" />
              </div>`
          : `<div class="frow">
                <div class="fg">
                  <label class="fl" for="im-amt">Amount (${esc(h.currency)})</label>
                  ${signedAmtInputHtml({ id: 'im-amt', val: itemOrTemplate.amount ?? 0, required: true })}
                </div>
                ${hasActual
            ? `<div class="fg">
                        <label class="fl" for="im-actual">Actual Paid (optional)</label>
                        ${signedAmtInputHtml({ id: 'im-actual', val: itemOrTemplate.actual_amount ?? '', placeholder: '0.00' })}
                      </div>`
            : `<div class="fg">
                        <label class="fl" for="im-paidby">Paid By (optional)</label>
                        <input class="fi" id="im-paidby" type="text" value="${esc(itemOrTemplate.paid_by || '')}" placeholder="e.g. Joint" />
                      </div>`
          }
              </div>`
      }
        ${scope === 'joint' && !isIncome
        ? `<div class="fg">
                <label class="fl" for="im-split">Custom ${esc(pA)} Split % (leave blank for household default)</label>
                <input class="fi num" id="im-split" type="number" min="0" max="100" step="0.1" inputmode="decimal" value="${itemOrTemplate.custom_split_a !== null && itemOrTemplate.custom_split_a !== undefined
          ? (Number(itemOrTemplate.custom_split_a) * 100).toFixed(1)
          : ''
        }" placeholder="Default" />
              </div>`
        : ''
      }
        ${supportsNextAmount && isIncome
        ? `<div class="fg">
                <label class="fl" for="im-next-j">Next Month Joint Amount — ${esc(nextRange.shortLabel)} (optional)</label>
                <input class="fi num" id="im-next-j" type="number" step="0.01" inputmode="decimal" value="${itemOrTemplate.next_amount ?? ''}" placeholder="Same as this month" />
              </div>
              <div class="frow">
                <div class="fg">
                  <label class="fl" for="im-next-pa">Next Month ${esc(pA)} (optional)</label>
                  <input class="fi num" id="im-next-pa" type="number" step="0.01" inputmode="decimal" value="${itemOrTemplate.next_partner_a_amount ?? ''}" placeholder="Same as this month" />
                </div>
                <div class="fg">
                  <label class="fl" for="im-next-pb">Next Month ${esc(pB)} (optional)</label>
                  <input class="fi num" id="im-next-pb" type="number" step="0.01" inputmode="decimal" value="${itemOrTemplate.next_partner_b_amount ?? ''}" placeholder="Same as this month" />
                </div>
              </div>
              <div class="sec-sub" style="margin:-4px 0 12px;">Keeps this month unchanged and updates automatically on payday</div>`
        : supportsNextAmount
        ? `<div class="fg">
                <label class="fl" for="im-next-amt">${isPrep ? 'Next Month Bill Cost' : 'Next Month Amount'} — ${esc(nextRange.shortLabel)} (optional)</label>
                ${signedAmtInputHtml({ id: 'im-next-amt', val: itemOrTemplate.next_amount ?? '', placeholder: 'Same as this month' })}
                <div class="sec-sub" style="margin-top:4px;">Keeps this month unchanged and updates automatically on payday</div>
              </div>`
        : ''
      }
        <div class="fg">
          <label class="fl" for="im-notes">Notes (optional)</label>
          <input class="fi" id="im-notes" type="text" value="${esc(itemOrTemplate.notes || '')}" placeholder="Reference or due date" />
        </div>
        ${!isIncome
        ? `${supportsAutoPaid
                ? `<div class="fg">
                    <label class="toggle-row">
                      <span style="font-size:13.5px;font-weight:500;">Auto-paid (Direct Debit — always settled)</span>
                      <input id="im-auto-paid" type="checkbox" ${itemOrTemplate.is_auto_paid ? 'checked' : ''} />
                    </label>
                  </div>`
                : ''
              }
              <div class="fg ${itemOrTemplate.is_auto_paid ? 'hidden' : ''}" id="im-paid-wrap">
                <label class="toggle-row">
                  <span style="font-size:13.5px;font-weight:500;">Marked as Paid / Finished</span>
                  <input id="im-paid" type="checkbox" ${itemOrTemplate.is_paid ? 'checked' : ''} />
                </label>
              </div>`
        : ''
      }
        ${supportsNextAmount
        ? `<div class="fg">
            <label class="toggle-row">
              <span style="font-size:13.5px;font-weight:500;">End after this month (remove in Next Month)</span>
              <input id="im-end-next" type="checkbox" ${itemOrTemplate.end_cycle && itemOrTemplate.end_cycle <= curCycleKey ? 'checked' : ''} />
            </label>
          </div>`
        : ''
      }
        <div class="sheet-actions">
          ${!isNew ? '<button class="btn btn-danger" id="im-delete-btn" type="button" style="margin-right:auto;">Delete</button>' : ''}
          <button class="btn" id="im-cancel-btn" type="button">Cancel</button>
          <button class="btn btn-primary" type="submit">${isNew ? 'Add Item' : 'Save Changes'}</button>
        </div>
      </form>
    `;

    bindSignedAmtInputs(body);
    const catSelect = $('im-cat');
    const newCatRow = $('im-new-cat-row');
    const newCatInp = $('im-new-cat-input');
    const handleAddInlineCat = async () => {
      const added = await addCustomCategory(newCatInp?.value || '', isIncome);
      if (!added || !catSelect) return;
      const updatedCats = isIncome ? getIncomeCategories() : getExpenseCategories();
      const sorted = updatedCats.includes(added) ? updatedCats : [added, ...updatedCats];
      catSelect.innerHTML = sorted
        .map((c) => `<option value="${esc(c)}" ${c === added ? 'selected' : ''}>${esc(c)}</option>`)
        .join('');
      catSelect.value = added;
      if (newCatInp) newCatInp.value = '';
      newCatRow?.classList.add('hidden');
    };
    $('im-add-cat-toggle')?.addEventListener('click', () => {
      newCatRow?.classList.toggle('hidden');
      if (!newCatRow?.classList.contains('hidden')) newCatInp?.focus();
    });
    $('im-new-cat-save')?.addEventListener('click', handleAddInlineCat);
    newCatInp?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        handleAddInlineCat();
      }
    });
    body.querySelectorAll('[data-im-when]').forEach((b) =>
      b.addEventListener('click', () => {
        selectedStartCycle = b.dataset.imWhen;
        body.querySelectorAll('[data-im-when]').forEach((other) => other.classList.toggle('on', other === b));
      })
    );

    const updatePrepPreview = () => {
      const prev = $('im-prep-preview');
      if (!prev) return;
      const rawVal = Number($('im-raw').value || 0);
      const freqVal = $('im-freq').value;
      const dueVal = $('im-due-date')?.value || '';
      const monthly = computeMonthlyAmount(rawVal, freqVal);
      let txt = `Monthly equivalent: ${fmtMoney(monthly)} / month`;
      if (dueVal) {
        const target = computePrepaymentTarget({ raw_cost: rawVal, frequency: freqVal, due_date: dueVal });
        if (target) {
          txt += ` · Target saved now: ${fmtMoney(target.targetSaved)} (${target.countdownLabel})`;
        }
      }
      prev.textContent = txt;
    };
    if (isPrep) {
      updatePrepPreview();
      $('im-raw').addEventListener('input', updatePrepPreview);
      $('im-freq').addEventListener('change', updatePrepPreview);
      $('im-due-date')?.addEventListener('change', updatePrepPreview);
    }

    $('im-auto-paid')?.addEventListener('change', (ev) => {
      const auto = Boolean(ev.target.checked);
      $('im-paid-wrap')?.classList.toggle('hidden', auto);
      if (auto && $('im-paid')) $('im-paid').checked = true;
    });

    $('im-cancel-btn').addEventListener('click', closeModal);
    $('im-delete-btn')?.addEventListener('click', async () => {
      if (!confirm(`Delete "${itemOrTemplate.name}"?`)) return;
      closeModal();
      await runMutation(
        { table: 'budget_items', action: 'delete', id: itemOrTemplate.id },
        `Deleted ${itemOrTemplate.name}`
      );
    });

    $('item-modal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('im-name').value.trim();
      if (!name) return;
      const category = $('im-cat').value;
      const notes = $('im-notes').value.trim();
      const isAutoPaid = Boolean($('im-auto-paid')?.checked);
      const isPaid = isAutoPaid ? true : ($('im-paid') ? $('im-paid').checked : false);
      const customSplitRaw = $('im-split')?.value?.trim();
      const custom_split_a =
        customSplitRaw !== undefined && customSplitRaw !== '' ? Math.min(1, Math.max(0, Number(customSplitRaw) / 100)) : null;

      const endNextChecked = Boolean($('im-end-next')?.checked);
      const nextAmtRaw = $('im-next-amt')?.value?.trim();
      const next_amount = supportsNextAmount && !endNextChecked
        ? (nextAmtRaw !== undefined && nextAmtRaw !== '' ? readSignedAmt('im-next-amt', null) : null)
        : null;

      let payload = {
        household_id: h.id,
        scope,
        section,
        name,
        category,
        notes,
        is_paid: isPaid,
        is_auto_paid: isAutoPaid,
        due_date: isPrep ? ($('im-due-date')?.value || null) : null,
        custom_split_a,
        start_cycle: supportsNextAmount ? '' : selectedStartCycle,
        end_cycle: supportsNextAmount ? (endNextChecked ? curCycleKey : '') : (itemOrTemplate.end_cycle || ''),
        next_amount,
      };

      if (isIncome) {
        payload.amount = Number($('im-amt').value || 0);
        payload.partner_a_amount = Number($('im-pa').value || 0);
        payload.partner_b_amount = Number($('im-pb').value || 0);
        if (supportsNextAmount) {
          if (endNextChecked) {
            payload.next_amount = null;
            payload.next_partner_a_amount = null;
            payload.next_partner_b_amount = null;
          } else {
            const parseOptNext = (elId, curVal) => {
              const raw = $(elId)?.value?.trim();
              if (raw === undefined || raw === '') return null;
              const num = Number(raw);
              return Math.abs(num - curVal) <= 0.004 ? null : num;
            };
            payload.next_amount = parseOptNext('im-next-j', payload.amount);
            payload.next_partner_a_amount = parseOptNext('im-next-pa', payload.partner_a_amount);
            payload.next_partner_b_amount = parseOptNext('im-next-pb', payload.partner_b_amount);
          }
        }
      } else if (isPrep) {
        const raw = Number($('im-raw').value || 0);
        const freq = $('im-freq').value;
        payload.raw_cost = raw;
        payload.frequency = freq;
        payload.amount = Number(computeMonthlyAmount(raw, freq).toFixed(2));
        if (supportsNextAmount && payload.next_amount !== null && Math.abs(payload.next_amount - raw) <= 0.004) {
          payload.next_amount = null;
        }
      } else {
        payload.amount = readSignedAmt('im-amt', 0);
        if (supportsNextAmount && payload.next_amount !== null && Math.abs(payload.next_amount - payload.amount) <= 0.004) {
          payload.next_amount = null;
        }
        if ($('im-actual')) {
          const act = $('im-actual').value.trim();
          payload.actual_amount = act === '' ? null : readSignedAmt('im-actual', 0);
        }
        if ($('im-paidby')) {
          payload.paid_by = $('im-paidby').value.trim();
        }
      }

      closeModal();
      if (isNew) {
        payload.sort_order = state.items.filter((i) => i.scope === scope && i.section === section).length + 1;
        await runMutation(
          { table: 'budget_items', action: 'insert', payload },
          selectedStartCycle ? `Planned ${name} for next month` : `Added ${name}`
        );
      } else {
        await runMutation({ table: 'budget_items', action: 'update', id: itemOrTemplate.id, payload }, `Updated ${name}`);
      }
    });
  });
}

function openSpendModal(existingLog = null, presetPot = null) {
  const h = state.household;
  const pA = h.partner_a_name || 'Partner 1';
  const pB = h.partner_b_name || 'Partner 2';
  const pots = state.items.filter((i) => !i.archived_cycle && i.scope === 'joint' && i.section === 'budgeted_expense');
  if (!pots.length && !existingLog) {
    showToast('Create a budgeted pot in Joint first');
    return;
  }
  const isNew = !existingLog;
  const activePot = existingLog?.pot_name || presetPot || state.selectedLogPot || pots[0]?.name || '';
  let selectedPaidBy = existingLog?.paid_by === 'partner_a' || existingLog?.paid_by === 'partner_b'
    ? existingLog.paid_by
    : 'joint';

  const renderNoteChips = (potName) =>
    getSpendNotePresets(potName)
      .map((n) => `<button type="button" class="chip chip-sm" data-sm-note-chip="${esc(n)}">${esc(n)}</button>`)
      .join('');

  openModal(isNew ? 'Log Spend' : 'Edit Receipt', (body) => {
    body.innerHTML = `
      <form id="spend-modal-form">
        <div class="fg">
          <label class="fl" for="sm-pot">Budgeted Pot</label>
          <select class="fi" id="sm-pot">
            ${pots.map((p) => `<option value="${esc(p.name)}" ${p.name === activePot ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </div>
        <div class="frow">
          <div class="fg">
            <label class="fl" for="sm-amt">Amount (${esc(h.currency)})</label>
            ${signedAmtInputHtml({ id: 'sm-amt', val: existingLog ? Number(existingLog.amount) : '', required: true })}
          </div>
          <div class="fg">
            <label class="fl" for="sm-date">Date</label>
            <input class="fi" id="sm-date" type="date" value="${existingLog?.spend_date || todayISO()}" required />
          </div>
        </div>
        <div class="fg">
          <div class="fl">Paid From</div>
          <div class="seg-tabs" style="margin-bottom:0;padding:3px;">
            <button type="button" class="seg-tab ${selectedPaidBy === 'joint' ? 'on' : ''}" data-sm-paidby="joint" style="padding:6px 8px;font-size:12px;">Joint Card</button>
            <button type="button" class="seg-tab ${selectedPaidBy === 'partner_a' ? 'on' : ''}" data-sm-paidby="partner_a" style="padding:6px 8px;font-size:12px;">${esc(pA)}</button>
            <button type="button" class="seg-tab ${selectedPaidBy === 'partner_b' ? 'on' : ''}" data-sm-paidby="partner_b" style="padding:6px 8px;font-size:12px;">${esc(pB)}</button>
          </div>
        </div>
        <div class="fg">
          <label class="fl" for="sm-note">Note (optional)</label>
          <input class="fi" id="sm-note" type="text" value="${esc(existingLog?.note || '')}" placeholder="e.g. Weekly shop" />
          <div class="chip-strip note-chips" id="sm-note-chips">
            ${renderNoteChips(activePot)}
          </div>
        </div>
        <div class="sheet-actions">
          ${!isNew ? '<button class="btn btn-danger" id="sm-del" type="button" style="margin-right:auto;">Delete</button>' : ''}
          <button class="btn" id="sm-cancel" type="button">Cancel</button>
          <button class="btn btn-primary" type="submit">${isNew ? 'Save Spend' : 'Update'}</button>
        </div>
      </form>
    `;

    const bindModalNoteChips = () => {
      const inp = $('sm-note');
      body.querySelectorAll('[data-sm-note-chip]').forEach((b) => {
        b.classList.toggle('on', inp?.value.trim().toLowerCase() === b.dataset.smNoteChip.toLowerCase());
        b.addEventListener('click', () => {
          if (!inp) return;
          const val = b.dataset.smNoteChip;
          inp.value = inp.value.trim().toLowerCase() === val.toLowerCase() ? '' : val;
          body.querySelectorAll('[data-sm-note-chip]').forEach((other) =>
            other.classList.toggle('on', inp.value.trim().toLowerCase() === other.dataset.smNoteChip.toLowerCase())
          );
        });
      });
    };
    bindModalNoteChips();

    $('sm-pot').addEventListener('change', (ev) => {
      const wrap = $('sm-note-chips');
      if (wrap) {
        wrap.innerHTML = renderNoteChips(ev.target.value);
        bindModalNoteChips();
      }
    });

    body.querySelectorAll('[data-sm-paidby]').forEach((b) =>
      b.addEventListener('click', () => {
        selectedPaidBy = b.dataset.smPaidby;
        body.querySelectorAll('[data-sm-paidby]').forEach((other) => other.classList.toggle('on', other === b));
      })
    );

    bindSignedAmtInputs(body);
    $('sm-cancel').addEventListener('click', closeModal);
    if (isNew) {
      setTimeout(() => $('sm-amt')?.focus(), 60);
    }
    $('sm-del')?.addEventListener('click', async () => {
      if (!confirm('Delete this spend entry?')) return;
      closeModal();
      await runMutation(
        { table: 'spend_logs', action: 'delete', id: existingLog.id },
        `Removed ${fmtMoney(existingLog.amount)} from ${existingLog.pot_name}`
      );
    });

    $('spend-modal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const potName = $('sm-pot').value;
      const amt = readSignedAmt('sm-amt', NaN);
      const spendDate = $('sm-date').value || todayISO();
      if (Number.isNaN(amt)) return;
      const note = $('sm-note').value.trim();
      const potObj = pots.find((p) => p.name === potName);
      const paydayDay = clampPayday(h.payday_day);
      const monthKey = getCycleKeyForDate(spendDate, paydayDay);
      const curCycleKey = getCurrentCycleKey(paydayDay);
      state.selectedLogPot = potName;
      closeModal();

      const payload = {
        household_id: h.id,
        budget_item_id: potObj?.id || null,
        pot_name: potName,
        month_key: monthKey,
        spend_date: spendDate,
        amount: amt,
        paid_by: selectedPaidBy,
        note,
      };
      if (isNew) {
        const msg =
          monthKey < curCycleKey
            ? `Saved ${fmtMoney(amt)} to archived cycle (${getCycleRange(monthKey, paydayDay).shortLabel})`
            : `Logged ${fmtMoney(amt)} to ${potName}`;
        await runMutation({ table: 'spend_logs', action: 'insert', payload }, msg);
      } else {
        await runMutation({ table: 'spend_logs', action: 'update', id: existingLog.id, payload }, `Updated ${potName} receipt`);
      }
    });
  });
}

function openPreviousMonthsModal(initialCycleKey = null) {
  const h = state.household;
  if (!h) return;
  const paydayDay = clampPayday(h.payday_day);
  const currentCycleKey = getCurrentCycleKey(paydayDay);
  const archive = buildArchiveAndInsights(h, state.items, state.spendLogs, state.snapshots, currentCycleKey);
  let selectedKey = initialCycleKey && archive.cycles.some((c) => c.cycleKey === initialCycleKey)
    ? initialCycleKey
    : archive.cycles[0]?.cycleKey || '';
  let chartPot = 'ALL';
  let chartCycle = currentCycleKey;

  const renderArchiveBody = (body) => {
    if (!archive.count) {
      body.innerHTML = `
        <div class="empty-note" style="padding:18px 8px;">
          No archived months yet. Whenever a new billing month starts (on the ${fmtOrdinal(paydayDay)}), your previous month's pot spending is automatically archived here and reset to £0.
        </div>
        <div class="sheet-actions">
          <button class="btn btn-primary" id="arch-close-btn" type="button">Close</button>
        </div>
      `;
      $('arch-close-btn')?.addEventListener('click', closeModal);
      return;
    }

    const series = buildPotSpendSeries(h, state.items, state.spendLogs, state.snapshots, currentCycleKey, chartPot, 6);
    if (chartPot !== 'ALL' && !series.potNames.includes(chartPot)) chartPot = 'ALL';
    const deltaSign = archive.overallDelta > 0.005 ? '↑ ' : archive.overallDelta < -0.005 ? '↓ ' : '';
    const deltaCls = archive.overallDelta > 0.005 ? 'insight-delta-up' : archive.overallDelta < -0.005 ? 'insight-delta-down' : '';
    const deltaText = archive.prevCycle
      ? `${deltaSign}${fmtMoney(Math.abs(archive.overallDelta))} (${Math.abs(archive.overallDeltaPct).toFixed(0)}%) vs prev`
      : `${deltaSign}${fmtMoney(Math.abs(archive.overallDelta))} vs avg`;

    const potChartHtml = renderPotSpendChartHtml(series, chartCycle, 'archchart');

    const potInsightsHtml = archive.perPotInsights
      .map((p) => {
        const dSign = p.momDelta > 0.005 ? '↑ ' : p.momDelta < -0.005 ? '↓ ' : '';
        const dCls = p.momDelta > 0.005 ? 'insight-delta-up' : p.momDelta < -0.005 ? 'insight-delta-down' : '';
        const cmpLabel = p.prevArchivedSpent !== null ? 'vs prev' : 'vs budget';
        return `
          <div class="item-row" style="cursor:default;padding:8px 0;">
            <div class="item-main">
              <div class="item-name">${esc(p.name)}</div>
              <div class="item-sub">Avg ${fmtMoney(p.avgSpent)}/mo · Budget ${fmtMoney(p.currentBudget)}</div>
            </div>
            <div class="item-right">
              <div class="item-amt ${dCls}">${dSign}${fmtMoney(Math.abs(p.momDelta))}</div>
              <div class="item-split">${cmpLabel}</div>
            </div>
          </div>`;
      })
      .join('');

    const chosen = archive.cycles.find((c) => c.cycleKey === selectedKey) || archive.cycles[0];
    const potEntries = Object.entries(chosen?.potTotals || {});
    const chosenPotsHtml = potEntries.length
      ? potEntries
          .map(([potName, spent]) => {
            const b = chosen.potBudgets?.[potName];
            return `
              <div class="notice-item-row" style="padding:5px 0;border-bottom:1px solid var(--paper2);">
                <span>${esc(potName)}</span>
                <span class="num" style="font-weight:600;">${fmtMoney(spent)}${b !== undefined ? ` / ${fmtMoney(b)}` : ''}</span>
              </div>`;
          })
          .join('')
      : '<div class="empty-note">No pot totals recorded for this cycle.</div>';

    const chosenReceiptsHtml = chosen?.receipts?.length
      ? chosen.receipts
          .map(
            (l) => `
              <div class="item-row" style="cursor:default;padding:7px 0;">
                <div class="item-main">
                  <div class="item-name">
                    <span>${esc(l.pot_name)}</span>
                    <span class="badge">${esc(l.spend_date)}</span>
                  </div>
                  ${l.note ? `<div class="item-sub">${esc(l.note)}</div>` : ''}
                </div>
                <div class="item-amt">${fmtMoney(l.amount)}</div>
              </div>`
          )
          .join('')
      : '<div class="empty-note">Summary total archived without individual receipt rows.</div>';

    body.innerHTML = `
      <div class="fg">
        <div class="sec-title" style="font-size:15.5px;margin-bottom:8px;">Spending Insights</div>
        <div class="summary-strip-3">
          <div class="mini-stat">
            <div class="mini-stat-lbl">Monthly Avg</div>
            <div class="mini-stat-val">${fmtMoney(archive.avgTotalSpent)}</div>
          </div>
          <div class="mini-stat">
            <div class="mini-stat-lbl">Latest Closed</div>
            <div class="mini-stat-val">${fmtMoney(archive.latestCycle?.totalSpent || 0)}</div>
          </div>
          <div class="mini-stat">
            <div class="mini-stat-lbl">Trend</div>
            <div class="mini-stat-val ${deltaCls}" style="font-size:11.5px;">${esc(deltaText)}</div>
          </div>
        </div>
        ${potChartHtml}
        <div class="item-list" style="margin-top:8px;">${potInsightsHtml}</div>
      </div>

      <div class="fg" style="padding-top:10px;border-top:1.5px dashed var(--paper3);">
        <label class="fl" for="arch-cycle-select">Inspect Previous Month</label>
        <select class="fi" id="arch-cycle-select">
          ${archive.cycles
            .map(
              (c) =>
                `<option value="${esc(c.cycleKey)}" ${c.cycleKey === chosen.cycleKey ? 'selected' : ''}>${esc(c.label)} (${fmtMoney(c.totalSpent)})</option>`
            )
            .join('')}
        </select>
        <div style="margin-top:10px;">
          <div class="fl" style="margin-bottom:4px;">Pot Totals · ${esc(chosen.fullLabel)}</div>
          ${chosenPotsHtml}
        </div>
        <div style="margin-top:10px;">
          <div class="fl" style="margin-bottom:4px;">Receipts (${chosen.receipts.length})</div>
          <div class="item-list">${chosenReceiptsHtml}</div>
        </div>
      </div>

      <div class="sheet-actions">
        <button class="btn btn-primary" id="arch-close-btn" type="button">Done</button>
      </div>
    `;

    bindPotSpendChart(body, 'archchart', {
      onSelectPot: (potVal) => {
        chartPot = potVal || 'ALL';
        renderArchiveBody(body);
      },
      onSelectCycle: (cycleVal) => {
        chartCycle = cycleVal;
        if (archive.cycles.some((c) => c.cycleKey === cycleVal)) {
          selectedKey = cycleVal;
        }
        renderArchiveBody(body);
      },
    });
    $('arch-cycle-select')?.addEventListener('change', (e) => {
      selectedKey = e.target.value;
      renderArchiveBody(body);
    });
    $('arch-close-btn')?.addEventListener('click', closeModal);
  };

  openModal('Previous Months & Insights', renderArchiveBody);
}

function openHouseholdSettingsModal() {
  const h = state.household;
  openModal('Household Settings', (body) => {
    body.innerHTML = `
      <form id="hh-settings-form">
        <div class="fg">
          <label class="fl" for="hs-name">Household Name</label>
          <input class="fi" id="hs-name" type="text" value="${esc(h.name)}" required />
        </div>
        <div class="frow">
          <div class="fg">
            <label class="fl" for="hs-pa">Partner 1 Name</label>
            <input class="fi" id="hs-pa" type="text" value="${esc(h.partner_a_name)}" required />
          </div>
          <div class="fg">
            <label class="fl" for="hs-pb">Partner 2 Name</label>
            <input class="fi" id="hs-pb" type="text" value="${esc(h.partner_b_name)}" required />
          </div>
        </div>
        <div class="frow">
          <div class="fg">
            <label class="fl" for="hs-cur">Currency Symbol</label>
            <input class="fi" id="hs-cur" type="text" maxlength="4" value="${esc(h.currency || '£')}" required />
          </div>
          <div class="fg">
            <label class="fl" for="hs-payday">Payday / Reset Day</label>
            <select class="fi" id="hs-payday">
              ${buildPaydayOptionsHtml(h.payday_day)}
            </select>
          </div>
        </div>
        <div class="sheet-actions">
          <button class="btn" id="hs-cancel" type="button">Cancel</button>
          <button class="btn btn-primary" type="submit">Save Settings</button>
        </div>
      </form>
    `;
    $('hs-cancel').addEventListener('click', closeModal);
    $('hh-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const nextPayday = clampPayday($('hs-payday').value);
      closeModal();
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: h.id,
          payload: {
            name: $('hs-name').value.trim() || h.name,
            partner_a_name: $('hs-pa').value.trim() || 'Partner A',
            partner_b_name: $('hs-pb').value.trim() || 'Partner B',
            currency: $('hs-cur').value.trim() || '£',
            payday_day: nextPayday,
            active_month: 'current',
          },
        },
        'Household settings updated'
      );
      await maybeRunCycleRollover();
    });
  });
}

function openCategoriesModal() {
  let expCats = [...getExpenseCategories()];
  let incCats = [...getIncomeCategories()];

  const renderBody = (body) => {
    body.innerHTML = `
      <div class="sec-sub" style="margin-bottom:10px;">Shared across both Joint and Personal items.</div>
      <div class="fg">
        <div class="fl">Expense Categories (${expCats.length})</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
          ${expCats
        .map(
          (c, idx) =>
            `<span class="badge" style="display:inline-flex;align-items:center;gap:5px;padding:4px 9px;">${esc(c)} <button type="button" data-rm-exp="${idx}" style="border:none;background:none;cursor:pointer;font-weight:700;color:var(--red);">×</button></span>`
        )
        .join('')}
        </div>
        <div style="display:flex;gap:6px;">
          <input class="fi" id="new-exp-cat" type="text" placeholder="Add expense category…" />
          <button class="btn btn-primary btn-sm" id="add-exp-cat-btn" type="button">Add</button>
        </div>
      </div>
      <div class="fg">
        <div class="fl">Income Categories (${incCats.length})</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
          ${incCats
        .map(
          (c, idx) =>
            `<span class="badge emerald" style="display:inline-flex;align-items:center;gap:5px;padding:4px 9px;">${esc(c)} <button type="button" data-rm-inc="${idx}" style="border:none;background:none;cursor:pointer;font-weight:700;color:var(--red);">×</button></span>`
        )
        .join('')}
        </div>
        <div style="display:flex;gap:6px;">
          <input class="fi" id="new-inc-cat" type="text" placeholder="Add income category…" />
          <button class="btn btn-primary btn-sm" id="add-inc-cat-btn" type="button">Add</button>
        </div>
      </div>
      <div class="sheet-actions">
        <button class="btn" id="cat-close" type="button">Close</button>
        <button class="btn btn-primary" id="cat-save" type="button">Save Categories</button>
      </div>
    `;

    body.querySelectorAll('[data-rm-exp]').forEach((b) =>
      b.addEventListener('click', () => {
        expCats.splice(Number(b.dataset.rmExp), 1);
        renderBody(body);
      })
    );
    body.querySelectorAll('[data-rm-inc]').forEach((b) =>
      b.addEventListener('click', () => {
        incCats.splice(Number(b.dataset.rmInc), 1);
        renderBody(body);
      })
    );
    const addExpCat = () => {
      const val = $('new-exp-cat').value.trim();
      if (val && !expCats.some((c) => c.toLowerCase() === val.toLowerCase())) {
        expCats.push(val);
        expCats.sort((a, b) => a.localeCompare(b));
        renderBody(body);
      }
    };
    const addIncCat = () => {
      const val = $('new-inc-cat').value.trim();
      if (val && !incCats.some((c) => c.toLowerCase() === val.toLowerCase())) {
        incCats.push(val);
        incCats.sort((a, b) => a.localeCompare(b));
        renderBody(body);
      }
    };
    $('add-exp-cat-btn').addEventListener('click', addExpCat);
    $('new-exp-cat').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addExpCat();
      }
    });
    $('add-inc-cat-btn').addEventListener('click', addIncCat);
    $('new-inc-cat').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addIncCat();
      }
    });
    $('cat-close').addEventListener('click', closeModal);
    $('cat-save').addEventListener('click', async () => {
      closeModal();
      await runMutation(
        {
          table: 'households',
          action: 'update',
          id: state.household.id,
          payload: { expense_categories: expCats, income_categories: incCats },
        },
        'Categories updated'
      );
    });
  };

  openModal('Manage Categories', renderBody);
}

function openJoinOtherModal() {
  openModal('Join Household with Code', (body) => {
    body.innerHTML = `
      <form id="join-other-form">
        <div class="fg">
          <label class="fl" for="jo-code">Household Share Code</label>
          <input class="fi mono" id="jo-code" type="text" maxlength="16" style="text-transform:uppercase;letter-spacing:0.18em;font-weight:700;" required />
        </div>
        <div class="sheet-actions">
          <button class="btn" id="jo-cancel" type="button">Cancel</button>
          <button class="btn btn-primary" type="submit">Join Household</button>
        </div>
      </form>
    `;
    $('jo-cancel').addEventListener('click', closeModal);
    $('join-other-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('jo-code').value.trim();
      const { data, error } = await sb.rpc('join_household_rpc', { p_invite_code: code });
      if (error) return showToast(error.message);
      closeModal();
      await loadProfileAndHousehold();
      showToast(`Joined ${data.name}`);
    });
  });
}

function openRecoveryEmailModal() {
  const curEmail = state.user?.email && !state.user.email.endsWith('@users.reste.app') ? state.user.email : '';
  openModal('Recovery Email', (body) => {
    body.innerHTML = `
      <form id="rem-form">
        <div class="sec-sub" style="margin-bottom:12px;">
          Add a real email address so you can use <strong>Forgot password?</strong> if you ever get signed out. You'll receive a one-time confirmation link from Supabase.
        </div>
        <div class="fg">
          <label class="fl" for="rem-email">Email Address</label>
          <input class="fi" id="rem-email" type="email" value="${esc(curEmail)}" placeholder="e.g. you@example.com" required />
        </div>
        <div class="sheet-actions">
          <button class="btn" id="rem-cancel" type="button">Cancel</button>
          <button class="btn btn-primary" id="rem-save" type="submit">Send Confirmation Link</button>
        </div>
      </form>
    `;
    $('rem-cancel').addEventListener('click', closeModal);
    $('rem-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const nextEmail = $('rem-email').value.trim().toLowerCase();
      if (!nextEmail || !nextEmail.includes('@')) return showToast('Enter a valid email address');
      const saveBtn = $('rem-save');
      saveBtn.disabled = true;
      try {
        const redirectTo = `${window.location.origin}${window.location.pathname}`;
        const { error } = await sb.auth.updateUser({ email: nextEmail }, { emailRedirectTo: redirectTo });
        if (error) throw error;
        await sb.from('profiles').update({ email: nextEmail }).eq('id', state.user.id);
        closeModal();
        showToast('Check your inbox to confirm your recovery email');
      } catch (err) {
        showToast(err?.message || 'Could not update recovery email');
      } finally {
        saveBtn.disabled = false;
      }
    });
  });
}

function openChangePasswordModal() {
  openModal('Change Password', (body) => {
    body.innerHTML = `
      <form id="cpw-form">
        <div class="fg">
          <label class="fl" for="cpw-cur">Current Password</label>
          <input class="fi" id="cpw-cur" type="password" required />
        </div>
        <div class="fg">
          <label class="fl" for="cpw-new">New Password</label>
          <input class="fi" id="cpw-new" type="password" minlength="6" required />
        </div>
        <div class="sheet-actions">
          <button class="btn" id="cpw-cancel" type="button">Cancel</button>
          <button class="btn btn-primary" id="cpw-save" type="submit">Update Password</button>
        </div>
      </form>
    `;
    $('cpw-cancel').addEventListener('click', closeModal);
    $('cpw-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const curr = $('cpw-cur').value;
      const next = $('cpw-new').value;
      const saveBtn = $('cpw-save');
      saveBtn.disabled = true;
      try {
        await assertPasswordSafe(next);
        const { error: reauthErr } = await sb.auth.signInWithPassword({
          email: state.user.email,
          password: curr,
        });
        if (reauthErr) return showToast('Current password is incorrect');
        const { error } = await sb.auth.updateUser({ password: next });
        if (error) return showToast(error.message);
        closeModal();
        showToast('Password updated');
      } catch (err) {
        showToast(err?.message || 'Could not update password');
      } finally {
        saveBtn.disabled = false;
      }
    });
  });
}

// ─── EXPORTS ──────────────────────────────────────────────────────────────────
function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function exportJSON(model) {
  const myScope = getMyPersonalScope();
  const myPartner = myScope === 'partner_b' ? model.partnerB : model.partnerA;
  const payload = {
    exported_at: new Date().toISOString(),
    household: state.household,
    items: state.items.filter((i) => i.scope === 'joint' || i.scope === myScope),
    spend_logs: state.spendLogs,
    snapshots: state.snapshots,
    summary: {
      total_income: model.totalHouseholdIncome,
      joint_expenditure: model.jointExpenseSubtotal,
      joint_reste: model.jointDisposable,
      my_personal_reste: myPartner.disposable,
    },
  };
  downloadFile(`reste-${state.household.invite_code}.json`, JSON.stringify(payload, null, 2), 'application/json');
  showToast('JSON backup downloaded');
}

function exportCSV(model) {
  const myScope = getMyPersonalScope();
  const myPartner = myScope === 'partner_b' ? model.partnerB : model.partnerA;
  const rows = [['Scope', 'Section', 'Name', 'Category', 'Amount', 'Next Amount', 'Partner A', 'Next Partner A', 'Partner B', 'Next Partner B', 'Raw Cost', 'Frequency', 'Actual', 'Paid', 'Auto-Paid', 'Due Date', 'End Cycle']];
  state.items
    .filter((i) => i.scope === 'joint' || i.scope === myScope)
    .forEach((i) => {
      rows.push([
        i.scope,
        i.section,
        `"${String(i.name || '').replace(/"/g, '""')}"`,
        `"${String(i.category || '').replace(/"/g, '""')}"`,
        i.amount,
        i.next_amount ?? '',
        i.partner_a_amount,
        i.next_partner_a_amount ?? '',
        i.partner_b_amount,
        i.next_partner_b_amount ?? '',
        i.raw_cost ?? '',
        i.frequency || 'monthly',
        i.actual_amount ?? '',
        i.is_paid ? 'Yes' : 'No',
        i.is_auto_paid ? 'Yes' : 'No',
        i.due_date || '',
        i.end_cycle || '',
      ]);
    });
  rows.push([]);
  rows.push(['Summary', 'Total Household Income', model.totalHouseholdIncome.toFixed(2)]);
  rows.push(['Summary', 'Joint Expenses', (-model.jointExpenseSubtotal).toFixed(2)]);
  rows.push(['Summary', 'Joint Reste', model.jointDisposable.toFixed(2)]);
  rows.push(['Summary', 'My Personal Reste', myPartner.disposable.toFixed(2)]);
  downloadFile(`reste-${state.household.invite_code}.csv`, rows.map((r) => r.join(',')).join('\n'), 'text/csv');
  showToast('CSV exported');
}

// ─── EVENT WIRING & BOOTSTRAP ─────────────────────────────────────────────────
function bindGlobalEvents() {
  $('dark-toggle').addEventListener('click', () => {
    state.darkMode = !state.darkMode;
    localStorage.setItem('reste_dark', state.darkMode ? '1' : '0');
    applyDarkMode();
  });

  document.querySelectorAll('.nav-item').forEach((btn) =>
    btn.addEventListener('click', () => setActiveTab(btn.dataset.tab))
  );

  document.querySelectorAll('[data-view-cycle]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.viewCycle === 'next' ? 'next' : 'current';
      if (state.viewCycle === nextMode) return;
      state.viewCycle = nextMode;
      state.splitUnlocked = false;
      $('main-content').scrollTop = 0;
      renderAll();
    })
  );

  $('modal-overlay').addEventListener('click', (e) => {
    if (e.target === $('modal-overlay')) closeModal();
  });

  // Auth mode tabs
  const setAuthMode = (mode) => {
    state.authMode = mode;
    const isSignup = mode === 'signup';
    const isReset = mode === 'reset';
    $('auth-tab-login').classList.toggle('on', mode === 'login');
    $('auth-tab-signup').classList.toggle('on', isSignup);
    $('signup-name-group').classList.toggle('hidden', !isSignup);
    $('signup-confirm-group').classList.toggle('hidden', !isSignup);
    $('auth-password-group').classList.toggle('hidden', isReset);
    $('auth-forgot-row').classList.toggle('hidden', mode !== 'login');
    $('auth-back-login-btn').classList.toggle('hidden', !isReset);
    $('auth-password').required = !isReset;
    $('auth-ident-label').textContent = isReset ? 'Account Email' : 'Username or Email';
    $('auth-ident').placeholder = isReset ? 'e.g. alex@example.com' : 'e.g. alex or alex@example.com';
    $('auth-submit-btn').textContent = isReset ? 'Send Reset Link' : isSignup ? 'Create account' : 'Sign in';
    $('auth-password').setAttribute('autocomplete', isSignup ? 'new-password' : 'current-password');
    setBanner('auth-msg', '');
  };
  $('auth-tab-login').addEventListener('click', () => setAuthMode('login'));
  $('auth-tab-signup').addEventListener('click', () => setAuthMode('signup'));
  $('auth-forgot-btn').addEventListener('click', () => setAuthMode('reset'));
  $('auth-back-login-btn').addEventListener('click', () => setAuthMode('login'));

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner('auth-msg', '');
    const btn = $('auth-submit-btn');
    const ident = $('auth-ident').value.trim();

    btn.disabled = true;
    try {
      if (state.authMode === 'reset') {
        if (!ident.includes('@')) {
          throw new Error('Password reset requires the email address linked to your account. Username-only accounts can add a recovery email in Household → Account & Security.');
        }
        const redirectTo = `${window.location.origin}${window.location.pathname}`;
        const { error } = await sb.auth.resetPasswordForEmail(ident.toLowerCase(), { redirectTo });
        if (error) throw error;
        setBanner('auth-msg', 'Reset link sent! Check your email inbox (and spam folder) and tap the link to set a new password.', 'ok');
        return;
      }

      const password = $('auth-password').value;
      const email = toAuthEmail(ident);
      if (!email) throw new Error('Please enter a valid username or email.');

      if (state.authMode === 'signup') {
        const confirmPw = $('auth-password-confirm').value;
        if (password !== confirmPw) {
          throw new Error('Passwords do not match.');
        }
        await assertPasswordSafe(password);
        const displayName = $('auth-display-name').value.trim() || ident.split('@')[0];
        const username = ident.includes('@') ? ident.split('@')[0] : ident;
        const { data, error } = await sb.auth.signUp({
          email,
          password,
          options: {
            data: {
              username,
              display_name: displayName,
              contact_email: ident.includes('@') ? ident : '',
            },
          },
        });
        if (error) throw error;
        if (!data?.session) {
          const { error: signInErr } = await sb.auth.signInWithPassword({ email, password });
          if (signInErr) throw signInErr;
        }
      } else {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
      await loadProfileAndHousehold();
    } catch (err) {
      setBanner('auth-msg', formatAuthError(err, state.authMode));
    } finally {
      btn.disabled = false;
    }
  });

  $('recovery-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner('recovery-msg', '');
    const btn = $('recovery-submit-btn');
    const nextPw = $('recovery-password').value;
    const confirmPw = $('recovery-password-confirm').value;
    btn.disabled = true;
    try {
      if (nextPw.length < 6) throw new Error('Password must be at least 6 characters.');
      if (nextPw !== confirmPw) throw new Error('Passwords do not match.');
      await assertPasswordSafe(nextPw);
      const { error } = await sb.auth.updateUser({ password: nextPw });
      if (error) throw error;
      state.passwordRecovery = false;
      window.history.replaceState(null, '', window.location.pathname);
      showToast('Password updated — signed in');
      await loadProfileAndHousehold();
    } catch (err) {
      setBanner('recovery-msg', err?.message || 'Could not update password.');
    } finally {
      btn.disabled = false;
    }
  });

  $('recovery-cancel-btn')?.addEventListener('click', async () => {
    state.passwordRecovery = false;
    window.history.replaceState(null, '', window.location.pathname);
    await loadProfileAndHousehold();
  });

  $('create-household-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner('setup-msg', '');
    const btn = $('create-hh-btn');
    btn.disabled = true;
    try {
      const paydayDay = clampPayday($('create-payday-day')?.value || 1);
      const { data: hh, error } = await sb.rpc('create_household_rpc', {
        p_name: $('create-hh-name').value.trim() || 'Our Household',
        p_partner_a_name: $('create-pa-name').value.trim() || 'Partner 1',
        p_partner_b_name: $('create-pb-name').value.trim() || 'Partner 2',
        p_currency: '£',
        p_active_month: 'current',
        p_expense_categories: DEFAULT_EXPENSE_CATEGORIES,
        p_income_categories: DEFAULT_INCOME_CATEGORIES,
      });
      if (error) throw error;

      if (paydayDay !== 1 && hh?.id) {
        await sb.from('households').update({ payday_day: paydayDay }).eq('id', hh.id);
      }

      await loadProfileAndHousehold();
      showToast(`Household ready! Share code: ${hh.invite_code}`);
    } catch (err) {
      setBanner('setup-msg', err?.message || 'Could not create household.');
    } finally {
      btn.disabled = false;
    }
  });

  $('join-household-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setBanner('setup-msg', '');
    const btn = $('join-hh-btn');
    btn.disabled = true;
    try {
      const code = $('join-code-input').value.trim();
      const { data: hh, error } = await sb.rpc('join_household_rpc', { p_invite_code: code });
      if (error) throw error;
      await loadProfileAndHousehold();
      showToast(`Joined ${hh.name}`);
    } catch (err) {
      setBanner('setup-msg', err?.message || 'Could not join household.');
    } finally {
      btn.disabled = false;
    }
  });

  $('setup-signout-btn').addEventListener('click', async () => {
    await sb.auth.signOut();
    await loadProfileAndHousehold();
  });

  $('reconnect-retry-btn')?.addEventListener('click', async () => {
    const btn = $('reconnect-retry-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Reconnecting…';
    }
    try {
      await loadProfileAndHousehold();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Try Again';
      }
    }
  });

  $('reconnect-signout-btn')?.addEventListener('click', async () => {
    await sb.auth.signOut({ scope: 'local' }).catch(() => {});
    state.user = null;
    state.profile = null;
    state.household = null;
    teardownRealtime();
    showView('auth');
  });

  sb.auth.onAuthStateChange((event, session) => {
    if (session?.access_token) {
      sb.realtime.setAuth(session.access_token);
    }
    if (event === 'PASSWORD_RECOVERY') {
      state.passwordRecovery = true;
      state.user = session?.user || null;
      teardownRealtime();
      showView('recovery');
      return;
    }
    if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session?.user && !state.household && !state.passwordRecovery) {
      loadProfileAndHousehold();
    }
  });

  window.addEventListener('online', () => {
    state.online = true;
    updateSyncBar();
    flushOfflineQueue();
    ensureRealtimeConnected();
    if (state.household) scheduleRefresh();
    else if (!$('view-reconnect')?.classList.contains('hidden')) loadProfileAndHousehold();
  });

  window.addEventListener('offline', () => {
    state.online = false;
    updateSyncBar();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine) return;
    if (state.household) {
      ensureRealtimeConnected();
      maybeRunCycleRollover();
      scheduleRefresh();
    } else if (!$('view-reconnect')?.classList.contains('hidden')) {
      loadProfileAndHousehold();
    }
  });
}

if ((window.location.hash || '').includes('type=recovery') || (window.location.search || '').includes('type=recovery')) {
  state.passwordRecovery = true;
}

applyDarkMode();
registerSW();
bindGlobalEvents();
loadProfileAndHousehold();
