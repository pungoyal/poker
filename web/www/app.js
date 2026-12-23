// ♠ poker — Exploitative Heads-Up Studio client.
// Draws the view the Rust/WASM engine returns and handles timing, storage,
// keyboard ergonomics, navigation, and optional BYOK AI coach streaming.

import {
  PROVIDER_ORDER, PROVIDERS, activeCoach, askLLM, fetchModels,
  loadStoredSettings, normalizeSettings, saveStoredKeys, stripProviderKeys,
} from './llm.js';
import * as hands from './hands.js';

const $ = (id) => document.getElementById(id);
const app = $('app');

const RANKS = 'AKQJT98765432';
const SUITS = { s: '♠', h: '♥', d: '♦', c: '♣' };
const GRADE_NAMES = [
  ['good', 'good', 'good'], ['close', 'close', 'close'], ['inaccuracy', 'inaccurate', 'inaccurate'],
  ['mistake', 'mistake', 'mistakes'], ['blunder', 'blunder', 'blunders'],
];
// Typical heads-up baseline frequencies per archetype (shared by 2D compass & reveal table).
const ARCHETYPE_COORDS = {
  station: { label: 'STATION', vpip: 0.78, pfr: 0.18, fold: 0.20, agg: 0.22 },
  maniac:  { label: 'MANIAC',  vpip: 0.88, pfr: 0.78, fold: 0.28, agg: 0.74 },
  nit:     { label: 'NIT',     vpip: 0.34, pfr: 0.24, fold: 0.60, agg: 0.32 },
  solid:   { label: 'SOLID',   vpip: 0.60, pfr: 0.50, fold: 0.42, agg: 0.52 },
};
function compassPoint(plays, agg, raises) {
  const y = plays != null ? Math.min(0.94, Math.max(0.08, (plays - 0.25) / 0.72)) : 0.5;
  const a = agg ?? raises ?? 0.45;
  const r = raises ?? agg ?? 0.45;
  const x = Math.min(0.94, Math.max(0.08, a * 0.65 + r * 0.35));
  return { x, y };
}
const STORE = {
  save: 'poker.save',
  history: 'poker.history',
  settings: 'poker.settings',
  apiKey: 'poker.apiKey',
  apiKeys: 'poker.apiKeys',
  friends: 'poker.friends',
};
const CARD_RE = /^[2-9TJQKA][cdhs]$/;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const MAX_REC_BYTES = 65_536;
const MAX_DEC_PER_HAND = 256;
const MAX_DEC_LOSS = 5e9;
const DEFAULT_FRIENDS = [
  { id: 'friday-dave', name: 'Friday Dave', note: 'Limps wide, calls down marginal pairs', hands: 42, vpip: 0.76, pfr: 0.16, fold: 0.24, aggression: 0.24, bet_size: 0.50 },
  { id: 'sarah-btn', name: 'Sarah (BTN)', note: 'High 3-bet & polarized river pressure', hands: 28, vpip: 0.72, pfr: 0.64, fold: 0.34, aggression: 0.70, bet_size: 0.80 },
];
const HISTORY_KEPT = 3000;
const DRILL_FROM = 300;
const DRILL_SPOTS = 10;
const STREETS = ['Preflop', 'Flop', 'Turn', 'River'];

// ---- state ----------------------------------------------------------------

const safeStorage = (name) => { try { return globalThis[name]; } catch { return null; } };
const KEY_STORAGE = {
  local: safeStorage('localStorage'),
  session: safeStorage('sessionStorage'),
  settingsSlot: STORE.settings,
  keysSlot: STORE.apiKeys,
  legacyKeySlot: STORE.apiKey,
};

function persistApiKeys(providers, remember) {
  const res = saveStoredKeys(providers, remember, KEY_STORAGE);
  if (!res.ok) {
    toast(res.action === 'clear'
      ? 'This browser is not letting the page clear your API keys.'
      : res.action === 'clear_other'
        ? 'API keys saved, but could not clear the previous browser storage copy.'
        : 'This browser is not letting the page save your API keys.');
  }
  return res.ok;
}

const S = {
  view: null,
  info: null,
  page: 'table',       // 'hub' | 'table' | 'drills' | 'opponents'
  lens: 'decide',      // mobile lens: 'decide' | 'range' | 'read'
  inspectorTab: 'range', // 'range' | 'ev' | 'flow' | 'log'
  spectrumTab: 'auto', // 'auto' | 'autopsy'
  rangeTab: 'auto',    // 'auto' | 'likelihood' | 'response'
  settings: loadStoredSettings(KEY_STORAGE),
  friends: load(STORE.friends, DEFAULT_FRIENDS),
  history: [],
  elsewhere: false,
  showNumbers: false,
  bet: null,
  betFor: '',
  streams: new Map(),
  coachLabels: new Map(),
  busy: 0,
  drawn: { hand: null, board: [], shown: false, sections: {} },
  botTimer: null,
  summaryId: null,
  reportOpened: false,
};

function load(key, fallback) {
  try {
    const text = localStorage.getItem(key);
    return text ? JSON.parse(text) : fallback;
  } catch { return fallback; }
}

function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    toast('This browser is not letting the page save: progress will be lost on reload.');
  }
}

// ---- formatting helpers ---------------------------------------------------

const esc = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function bb(x, signed = false) {
  let text = x.toFixed(2).replace(/\.?0+$/, '');
  if (text === '-0') text = '0';
  const signStr = signed && x > 0 && text !== '0' ? '+' : '';
  return `${signStr}${text.replace('-', '−')}bb`;
}
const chips = (n, signed = false) => bb(n / S.view.bb, signed);
const pct = (x) => `${Math.round(x * 100)}%`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const minus = (text) => esc(text).replace(/-/g, '−');
const signCls = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : 'zero');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');

function cardHTML(code, cls = '', i = 0) {
  if (typeof code !== 'string' || !CARD_RE.test(code)) return '';
  const rank = code[0] === 'T' ? '10' : code[0];
  const suit = code[1];
  const sym = SUITS[suit];
  return `<span class="card s-${suit} ${cls}" style="--i:${i}" role="img" aria-label="${rank}${sym}">` +
    `<span class="card-corner"><b>${rank}</b><s>${sym}</s></span>` +
    `<i class="card-pip">${sym}</i>` +
    `<span class="card-corner is-bot" aria-hidden="true"><b>${rank}</b><s>${sym}</s></span></span>`;
}
const miniCards = (codes) => (Array.isArray(codes) ? codes : [])
  .filter((c) => typeof c === 'string' && CARD_RE.test(c))
  .map((c) => `<span class="mini s-${c[1]}">${c[0] === 'T' ? '10' : c[0]}${SUITS[c[1]]}</span>`)
  .join('');

function put(id, html) {
  if (S.drawn.sections[id] === html) return false;
  S.drawn.sections[id] = html;
  const el = $(id);
  if (el) el.innerHTML = html;
  return true;
}

// ---- WASM worker bridge ---------------------------------------------------

const waiting = new Map();
let worker = null;
let sent = 0;
let engineReady;
let crashes = 0;

function startEngine() {
  resetCoachState();
  worker?.terminate();
  for (const resolve of waiting.values()) resolve({ error: 'the engine was restarted', dropped: true });
  waiting.clear();
  const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker = w;
  engineReady = new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => {
      if (data.ready) return resolve();
      if (data.fatal) return reject(new Error(data.fatal));
      const reply = data.crashed ? { ...data.reply, crashed: true } : data.reply;
      waiting.get(data.id)?.(reply);
      waiting.delete(data.id);
    };
    w.onerror = (event) => reject(new Error(event.message || 'the engine failed to load'));
  });
}

function send(cmd) {
  return new Promise((resolve) => {
    waiting.set(++sent, resolve);
    worker.postMessage({ id: sent, cmd });
  });
}

async function restartEngine() {
  crashes++;
  clearTimeout(S.botTimer);
  startEngine();
  try {
    await engineReady;
  } catch (error) {
    toast(`The table could not be set up again (${error.message}). Reload the page.`);
    return;
  }
  if (crashes > 2) return toast('The table keeps failing. Reload the page to try again.');
  if (crashes > 1) {
    store(STORE.save, null);
    toast('The table failed again on your saved session, so a new one has started.');
  } else {
    toast('The table hit an error and was restored from your last save.');
  }
  await resume();
}

async function run(cmd, { quiet = false } = {}) {
  if (S.elsewhere) return { error: 'This session is open in another tab.' };
  S.busy++;
  app.classList.add('busy');
  try {
    const reply = await send(cmd);
    if (reply.crashed) {
      await restartEngine();
      return reply;
    }
    if (!reply.dropped) crashes = 0;
    if (reply.error && !quiet && !reply.dropped) toast(reply.error);
    if (reply.entry) {
      S.history.push(reply.entry);
      S.history.splice(0, Math.max(0, S.history.length - HISTORY_KEPT));
      try {
        await hands.add([reply.entry], HISTORY_KEPT);
        tabs?.postMessage({ hands: true });
      } catch {
        toast('This browser is not letting the page keep finished hands.');
      }
    }
    if ('save' in reply) {
      store(STORE.save, reply.save);
      if (reply.save) tabs?.postMessage({ save: true });
    }
    if (reply.view) await show(reply.view);
    return reply;
  } finally {
    S.busy--;
    app.classList.toggle('busy', S.busy > 0);
  }
}

// ---- multi-tab lock -------------------------------------------------------

const tabs = 'BroadcastChannel' in self ? new BroadcastChannel('poker') : null;
if (tabs) {
  tabs.onmessage = async ({ data }) => {
    if (data.hands) S.history = await hands.all();
    if (data.save && !S.elsewhere) {
      S.elsewhere = true;
      clearTimeout(S.botTimer);
      for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
      $('dlg-elsewhere').showModal();
    }
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const handKey = (view) => `${view.kind}:${view.seed ?? ''}:${view.hand_no}:${view.drill?.index ?? ''}`;
const decisionKey = (view) => `${handKey(view)}:${view.table.log.join('|').length}`;

async function show(view) {
  const before = S.drawn.hand === handKey(view) ? S.drawn.board.length : 0;
  const board = view.table.board;
  if (view.outcome && board.length > before && before < 5 && !calm.matches && S.view) {
    const stops = [3, 4, 5].filter((n) => n > before && n <= board.length);
    for (const n of stops) {
      draw({
        ...view, phase: 'runout', outcome: null, legal: null,
        table: {
          ...view.table, board: board.slice(0, n),
          bot: { ...view.table.bot, cards: null, rank: null },
          hero: { ...view.table.hero, rank: null },
        },
      });
      await sleep(n === 3 ? 850 : 750);
    }
  }
  draw(view);
  afterDraw(view);
}

function afterDraw(view) {
  clearTimeout(S.botTimer);
  if (view.phase === 'bot') {
    S.botTimer = setTimeout(() => run({ cmd: 'bot' }), S.settings.fast || calm.matches ? 120 : 680);
  }
  if (view.phase === 'over' && view.report && !S.reportOpened && !$('dlg-report').open && S.page === 'table') {
    openReport();
  }
}

// ---- navigation -----------------------------------------------------------

function setPage(page) {
  S.page = page;
  app.dataset.view = page;
  for (const id of ['table', 'hub', 'drills', 'opponents']) {
    $(`view-${id}`).hidden = id !== page;
  }
  for (const btn of document.querySelectorAll('[data-nav]')) {
    const on = btn.dataset.nav === page;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-current', on ? 'page' : 'false');
  }
  if (S.view) renderAuxPages(S.view);
}

function setLens(lens) {
  S.lens = lens;
  app.dataset.lens = lens;
  for (const btn of document.querySelectorAll('.mobile-lenses [role=tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.lens === lens));
  }
  if (lens === 'decide') $('lens-dot').hidden = true;
}

// ---- main draw coordinator ------------------------------------------------

function draw(view) {
  const first = !S.view;
  const newHand = !S.view || handKey(view) !== handKey(S.view);
  const newDecision = !S.view || decisionKey(view) !== decisionKey(S.view) || view.phase !== S.view.phase;
  if (first || view.mode !== S.view.mode) S.showNumbers = view.mode === 'full';
  if (newHand) {
    S.rangeTab = 'auto';
    S.spectrumTab = 'auto';
  }
  S.view = view;
  app.dataset.phase = view.phase;
  app.dataset.kind = view.kind;
  app.dataset.mode = view.mode;
  app.classList.toggle('two-colour', !S.settings.fourColour);

  for (const b of document.querySelectorAll('#mode-seg button')) {
    b.setAttribute('aria-pressed', String(b.dataset.mode === view.mode));
    b.disabled = view.kind !== 'play' || view.phase === 'over';
  }
  $('mode-mobile').value = view.mode;
  $('mode-mobile').disabled = view.kind !== 'play' || view.phase === 'over';

  if (view.legal?.raise && (newDecision || S.betFor !== decisionKey(view))) {
    const presets = view.legal.raise.presets;
    S.bet = presets[Math.min(1, presets.length - 1)].amount;
    S.betFor = decisionKey(view);
  }

  drawTopTelemetry(view);
  drawStage(view);
  drawCompass(view);
  drawSpectrum(view);
  drawInspector(view);
  if (S.lens !== 'decide' && (view.quiz != null || (newDecision && view.last_review_id != null))) {
    $('lens-dot').hidden = false;
  }
  if (S.page !== 'table') renderAuxPages(view);
}

// ---- Top Telemetry Bar ----------------------------------------------------

function drawTopTelemetry(view) {
  let html;
  if (view.kind === 'drill') {
    const d = view.drill;
    html = `<span class="t-dot" aria-hidden="true"></span><span class="t-brass">DRILL</span><span class="sep">·</span>` +
      `<b>Spot ${d.index}/${d.spots}</b><span class="sep">·</span>` +
      `<span class="t-pos">${d.correct} sound</span>`;
  } else {
    const s = view.session;
    const opp = view.opponent.hidden ? 'Mystery ?' : cap(view.opponent.label);
    const resCls = s.result > 0 ? 't-pos' : s.result < 0 ? 't-neg' : '';
    html = `<span class="t-dot" aria-hidden="true"></span><b>Hand ${view.hand_no}</b><span class="sep hide-xs">·</span>` +
      `<span class="hide-xs">vs. <b class="${view.opponent.hidden ? 't-brass' : ''}">${esc(opp)}</b></span>` +
      `<span class="sep">·</span><span class="${resCls}">Session <b>${bb(s.result, true)}</b></span>`;
    if (s.reviewed > 0) {
      const costCls = s.given_up > 0 ? 't-cost' : 't-pos';
      const costVal = s.given_up > 0 ? `−${bb(s.given_up)}` : bb(0);
      html += `<span class="sep hide-m">·</span><span class="hide-m ${costCls}">Mistake Cost <b>${costVal}</b></span>`;
    }
  }
  put('bar-stats', html);
}

// ---- Left Stage: Sculptural Heads-Up Poker Table --------------------------

function streetRailHTML(view) {
  const t = view.table;
  const funnelByStreet = new Map((t.funnel ?? []).map((f) => [f.street.toLowerCase(), f]));
  const currentIdx = Math.max(0, STREETS.findIndex((s) => s.toLowerCase() === t.street.toLowerCase()));
  const shortNames = ['PF', 'FLOP', 'TURN', 'RIVER'];
  const steps = STREETS.map((st, idx) => {
    const step = funnelByStreet.get(st.toLowerCase());
    const potStr = step?.pot != null ? ` ${chips(step.pot)}` : (idx === currentIdx ? ` ${chips(t.pot)}` : '');
    const cls = idx === currentIdx ? 'is-now' : idx < currentIdx ? 'is-past' : '';
    return `<span class="street-step ${cls}">${shortNames[idx]}${potStr}</span>`;
  }).join('<span class="street-arrow">→</span>');

  const latestFunnel = (t.funnel ?? []).at(-1);
  const hasCombos = latestFunnel && latestFunnel.total > 0;
  const comboPill = hasCombos
    ? `<div class="combo-pill"><b>${latestFunnel.to}</b> combos (${pct(latestFunnel.to / latestFunnel.total)})</div>`
    : `<div class="combo-pill"><b>${esc(t.street)}</b></div>`;

  return `<div class="stage-bar"><div class="street-rail">${steps}</div>${comboPill}</div>`;
}

function drawStage(view) {
  const t = view.table;
  const key = handKey(view);
  const fresh = S.drawn.hand !== key;
  const oldBoard = fresh ? [] : S.drawn.board;
  const o = view.outcome;
  const turn = view.phase === 'bot' ? 'bot' : view.phase === 'hero' ? 'hero' : null;

  const shown = Boolean(t.bot.cards);
  const botCards = shown
    ? t.bot.cards.map((c, i) => cardHTML(c, 'bot-card', i)).join('')
    : (o && !o.showdown && o.winner === 'hero'
      ? '<span class="card bot-card back mucked"></span><span class="card bot-card back mucked"></span>'
      : '<span class="card bot-card back"></span><span class="card bot-card back"></span>');
  const heroFolded = o && !o.showdown && o.winner === 'bot';
  const heroCards = t.hero.cards.map((c, i) =>
    cardHTML(c, `hero-card ${fresh ? 'deal' : ''} ${heroFolded ? 'mucked' : ''}`, i)).join('');

  const slotLabels = ['FLOP', 'FLOP', 'FLOP', 'TURN', 'RIVER'];
  const board = [0, 1, 2, 3, 4].map((i) => (t.board[i]
    ? cardHTML(t.board[i], oldBoard[i] === t.board[i] ? '' : 'deal', Math.max(0, i - oldBoard.length))
    : `<span class="card slot">${slotLabels[i]}</span>`)).join('');

  const oppName = view.opponent.hidden ? 'Mystery ?' : cap(view.opponent.label);
  const posBadge = (isBtn) => isBtn
    ? '<span class="seat-pos is-btn">BTN</span>'
    : '<span class="seat-pos">BB</span>';
  const botAction = turn === 'bot'
    ? '<span class="action-pill is-think">Thinking…</span>'
    : t.bot.rank
      ? `<span class="action-pill">${esc(t.bot.rank)}</span>`
      : t.last?.who === 'bot'
        ? `<span class="action-pill">${esc(t.last.text.replace(/^Bot /, '').replace(/\.$/, ''))}</span>`
        : '';

  const eff = Math.min(t.hero.stack, t.bot.stack);
  const spr = (eff / Math.max(1, t.pot)).toFixed(1);
  let potBlock;
  if (o) {
    const net = o.net / view.bb;
    const text = o.winner === 'split' ? 'Split pot' : o.winner === 'hero' ? `You win ${bb(net)}` : `You lose ${bb(-net)}`;
    potBlock = `<div class="pot-pill ${o.winner === 'hero' ? 'is-win' : o.winner === 'bot' ? 'is-lose' : ''}">` +
      `<span>POT ${chips(t.pot)}</span><span class="muted">·</span><b>${text}</b></div>`;
  } else {
    potBlock = `<div class="pot-pill"><b>POT ${chips(t.pot)}</b><span class="muted">·</span><span>SPR ${spr}×</span></div>`;
  }

  let rightAction = '';
  if (view.phase === 'next') {
    const label = view.kind === 'drill' && view.drill.index >= view.drill.spots ? 'Finish drill' : view.kind === 'drill' ? 'Next spot' : 'Deal next hand';
    rightAction = `<button type="button" class="next-btn-inline" data-do="next">${label} <kbd>Space</kbd></button>`;
  } else if (view.phase === 'over') {
    rightAction = `<button type="button" class="next-btn-inline" data-do="${view.kind === 'drill' ? 'back' : 'new'}">${view.kind === 'drill' ? 'Back to table' : 'New session →'}</button>`;
  } else if (view.phase === 'hero' && view.mode !== 'off') {
    const eqText = S.showNumbers && view.spot ? `Live ${pct(view.spot.equity)} Eq · Hide` : 'Peek EV & Range';
    rightAction = `<button type="button" class="peek-btn" data-do="peek" aria-pressed="${S.showNumbers}">` +
      `<span>${eqText}</span><kbd>N</kbd></button>`;
  }

  put('mod-stage', `
    ${streetRailHTML(view)}
    <div class="table-rail">
      <div class="table-trim">
        <div class="table-felt">
          <div class="villain-zone">
            <div class="seat-pill ${turn === 'bot' ? 'is-turn' : ''}">
              <span class="seat-avatar" aria-hidden="true">${view.opponent.hidden ? '?' : esc([...oppName][0] ?? '?')}</span>
              <b>${esc(oppName)}</b>
              ${posBadge(t.bot.button)}
              <span class="seat-stack">${t.bot.stack === 0 && !o ? 'ALL-IN' : chips(t.bot.stack)}</span>
            </div>
            <div class="villain-cards-row">
              <div class="cards-fan bot-fan">${botCards}</div>
              ${botAction}
            </div>
          </div>

          <div class="board-zone">
            <div class="cards-row" aria-label="Board cards">${board}</div>
            ${potBlock}
          </div>

          <div class="hero-zone">
            <div class="cards-fan">${heroCards}</div>
            <div class="hero-info-card ${turn === 'hero' ? 'is-turn' : ''}">
              <div class="hero-meta-top">
                <span>You</span>${posBadge(t.hero.button)}
                <span class="seat-stack">${t.hero.stack === 0 && !o ? 'ALL-IN' : chips(t.hero.stack)}</span>
              </div>
              <div class="hero-made">${esc(t.hero.rank ?? t.hero.hand)}</div>
            </div>
            ${rightAction}
          </div>
        </div>
      </div>
    </div>`);

  S.drawn.hand = key;
  S.drawn.board = t.board.slice();
  S.drawn.shown = shown;
}

// ---- Right Rail Top: 2D Mystery Archetype Read Compass --------------------

function compassSVG(seen, revealedStyle, customProfile = null) {
  const W = 320, H = 158, padX = 28, padY = 22;
  const toX = (v) => padX + Math.min(1, Math.max(0, v)) * (W - 2 * padX);
  const toY = (v) => padY + (1 - Math.min(1, Math.max(0, v))) * (H - 2 * padY);

  const refs = Object.entries(ARCHETYPE_COORDS).map(([key, c]) => {
    const pt = compassPoint(c.vpip, c.agg, c.pfr);
    const cx = toX(pt.x), cy = toY(pt.y);
    const active = revealedStyle === key;
    return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${active ? 5 : 3}" fill="${active ? '#F6C976' : 'rgba(255,255,255,0.22)'}"/>`;
  }).join('');

  let dot = '';
  if (seen && seen.hands > 0) {
    const pt = compassPoint(seen.plays, seen.aggression, seen.raises);
    const cx = toX(pt.x), cy = toY(pt.y);
    const radius = Math.max(12, 34 - Math.min(25, seen.hands) * 0.85);
    dot = `
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${radius.toFixed(1)}" fill="rgba(216,174,94,0.13)" stroke="rgba(246,201,118,0.55)" stroke-width="1" stroke-dasharray="3 3"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="rgba(246,201,118,0.22)"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="#F6C976" stroke="#0B0D0C" stroke-width="1.5"/>`;
  } else if (customProfile) {
    const pt = compassPoint(customProfile.vpip, customProfile.aggression, customProfile.pfr);
    const cx = toX(pt.x), cy = toY(pt.y);
    dot = `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="15" fill="rgba(216,174,94,0.15)" stroke="rgba(246,201,118,0.55)" stroke-width="1"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="#F6C976"/>`;
  } else if (revealedStyle && ARCHETYPE_COORDS[revealedStyle]) {
    const c = ARCHETYPE_COORDS[revealedStyle];
    const pt = compassPoint(c.vpip, c.agg, c.pfr);
    const cx = toX(pt.x), cy = toY(pt.y);
    dot = `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="16" fill="rgba(216,174,94,0.15)" stroke="rgba(246,201,118,0.5)" stroke-width="1"/>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="#F6C976"/>`;
  }

  return `<svg class="compass-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="2D opponent tendency compass">
    <line x1="${W / 2}" y1="12" x2="${W / 2}" y2="${H - 12}" stroke="rgba(255,255,255,0.1)" stroke-width="1"/>
    <line x1="12" y1="${H / 2}" x2="${W - 12}" y2="${H / 2}" stroke="rgba(255,255,255,0.1)" stroke-width="1"/>
    <text x="12" y="18" fill="#A8B0AC" font-size="10.5" font-family="JetBrains Mono, monospace" font-weight="500">Station</text>
    <text x="${W - 12}" y="18" text-anchor="end" fill="#A8B0AC" font-size="10.5" font-family="JetBrains Mono, monospace" font-weight="500">Maniac</text>
    <text x="12" y="${H - 9}" fill="#A8B0AC" font-size="10.5" font-family="JetBrains Mono, monospace" font-weight="500">Nit</text>
    <text x="${W - 12}" y="${H - 9}" text-anchor="end" fill="#A8B0AC" font-size="10.5" font-family="JetBrains Mono, monospace" font-weight="500">Solid</text>
    <text x="${W / 2}" y="15" text-anchor="middle" fill="#737D78" font-size="8.5" font-family="JetBrains Mono, monospace" letter-spacing="0.06em">LOOSE</text>
    <text x="${W / 2}" y="${H - 6}" text-anchor="middle" fill="#737D78" font-size="8.5" font-family="JetBrains Mono, monospace" letter-spacing="0.06em">TIGHT</text>
    <text x="10" y="${H / 2 - 5}" fill="#737D78" font-size="8.5" font-family="JetBrains Mono, monospace">PASSIVE</text>
    <text x="${W - 10}" y="${H / 2 - 5}" text-anchor="end" fill="#737D78" font-size="8.5" font-family="JetBrains Mono, monospace">AGGR</text>
    ${refs}
    ${dot}
  </svg>`;
}

function drawCompass(view) {
  const o = view.opponent;
  const seen = o.seen;
  const styles = S.info?.styles ?? [];
  const headerCtrl = o.hidden
    ? `<select class="compass-select" id="guess-select" aria-label="Your archetype hypothesis">
        <option value="" ${!o.guess ? 'selected' : ''}>Read: Unknown</option>
        ${styles.map((s) => `<option value="${esc(s.name)}" ${o.guess === s.name ? 'selected' : ''}>Read: ${esc(cap(s.name))}</option>`).join('')}
      </select>`
    : `<span class="badge badge-brass">${esc(cap(o.label))}</span>`;

  const stat = (label, val, hi = false) =>
    `<div class="stat-chip ${hi ? 'is-hi' : ''}"><span>${label}</span><b>${val == null ? '–' : pct(val)}</b></div>`;
  const footer = seen
    ? `<div class="compass-stats">
        ${stat('VPIP', seen.plays)}
        ${stat('PFR', seen.raises)}
        ${stat('FOLD', seen.folds, seen.folds != null && (seen.folds >= 0.5 || seen.folds <= 0.25))}
        ${stat('AGG', seen.aggression, seen.aggression != null && seen.aggression >= 0.6)}
      </div>`
    : `<p class="dim" style="margin:0;font-size:12.5px">${esc(o.counter ?? o.blurb ?? '')}</p>`;

  put('mod-compass', `
    <div class="mod-head">
      <span class="eyebrow">${o.hidden ? 'Mystery Read' : 'Opponent Profile'} ${seen ? `· ${seen.hands} ${seen.hands === 1 ? 'hand' : 'hands'}` : ''}</span>
      ${headerCtrl}
    </div>
    <div class="compass-body">
      <div class="compass-wrap">${compassSVG(seen, o.hidden ? null : o.label, o.profile ?? null)}</div>
      ${footer}
    </div>`);
}

// ---- Lower Left: Unified In-Place Decision Spectrum & Coach ---------------

function shareOfPot(legal, amount) {
  return (amount - legal.opp_commit) / Math.max(1, legal.pot + legal.to_call);
}

function raiseLabel(legal, amount) {
  const r = legal.raise;
  return amount >= r.max
    ? { main: `All-in ${chips(amount)}`, sub: '' }
    : { main: `${r.verb} ${chips(amount)}`, sub: `${pct(shareOfPot(legal, amount))} pot` };
}

function findRowForAction(rows, actionKey, amount = null) {
  if (!rows) return null;
  if (actionKey !== 'raise') return rows.find((r) => r.action_key === actionKey) ?? null;
  // Exact match first, otherwise nearest priced raise within 1bb
  const exact = rows.find((r) => r.action_key === 'raise' && r.amount === amount);
  if (exact) return exact;
  return rows.find((r) => r.action_key === 'raise' && Math.abs(r.amount - amount) <= S.view.bb) ?? null;
}

function evHeightPct(ev, rows) {
  const evs = rows.map((r) => r.ev);
  const lo = Math.min(...evs);
  const hi = Math.max(...evs);
  const span = Math.max(hi - lo, 0.12);
  return Math.round(14 + ((ev - lo) / span) * 86);
}

function socraticHTML(view) {
  const openQuiz = view.quiz != null ? view.feed.find((i) => i.id === view.quiz) : null;
  if (openQuiz) {
    const choices = openQuiz.choices.map((c, i) =>
      `<button type="button" class="socratic-btn" data-answer="${i}"><kbd>${i + 1}</kbd><span>${esc(c)}</span></button>`).join('');
    return `<div class="socratic-bar">
      <div class="socratic-top">
        <span class="eyebrow brass">Coach asks · ${esc(openQuiz.skill)}</span>
        <button type="button" class="skip-link" data-do="skip">Skip [Esc]</button>
      </div>
      <p class="socratic-q">${esc(openQuiz.text)}</p>
      <div class="socratic-choices">${choices}</div>
    </div>`;
  }
  // If a quiz was just answered before acting on this spot, show compact verified line
  const last = view.feed.at(-1);
  if (last?.kind === 'quiz' && last.state === 'answered') {
    const ok = last.grade === 'good' || last.grade === 'close' || last.grade === 'note';
    const prefix = { good: '✓ Right', close: '≈ Close', inaccuracy: '✗ Not quite', note: '✓ Noted' }[last.grade] ?? '✓';
    return `<div class="socratic-bar is-answered ${ok ? '' : 'is-wrong'}">
      <div class="socratic-top">
        <span class="mono" style="font-size:12px"><b class="${ok ? 'pos' : 'cost'}">${prefix}</b> · ${esc(last.note ?? '')}</span>
      </div>
    </div>`;
  }
  return '';
}

function coachStripHTML(view, review) {
  if (view.mode === 'off') return '';
  const coach = activeCoach(S.settings);
  // Look for latest AI coach reply after this review
  const reviewIdx = review ? view.feed.findIndex((i) => i.id === review.id) : -1;
  const after = reviewIdx >= 0 ? view.feed.slice(reviewIdx + 1) : view.feed.slice(-4);
  const coachMsg = after.findLast((i) => i.kind === 'coach');
  const streamText = coachMsg ? (S.streams.get(coachMsg.id) ?? coachMsg.text) : '';
  const msgLabel = (coachMsg && S.coachLabels.get(coachMsg.id)) || coach.shortModel;

  let body = '';
  if (coachMsg) {
    body = `<p class="claude-text" data-stream-id="${coachMsg.id}">${streamText ? esc(streamText) : `${esc(msgLabel)} is thinking…`}</p>`;
  } else if (review?.points?.length) {
    body = `<ul class="claude-points">${review.points.slice(0, 2).map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`;
  }

  const placeholder = coach.configured
    ? `Ask ${coach.meta.short} about this spot… [/]`
    : 'Choose a model & API key in Settings to ask the AI coach…';
  return `<div class="claude-strip">
    <div class="mod-head" style="margin-bottom:2px">
      <span class="eyebrow">${coachMsg ? `${esc(msgLabel)} · Engine-Grounded` : 'Key Decision Facts'}</span>
      ${coach.configured
        ? `<button type="button" class="badge badge-brass badge-btn" data-do="settings" title="Switch AI provider or model">${esc(coach.shortModel)} ▾</button>`
        : '<button type="button" class="skip-link" data-do="settings">Connect AI Coach →</button>'}
    </div>
    ${body}
    <div class="claude-ask-row">
      <button type="button" class="quick-chip" data-quick="Why is the best play better than the next closest option here?">Why best?</button>
      <button type="button" class="quick-chip" data-quick="How would this decision change against a Maniac or Calling Station?">Vs. other styles?</button>
      <form class="ask-form" autocomplete="off">
        <input type="text" name="question" placeholder="${esc(placeholder)}" aria-label="Ask AI coach">
        <button type="submit" class="ask-send" aria-label="Send">→</button>
      </form>
    </div>
  </div>`;
}

function coachLogHTML(view) {
  const items = view.feed.slice(-40).map((item) => {
    if (item.kind === 'review') {
      const badgeCls = item.grade === 'good' || item.grade === 'close' ? 'sage' : item.grade === 'inaccuracy' ? 'amber' : 'crimson';
      const evRows = !item.note && item.rows?.length
        ? `<div class="log-ev-rows">${item.rows.slice(0, 4).map((row) =>
          `<div class="log-ev-row ${row.best ? 'is-best' : ''} ${row.chosen ? 'is-chosen' : ''}">` +
          `<span>${esc(row.name)}${row.chosen ? ' ★' : ''}</span>` +
          `<span>${row.best ? 'BEST' : minus(row.gap_text ?? '')}${row.folds != null ? ` · f${pct(row.folds)}` : ''}</span></div>`).join('')}</div>`
        : '';
      const reasons = item.note
        ? `<p class="dim" style="margin:4px 0 0;font-size:12px">${esc(item.note)}</p>`
        : (item.points?.length ? `<ul class="claude-points" style="margin-top:4px">${item.points.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '');
      return `<div class="log-card">
        <div class="mod-head" style="margin-bottom:4px">
          <span class="badge badge-${badgeCls}">${esc(item.label)}</span>
          <span class="mono dim" style="font-size:11px">${esc(item.street)} · ${esc(item.action)}${item.loss > 0 ? ` · −${esc(item.loss_text)}` : ''}</span>
        </div>
        <div class="dim" style="font-size:12px">${esc(item.headline)} (${pct(item.equity)} eq)</div>
        ${evRows}${reasons}
      </div>`;
    }
    if (item.kind === 'you') return `<div class="log-card is-you">${esc(item.text)}</div>`;
    if (item.kind === 'coach') {
      const txt = S.streams.get(item.id) ?? item.text;
      const label = S.coachLabels.get(item.id) ?? activeCoach(S.settings).shortModel;
      return `<div class="log-card is-coach"><div class="eyebrow brass" style="margin-bottom:4px">${esc(label)}</div><span data-stream-id="${item.id}">${esc(txt || 'Thinking…')}</span></div>`;
    }
    if (item.kind === 'hand') {
      return `<div class="log-card is-system"><b class="${signCls(item.net)}">${esc(item.text)}</b>${item.lost_text ? ` · ${esc(item.lost_text)} given up` : ''}</div>`;
    }
    if (item.kind === 'quiz' && item.state === 'answered') {
      return `<div class="log-card is-system"><b>${esc(item.skill)}:</b> ${esc(item.note ?? '')}</div>`;
    }
    return `<div class="log-card is-system">${esc(item.text ?? '')}</div>`;
  }).join('');
  return `<div class="feed-scroll" id="feed-scroll">${items || '<p class="dim">Coach log starts on your first decision.</p>'}</div>` + coachStripHTML(view, null);
}

function evBarsHTML(rows, grade = 'good') {
  if (!rows?.length) return '';
  const order = (row) => {
    if (row.action_key === 'fold') return 0;
    if (row.action_key === 'check' || row.action_key === 'call') return 1;
    return 10 + (row.amount ?? 0);
  };
  const ordered = [...rows].sort((a, b) => order(a) - order(b));
  return `<div class="ev-bars-list">${ordered.map((row) => {
    const w = evHeightPct(row.ev, rows);
    const isBadYou = row.chosen && !row.best && (grade === 'mistake' || grade === 'blunder' || grade === 'inaccuracy');
    const cls = [
      row.best ? 'is-best' : '',
      isBadYou ? 'is-you-mistake' : (row.chosen && row.best ? 'is-you-good' : ''),
    ].join(' ');
    const tag = row.best && row.chosen ? '<span class="badge badge-sage">BEST · YOU</span>'
      : row.best ? '<span class="badge badge-sage">BEST</span>'
      : row.chosen ? `<span class="badge ${isBadYou ? 'badge-crimson' : 'badge-brass'}">YOU</span>` : '';
    const evTxt = row.best ? 'BEST' : minus(row.gap_text ?? '');
    const meta = row.folds != null ? `<span class="dim">f${pct(row.folds)}</span>` : '';
    return `<div class="ev-bar-row ${cls}">
      <span class="ev-bar-name"><span>${esc(row.name.replace(/ \(.*\)/, ''))}</span>${tag}</span>
      <div class="ev-bar-track"><div class="ev-bar-fill" style="width:${w}%"></div></div>
      <span class="ev-bar-val">${meta}<b class="${row.best ? 'pos' : isBadYou ? 'neg' : 'dim'}">${evTxt}</b></span>
    </div>`;
  }).join('')}</div>`;
}

function drawSpectrum(view) {
  const lastReview = view.last_review_id != null
    ? view.feed.find((i) => i.id === view.last_review_id)
    : null;
  const naturalAutopsy = (view.phase === 'next' || view.phase === 'over' || (view.phase === 'bot' && lastReview)) && Boolean(lastReview);
  const showAutopsy = Boolean(lastReview) && (S.spectrumTab === 'autopsy' || (S.spectrumTab === 'auto' && naturalAutopsy));

  // ---- STATE B: POST-DECISION AUTOPSY CARD (COMPACT, IN-CONSOLE) ----
  if (showAutopsy) {
    const r = lastReview;
    const badgeCls = r.grade === 'good' || r.grade === 'close' ? 'sage' : r.grade === 'inaccuracy' ? 'amber' : 'crimson';
    const costCls = r.grade === 'close' ? 'dim' : r.grade === 'inaccuracy' ? 'cost' : 'neg';
    const costLine = r.loss > 0
      ? `<div class="autopsy-cost ${costCls}">−${esc(r.loss_text.replace(' of the pot', ' pot'))}<small>−${bb(r.loss_bb ?? 0)}</small></div>`
      : `<div class="autopsy-cost pos">Optimal${r.run >= 3 ? `<small>×${r.run} streak</small>` : ''}</div>`;
    const verdictTitle = r.points?.[0] ?? r.note ?? `${r.action} reviewed.`;
    const backBtn = view.phase === 'hero'
      ? `<button type="button" class="btn btn-sm" data-spectab="auto">← Back to decision</button>`
      : '';

    put('mod-spectrum', `
      <div class="autopsy-card grade-${r.grade}">
        <div class="autopsy-head">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="badge badge-${badgeCls}">${esc(r.label.toUpperCase())}</span>
              ${backBtn}
            </div>
            <p class="autopsy-headline">${esc(verdictTitle)}</p>
            <div class="autopsy-meta">${esc(r.street)} · ${esc(r.headline)} · ${pct(r.equity)} eq vs ${esc(r.against)}</div>
          </div>
          ${costLine}
        </div>
        ${evBarsHTML(r.rows, r.grade)}
        ${coachStripHTML(view, r)}
      </div>`);
    return;
  }

  // ---- STATE A: HERO TO ACT (ERGONOMIC COMPACT ACTION CONSOLE) ----
  const legal = view.legal;
  if (view.phase === 'hero' && legal) {
    const r = legal.raise;
    const calling = legal.to_call > 0;
    const live = S.showNumbers && Boolean(view.spot?.rows?.length);
    const spotRows = view.spot?.rows ?? [];

    const presets = [];
    const passiveKey = calling ? 'call' : 'check';
    const passiveRow = live ? findRowForAction(spotRows, passiveKey) : null;
    presets.push({
      kind: passiveKey,
      title: calling ? 'Call' : 'Check',
      kbd: 'C',
      sub: calling ? `${chips(legal.to_call)} · ${pct(legal.pot_odds)} eq` : '0bb · Free card',
      row: passiveRow,
      act: passiveKey,
    });

    if (r) {
      const amount = Math.min(Math.max(S.bet ?? r.min, r.min), r.max);
      S.bet = amount;
      r.presets.forEach((p, idx) => {
        const added = Math.max(0, p.amount - view.table.hero.bet);
        const beFold = added / Math.max(1, legal.pot + added);
        const label = p.label === 'All-in' ? 'All-in' : p.label;
        presets.push({
          kind: 'raise',
          title: label,
          kbd: String(idx + 1),
          sub: p.amount >= r.max ? chips(p.amount) : `${chips(p.amount)} · ${pct(beFold)} FE`,
          amount: p.amount,
          selected: p.amount === amount,
          row: live ? findRowForAction(spotRows, 'raise', p.amount) : null,
        });
      });
    }

    const sizingHTML = presets.map((col) => {
      const isBest = live && col.row?.best;
      const cls = [col.selected ? 'is-selected' : '', isBest ? 'is-best' : ''].join(' ');
      const dataAttr = col.act ? `data-act="${col.act}"` : `data-amount="${col.amount}"`;
      const evLine = live && col.row
        ? `<div class="sizing-card-ev ${col.row.best ? 'pos' : 'dim'}">${col.row.best ? '★ BEST' : minus(col.row.gap_text ?? '')}${col.row.folds != null ? ` · f${pct(col.row.folds)}` : ''}</div>`
        : '';
      return `<button type="button" class="sizing-card ${cls}" data-col-kind="${col.kind}" ${dataAttr}>
        <div class="sizing-card-top"><span>${esc(col.title)}</span><kbd>${col.kbd}</kbd></div>
        <div class="sizing-card-sub">${col.sub}</div>
        ${evLine}
      </button>`;
    }).join('');

    const rLabel = r ? raiseLabel(legal, S.bet) : null;
    const slider = r
      ? `<div class="slider-wrap">
          <input type="range" id="bet-slider" min="${r.min}" max="${r.max}" step="${r.step}" value="${S.bet}" aria-label="Bet size" ${r.min === r.max ? 'disabled' : ''}>
          <label class="bb-input"><input type="number" id="bet-input" inputmode="decimal" step="0.5" min="${r.min / view.bb}" max="${r.max / view.bb}" value="${S.bet / view.bb}" aria-label="Big blinds"><span>bb</span></label>
        </div>`
      : '';

    const commit = `<div class="commit-bar">
      ${slider}
      <div class="commit-actions">
        <button type="button" class="act-btn" data-act="fold" ${calling ? '' : 'disabled'}>Fold <kbd>F</kbd></button>
        <button type="button" class="act-btn act-call" data-act="${passiveKey}">${calling ? `Call ${chips(legal.to_call)}` : 'Check'} <kbd>C</kbd></button>
        ${r
          ? `<button type="button" class="act-btn act-raise" data-act="raise" id="raise-button"><span id="raise-main">${rLabel.main}</span>${rLabel.sub ? ` <span class="mono" style="font-size:11.5px;opacity:0.8" id="raise-sub">· ${rLabel.sub}</span>` : '<span id="raise-sub"></span>'} <kbd>R</kbd></button>`
          : ''}
      </div>
    </div>`;

    const whisper = lastReview
      ? `<button type="button" class="last-whisper" data-spectab="autopsy">
          <span class="last-whisper-main"><span class="badge badge-${lastReview.grade === 'good' || lastReview.grade === 'close' ? 'sage' : lastReview.grade === 'inaccuracy' ? 'amber' : 'crimson'}">${esc(lastReview.label)}</span>` +
          `<span>${esc(lastReview.street)}: ${esc(lastReview.action)}${lastReview.loss > 0 ? ` (−${esc(lastReview.loss_text.replace(' of the pot', ' pot'))})` : ''}</span></span>
          <span class="mono">Inspect <kbd>D</kbd></span>
        </button>`
      : '';

    put('mod-spectrum', `${whisper}${socraticHTML(view)}<div class="sizing-strip">${sizingHTML}</div>${commit}`);
    syncSlider();
    return;
  }

  // ---- WAITING / RUNOUT / END WITHOUT REVIEW ----
  const msg = view.phase === 'runout' ? 'All-in — running out the remaining cards…'
    : view.phase === 'bot' ? 'Opponent is thinking…'
    : view.phase === 'over' ? 'Session complete. Inspect the report or start a new session.'
    : 'Hand complete. Press Space or click Deal next hand.';
  put('mod-spectrum', `<div class="status-banner"><div class="spinner" ${view.phase === 'bot' || view.phase === 'runout' ? '' : 'hidden'}></div><span>${msg}</span></div>`);
}

function setBet(amount, from) {
  if (!Number.isFinite(amount)) return;
  const legal = S.view?.legal;
  if (!legal?.raise) return;
  const r = legal.raise;
  amount = Math.min(Math.max(Math.round(amount), r.min), r.max);
  S.bet = amount;
  const lbl = raiseLabel(legal, amount);
  const main = $('raise-main');
  const sub = $('raise-sub');
  if (main) main.textContent = lbl.main;
  if (sub) sub.textContent = lbl.sub ? ` · ${lbl.sub}` : '';
  if (from !== 'slider' && $('bet-slider')) $('bet-slider').value = amount;
  if (from !== 'input' && $('bet-input')) $('bet-input').value = amount / S.view.bb;
  for (const col of document.querySelectorAll('.sizing-card[data-amount]')) {
    col.classList.toggle('is-selected', Number(col.dataset.amount) === amount);
  }
  S.drawn.sections['mod-spectrum'] = null;
  syncSlider();
}

function syncSlider() {
  const slider = $('bet-slider');
  if (!slider) return;
  const [min, max] = [Number(slider.min), Number(slider.max)];
  slider.style.setProperty('--fill', max > min ? `${((slider.value - min) / (max - min)) * 100}%` : '100%');
}

// ---- Right Rail Bottom: Live 4-Tab Inspector ------------------------------

function funnelBodyHTML(view) {
  const t = view.table;
  const funnelByStreet = new Map((t.funnel ?? []).map((f) => [f.street.toLowerCase(), f]));
  const streets = [];
  for (const line of t.log) {
    const at = line.indexOf(':');
    const head = at > 0 ? line.slice(0, at) : line;
    const streetWord = head.split(' ')[0];
    streets.push({
      street: streetWord,
      head,
      body: at > 0 ? line.slice(at + 1).trim() : '',
      step: funnelByStreet.get(streetWord.toLowerCase()) ?? null,
    });
  }
  if (!streets.length) {
    for (const step of (t.funnel ?? [])) streets.push({ street: step.street, head: step.street, body: '', step });
  }
  const rows = streets.map((item, idx) => {
    const isCurrent = idx === streets.length - 1;
    const step = item.step;
    const hasCombos = step && step.total != null && step.total > 0;
    const share = hasCombos ? step.to / step.total : null;
    const boardTxt = item.head.includes(' ')
      ? miniCards(t.board.slice(0, item.street === 'Flop' ? 3 : item.street === 'Turn' ? 4 : 5))
      : '';
    const doneCls = isCurrent && view.outcome ? 'is-done' : isCurrent ? 'is-current' : '';
    const actionsText = item.body
      ? esc(item.body)
      : (isCurrent && view.phase === 'hero'
        ? (view.legal?.to_call > 0 ? `<b>Your turn</b> · Face ${chips(view.legal.to_call)}` : '<b>Your turn</b> · Free to check')
        : 'Waiting…');
    const barHTML = hasCombos
      ? `<div class="funnel-bar-wrap">
          <div class="funnel-track"><div class="funnel-fill" style="width:${Math.max(4, Math.round(share * 100))}%"></div></div>
          <span class="funnel-combos">${step.from !== step.to ? `${step.from}→` : ''}${step.to} (${pct(share)})</span>
        </div>`
      : '';
    const potTxt = step?.pot != null ? `<span class="funnel-pot">Pot ${chips(step.pot)}</span>` : '';
    return `<div class="funnel-row ${doneCls}">
      <div class="funnel-top"><span class="funnel-street">${esc(item.street)} ${boardTxt}</span>${potTxt}</div>
      ${barHTML}
      <div class="funnel-actions">${actionsText}</div>
    </div>`;
  }).join('');
  const eff = Math.min(t.hero.stack, t.bot.stack);
  const spr = (eff / Math.max(1, t.pot)).toFixed(1);
  return `<div class="funnel-list">${rows || '<p class="dim">Dealing…</p>'}</div>
    <div class="funnel-top" style="padding-top:8px;border-top:1px solid var(--line)">
      <span class="dim">SPR <b class="brass">${spr}×</b></span>
      <span class="dim">Effective <b>${chips(eff)}</b></span>
    </div>`;
}

function evInspectorHTML(view) {
  if (view.mode === 'off') {
    return `<div class="loading"><p class="dim">Coach is off. Switch to Teach or Numbers to inspect EV.</p></div>`;
  }
  const live = S.showNumbers && Boolean(view.spot?.rows?.length);
  if (live) {
    return `<div class="insp-subbar">
        <span class="eyebrow">Live Spot EV · ${pct(view.spot.equity)} Equity</span>
        <span class="badge badge-steel">Live</span>
      </div>
      ${evBarsHTML(view.spot.rows)}
      <p class="range-note">Every legal play priced against villain's Bayesian range, factoring fold equity and future streets.</p>`;
  }
  const lastReview = view.last_review_id != null ? view.feed.find((i) => i.id === view.last_review_id) : null;
  if (lastReview?.rows?.length) {
    return `<div class="insp-subbar">
        <span class="eyebrow">Last Decision · ${esc(lastReview.street)}</span>
        <span class="badge badge-${lastReview.grade === 'good' || lastReview.grade === 'close' ? 'sage' : lastReview.grade === 'inaccuracy' ? 'amber' : 'crimson'}">${esc(lastReview.label)}</span>
      </div>
      ${evBarsHTML(lastReview.rows, lastReview.grade)}
      <p class="range-note">${esc(lastReview.points?.[0] ?? lastReview.note ?? '')}</p>`;
  }
  if (S.showNumbers) {
    return `<div class="status-banner"><span>EV spectrum will populate on your next decision.</span></div>`;
  }
  return `<div class="matrix-lock-cta">
      <span>Live EV is hidden until you act.</span>
      <button type="button" class="btn btn-sm" data-do="peek">Peek EV <kbd>N</kbd></button>
    </div>`;
}

function rangeBodyHTML(view) {
  if (view.mode === 'off') {
    return `<div class="loading"><p class="dim">Coach is off — just the cards. Switch mode above to inspect Bayesian ranges.</p></div>`;
  }
  const live = S.showNumbers || view.phase === 'next' || view.phase === 'over';
  const hasResp = Boolean(view.grid.response) && (live || view.phase === 'bot');
  const respMode = hasResp && (S.rangeTab === 'response' || (S.rangeTab === 'auto' && view.phase !== 'hero'));
  const grid = live ? view.grid.now : view.grid.last;
  const read = live ? (view.spot?.read ?? view.last_read) : view.last_read;
  const combos = live ? (view.grid.combos ?? 0) : (view.grid.last_combos ?? 0);

  let cells = '';
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      const idx = r * 13 + c;
      const name = r === c ? RANKS[r] + RANKS[c] : c > r ? `${RANKS[r]}${RANKS[c]}s` : `${RANKS[c]}${RANKS[r]}o`;
      const hero = idx === view.grid.hero;
      if (respMode) {
        const [f, cl, rs] = view.grid.response.cells[idx];
        const w = view.grid.last?.[idx] ?? 0;
        let cls = 'is-resp-fold';
        if (w < 0.03) cls = '';
        else if (rs >= f && rs >= cl && rs > 0.15) cls = 'is-resp-raise';
        else if (cl >= f && cl > 0.15) cls = 'is-resp-call';
        const tip = `${name} · Fold ${pct(f)} / Call ${pct(cl)} / Raise ${pct(rs)}${hero ? ' · YOUR HAND' : ''}`;
        cells += `<span class="cell ${cls} ${hero ? 'is-hero' : ''}" style="--w:${w};--rc:${cl};--rr:${rs}" title="${tip}">${name}</span>`;
      } else {
        const w = grid ? grid[idx] : 0;
        const hi = w > 0.55 ? 'is-hi' : '';
        const tip = `${name}${grid ? ` · ${pct(w)} relative weight` : ''}${hero ? ' · YOUR HAND' : ''}`;
        cells += `<span class="cell ${hi} ${hero ? 'is-hero' : ''}" style="--w:${w}" title="${tip}">${name}</span>`;
      }
    }
  }

  let footer = '';
  if (respMode) {
    const resp = view.grid.response;
    footer = `
      <div class="profile-bar">
        <i class="p-fold" style="flex:${Math.max(resp.fold, 0.001)}"></i>
        <i class="p-call" style="flex:${Math.max(resp.call, 0.001)}"></i>
        <i class="p-raise" style="flex:${Math.max(resp.raise, 0.001)}"></i>
      </div>
      <div class="range-legend">
        <div class="legend-item"><i class="legend-dot p-fold"></i><span><b>${pct(resp.fold)}</b> Folds · Air &amp; floats</span></div>
        <div class="legend-item"><i class="legend-dot p-call"></i><span><b>${pct(resp.call)}</b> Calls · Pairs &amp; draws</span></div>
        <div class="legend-item"><i class="legend-dot p-raise"></i><span><b>${pct(resp.raise)}</b> Raises · Value &amp; counters</span></div>
      </div>
      <p class="range-note">Bayesian response mix facing ${chips(resp.amount)}.</p>`;
  } else if (read) {
    const buckets = [
      ['Strong', 'p-strong', read.strong, 'Top pair+'],
      ['Medium', 'p-medium', read.medium, 'One-pair, pockets'],
      ['Draws', 'p-draws', read.draws, 'Flush &amp; straight'],
      ['Air', 'p-weak', read.weak, 'Unpaired floats'],
    ];
    footer = `
      <div class="profile-bar">${buckets.map(([, cls, v]) => `<i class="${cls}" style="flex:${Math.max(v, 0.001)}"></i>`).join('')}</div>
      <div class="range-legend">
        ${buckets.map(([name, cls, v, desc]) =>
          `<div class="legend-item"><i class="legend-dot ${cls}"></i><span><b>${Math.round(v * combos)}</b> ${name} · ${desc}</span></div>`).join('')}
      </div>
      <p class="range-note">${live ? 'Live Bayesian posterior updated after every villain action.' : 'Lagged 1 action so it never spoils a question. Press N to peek live.'}</p>`;
  } else {
    footer = `<div class="matrix-lock-cta">
        <span>${grid ? 'All starting hands are still equally likely.' : 'Range unlocks once you act or peek.'}</span>
        <button type="button" class="btn btn-sm" data-do="peek">Peek live <kbd>N</kbd></button>
      </div>`;
  }

  const subbar = hasResp
    ? `<div class="insp-subbar">
        <span class="eyebrow">${respMode ? `Response vs ${chips(view.grid.response.amount)}` : `${combos} surviving combos`}</span>
        <div class="pill-toggle">
          <button type="button" class="${!respMode ? 'is-on' : ''}" data-rangetab="likelihood">Range</button>
          <button type="button" class="${respMode ? 'is-on' : ''}" data-rangetab="response">vs ${chips(view.grid.response.amount)}</button>
        </div>
      </div>`
    : `<div class="insp-subbar">
        <span class="eyebrow">${combos ? `${combos} surviving combos` : 'Preflop opening range'}</span>
        <span class="badge ${live ? 'badge-steel' : ''}">${live ? 'Live · N' : 'Lagged · N'}</span>
      </div>`;

  return `${subbar}
    <div class="matrix-frame">
      <div class="matrix ${grid || respMode ? '' : 'is-off'}" role="img" aria-label="13 by 13 starting hand range matrix">${cells}</div>
    </div>
    ${footer}`;
}

function drawInspector(view) {
  const tab = S.inspectorTab;
  const tabs = `
    <div class="insp-tabs" role="tablist" aria-label="Inspector tabs">
      <button type="button" role="tab" class="${tab === 'range' ? 'is-on' : ''}" data-insptab="range" aria-selected="${tab === 'range'}">13×13 Range</button>
      <button type="button" role="tab" class="${tab === 'ev' ? 'is-on' : ''}" data-insptab="ev" aria-selected="${tab === 'ev'}">EV Spectrum</button>
      <button type="button" role="tab" class="${tab === 'flow' ? 'is-on' : ''}" data-insptab="flow" aria-selected="${tab === 'flow'}">Hand Flow</button>
      <button type="button" role="tab" class="${tab === 'log' ? 'is-on' : ''}" data-insptab="log" aria-selected="${tab === 'log'}">Coach Log</button>
    </div>`;

  let body = '';
  if (tab === 'range') body = rangeBodyHTML(view);
  else if (tab === 'ev') body = evInspectorHTML(view);
  else if (tab === 'flow') body = funnelBodyHTML(view);
  else body = coachLogHTML(view);

  if (put('mod-inspector', tabs + body) && tab === 'log') {
    const sc = $('feed-scroll');
    if (sc) sc.scrollTop = sc.scrollHeight;
  }
}

// ---- Lifetime History Analytics (IndexedDB) -------------------------------

function lifetime(filterKey = null) {
  const recent = S.history.slice(-DRILL_FROM);
  const bigBlind = S.info.big_blind;
  const leaks = new Map();
  const streetLost = { Preflop: 0, Flop: 0, Turn: 0, River: 0 };
  const grades = { good: 0, close: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
  const spots = [];
  let decisions = 0;
  let lost = 0;

  const activeMysterySid = S.view?.opponent?.hidden ? S.view.sid : null;
  for (const entry of recent) {
    const maskedMystery = Boolean(activeMysterySid && entry.sid === activeMysterySid);
    entry.dec.forEach((d, i) => {
      decisions++;
      lost += d.loss;
      if (streetLost[d.street] != null) streetLost[d.street] += d.loss / bigBlind;
      const gKey = S.info.grades[d.grade];
      if (grades[gKey] != null) grades[gKey]++;
      if (d.leak == null) return;
      const key = `${d.street}:${d.leak}`;
      const line = leaks.get(key) ?? { key, street: d.street, ...S.info.leaks[d.leak], count: 0, loss: 0 };
      line.count++;
      line.loss += d.loss / bigBlind;
      leaks.set(key, line);
      // Do not spoil an active Mystery session's hidden archetype or queue custom profiles (not replayable by name).
      if (!maskedMystery && entry.dec.length === entry.mine && (!filterKey || filterKey === key)) {
        let parsed = null;
        try { parsed = JSON.parse(entry.rec); } catch { /* ignore */ }
        if (parsed?.opponent === 'custom') return;
        const heroCards = parsed?.hole?.[parsed.hero ?? 0];
        const boardCards = Array.isArray(parsed?.board)
          ? parsed.board.slice(0, d.street === 'Preflop' ? 0 : d.street === 'Flop' ? 3 : d.street === 'Turn' ? 4 : 5)
          : [];
        spots.push({
          rec: entry.rec, i, loss: d.loss / bigBlind, street: d.street,
          grade: gKey, key,
          hero: Array.isArray(heroCards) ? heroCards : [],
          board: boardCards,
          opponent: typeof parsed?.opponent === 'string' ? parsed.opponent : 'bot',
        });
      }
    });
  }
  spots.sort((a, b) => b.loss - a.loss);
  const sound = grades.good + grades.close;
  return {
    hands: recent.length,
    decisions,
    lost: lost / bigBlind,
    per100: recent.length ? (lost / bigBlind) / recent.length * 100 : 0,
    soundRate: decisions ? sound / decisions : 0,
    grades,
    streetLost,
    leaks: [...leaks.values()].sort((a, b) => b.loss - a.loss),
    spots: spots.slice(0, DRILL_SPOTS),
  };
}

// ---- SPACE 2: TRAINING HUB ------------------------------------------------

function trajectorySVG(history) {
  const recent = history.slice(-120);
  if (recent.length < 3) {
    return '<p class="dim" style="margin:24px 0">Play at least 3 hands to plot your True Edge (Mistake Cost) against Card Luck (Result).</p>';
  }
  const bbSize = S.info.big_blind;
  let cumRes = 0;
  let cumLoss = 0;
  const resPts = [];
  const costPts = [];
  recent.forEach((e, idx) => {
    try {
      const rec = JSON.parse(e.rec);
      cumRes += (rec.net?.[rec.hero ?? 0] ?? 0) / bbSize;
    } catch { /* skip */ }
    cumLoss += e.dec.reduce((s, d) => s + d.loss / bbSize, 0);
    resPts.push(cumRes);
    costPts.push((cumLoss / (idx + 1)) * 100);
  });
  const W = 520, H = 148, pad = 14;
  const norm = (arr) => {
    const lo = Math.min(...arr), hi = Math.max(...arr), span = hi - lo || 1;
    return arr.map((v, i) => `${(pad + (i / (arr.length - 1)) * (W - 2 * pad)).toFixed(1)},${(pad + (1 - (v - lo) / span) * (H - 2 * pad)).toFixed(1)}`).join(' ');
  };
  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <line x1="${pad}" y1="${H / 2}" x2="${W - pad}" y2="${H / 2}" stroke="rgba(255,255,255,0.06)" stroke-dasharray="4 4"/>
    <polyline fill="none" stroke="rgba(52,168,118,0.45)" stroke-width="1.6" points="${norm(resPts)}"/>
    <polyline fill="none" stroke="#D4A853" stroke-width="2.4" points="${norm(costPts)}"/>
  </svg>
  <div class="mod-head" style="margin:6px 0 0">
    <span class="mono" style="font-size:11px;color:var(--brass)">— Mistake Cost: ${Math.round(costPts.at(-1))} bb/100</span>
    <span class="mono" style="font-size:11px;color:var(--sage)">— Actual Result: ${bb(resPts.at(-1), true)} (${recent.length}h)</span>
  </div>`;
}

function drawHub(view) {
  const all = lifetime();
  const s = view.session;
  const topLeak = all.leaks[0];
  const opp = view.opponent.hidden ? 'Mystery ?' : cap(view.opponent.label);
  const skills = s?.skills ?? [];

  put('view-hub', `
    <div class="page-head">
      <div>
        <h1>Training Command Center</h1>
        <p>100% local Rust/WASM Bayesian engine · your hands stay on this device unless you enable the optional AI coach.</p>
      </div>
      <div class="page-actions">
        <span class="badge badge-sage">● Local WASM · Offline Ready</span>
        <button type="button" class="btn btn-primary" data-do="new">New Session →</button>
      </div>
    </div>

    <div class="grid-hero">
      <section class="hero-resume">
        <div class="mod-head" style="margin:0">
          <span class="eyebrow brass">In Progress · Hand ${view.hand_no} · ${esc(opp)}</span>
          <span class="badge">${Math.round(view.stack / view.bb)}bb · ${cap(view.mode)}</span>
        </div>
        <div>
          <h2>Continue vs. ${esc(opp)}</h2>
          <div style="display:flex;align-items:center;gap:12px;margin-top:12px;flex-wrap:wrap">
            <span><span class="eyebrow" style="margin-right:6px">Hero</span>${miniCards(view.table.hero.cards)}</span>
            ${view.table.board.length ? `<span><span class="eyebrow" style="margin-right:6px">${esc(view.table.street)}</span>${miniCards(view.table.board)}</span>` : ''}
            <span class="mono dim">Pot ${chips(view.table.pot)}</span>
          </div>
        </div>
        <div class="mod-head" style="margin:0;flex-wrap:wrap">
          <div class="mono" style="font-size:12px">
            ${s ? `Mistake Cost <b class="cost">${bb(s.given_up)}</b> · Result <b class="${signCls(s.result)}">${bb(s.result, true)}</b>` : 'Active Drill'}
            ${view.opponent.guess ? ` · Read: <b class="brass">${esc(cap(view.opponent.guess))}</b>` : ''}
          </div>
          <div class="page-actions">
            ${view.kind === 'play' && view.phase !== 'over' ? '<button type="button" class="btn btn-sm" data-do="end">End &amp; Reveal</button>' : ''}
            <button type="button" class="btn btn-primary btn-sm" data-nav="table">Resume Hand ${view.hand_no} →</button>
          </div>
        </div>
      </section>

      <section class="hero-leak">
        <span class="eyebrow" style="color:#F08A87">Priority Leak · Last ${all.hands} Hands</span>
        <div>
          <h2>${topLeak ? esc(topLeak.label) : 'No recurring leaks yet'}</h2>
          <p class="mono" style="margin:6px 0;font-size:13px">${topLeak
            ? `<b class="neg">−${bb(topLeak.loss)}</b> across <b>${topLeak.count} ${esc(topLeak.street)} spots</b>`
            : 'Finish a few coached hands to surface your costliest leaks.'}</p>
          <p class="dim" style="font-size:12.5px;margin:0">${topLeak ? esc(topLeak.tip) : 'Every mistake is archived locally in IndexedDB for deliberate replay.'}</p>
        </div>
        <div>
          <button type="button" class="btn" data-do="drill" ${all.spots.length ? '' : 'disabled'}>Drill ${all.spots.length || 10} Costliest Spots →</button>
        </div>
      </section>
    </div>

    <div class="grid-4">
      <button type="button" class="mode-card" data-quick-start="mystery" data-quick-mode="teach">
        <div class="mod-head" style="margin:0"><h3>Mystery Heads-Up</h3><span class="badge badge-brass">Default</span></div>
        <p>Face a hidden archetype. Deduce who you are playing from the 2D Read Compass and adjust.</p>
        <span class="mono muted" style="font-size:11px">100bb · Teach Mode →</span>
      </button>
      <button type="button" class="mode-card" data-do="new">
        <div class="mod-head" style="margin:0"><h3>Targeted Sparring</h3><span class="badge">4 Styles</span></div>
        <p>Choose Solid, Calling Station, Nit, or Maniac at 25bb–200bb with custom seeds.</p>
        <span class="mono muted" style="font-size:11px">Configure Session →</span>
      </button>
      <div class="mode-card is-roadmap">
        <div class="mod-head" style="margin:0"><h3>6-Max Multiway</h3><span class="badge badge-steel">Roadmap</span></div>
        <p>Full ring positions, limpers, and simultaneous multi-villain Bayesian ranges.</p>
        <span class="mono muted" style="font-size:11px">Engine Roadmap Step 6</span>
      </div>
      <button type="button" class="mode-card" data-nav="opponents">
        <div class="mod-head" style="margin:0"><h3>Home-Game Friend Lab</h3><span class="badge badge-sage">Live</span></div>
        <p>Fit custom Bayesian opponents from real hands logged after your Friday night game.</p>
        <span class="mono muted" style="font-size:11px">${plural(S.friends.length, 'profile')} · Spar or Fit →</span>
      </button>
    </div>

    <div class="grid-2">
      <section class="panel">
        <div class="mod-head">
          <span class="eyebrow">True Edge vs. Card Luck</span>
          <span class="muted mono" style="font-size:11px">Mistake cost is steadier than results</span>
        </div>
        ${trajectorySVG(S.history)}
      </section>

      <section class="panel">
        <div class="mod-head">
          <span class="eyebrow">Socratic Skill Mastery</span>
          <span class="badge">Teach Mode</span>
        </div>
        ${skills.length ? `<div style="display:flex;flex-direction:column;gap:11px">
          ${skills.map((sk) => {
            const acc = sk.right / Math.max(1, sk.asked);
            const barCol = acc >= 0.8 ? 'var(--sage)' : acc >= 0.65 ? 'var(--brass)' : 'var(--amber)';
            return `<div class="skill-row">
              <div class="skill-top"><span>${esc(sk.name)}</span><span class="mono">${pct(acc)} <span class="muted">(${sk.right}/${sk.asked})</span></span></div>
              <div class="skill-track"><div class="skill-fill" style="width:${Math.round(acc * 100)}%;background:${barCol}"></div></div>
            </div>`;
          }).join('')}
        </div>` : '<p class="dim" style="margin:18px 0">Answer pre-decision questions in Teach mode to track your accuracy across Range Reads, Equity, Pot Odds, Outs, and Fold Equity.</p>'}
      </section>
    </div>`);
}

// ---- SPACE 3: LEAKS & DELIBERATE PRACTICE STUDIO --------------------------

function drawDrills() {
  const all = lifetime();
  const worstStreet = Object.entries(all.streetLost).sort((a, b) => b[1] - a[1])[0];
  const maxStreet = Math.max(0.01, ...Object.values(all.streetLost));
  const maxLeak = Math.max(0.01, ...(all.leaks.map((l) => l.loss)));

  const leakCards = all.leaks.length
    ? all.leaks.slice(0, 6).map((l, idx) => `
      <div class="leak-item">
        <div class="leak-head">
          <span class="leak-title"><span class="mono muted">0${idx + 1}</span> ${esc(l.label)} <span class="badge">${esc(l.street)}</span></span>
          <span class="mono neg">−${bb(l.loss)} · ${l.count}×</span>
        </div>
        <div class="leak-bar"><i style="width:${Math.round((l.loss / maxLeak) * 100)}%"></i></div>
        <div class="mod-head" style="margin:0">
          <span class="dim" style="font-size:12px">${esc(l.tip)}</span>
          <button type="button" class="btn btn-sm" data-drill-leak="${esc(l.key)}">Drill →</button>
        </div>
      </div>`).join('')
    : '<div class="panel"><p class="dim">No recurring leaks recorded yet. Finish coached hands at the table and your costliest mistakes will appear here automatically.</p></div>';

  const streetRows = STREETS.map((st) => {
    const val = all.streetLost[st] ?? 0;
    const isWorst = worstStreet && worstStreet[0] === st && val > 0;
    return `<div class="skill-row">
      <div class="skill-top"><span class="${isWorst ? 'neg' : ''}">${st}</span><span class="mono">${bb(val)}</span></div>
      <div class="skill-track"><div class="skill-fill" style="width:${Math.round((val / maxStreet) * 100)}%;background:${isWorst ? 'var(--crimson)' : 'var(--brass)'}"></div></div>
    </div>`;
  }).join('');

  const gradeTotal = Object.values(all.grades).reduce((a, b) => a + b, 0);
  const gradeStrip = gradeTotal
    ? `<div class="profile-bar" style="height:9px;margin-top:12px">${GRADE_NAMES.map(([g]) => all.grades[g] ? `<i class="dot grade-${g}" style="flex:${all.grades[g]};height:100%;border-radius:0"></i>` : '').join('')}</div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:8px;font:500 11px/1 var(--mono);color:var(--ink-2)">
        ${GRADE_NAMES.filter(([g]) => all.grades[g]).map(([g]) => `<span><i class="dot grade-${g}" style="margin-right:4px"></i>${cap(g)} ${pct(all.grades[g] / gradeTotal)}</span>`).join('')}
      </div>`
    : '<p class="dim">No graded decisions yet.</p>';

  const spotRows = all.spots.length
    ? all.spots.slice(0, 6).map((sp, idx) => `
      <div class="spot-row">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span>${miniCards(sp.hero)}</span>
          ${sp.board.length ? `<span class="dim">on</span><span>${miniCards(sp.board)}</span>` : '<span class="dim">Preflop</span>'}
          <span class="dim">· vs. ${esc(cap(sp.opponent))}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <span class="mono neg">−${bb(sp.loss)}</span>
          <button type="button" class="btn btn-sm" data-drill-one="${idx}">Practice</button>
        </div>
      </div>`).join('')
    : '<p class="dim">No replayable mistake spots yet.</p>';

  put('view-drills', `
    <div class="page-head">
      <div>
        <h1>Leaks &amp; Deliberate Practice</h1>
        <p>Audited across your last ${plural(all.hands, 'local hand')} · ${plural(all.decisions, 'decision')} priced by the Bayesian coach.</p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn btn-sm" id="drills-export">Export .jsonl</button>
        <button type="button" class="btn btn-sm" id="drills-import">Import…</button>
        <button type="button" class="btn btn-primary" data-do="drill" ${all.spots.length ? '' : 'disabled'}>Launch ${all.spots.length || 10}-Spot Drill Deck →</button>
      </div>
    </div>

    <div class="grid-4">
      <div class="kpi-card"><span class="eyebrow">EV Bleed Rate</span><div class="kpi-val cost">${Math.round(all.per100)} bb/100</div><div class="kpi-sub">${bb(all.lost)} across ${all.hands} hands</div></div>
      <div class="kpi-card"><span class="eyebrow">Sound Play Rate</span><div class="kpi-val pos">${pct(all.soundRate)}</div><div class="kpi-sub">${all.grades.good + all.grades.close} of ${all.decisions} decisions</div></div>
      <div class="kpi-card"><span class="eyebrow">Biggest Leak Street</span><div class="kpi-val neg">${worstStreet && worstStreet[1] > 0 ? worstStreet[0] : '—'}</div><div class="kpi-sub">${worstStreet && worstStreet[1] > 0 ? `${bb(worstStreet[1])} given up` : 'Keep playing'}</div></div>
      <div class="kpi-card"><span class="eyebrow">Drill Deck Ready</span><div class="kpi-val brass">${all.spots.length} / ${DRILL_SPOTS}</div><div class="kpi-sub">Costliest spots queued</div></div>
    </div>

    <div class="grid-2">
      <section style="display:flex;flex-direction:column;gap:10px">
        <span class="eyebrow">Costliest Recurring Leaks</span>
        ${leakCards}
      </section>
      <section style="display:flex;flex-direction:column;gap:14px">
        <div class="panel">
          <div class="mod-head"><span class="eyebrow">EV Cost by Street &amp; Verdict</span></div>
          <div style="display:flex;flex-direction:column;gap:10px">${streetRows}</div>
          ${gradeStrip}
        </div>
        <div class="panel">
          <div class="mod-head"><span class="eyebrow">Up Next in Drill Deck</span><span class="muted mono" style="font-size:11px">Exact cards &amp; villain range</span></div>
          <div class="spot-table">${spotRows}</div>
        </div>
      </section>
    </div>`);
}

// ---- SPACE 4: MYSTERY REVEAL & OPPONENT LAB -------------------------------

function drawOpponents(view) {
  const styles = S.info?.styles ?? [];
  const rep = view.report?.opponent;
  const o = view.opponent;
  const s = view.session;

  let banner;
  if (rep) {
    const ref = ARCHETYPE_COORDS[rep.name] ?? {};
    banner = `<section class="reveal-hero">
      <div class="reveal-left">
        <span class="eyebrow brass">Session Reveal · ${view.report.hands} Hands · Seed ${esc(view.report.seed)}</span>
        <h2>You were facing the ${esc(cap(rep.name))}.</h2>
        ${rep.guess ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="badge">Your Read: ${esc(cap(rep.guess))}</span>
          <span class="dim">→</span>
          <span class="badge ${rep.right ? 'badge-sage' : 'badge-brass'}">${rep.right ? '✓ Exact Match' : `Actual: ${esc(cap(rep.name))}`}</span>
        </div>` : ''}
        <div class="note-box" style="font-style:normal">
          <div class="eyebrow brass" style="margin-bottom:4px">How to beat ${esc(rep.name)}</div>
          <p style="margin:0;color:var(--ink)">${esc(rep.blurb ?? '')} ${esc(rep.counter ?? '')}</p>
        </div>
        <div class="page-actions">
          <button type="button" class="btn btn-primary" data-quick-start="mystery">New Mystery Session →</button>
          <button type="button" class="btn" data-quick-start="${esc(rep.name)}">Rematch ${esc(cap(rep.name))}</button>
        </div>
      </div>
      <div class="reveal-right">
        <div class="mod-head"><span class="eyebrow">Observed vs. Typical</span><span class="mono muted" style="font-size:11px">${rep.seen.hands}h sample</span></div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${[['Plays hands (VPIP)', rep.seen.plays, ref.vpip], ['Raises preflop (PFR)', rep.seen.raises, ref.pfr], ['Folds to bets', rep.seen.folds, ref.fold], ['Aggression', rep.seen.aggression, ref.agg]]
            .map(([lbl, obs, typ]) => `<div class="spot-row"><span>${lbl}</span><span class="mono"><b>${obs == null ? '–' : pct(obs)}</b> <span class="muted">vs ${typ ? pct(typ) : '–'}</span></span></div>`).join('')}
        </div>
        <div class="mono" style="font-size:12px;color:var(--ink-2)">
          Result <b class="${signCls(view.report.result)}">${esc(view.report.result_text)}</b> · Mistake Cost <b class="cost">${esc(view.report.given_up_text)}</b>
        </div>
      </div>
    </section>`;
  } else {
    banner = `<section class="reveal-hero">
      <div class="reveal-left">
        <span class="eyebrow brass">${o.hidden ? 'Active Investigation' : 'Active Sparring Partner'} · Hand ${view.hand_no}</span>
        <h2>${o.hidden ? 'Mystery Opponent Still Hidden' : `Sparring vs. ${esc(cap(o.label))}`}</h2>
        <p class="dim" style="margin:0">${o.hidden
          ? (o.seen?.read ? `Observed lines currently look ${esc(o.seen.read)}. Lock your read on the compass, then end the session whenever you are ready for the reveal.` : `Play at least 12 hands (${o.seen?.hands ?? 0} so far) to build a reliable statistical sample.`)
          : `${esc(o.blurb ?? '')} ${esc(o.counter ?? '')}`}</p>
        <div class="page-actions">
          <button type="button" class="btn btn-primary" data-nav="table">Return to Table →</button>
          ${view.kind === 'play' && view.phase !== 'over' ? '<button type="button" class="btn" data-do="end">End Session &amp; Reveal</button>' : ''}
        </div>
      </div>
      <div class="reveal-right">
        <div class="compass-wrap" style="min-height:155px">${compassSVG(o.seen, o.hidden ? null : o.label, o.profile ?? null)}</div>
      </div>
    </section>`;
  }

  const dna = (name) => {
    const c = ARCHETYPE_COORDS[name] ?? { vpip: 0.5, pfr: 0.5, fold: 0.5, agg: 0.5 };
    return `<span class="dna-bars" aria-hidden="true">
      <i style="height:${Math.round(c.vpip * 18)}px"></i>
      <i style="height:${Math.round(c.pfr * 18)}px"></i>
      <i style="height:${Math.round(c.fold * 18)}px"></i>
      <i style="height:${Math.round(c.agg * 18)}px"></i>
    </span>`;
  };

  const styleCards = styles.map((st) => `
    <div class="panel" style="justify-content:space-between;gap:10px">
      <div class="mod-head" style="margin:0">
        <h3 class="serif" style="margin:0;font-size:19px">${esc(cap(st.name))}</h3>
        ${dna(st.name)}
      </div>
      <p class="dim" style="margin:0;font-size:12.5px">${esc(st.blurb)}</p>
      <p style="margin:0;font-size:12px;color:var(--ink-2)"><b class="brass">Exploit:</b> ${esc(st.counter)}</p>
      <div><button type="button" class="btn btn-sm" data-quick-start="${esc(st.name)}">Spar vs. ${esc(cap(st.name))} →</button></div>
    </div>`).join('');

  const pastRows = s?.past?.length
    ? s.past.map((p) => `<div class="past-row">
        <span class="mono muted">#${p.no}</span>
        <span>${miniCards(p.cards)}</span>
        <span class="seat-pos ${p.button ? 'is-btn' : ''}">${p.button ? 'BTN' : 'BB'}</span>
        <span class="dots">${p.grades.map((g) => `<i class="dot grade-${g}" title="${g}"></i>`).join('')} ${p.shown ? `<span class="dim" style="margin-left:6px">vs ${miniCards(p.shown)}</span>` : ''}</span>
        <span class="mono ${signCls(p.net)}">${bb(p.net, true)}</span>
      </div>`).join('')
    : '<p class="dim" style="margin:8px 0">Completed hands in the current session will be logged here.</p>';

  const friendCards = S.friends.map((f) => {
    const conf = f.hands ? Math.round((f.hands / (f.hands + 15)) * 100) : null;
    return `<div class="panel" style="justify-content:space-between;gap:10px">
      <div class="mod-head" style="margin:0">
        <h3 class="serif" style="margin:0;font-size:18px">${esc(f.name)} <span class="brass">★</span></h3>
        <span class="dna-bars" aria-hidden="true">
          <i style="height:${Math.round(f.vpip * 18)}px"></i>
          <i style="height:${Math.round(f.pfr * 18)}px"></i>
          <i style="height:${Math.round(f.fold * 18)}px"></i>
          <i style="height:${Math.round(f.aggression * 18)}px"></i>
        </span>
      </div>
      <div class="mono muted" style="font-size:11px">VPIP ${pct(f.vpip)} · PFR ${pct(f.pfr)} · Fold ${pct(f.fold)} · Agg ${pct(f.aggression)}${conf ? ` · ${f.hands}h (${conf}%)` : ''}</div>
      ${f.note ? `<p class="dim" style="margin:0;font-size:12px">${esc(f.note)}</p>` : ''}
      <div class="page-actions">
        <button type="button" class="btn btn-primary btn-sm" data-spar-friend="${esc(f.id)}">Spar →</button>
        <button type="button" class="btn btn-sm" data-edit-friend="${esc(f.id)}">Edit</button>
        <button type="button" class="btn btn-sm btn-danger" data-del-friend="${esc(f.id)}">Delete</button>
      </div>
    </div>`;
  }).join('');

  put('view-opponents', `
    <div class="page-head">
      <div>
        <h1>Opponents &amp; Home-Game Friend Lab</h1>
        <p>Every built-in archetype and custom fitted friend publishes exact Bayesian tendencies so the coach computes true exploitative EV.</p>
      </div>
      <div class="page-actions">
        <button type="button" class="btn btn-primary" data-do="new-friend">+ Fit Home-Game Friend</button>
      </div>
    </div>
    ${banner}
    <span class="eyebrow">Core Home-Game Archetypes</span>
    <div class="grid-4">${styleCards}</div>
    <div class="mod-head" style="margin:4px 0 -6px">
      <span class="eyebrow">Home-Game Friend Lab · Custom Bayesian Profiles</span>
      <button type="button" class="btn btn-sm" data-do="new-friend">+ Create / Fit Profile</button>
    </div>
    <div class="grid-2">${friendCards || '<div class="panel"><p class="dim">No custom friends saved yet. Click "+ Fit Home-Game Friend" to build one from your home game.</p></div>'}</div>
    <section class="panel">
      <div class="mod-head"><span class="eyebrow">Current Session Ledger</span><span class="mono muted" style="font-size:11px">${s ? plural(s.hands, 'hand') : ''}</span></div>
      <div class="past-list">${pastRows}</div>
    </section>`);
}

function renderAuxPages(view) {
  if (S.page === 'hub') drawHub(view);
  else if (S.page === 'drills') drawDrills();
  else if (S.page === 'opponents') drawOpponents(view);
}

// ---- Dialogs, Settings, Import/Export -------------------------------------

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 4200);
}

function openNew() {
  if (!S.info) return;
  const kinds = [
    { name: 'mystery', blurb: 'One of the four archetypes chosen in secret. Read it on the 2D compass; revealed when the session ends.' },
    ...S.info.styles,
  ];
  $('new-opponents').innerHTML = kinds.map((k, i) =>
    `<label class="choice ${i === 0 ? 'choice-wide' : ''}"><input type="radio" name="opponent" value="${k.name}" ${i === 0 ? 'checked autofocus' : ''}>` +
    `<span><b>${cap(k.name)}</b><small>${esc(k.blurb.replace(/^A [^:]+: /, '').replace(/^./, (c) => c.toUpperCase()))}</small></span></label>`).join('');
  const playing = S.view?.kind === 'play' && S.view.phase !== 'over' && S.view.session.hands > 0;
  $('new-note').hidden = !playing;
  if (S.view?.kind === 'play' && S.view.mode) $('new-form').elements.mode.value = S.view.mode;
  $('dlg-new').showModal();
}

function randomSeed() {
  return crypto.getRandomValues(new BigUint64Array(1))[0].toString();
}

async function newSession({ opponent = 'mystery', custom = null, mode = (S.view?.kind === 'play' ? S.view.mode : 'teach'), stack = 100, seed = '' } = {}) {
  const chosen = String(seed).trim() || randomSeed();
  resetCoachState();
  S.reportOpened = false;
  setPage('table');
  const cmd = { cmd: 'new', seed: chosen, sid: `${chosen}-${Date.now().toString(36)}`, opponent, mode, stack: Number(stack) };
  if (opponent === 'custom' && custom) cmd.custom = custom;
  await run(cmd);
}

function updateFriendPreview() {
  const f = $('friend-form');
  const vpip = Number(f.elements.vpip.value) / 100;
  const pfr = Math.min(vpip, Number(f.elements.pfr.value) / 100);
  if (Number(f.elements.pfr.value) > Number(f.elements.vpip.value)) f.elements.pfr.value = f.elements.vpip.value;
  const fold = Number(f.elements.fold.value) / 100;
  const aggression = Number(f.elements.aggression.value) / 100;
  const bet_size = Number(f.elements.bet_size.value) / 100;
  $('val-vpip').textContent = pct(vpip);
  $('val-pfr').textContent = pct(pfr);
  $('val-fold').textContent = pct(fold);
  $('val-agg').textContent = pct(aggression);
  $('val-bet').textContent = `${Math.round(bet_size * 100)}% pot`;
  $('friend-compass').innerHTML = compassSVG(null, null, { vpip, pfr, fold, aggression, bet_size });
}

function openFriendModal(existing = null) {
  const f = $('friend-form');
  $('friend-title').textContent = existing ? `Edit ${existing.name}` : 'Fit a home-game friend';
  f.elements.id.value = existing?.id ?? '';
  f.elements.name.value = existing?.name ?? '';
  f.elements.note.value = existing?.note ?? '';
  f.elements.vpip.value = Math.round((existing?.vpip ?? 0.72) * 100);
  f.elements.pfr.value = Math.round((existing?.pfr ?? 0.24) * 100);
  f.elements.fold.value = Math.round((existing?.fold ?? 0.30) * 100);
  f.elements.aggression.value = Math.round((existing?.aggression ?? 0.32) * 100);
  f.elements.bet_size.value = Math.round((existing?.bet_size ?? 0.66) * 100);
  for (const id of ['obs-hands', 'obs-played', 'obs-raised', 'obs-faced', 'obs-folded', 'obs-bets', 'obs-calls']) {
    $(id).value = id === 'obs-hands' ? String(existing?.hands ?? 0) : '0';
  }
  $('obs-conf').textContent = existing?.hands
    ? `Fitted from ${existing.hands} logged hands (${Math.round((existing.hands / (existing.hands + 15)) * 100)}% confidence)`
    : 'Enter hand counts to apply Bayesian smoothing toward Solid prior';
  updateFriendPreview();
  $('dlg-friend').showModal();
}

function fitFriendFromObservations() {
  const num = (id) => Math.max(0, Number($(id).value) || 0);
  const h = num('obs-hands');
  const played = Math.min(h, num('obs-played'));
  const raised = Math.min(played, num('obs-raised'));
  const faced = num('obs-faced');
  const folded = Math.min(faced, num('obs-folded'));
  const bets = num('obs-bets');
  const calls = num('obs-calls');
  const prior = 10;
  const vpip = (played + prior * 0.60) / (h + prior);
  const pfr = Math.min(vpip, (raised + prior * 0.50) / (h + prior));
  const fold = (folded + 6 * 0.42) / (faced + 6);
  const agg = (bets + 6 * 0.52) / (bets + calls + 6);
  const f = $('friend-form');
  f.elements.vpip.value = Math.round(vpip * 100);
  f.elements.pfr.value = Math.round(pfr * 100);
  f.elements.fold.value = Math.round(fold * 100);
  f.elements.aggression.value = Math.round(agg * 100);
  const conf = Math.round((h / (h + 15)) * 100);
  $('obs-conf').textContent = `Fitted from ${plural(h, 'hand')} (${conf}% confidence) — sliders updated`;
  updateFriendPreview();
}

function sparFriend(id) {
  const friend = S.friends.find((f) => f.id === id);
  if (!friend) return;
  newSession({
    opponent: 'custom',
    custom: {
      name: friend.name,
      vpip: friend.vpip,
      pfr: friend.pfr,
      fold: friend.fold,
      aggression: friend.aggression,
      bet_size: friend.bet_size,
    },
  });
}

function reportHTML(r) {
  if (r.kind === 'drill') {
    return `<div class="kpi-val brass">${r.correct} of ${r.spots} spots played well</div>
      <p class="dim">Play more hands and the drill automatically follows your costliest newest mistakes.</p>`;
  }
  let html = `<div class="grid-2">
    <div class="kpi-card"><span class="eyebrow">Result</span><div class="kpi-val ${signCls(r.result)}">${esc(r.result_text.replace('-', '−'))}</div><div class="kpi-sub">over ${plural(r.hands, 'hand')}</div></div>
    ${r.coached ? `<div class="kpi-card"><span class="eyebrow">Mistake Cost</span><div class="kpi-val cost">${esc(r.given_up_text)}</div><div class="kpi-sub">${r.per_100 != null ? `${Math.round(r.per_100)} bb/100` : ''}</div></div>` : ''}
  </div>`;
  if (r.opponent) {
    const o = r.opponent;
    html += `<div class="note-box" style="margin-top:12px;font-style:normal">
      <div class="eyebrow brass">Mystery Opponent Revealed</div>
      <div class="serif" style="font-size:22px;margin:4px 0;color:var(--ink)">${esc(cap(o.name))}</div>
      <p style="margin:0 0 6px;color:var(--ink-2)">${esc(o.blurb ?? '')} ${esc(o.counter ?? '')}</p>
      ${o.guess ? `<p style="margin:0" class="${o.right ? 'pos' : 'neg'}"><b>You read ${esc(cap(o.guess))}: ${o.right ? 'Right!' : 'Not this time.'}</b></p>` : ''}
    </div>`;
  }
  const summaryText = S.summaryId != null
    ? (S.streams.get(S.summaryId) ?? S.view?.feed.find((i) => i.id === S.summaryId)?.text ?? '')
    : '';
  const summaryLabel = (S.summaryId != null && S.coachLabels.get(S.summaryId)) || activeCoach(S.settings).shortModel;
  html += `<div class="log-card is-coach" id="report-coach" style="margin-top:12px" ${summaryText ? '' : 'hidden'}>` +
    `${summaryText ? `<div class="eyebrow brass" style="margin-bottom:4px">${esc(summaryLabel)} Summary</div>${esc(summaryText)}` : ''}</div>`;
  return html;
}

function openReport() {
  const r = S.view?.report;
  if (!r) return;
  S.reportOpened = true;
  $('report-title').textContent = r.kind === 'drill' ? 'Drill complete' : 'Session report';
  $('report-body').innerHTML = reportHTML(r);
  $('report-actions').innerHTML = r.kind === 'drill'
    ? `<button type="submit" value="back" class="btn btn-primary" autofocus>Back to table</button>`
    : `<button type="submit" value="opponents" class="btn">Full Reveal</button>
       <button type="submit" value="drill" class="btn">Drill leaks</button>
       <button type="submit" value="new" class="btn btn-primary" autofocus>New session →</button>`;
  $('dlg-report').showModal();
  if (r.kind === 'play' && r.coached && activeCoach(S.settings).configured && S.summaryId == null) explain('summary');
}

async function startDrill(filterKey = null, singleSpot = null) {
  if (!S.info) return;
  const all = lifetime(filterKey);
  const chosen = singleSpot ? [singleSpot] : all.spots;
  if (!chosen.length) return toast('Finish a few coached hands first to build drill spots.');
  resetCoachState();
  S.reportOpened = false;
  toast('Loading drill spots…');
  setPage('table');
  await run({ cmd: 'drill', spots: chosen.map(({ rec, i }) => ({ rec, i })) });
}

async function resume() {
  resetCoachState();
  S.reportOpened = false;
  const save = load(STORE.save, null);
  if (save) {
    S.history = await hands.all();
    const mine = S.history.filter((e) => e.sid === save.sid).slice(-save.hands_done);
    const reply = await run({ cmd: 'restore', save, hands: mine }, { quiet: true });
    if (!reply.error || reply.crashed || S.elsewhere) return;
    store(STORE.save, null);
    toast(`Your saved session could not be resumed (${reply.error}), so a new one started.`);
  }
  await newSession();
}

let settingsDraft = null;
const fetchedModels = new Map();
let testController = null;
let testSeq = 0;

function abortModelTest() {
  testSeq++;
  if (testController) {
    testController.abort();
    testController = null;
  }
  if ($('llm-test')) $('llm-test').disabled = false;
  if ($('llm-fetch-link')) $('llm-fetch-link').disabled = false;
}

function syncDraftFromInputs() {
  if (!settingsDraft) return;
  const form = $('settings-form');
  const p = settingsDraft.provider;
  settingsDraft.providers[p].key = form.elements.apiKey.value.trim();
  settingsDraft.providers[p].model = form.elements.model.value.trim();
}

function setLlmStatus(kind, message) {
  const el = $('llm-status');
  el.className = `llm-status${kind === 'ok' ? ' is-ok' : kind === 'err' ? ' is-err' : ''}`;
  el.textContent = message;
  el.hidden = !message;
}

function updateScopeBadge() {
  const remembered = $('llm-remember').checked;
  const badge = $('llm-scope-badge');
  badge.textContent = remembered ? 'Saved in browser' : 'Session-only';
  badge.classList.toggle('is-persisted', remembered);
}

function updateClearLinks() {
  if (!settingsDraft) return;
  const p = settingsDraft.provider;
  const activeKey = Boolean(settingsDraft.providers[p].key.trim());
  const otherKeys = PROVIDER_ORDER.filter((id) =>
    id !== p && Boolean(S.settings.providers[id]?.key.trim() || settingsDraft.providers[id]?.key.trim())).length;
  $('llm-key-clear').hidden = !activeKey;
  $('llm-clear-all').hidden = otherKeys === 0;
}

function getCachedModels(providerId, cfg) {
  const cached = fetchedModels.get(providerId);
  if (!cached) return [];
  return cached.key === String(cfg?.key ?? '').trim() ? cached.models : [];
}

function updateModelSelectionState(providerId, currentModel) {
  const meta = PROVIDERS[providerId];
  const effective = currentModel || meta.defaultModel;
  for (const card of $('llm-presets').querySelectorAll('[data-preset-model]')) {
    const active = card.dataset.presetModel === effective;
    card.classList.toggle('is-active', active);
    card.setAttribute('aria-pressed', String(active));
  }
  const select = $('llm-fetched-select');
  if (!select.hidden) {
    const hasMatch = [...select.options].some((o) => o.value && o.value === effective);
    select.value = hasMatch ? effective : '';
  }
}

function renderModelOptions(providerId, currentModel) {
  const meta = PROVIDERS[providerId];
  const cfg = settingsDraft?.providers?.[providerId];
  const live = getCachedModels(providerId, cfg);
  const effective = currentModel || meta.defaultModel;
  const seen = new Set();
  const options = [];
  for (const item of [...meta.presets, ...live]) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    options.push(item);
  }

  const grid = $('llm-presets');
  grid.style.setProperty('--cols', meta.presets.length === 4 ? '2' : '3');
  grid.innerHTML = meta.presets.map((p) => {
    const active = effective === p.id;
    return `<button type="button" class="model-card ${active ? 'is-active' : ''}" aria-pressed="${active}" data-preset-model="${esc(p.id)}">` +
      `<span class="model-card-top"><span class="model-card-tag">${esc(p.note)}</span><span class="model-card-dot" aria-hidden="true"></span></span>` +
      `<span class="model-card-name">${esc(p.label)}</span></button>`;
  }).join('');

  $('llm-model-list').innerHTML = options.map((m) =>
    `<option value="${esc(m.id)}">${esc(m.label !== m.id ? m.label : '')}</option>`).join('');

  const select = $('llm-fetched-select');
  if (live.length) {
    const hasCurrent = live.some((m) => m.id === effective);
    select.innerHTML = `<option value="">Choose from ${live.length} live models…</option>` +
      live.map((m) => `<option value="${esc(m.id)}" ${m.id === effective ? 'selected' : ''}>${esc(m.label !== m.id ? `${m.label} (${m.id})` : m.id)}</option>`).join('');
    if (!hasCurrent) select.value = '';
    select.hidden = false;
  } else {
    select.hidden = true;
    select.innerHTML = '';
  }
}

function updateProviderTabs() {
  if (!settingsDraft) return;
  const p = settingsDraft.provider;
  const container = $('llm-providers');
  if (!container.children.length) {
    container.innerHTML = PROVIDER_ORDER.map((id) =>
      `<button type="button" role="tab" class="provider-tab" data-provider="${id}" aria-selected="false" tabindex="-1"></button>`).join('');
  }
  for (const btn of container.querySelectorAll('[data-provider]')) {
    const id = btn.dataset.provider;
    const pm = PROVIDERS[id];
    const ready = Boolean(settingsDraft.providers[id].key.trim());
    const selected = id === p;
    btn.setAttribute('aria-selected', String(selected));
    btn.tabIndex = selected ? 0 : -1;
    btn.innerHTML = `${ready ? '<span class="provider-dot" aria-hidden="true"></span>' : ''}${esc(pm.short)}${ready ? '<span class="sr-only"> (configured)</span>' : ''}`;
  }
}

function renderSettingsProvider({ focusTab = false } = {}) {
  if (!settingsDraft) return;
  const p = settingsDraft.provider;
  const meta = PROVIDERS[p];
  const cfg = settingsDraft.providers[p];

  updateProviderTabs();
  if (focusTab) $('llm-providers').querySelector(`[data-provider="${p}"]`)?.focus();

  const keyInput = $('llm-key');
  keyInput.type = 'password';
  keyInput.value = cfg.key;
  keyInput.placeholder = meta.keyPlaceholder;
  $('llm-key-label').textContent = `${meta.name} API key`;
  $('llm-host-pill').textContent = meta.host;
  $('llm-key-toggle').setAttribute('aria-pressed', 'false');
  $('llm-key-toggle').setAttribute('aria-label', 'Show API key');
  $('llm-key-toggle').title = 'Show API key';

  const modelInput = $('llm-model');
  modelInput.value = cfg.model;
  modelInput.placeholder = meta.defaultModel;

  renderModelOptions(p, cfg.model);
  updateClearLinks();
  updateScopeBadge();
  setLlmStatus('', '');
}

function openSettings() {
  abortModelTest();
  const form = $('settings-form');
  form.elements.fourColour.checked = S.settings.fourColour;
  form.elements.fast.checked = S.settings.fast;
  form.elements.rememberKey.checked = S.settings.rememberKey;
  settingsDraft = {
    provider: S.settings.provider,
    providers: structuredClone(S.settings.providers),
  };
  renderSettingsProvider();
  $('data-note').textContent = `${plural(S.history.length, 'hand')} in IndexedDB`;
  $('dlg-settings').showModal();
}

function exportHands() {
  const blob = new Blob([S.history.map((e) => JSON.stringify(e)).join('\n') + '\n'], { type: 'application/x-ndjson' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'poker-hands.jsonl';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function importHands(file) {
  if (!S.info || S.elsewhere || S.busy) return;
  if (file.size > MAX_IMPORT_BYTES) {
    toast('That file is too large to import (max 10 MB).');
    return;
  }
  S.busy++;
  app.classList.add('busy');
  try {
    S.history = await hands.all();
    const seen = new Set(S.history.map((e) => `${e.sid}:${e.no}`));
    const candidates = [];
    let rejected = 0;
    for (const line of (await file.text()).split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        const ok = entry && typeof entry === 'object' &&
          typeof entry.rec === 'string' && entry.rec.length <= MAX_REC_BYTES &&
          typeof entry.sid === 'string' && entry.sid.length > 0 && entry.sid.length <= 128 &&
          Number.isInteger(entry.no) && entry.no >= 0 &&
          Number.isInteger(entry.mine) && entry.mine >= 0 &&
          Array.isArray(entry.dec) && entry.dec.length <= MAX_DEC_PER_HAND &&
          entry.dec.every((d) => d && typeof d === 'object' &&
            STREETS.includes(d.street) &&
            Number.isFinite(d.loss) && d.loss >= 0 && d.loss <= MAX_DEC_LOSS &&
            Number.isInteger(d.grade) && d.grade >= 0 && d.grade < S.info.grades.length &&
            (d.leak == null || (Number.isInteger(d.leak) && d.leak >= 0 && d.leak < S.info.leaks.length)));
        if (!ok) {
          rejected++;
          continue;
        }
        if (!seen.has(`${entry.sid}:${entry.no}`)) {
          seen.add(`${entry.sid}:${entry.no}`);
          candidates.push({
            sid: entry.sid,
            no: entry.no,
            mine: entry.mine,
            rec: entry.rec,
            dec: entry.dec.map((d) => ({ street: d.street, grade: d.grade, loss: d.loss, leak: d.leak ?? null })),
          });
        }
      } catch {
        rejected++;
      }
    }
    const toVerify = candidates.slice(-HISTORY_KEPT);
    let added = [];
    if (toVerify.length) {
      const reply = await send({ cmd: 'verify', records: toVerify.map((e) => e.rec) });
      if (reply.crashed) {
        await restartEngine();
        return;
      }
      if (reply.dropped) return;
      if (Array.isArray(reply.valid)) {
        added = toVerify.filter((_, i) => reply.valid[i] === true);
        rejected += toVerify.length - added.length;
      } else {
        rejected += toVerify.length;
      }
    }
    if (added.length) {
      try {
        await hands.add(added, HISTORY_KEPT);
        tabs?.postMessage({ hands: true });
      } catch { toast('Could not write imported hands.'); }
      S.history = await hands.all();
    }
    const note = rejected ? ` (${plural(rejected, 'invalid hand')} skipped)` : '';
    toast(added.length ? `${plural(added.length, 'hand')} imported${note}.` : `No valid new hands in that file${note}.`);
    if (S.view) renderAuxPages(S.view);
  } finally {
    S.busy--;
    app.classList.toggle('busy', S.busy > 0);
  }
}

// ---- BYOK AI Coach streaming ----------------------------------------------

let talking = Promise.resolve();
let streamController = null;
let sessionEpoch = 0;
let streamEpoch = 0;

function abortCoachStream() {
  streamEpoch++;
  if (streamController) {
    streamController.abort();
    streamController = null;
  }
}

function resetCoachState() {
  sessionEpoch++;
  abortCoachStream();
  S.coachLabels.clear();
  S.streams.clear();
  S.summaryId = null;
}

function explain(kind, text = '', review = undefined) {
  if (!activeCoach(S.settings).configured) return;
  const mySession = sessionEpoch;
  const myStream = streamEpoch;
  talking = talking.then(async () => {
    if (mySession !== sessionEpoch || myStream !== streamEpoch) return;
    const coach = activeCoach(S.settings);
    if (!coach.configured) return;
    const reply = await run({ cmd: 'chat', kind, text, review });
    const chat = reply.chat;
    if (!chat || mySession !== sessionEpoch) return;
    if (myStream !== streamEpoch) {
      await run({ cmd: 'chat_fail', id: chat.id, error: 'cancelled' }, { quiet: true });
      return;
    }
    S.coachLabels.set(chat.id, coach.shortModel);
    if (kind === 'summary') S.summaryId = chat.id;
    const controller = new AbortController();
    streamController = controller;
    const onText = (soFar) => {
      if (mySession !== sessionEpoch || myStream !== streamEpoch) return;
      S.streams.set(chat.id, soFar);
      const targets = document.querySelectorAll(`[data-stream-id="${chat.id}"]`);
      if (targets.length) {
        const sc = $('feed-scroll');
        const pinned = sc ? (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60) : false;
        for (const el of targets) el.textContent = soFar;
        if (pinned && sc) sc.scrollTop = sc.scrollHeight;
      } else if (S.view && !document.activeElement?.matches('.ask-form input')) {
        drawSpectrum(S.view);
        drawInspector(S.view);
      }
      const slot = $('report-coach');
      if (kind === 'summary' && slot && S.summaryId === chat.id) {
        slot.hidden = false;
        slot.innerHTML = `<div class="eyebrow brass" style="margin-bottom:4px">${esc(coach.shortModel)} Summary</div>${esc(soFar)}`;
      }
    };
    try {
      const full = await askLLM({
        provider: coach.provider,
        key: coach.key,
        model: coach.model,
        signal: controller.signal,
        ...chat,
      }, onText);
      S.streams.delete(chat.id);
      if (mySession !== sessionEpoch) return;
      if (myStream !== streamEpoch) {
        await run({ cmd: 'chat_fail', id: chat.id, error: 'cancelled' }, { quiet: true });
        return;
      }
      await run({ cmd: 'chat_done', id: chat.id, text: full });
    } catch (error) {
      S.streams.delete(chat.id);
      if (mySession !== sessionEpoch) return;
      if (error?.name === 'AbortError' || myStream !== streamEpoch) {
        await run({ cmd: 'chat_fail', id: chat.id, error: 'cancelled' }, { quiet: true });
        return;
      }
      await run({ cmd: 'chat_fail', id: chat.id, error: error.message });
    } finally {
      if (streamController === controller) streamController = null;
    }
  }).catch((error) => toast(String(error)));
}

// ---- Actions & Events -----------------------------------------------------

async function act(action) {
  const view = S.view;
  if (S.busy || view?.phase !== 'hero') return;
  const cmd = { cmd: 'act', action };
  if (action === 'raise') {
    if (!view.legal.raise) return;
    cmd.amount = S.bet;
  }
  if ((action === 'fold' || action === 'call') && view.legal.to_call === 0) return;
  if (action === 'check' && view.legal.to_call > 0) return;
  const reply = await run(cmd);
  const last = reply.view?.feed.at(-1);
  const review = reply.view?.feed.findLast((i) => i.kind === 'review');
  if (!reply.error && activeCoach(S.settings).configured && review?.detail === 'full' && (last === review || reply.view.kind === 'drill' || last?.kind === 'hand')) {
    explain('review', '', review.id);
  }
}

async function doIt(what) {
  switch (what) {
    case 'next':
      if (!S.busy && S.view?.phase === 'next') await run({ cmd: 'next' });
      break;
    case 'peek':
      S.showNumbers = !S.showNumbers;
      if (S.view) draw(S.view);
      break;
    case 'skip':
      if (!S.busy) await run({ cmd: 'skip' });
      break;
    case 'new': openNew(); break;
    case 'new-friend': openFriendModal(); break;
    case 'drill': await startDrill(); break;
    case 'settings': openSettings(); break;
    case 'help': $('dlg-help').showModal(); break;
    case 'report': openReport(); break;
    case 'back': await resume(); break;
    case 'end':
      if (S.view?.phase === 'over') openReport();
      else if (S.view) await run({ cmd: 'end' });
      break;
    default:
  }
}

async function answer(choice) {
  const quiz = S.view?.feed.find((i) => i.id === S.view.quiz);
  if (S.busy || !quiz || choice >= quiz.choices.length) return;
  await run({ cmd: 'answer', choice });
}

document.addEventListener('click', (event) => {
  if (event.target.id === 'drills-export') return exportHands();
  if (event.target.id === 'drills-import') return $('import-file').click();
  const el = event.target.closest('[data-act],[data-do],[data-answer],[data-amount],[data-nav],[data-lens],[data-mode],[data-spectab],[data-insptab],[data-rangetab],[data-quick],[data-quick-start],[data-spar-friend],[data-edit-friend],[data-del-friend],[data-drill-leak],[data-drill-one],[data-provider],[data-preset-model],[data-close]');
  if (!el || el.disabled) return;
  if ('close' in el.dataset) return el.closest('dialog').close();
  if (el.closest('#menu')) $('menu').close();
  if (el.dataset.provider && settingsDraft) {
    abortModelTest();
    syncDraftFromInputs();
    settingsDraft.provider = el.dataset.provider;
    renderSettingsProvider({ focusTab: true });
  } else if (el.dataset.presetModel && settingsDraft) {
    $('llm-model').value = el.dataset.presetModel;
    syncDraftFromInputs();
    updateModelSelectionState(settingsDraft.provider, el.dataset.presetModel);
    updateProviderTabs();
  } else if (el.dataset.nav) setPage(el.dataset.nav);
  else if (el.dataset.lens) setLens(el.dataset.lens);
  else if (el.dataset.mode) run({ cmd: 'mode', mode: el.dataset.mode });
  else if (el.dataset.spectab) { S.spectrumTab = el.dataset.spectab; if (S.view) drawSpectrum(S.view); }
  else if (el.dataset.insptab) { S.inspectorTab = el.dataset.insptab; if (S.view) drawInspector(S.view); }
  else if (el.dataset.rangetab) { S.rangeTab = el.dataset.rangetab; if (S.view) drawInspector(S.view); }
  else if (el.dataset.quick) {
    if (!activeCoach(S.settings).configured) return openSettings();
    S.inspectorTab = 'log';
    if (S.view) drawInspector(S.view);
    explain('free', el.dataset.quick);
  } else if (el.dataset.quickStart) newSession({ opponent: el.dataset.quickStart, ...(el.dataset.quickMode ? { mode: el.dataset.quickMode } : {}) });
  else if (el.dataset.sparFriend) sparFriend(el.dataset.sparFriend);
  else if (el.dataset.editFriend) openFriendModal(S.friends.find((f) => f.id === el.dataset.editFriend));
  else if (el.dataset.delFriend) {
    S.friends = S.friends.filter((f) => f.id !== el.dataset.delFriend);
    store(STORE.friends, S.friends);
    if (S.view) renderAuxPages(S.view);
  } else if (el.dataset.drillLeak) startDrill(el.dataset.drillLeak);
  else if (el.dataset.drillOne != null) {
    const spot = lifetime().spots[Number(el.dataset.drillOne)];
    if (spot) startDrill(null, spot);
  } else if (el.dataset.act) act(el.dataset.act);
  else if (el.dataset.do) doIt(el.dataset.do);
  else if (el.dataset.answer != null) answer(Number(el.dataset.answer));
  else if (el.dataset.amount != null) setBet(Number(el.dataset.amount));
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'bet-slider') setBet(Number(event.target.value), 'slider');
  if (event.target.id === 'bet-input' && event.target.value !== '') {
    setBet(Number(event.target.value) * S.view.bb, 'input');
  }
  if (event.target.closest('#friend-form') && event.target.type === 'range') updateFriendPreview();
  if (event.target.id === 'llm-key' && settingsDraft) {
    abortModelTest();
    syncDraftFromInputs();
    fetchedModels.delete(settingsDraft.provider);
    renderModelOptions(settingsDraft.provider, settingsDraft.providers[settingsDraft.provider].model);
    updateProviderTabs();
    updateClearLinks();
    setLlmStatus('', '');
  }
  if (event.target.id === 'llm-model' && settingsDraft) {
    syncDraftFromInputs();
    updateModelSelectionState(settingsDraft.provider, event.target.value.trim());
  }
});

document.addEventListener('change', (event) => {
  if (event.target.id === 'bet-input') setBet(S.bet);
  if (event.target.id === 'mode-mobile') run({ cmd: 'mode', mode: event.target.value });
  if (event.target.id === 'guess-select') run({ cmd: 'guess', style: event.target.value });
  if (event.target.id === 'llm-remember') updateScopeBadge();
  if (event.target.id === 'llm-fetched-select' && event.target.value && settingsDraft) {
    $('llm-model').value = event.target.value;
    syncDraftFromInputs();
    updateModelSelectionState(settingsDraft.provider, event.target.value);
  }
});

document.addEventListener('submit', (event) => {
  if (!event.target.matches('.ask-form')) return;
  event.preventDefault();
  const input = event.target.elements.question;
  const text = input?.value.trim().replace(/^\//, '').trim();
  if (!text) return;
  if (!activeCoach(S.settings).configured) return openSettings();
  input.value = '';
  S.inspectorTab = 'log';
  if (S.view) drawInspector(S.view);
  explain('free', text);
});

$('dlg-new').addEventListener('close', (event) => {
  const dialog = event.target;
  if (dialog.returnValue === 'start') newSession(Object.fromEntries(new FormData($('new-form'))));
  dialog.returnValue = '';
});
$('obs-fit').addEventListener('click', fitFriendFromObservations);
$('dlg-friend').addEventListener('close', (event) => {
  const val = event.target.returnValue;
  event.target.returnValue = '';
  if (val !== 'save' && val !== 'spar') return;
  const f = $('friend-form');
  const name = f.elements.name.value.trim();
  if (!name) return;
  const id = f.elements.id.value || `friend-${Date.now().toString(36)}`;
  const profile = {
    id,
    name: name.slice(0, 32),
    note: f.elements.note.value.trim().slice(0, 64),
    hands: Math.max(0, Number($('obs-hands').value) || 0),
    vpip: Number(f.elements.vpip.value) / 100,
    pfr: Math.min(Number(f.elements.vpip.value), Number(f.elements.pfr.value)) / 100,
    fold: Number(f.elements.fold.value) / 100,
    aggression: Number(f.elements.aggression.value) / 100,
    bet_size: Number(f.elements.bet_size.value) / 100,
  };
  const idx = S.friends.findIndex((x) => x.id === id);
  if (idx >= 0) S.friends[idx] = profile;
  else S.friends.unshift(profile);
  store(STORE.friends, S.friends);
  if (val === 'spar') sparFriend(id);
  else if (S.view) renderAuxPages(S.view);
});
$('dlg-report').addEventListener('close', (event) => {
  const v = event.target.returnValue;
  event.target.returnValue = '';
  if (v === 'new') openNew();
  else if (v === 'drill') startDrill();
  else if (v === 'back') resume();
  else if (v === 'opponents') setPage('opponents');
});
$('llm-providers').addEventListener('keydown', (event) => {
  if (!settingsDraft || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  abortModelTest();
  syncDraftFromInputs();
  const idx = PROVIDER_ORDER.indexOf(settingsDraft.provider);
  const nextIdx = event.key === 'Home' ? 0
    : event.key === 'End' ? PROVIDER_ORDER.length - 1
    : (idx + (event.key === 'ArrowRight' ? 1 : -1) + PROVIDER_ORDER.length) % PROVIDER_ORDER.length;
  settingsDraft.provider = PROVIDER_ORDER[nextIdx];
  renderSettingsProvider({ focusTab: true });
});
$('llm-key-toggle').addEventListener('click', () => {
  const input = $('llm-key');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  const btn = $('llm-key-toggle');
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? 'Hide API key' : 'Show API key');
  btn.title = show ? 'Hide API key' : 'Show API key';
});
$('llm-key-clear').addEventListener('click', () => {
  if (!settingsDraft) return;
  abortModelTest();
  const p = settingsDraft.provider;
  const hadActiveSavedKey = p === S.settings.provider && Boolean(S.settings.providers[p].key.trim());
  if (hadActiveSavedKey) abortCoachStream();
  const input = $('llm-key');
  input.value = '';
  settingsDraft.providers[p].key = '';
  S.settings.providers[p].key = '';
  fetchedModels.delete(p);
  const anyLeft = PROVIDER_ORDER.some((id) => S.settings.providers[id].key.trim());
  if (!anyLeft) {
    S.settings.rememberKey = false;
    $('settings-form').elements.rememberKey.checked = false;
  }
  if (persistApiKeys(S.settings.providers, S.settings.rememberKey)) {
    toast(`${PROVIDERS[p].short} API key cleared from this browser.`);
  }
  renderSettingsProvider();
  if (S.view) draw(S.view);
  input.focus();
});
$('llm-clear-all').addEventListener('click', () => {
  if (!settingsDraft) return;
  abortModelTest();
  abortCoachStream();
  for (const id of PROVIDER_ORDER) {
    settingsDraft.providers[id].key = '';
    S.settings.providers[id].key = '';
    fetchedModels.delete(id);
  }
  S.settings.rememberKey = false;
  $('settings-form').elements.rememberKey.checked = false;
  if (persistApiKeys(S.settings.providers, false)) {
    toast('All saved API keys cleared from this browser.');
  }
  renderSettingsProvider();
  if (S.view) draw(S.view);
});
async function verifyAndFetchModels() {
  if (!settingsDraft) return;
  abortModelTest();
  syncDraftFromInputs();
  const provider = settingsDraft.provider;
  const cfg = settingsDraft.providers[provider];
  const seq = ++testSeq;
  const controller = new AbortController();
  testController = controller;
  $('llm-test').disabled = true;
  $('llm-fetch-link').disabled = true;
  setLlmStatus('', 'Contacting provider…');
  try {
    const models = await fetchModels({ provider, key: cfg.key, signal: controller.signal });
    if (seq !== testSeq || !$('dlg-settings').open || settingsDraft?.provider !== provider) return;
    fetchedModels.set(provider, { key: cfg.key.trim(), models });
    renderModelOptions(provider, cfg.model);
    updateProviderTabs();
    setLlmStatus('ok', `✓ Connected · ${plural(models.length, 'model')} available`);
  } catch (error) {
    if (error?.name === 'AbortError' || seq !== testSeq || !$('dlg-settings').open || settingsDraft?.provider !== provider) return;
    setLlmStatus('err', error.message);
  } finally {
    if (testController === controller) testController = null;
    if (seq === testSeq) {
      $('llm-test').disabled = false;
      $('llm-fetch-link').disabled = false;
    }
  }
}
$('llm-test').addEventListener('click', verifyAndFetchModels);
$('llm-fetch-link').addEventListener('click', verifyAndFetchModels);
$('dlg-settings').addEventListener('close', (event) => {
  abortModelTest();
  const save = event.target.returnValue === 'save';
  event.target.returnValue = '';
  const draft = settingsDraft;
  settingsDraft = null;
  if (!save || !draft) return;
  const form = $('settings-form');
  const p = draft.provider;
  draft.providers[p].key = form.elements.apiKey.value.trim();
  draft.providers[p].model = form.elements.model.value.trim();
  const normalized = normalizeSettings({
    fourColour: form.elements.fourColour.checked,
    fast: form.elements.fast.checked,
    provider: draft.provider,
    providers: draft.providers,
  });
  const anyKey = PROVIDER_ORDER.some((id) => normalized.providers[id].key.trim());
  const rememberKey = Boolean(anyKey && form.elements.rememberKey.checked);
  const prevCoach = activeCoach(S.settings);
  S.settings = { ...normalized, rememberKey };
  const nextCoach = activeCoach(S.settings);
  if (prevCoach.provider !== nextCoach.provider || prevCoach.key !== nextCoach.key || prevCoach.model !== nextCoach.model) {
    abortCoachStream();
  }
  store(STORE.settings, {
    fourColour: S.settings.fourColour,
    fast: S.settings.fast,
    provider: S.settings.provider,
    providers: stripProviderKeys(S.settings.providers),
  });
  persistApiKeys(S.settings.providers, rememberKey);
  if (S.view) draw(S.view);
});
$('dlg-elsewhere').addEventListener('cancel', (e) => e.preventDefault());
$('dlg-elsewhere').addEventListener('close', () => location.reload());
$('export').addEventListener('click', exportHands);
$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', (e) => {
  const [file] = e.target.files;
  if (file) importHands(file);
  e.target.value = '';
});
$('clear').addEventListener('click', (event) => {
  const button = event.currentTarget;
  if (button.dataset.sure !== 'yes') {
    button.dataset.sure = 'yes';
    button.textContent = 'Really delete?';
    setTimeout(() => { button.dataset.sure = ''; button.textContent = 'Delete all'; }, 4000);
    return;
  }
  S.history = [];
  hands.clear().catch(() => {});
  tabs?.postMessage({ hands: true });
  store(STORE.save, null);
  $('dlg-settings').close();
  newSession();
});

const unfocus = () => requestAnimationFrame(() => {
  if (!document.querySelector('dialog[open]')) document.activeElement?.blur();
});
for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', unfocus);
$('menu-button').addEventListener('click', () => $('menu').showModal());

if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, d) => {
    const r = d.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const d of document.querySelectorAll('dialog[closedby="any"]')) {
    let downOutside = false;
    d.addEventListener('pointerdown', (e) => { downOutside = outside(e, d); });
    d.addEventListener('pointerup', (e) => { if (downOutside && outside(e, d)) d.close(); });
  }
}

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const typing = event.target.closest('input:not([type=range]), textarea, select');
  if (typing) {
    if (event.key === 'Escape') event.target.blur();
    if (event.key === 'Enter' && event.target.id === 'bet-input') {
      event.target.blur();
      act('raise');
    }
    return;
  }
  if (document.querySelector('dialog[open]') || !S.view || S.page !== 'table') return;
  const view = S.view;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const quiz = view.quiz != null;
  const raise = view.phase === 'hero' ? view.legal?.raise : null;
  const done = () => event.preventDefault();

  if (/^[1-9]$/.test(key)) {
    const n = Number(key) - 1;
    if (quiz) answer(n);
    else if (raise && raise.presets[n]) setBet(raise.presets[n].amount);
    return done();
  }
  switch (key) {
    case 'f': act('fold'); break;
    case 'c': case 'x': case 'k': act(view.legal?.to_call > 0 ? 'call' : 'check'); break;
    case 'r': case 'b': act('raise'); break;
    case 'a': if (raise) setBet(raise.max); break;
    case 'ArrowLeft': case '-': if (raise) setBet(S.bet - raise.step); break;
    case 'ArrowRight': case '+': case '=': if (raise) setBet(S.bet + raise.step); break;
    case 'ArrowDown': if (raise) setBet(S.bet - raise.step * 4); break;
    case 'ArrowUp': if (raise) setBet(S.bet + raise.step * 4); break;
    case ' ': case 'Enter':
      if (event.target.closest('button, a, summary')) return;
      doIt('next');
      break;
    case 'Escape': if (quiz) doIt('skip'); break;
    case 'n': if (view.mode !== 'off') doIt('peek'); break;
    case 'd':
      if (view.phase === 'hero' && view.last_review_id != null) {
        S.spectrumTab = S.spectrumTab === 'autopsy' ? 'auto' : 'autopsy';
        setLens('decide');
        drawSpectrum(view);
      } else {
        S.inspectorTab = S.inspectorTab === 'log' ? 'range' : 'log';
        setLens(S.inspectorTab === 'log' ? 'range' : 'decide');
        drawInspector(view);
      }
      break;
    case '/': case 't':
      if (view.mode === 'off') break;
      {
        const visibleAsk = [...document.querySelectorAll('.ask-form input')].find((el) => el.offsetParent !== null);
        if (visibleAsk) {
          visibleAsk.focus();
        } else {
          S.inspectorTab = 'log';
          setLens('range');
          drawInspector(view);
          document.querySelector('#mod-inspector .ask-form input')?.focus();
        }
      }
      break;
    case '?': case 'h': doIt('help'); break;
    default: return;
  }
  done();
});

// ---- boot -----------------------------------------------------------------

async function moveOldHands() {
  const old = load(STORE.history, null);
  if (!Array.isArray(old) || !(await hands.lasting())) return;
  try {
    await hands.add(old, HISTORY_KEPT);
    store(STORE.history, null);
  } catch { /* retry next load */ }
}

async function start() {
  startEngine();
  await moveOldHands();
  S.history = await hands.all();
  try {
    await engineReady;
  } catch (error) {
    $('loading').innerHTML = `<p><b>The instrument could not start.</b></p><p class="dim">${esc(error.message)}</p>` +
      `<p class="dim">Requires WebAssembly and module workers over http(s).</p>`;
    return;
  }
  S.info = (await send({ cmd: 'info' })).info;
  await resume();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

start();
