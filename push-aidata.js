#!/usr/bin/env node
/* =====================================================================
 * push-aidata.js — 高AP投放通知【完全独立版】（2026-12-02）
 *
 * 【和老 push.js 的根本区别】
 *   老版读主系统看板 /api/snapshot 拿"别人算好的 AP"；本版**直连 aidata**
 *   两张原始表，自己按主系统同一套口径算 AP。取数不依赖看板、不碰 kfadmin，
 *   也不需要沙箱先唤醒 —— kf Cookie 怎么过期都无关。看板仅用于可选的跨通道去重。
 *
 * 【口径与主系统逐行对齐（来源：server/sources/backend.js + lib/metrics.js）】
 *   · 计划名 = channel_name，计划编码 = from_channel
 *   · 充值归集：付费流水 receiver_channel = from_channel；默认 cohort
 *     （receiver_reg_date === 付费日），可用 AIDATA_RECHARGE_BASIS=all 切全口径
 *   · AP = recharge / payUsers，payUsers<=0 视为不可用（apOf 语义，不取整）
 *   · 渠道白名单 8 个 + 显式排除 3 个（deny 优先，前缀按长度倒序）
 *   · 负责人 = channel_manger，经 AIDATA_OWNER_WHITELIST 过滤
 *   · 一个计划当天多行（素材/模板拆分）：spend 累加，充值/付费人数只落第一行
 *
 * 【用户拍板的三个口径（2026-12-02）】
 *   ① 两条推送通道都留：本脚本推前查看板当天已推清单（GET /api/notify/pushed），
 *      沙箱推过的同名单计划不再推；本脚本先发时，发送后回写同一张台账
 *      （POST /api/notify/register），沙箱下一轮也不会重复推。
 *      正文与 @ 合并成一条 text，按负责人拆分，不再「正文一条 + @ 一条」。
 *   ② 不判"在投"：只看 AP>60（aidata 没有 status 字段）
 *   ③ 保留昨日补报：本脚本每天把候选存进 state，次日按快照补推
 *
 * 【去重】自己的 .state/push-aidata.json：
 *   · pushLog[planId] = {day, ap, ts}：当天已推且 AP 没变不推，变了仍>60 再推
 *   · key（计划名+AP 指纹）跨天比较：内容没变不重播（防 0 点重播昨天）
 *   · snapshots[day] = 当天候选快照：供次日补报
 *
 * 【日志纪律（仓库公开，Actions 日志任何人可见）】
 *   只打印计数与状态；禁止打印计划名 / AP / 花费 / 负责人名 / 手机号 / userid。
 *   看明细去企微群，别靠日志。
 *
 * 需要环境变量：
 *   AIDATA_USERNAME / AIDATA_SECRET    aidata 签名凭据（必填）
 *   WECOM_WEBHOOK                      高AP群机器人（非 DRY 必填）
 *   WECOM_MENTIONS                     姓名=手机号/userid，逗号分隔（@ 用）
 *   AIDATA_OWNER_WHITELIST             负责人白名单，逗号分隔（可选）
 *   AIDATA_RECHARGE_BASIS              cohort（默认）/ all
 *   AP_MIN                             默认 60
 *   PUSH_DAYS / PUSH_START / PUSH_END   推送时段，默认全天
 *   DRY_RUN=1                          只算不发
 *   BOARD_BASE / APP_PASSWORD / SHARE_CODE  看板去重查询（可选，缺则跳过跨通道去重）
 * ===================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------------- 配置 ---------------- */
const BASE = (process.env.AIDATA_BASE || 'https://aidata.51.com').replace(/\/+$/, '');
const USER = String(process.env.AIDATA_USERNAME || '');
const SECRET = String(process.env.AIDATA_SECRET || '');
const SUMMARY_PATH = process.env.AIDATA_SUMMARY_PATH || '/api/factchannelsummarydaily';
const PAY_PATH = process.env.AIDATA_PAY_PATH || '/api/factuserpaydaily';
const BASIS = String(process.env.AIDATA_RECHARGE_BASIS || 'cohort') === 'all' ? 'all' : 'cohort';
const OWNER_WL = String(process.env.AIDATA_OWNER_WHITELIST || '').split(/[,，;；]/).map(s => s.trim()).filter(Boolean);
const HOOK = String(process.env.WECOM_WEBHOOK || '').trim();
const MENTIONS_TEXT = String(process.env.WECOM_MENTIONS || '');
/* 【12-03 跨通道去重】看板已推清单的读取参数。三项缺一即跳过去重（不阻断推送）。 */
const BOARD_BASE = (process.env.BOARD_BASE || 'https://ad-monitor-dashboard-87745.app.workbuddy.host').replace(/\/+$/, '');
const BOARD_PW = String(process.env.APP_PASSWORD || '').trim();
const BOARD_SC = String(process.env.SHARE_CODE || '').trim();
const AP_MIN = Number(process.env.AP_MIN || 60);
const DRY = process.env.DRY_RUN === '1';
const PAGE_SIZE = 2000;
const MAX_PAGES = 40;
const TIMEOUT_MS = 30000;
const RETRIES = 3;

const STATE_DIR = path.join(process.cwd(), '.state');
const STATE_FILE = path.join(STATE_DIR, 'push-aidata.json');

/* 渠道：deny 优先，前缀按长度倒序（与主系统 config.js 一致） */
const PREFIXES = ['XT信息流', 'LZ信息流', '360视频', '360屏保', '360弹窗', '360文字链', '360打包', '微软']
  .sort((a, b) => b.length - a.length);
const EXCLUDES = ['360名站', '微软名站', '微软CPA']
  .sort((a, b) => b.length - a.length);

function log(msg) { console.log('[' + new Date().toISOString() + '] ' + msg); }
const bjNow = () => new Date(Date.now() + 8 * 3600e3);
const bjDay = (d) => (d ? new Date(d.getTime() + 8 * 3600e3) : bjNow()).toISOString().slice(0, 10);
const shiftDay = (s, off) => new Date(Date.parse(s + 'T00:00:00Z') + off * 864e5).toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const numOr = v => { const n = Number(v); return isFinite(n) ? n : 0; };

/* ---------------- aidata 客户端（移植自 lib/aidata.js，零依赖） ---------------- */
function signAt() {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = crypto.createHash('md5')
    .update(USER + timestamp + SECRET, 'utf8').digest('hex').toLowerCase();
  return { username: USER, timestamp, sign };
}

function parseCSV(text) {
  const rows = [];
  let row = [], cur = '', inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else inQuote = false;
      } else cur += c;
    } else if (c === '"') inQuote = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else if (c !== '\r') cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r.length === 1 && String(r[0]).trim() !== ''));
}

async function request(p, params) {
  const url = new URL(p, BASE);
  Object.keys(params || {}).forEach(k => {
    if (params[k] != null && params[k] !== '') url.searchParams.set(k, String(params[k]));
  });
  let lastErr = null;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), { signal: ac.signal });
      const text = await res.text();
      clearTimeout(timer);
      if (res.status === 200) return text;
      const retriable = res.status === 429 || res.status >= 500;
      lastErr = new Error('HTTP ' + res.status);
      lastErr.status = res.status;
      if (!retriable) throw lastErr;
    } catch (e) {
      clearTimeout(timer);
      if (e && e.status && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
      if (attempt === RETRIES) break;
      await sleep(Math.min(4000, 400 * Math.pow(2, attempt)));
    }
  }
  throw new Error('aidata 请求失败（重试 ' + RETRIES + ' 次）');
}

async function fetchTable(p, baseParams) {
  let page = 1, header = null;
  const rows = [];
  for (;;) {
    const params = Object.assign({}, baseParams, signAt(), { page, page_size: PAGE_SIZE, format: 'csv' });
    const text = await request(p, params);
    const parsed = parseCSV(String(text).replace(/^\uFEFF/, '').trim());
    if (!parsed.length) break;
    if (!header) header = parsed[0];
    const firstIsHeader = String(parsed[0][0]) === String(header[0]);
    if (!firstIsHeader && parsed.length === 1) break;
    const chunk = firstIsHeader ? parsed.slice(1) : parsed;
    if (!chunk.length) break;
    rows.push.apply(rows, chunk);
    if (chunk.length < PAGE_SIZE) break;
    page++;
    if (page > MAX_PAGES) break;
  }
  return { header, rows };
}

function toObjects(header, rows) {
  const h = header || [];
  return rows.map(r => {
    const o = {};
    for (let i = 0; i < h.length; i++) o[h[i]] = r[i] === undefined ? '' : r[i];
    return o;
  });
}

/* ---------------- 业务口径（移植自 backend.js） ---------------- */
function resolveChannel(raw) {
  const key = String(raw == null ? '' : raw).trim();
  if (!key) return null;
  for (const p of EXCLUDES) if (key.indexOf(p) === 0) return null;   // deny 优先
  for (const p of PREFIXES) if (key.indexOf(p) === 0) return p;
  return null;
}

/* 拉一天，返回计划级候选数组（只含白名单渠道） */
async function loadDay(date) {
  const [sum, pay] = await Promise.all([
    fetchTable(SUMMARY_PATH, { reg_date: date }),
    fetchTable(PAY_PATH, { pay_date: date }),
  ]);
  const so = toObjects(sum.header, sum.rows);
  const po = toObjects(pay.header, pay.rows);

  /* 付费按 receiver_channel 归集，cohort / all 两套同时算 */
  const payByCode = {};
  const g0 = () => ({ all: { amt: 0, users: new Set() }, cohort: { amt: 0, users: new Set() } });
  po.forEach(o => {
    const amt = numOr(o.pay_amount);
    const code = String(o.receiver_channel || '').trim();
    if (!code) return;
    const isCohort = String(o.receiver_reg_date || '').slice(0, 10) === date;
    if (!payByCode[code]) payByCode[code] = g0();
    const b = payByCode[code];
    b.all.amt += amt; b.all.users.add(o.user_id);
    if (isCohort) { b.cohort.amt += amt; b.cohort.users.add(o.user_id); }
  });

  /* 汇总行 → 计划：spend 累加；充值/付费人数只落第一行；负责人白名单过滤 */
  const byCode = {};
  const seen = new Set();
  so.forEach(o => {
    const code = String(o.from_channel || '').trim();
    const chName = String(o.channel_name || '').trim();
    const ch = resolveChannel(chName);
    if (!ch) return;
    if (!code) return;
    const spend = numOr(o.cost);
    const first = !seen.has(code);
    seen.add(code);
    if (!byCode[code]) byCode[code] = { id: code, name: chName, spend: 0, recharge: 0, payUsers: 0, ownerName: null };
    const rec = byCode[code];
    rec.spend += spend;
    if (first) {
      const p = payByCode[code];
      const pick = p ? p[BASIS] : null;
      rec.recharge = pick ? pick.amt : 0;
      rec.payUsers = pick ? pick.users.size : 0;
      const mgr = String(o.channel_manger || '').trim();
      if (!OWNER_WL.length || OWNER_WL.includes(mgr)) rec.ownerName = mgr || null;
    }
  });

  return Object.keys(byCode).map(k => {
    const c = byCode[k];
    /* AP 唯一口径：payUsers>0 才算，不取整（lib/metrics.js#apOf） */
    c.ap = c.payUsers > 0 ? c.recharge / c.payUsers : 0;
    return c;
  });
}

/* 候选：AP>60 + 有负责人（负责人闸与看板一致） */
function pickTargets(rows) {
  return rows.filter(c => c.ap > AP_MIN && c.ownerName)
    .sort((a, b) => b.ap - a.ap);
}

/* ---------------- @ 名单 ---------------- */
function parseMentions(text) {
  const out = {};
  String(text || '').split(/[\n,;，；]+/).forEach(line => {
    const s = line.trim();
    if (!s || s.startsWith('#')) return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    const name = s.slice(0, i).trim(), id = s.slice(i + 1).trim();
    if (name && id) out[name] = id;
  });
  return out;
}
const isMobileId = v => /^\d{11}$/.test(String(v || '').trim());

/* ---------------- 消息 ---------------- */
function buildMessage(targets, title) {
  const byOwner = {};
  targets.forEach(x => {
    const o = x.ownerName;
    (byOwner[o] = byOwner[o] || []).push(x);
  });
  const lines = [];
  lines.push('## ' + (title || ('投放监控 · 重点计划 ' + targets.length + ' 个（AP>' + AP_MIN + '·独立通道）')));
  lines.push('');
  Object.keys(byOwner).forEach(owner => {
    lines.push('**' + owner + '**（' + byOwner[owner].length + ' 个）');
    byOwner[owner].forEach(x => {
      const n = String(x.name || '');
      lines.push('> ' + (n.length > 34 ? n.slice(0, 34) + '…' : n) + ' · AP ' + x.ap.toFixed(0)
        + ' · 花费 ¥' + Math.round(x.spend));
    });
    lines.push('');
  });
  lines.push('<font color="comment">' + bjNow().toISOString().slice(0, 16).replace('T', ' ') + '（北京时间）</font>');
  return lines.join('\n');
}

async function pushWebhook(payload) {
  if (DRY) return { ok: true, dry: true };
  const r = await fetch(HOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: !!(j && (j.errcode === 0 || j.errcode === undefined)), detail: j };
}
async function pushMarkdown(content) {
  return pushWebhook({ msgtype: 'markdown', markdown: { content } });
}
async function pushMention(owners) {
  const m = parseMentions(MENTIONS_TEXT);
  const mobiles = [], users = [], names = [];
  const seen = new Set();
  (owners || []).forEach(o => {
    const key = String(o || '').trim();
    if (!m[key] || seen.has(key)) return;
    seen.add(key);
    (isMobileId(m[key]) ? mobiles : users).push(m[key]);
    names.push('@' + key);
  });
  if (!names.length) return { skipped: 'no-config' };
  const text = { content: names.join(' ') + ' 以上重点计划请关注（AP>' + AP_MIN + '）' };
  if (mobiles.length) text.mentioned_mobile_list = mobiles;
  if (users.length) text.mentioned_list = users;
  return pushWebhook({ msgtype: 'text', text });
}

/* 【2026-12-17 单条播报】正文与 @ 合并成一条 text：企业微信 text 支持
 * mentioned_mobile_list / mentioned_list，能真正 @ 到人；不再先发一张 markdown
 * 卡片、再单独发一条 @，避免用户看到「两条播报」。按负责人拆分，与沙箱一致。 */
function buildOwnerText(items, ownerName, titlePrefix) {
  const head = titlePrefix || '【重点计划】';
  const lines = [head + ownerName + ' 的重点计划（AP > ' + AP_MIN + '）：' + items.length + ' 个'];
  items.slice(0, 10).forEach((x, i) => {
    lines.push((i + 1) + '. ' + x.name + ' · AP ' + Number(x.ap).toFixed(0)
      + ' · 消耗 ¥' + Math.round(Number(x.spend || 0)));
  });
  if (items.length > 10) lines.push('……等 ' + items.length + ' 个（只列前 10 个）');
  lines.push('——');
  lines.push('AP = 充值 ÷ 付费用户数；同一计划一天只推一条，AP 与上次推送不同（按显示精度取整）且仍 > '
    + AP_MIN + ' 会再推。');
  lines.push(bjNow().toISOString().slice(0, 16).replace('T', ' ') + '（北京时间）');
  return lines.join('\n');
}

async function pushText(content, owners) {
  const m = parseMentions(MENTIONS_TEXT);
  const mobiles = [], users = [];
  const seen = new Set();
  (owners || []).forEach(o => {
    const key = String(o || '').trim();
    if (!m[key] || seen.has(key)) return;
    seen.add(key);
    (isMobileId(m[key]) ? mobiles : users).push(m[key]);
  });
  const text = { content };
  if (mobiles.length) text.mentioned_mobile_list = mobiles;
  if (users.length) text.mentioned_list = users;
  return pushWebhook({ msgtype: 'text', text });
}

async function pushOwnerTexts(targets, titlePrefix) {
  const groups = {};
  (targets || []).forEach(x => {
    const owner = String(x.ownerName || '').trim();
    if (!owner) return;                 // 与沙箱一致：没有负责人不推
    (groups[owner] = groups[owner] || []).push(x);
  });
  const sent = [];
  let allOk = true;
  for (const owner of Object.keys(groups)) {
    const r = await pushText(buildOwnerText(groups[owner], owner, titlePrefix), [owner]);
    if (r.ok) sent.push.apply(sent, groups[owner]);
    else { allOk = false; console.error('负责人分组推送失败'); }
  }
  return { ok: allOk && sent.length > 0, items: sent };
}

/* ---------------- state ---------------- */
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return {}; }
}
function writeState(s) {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(s)); } catch (e) { /* 无缓存不挡推送 */ }
}
/* 【2026-12-31 方案A：按显示精度判变】本通道正文里 AP 用 toFixed(0) 展示（整数），
 * 旧版用原始浮点比（Number(a)!==Number(b)）：68.4 → 68.6 显示都是 68，用户看到
 * "AP 没变"却又收到一条"再次提醒"。现在按显示精度取整后比较：看到的数没变就是没变。
 * （沙箱 notify.js 同日改为两位小数精度 —— 各通道对齐各自的展示位。） */
const apChanged = (a, b) => Math.round(Number(a)) !== Math.round(Number(b));

/* ---------------- 统一跨通道台账（2026-12-31 方案C）----------------
 * 【背景】高AP群有三条通道：沙箱 pushFocusDigest（事件驱动）、本脚本（aidata 直连）、
 * push.js（看板快照）。跨通道去重原本全靠沙箱台账（推前查 /api/notify/pushed、
 * 发后回写 /api/notify/register），查询失败或回写失败一律按"没推过"处理 ——
 * 于是两条 Actions 通道各发各的，同一计划一天被推 2~3 遍。
 * 【做法】两个推送步骤共用一份本地台账 .state/cross-ledger.json（随 actions/cache
 * 的 .state 目录跨运行持久）：本步发送成功**立刻**登记（不等沙箱回写结果），
 * 另一步推前读取过滤 —— 沙箱回写失败也拦得住同仓的另一条通道。
 * 结构：{ day: 北京日, sent: { 计划名: {ts} }（今天正常推送的）,
 *         comp: { day: 补的是哪天, names: [...] }（今天替昨天补报的） }
 * day 对不上自动整体重置（跨天归零）。 */
const CROSS_FILE = path.join(STATE_DIR, 'cross-ledger.json');
const normName = (n) => String(n || '').trim();
function readCross(day) {
  try {
    const j = JSON.parse(fs.readFileSync(CROSS_FILE, 'utf8'));
    if (j && j.day === day && j.sent && j.comp) return j;
  } catch (e) { /* 首次 / 损坏 → 新建 */ }
  return { day, sent: {}, comp: { day: '', names: [] } };
}
function crossSentSet(day) { return new Set(Object.keys(readCross(day).sent)); }
function crossCompNames(day, compDay) {
  const j = readCross(day);
  return (j.comp && j.comp.day === compDay) ? (j.comp.names || []) : [];
}
function crossRecord(day, kind, names, compDay) {
  const j = readCross(day);
  if (kind === 'sent') names.forEach(n => { j.sent[normName(n)] = { ts: Date.now() }; });
  else j.comp = {
    day: compDay,
    names: Array.from(new Set((j.comp && j.comp.day === compDay ? j.comp.names : []).concat(names.map(normName)))),
  };
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(CROSS_FILE, JSON.stringify(j)); } catch (e) { /* 落盘失败不挡推送 */ }
}

/* ---------------- 推送时段 ---------------- */
function hmToMin(s, dflt) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return dflt;
  if (t === '24') return 24 * 60;
  const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : dflt;
}
function daySet(spec) {
  const set = new Set();
  String(spec || '1-7').split(',').forEach(seg => {
    const p = seg.trim().split('-'), a = Number(p[0]), b = p.length > 1 ? Number(p[1]) : a;
    if (isFinite(a) && isFinite(b)) for (let d = a; d <= b; d++) if (d >= 1 && d <= 7) set.add(d);
  });
  return set.size ? set : new Set([1, 2, 3, 4, 5, 6, 7]);
}
const PUSH_DAYS = daySet(process.env.PUSH_DAYS || '1-7');
const PUSH_START = hmToMin(process.env.PUSH_START, 0);
const PUSH_END = hmToMin(process.env.PUSH_END, 24 * 60);
function inPushWindow() {
  const bj = bjNow();
  const dow = bj.getUTCDay() === 0 ? 7 : bj.getUTCDay();
  const min = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  return PUSH_DAYS.has(dow) && min >= PUSH_START && min < PUSH_END;
}

/* ---------------- 跨通道去重：读看板「今天已推」清单 ----------------
 * 看板沙箱通道（pushFocusDigest）是事件驱动、比本脚本先推；推前问一次它今天推过
 * 哪些计划名，同名的不再推。按【计划名】匹配（两套台账的 id 体系不同：看板记
 * campaignId，本脚本记 aidata 的 code）。日志只打印计数，不打印计划名。 */
const boardWithShare = (u) => u + (u.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(BOARD_SC);
const boardBust = (u) => boardWithShare(u) + '&_t=' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

async function boardLogin() {
  const r = await fetch(boardWithShare(BOARD_BASE + '/__login'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'pw=' + encodeURIComponent(BOARD_PW),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (r.status === 404) return '';   // 本机开发形态没口令闸
  const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  if (!sc.some(x => /(?:^|;)\s*adm_access=/.test(String(x)))) {
    throw new Error('看板口令闸登录失败（status ' + r.status + '）');
  }
  return sc.map(x => String(x).split(';')[0]).join('; ');
}

async function sandboxPushedNames() {
  if (!BOARD_PW || !BOARD_SC) { log('未配看板去重凭据，跳过跨通道去重'); return null; }
  try {
    const cookie = await boardLogin();
    const r = await fetch(boardBust(BOARD_BASE + '/api/notify/pushed'), {
      headers: cookie ? { Cookie: cookie } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const items = (j && j.items) || [];
    const dayStart = Date.parse(bjDay() + 'T00:00:00Z') - 8 * 3600e3;   // 北京当天 0 点
    const set = new Set();
    items.forEach(x => { if (Number(x.ts) >= dayStart && x.name) set.add(String(x.name)); });
    log('看板今天已推清单：' + set.size + ' 个');
    return set;
  } catch (e) {
    log('看板已推清单查询失败（' + (e && e.message) + '），按"没推过"处理');
    return null;
  }
}

/* 【2026-12-17 回写去重台账】本通道先发后，沙箱下一轮同步到同一条计划才会看到
 * 「已经推过且 AP 没变」。发送成功后立刻回写；失败只记日志，不把已发出的消息
 * 判成失败。X-Push-Key 复用企业微信 webhook（推送凭据），不在日志里打印。 */
async function registerSandboxPushes(items) {
  if (DRY || !HOOK || !BOARD_PW || !BOARD_SC || !(items || []).length) return;
  try {
    const cookie = await boardLogin();
    const r = await fetch(boardBust(BOARD_BASE + '/api/notify/register'), {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'X-Push-Key': HOOK },
        cookie ? { Cookie: cookie } : {}),
      body: JSON.stringify({ source: 'aidata', items: items.map(x => ({ name: x.name, ap: x.ap })) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    log('已回写看板去重台账：' + Number(j.count || 0) + ' 个'
      + (Number(j.missing || 0) ? '，未匹配 ' + Number(j.missing) : ''));
  } catch (e) {
    log('回写看板去重台账失败（' + (e && e.message) + '）；消息已发出，后续可能重复');
  }
}

/* ---------------- 主流程 ---------------- */
(async () => {
  if (!USER || !SECRET) { console.error('缺少 AIDATA_USERNAME / AIDATA_SECRET'); process.exit(2); }
  if (!HOOK && !DRY) { console.error('缺少 WECOM_WEBHOOK'); process.exit(2); }
  if (!inPushWindow()) { log('不在推送时段，跳过'); return; }

  const day = bjDay();
  const yesterday = shiftDay(day, -1);
  const rows = await loadDay(day);
  const targets = pickTargets(rows);
  log('拉数完成：计划 ' + rows.length + ' · 命中 ' + targets.length + '（口径 ' + BASIS + '）');

  const st = readState();
  st.pushLog = st.pushLog || {};
  st.snapshots = st.snapshots || {};

  /* ---- 昨日补报：用昨天自己存的快照（不重新拉 aidata，避免历史分区被重建影响） ---- */
  if (st.compensatedFor !== yesterday) {
    const snap = st.snapshots[yesterday];
    if (Array.isArray(snap)) {
      const yd = snap.filter(x => Number(x.ap) > AP_MIN);
      const logged = st.pushLog[yesterday] || {};
      /* 【12-31 方案C】补报前还要排除另一条 Actions 通道今天已补过的（统一台账）——
       * 旧版只查自己的 pushLog，两条通道各补各的，昨晚达标的计划群里收到两条补报。 */
      const missed = yd.filter(x => !logged[x.id] && !crossCompNames(day, yesterday).includes(normName(x.name)));
      if (missed.length) {
        const sent = await pushOwnerTexts(missed, '【重点计划·昨日补报】');
        if (!sent.items.length) { console.error('补报推送失败'); process.exit(1); }
        log('昨日补报已推 ' + sent.items.length + ' 个（正文与 @ 已合并）');
        sent.items.forEach(x => { (st.pushLog[yesterday] = st.pushLog[yesterday] || {})[x.id] = { day: yesterday, ap: x.ap, ts: Date.now() }; });
        crossRecord(day, 'comp', sent.items.map(x => x.name), yesterday);   // 立刻登记，push.js 那步不再补同一条
      }
      st.compensatedFor = yesterday;
      writeState(st);
    } else {
      log('昨日（' + yesterday + '）无本地快照，暂不标记补报');
    }
  }

  /* 存今天的候选快照（供次日补报）。即使 0 命中也存空数组。 */
  st.snapshots[day] = targets.map(x => ({ id: x.id, name: x.name, ap: x.ap, spend: x.spend, ownerName: x.ownerName }));
  Object.keys(st.snapshots).sort().slice(-3).forEach(k => {});   // 保留最近 3 天，下面统一裁剪
  const keepDays = Object.keys(st.snapshots).sort().slice(-3);
  const snapsTrim = {}; keepDays.forEach(k => { snapsTrim[k] = st.snapshots[k]; });
  st.snapshots = snapsTrim;

  if (!targets.length) { writeState(st); log('没有 AP>' + AP_MIN + ' 的计划，不推送'); return; }

  /* ---- 当天推送：pushCycleDecision 同款（当天已推且 AP 没变不推） ---- */
  const logged = st.pushLog[day] || {};
  const fresh = targets.filter(x => {
    const rec = logged[x.id];
    return !(rec && rec.day === day && !apChanged(rec.ap, x.ap));
  });
  if (!fresh.length) { writeState(st); log('当前候选均已推过且 AP 未变，不重复打扰'); return; }

  /* 【12-03】再滤一遍看板沙箱今天已推过的（按计划名）。查不到清单(null)就跳过这层。
   * 【12-31 方案C】同时滤掉统一台账里本仓另一通道（push.js）今天已推过的 ——
   * 就算沙箱查询失败、回写失败，两条 Actions 通道也不会再各发一遍。 */
  const sandboxSet = await sandboxPushedNames();
  const crossSet = crossSentSet(day);
  const toPush = fresh.filter(x => (!sandboxSet || !sandboxSet.has(String(x.name))) && !crossSet.has(normName(x.name)));
  if (sandboxSet && toPush.length !== fresh.length) {
    log('跨通道去重：滤掉 ' + (fresh.length - toPush.length) + ' 个（沙箱已推）');
  } else if (crossSet.size && toPush.length !== fresh.length) {
    log('跨通道去重：滤掉 ' + (fresh.length - toPush.length) + ' 个（本仓另一通道已推）');
  }
  if (!toPush.length) {
    /* 不写 pushLog（本脚本没推），下一轮沙箱清单若变化仍可补推 */
    st.day = day; st.key = ''; st.ts = Date.now();
    writeState(st);
    log('候选均已被沙箱推过，本通道不重复打扰');
    return;
  }

  /* 内容指纹跨天比较：完全相同不重播（防 0 点把昨天重播一遍） */
  const key = toPush.map(x => x.id + ':' + x.ap.toFixed(0)).join('|');
  if (st.key === key) {
    log('内容与上次推送完全相同，不重播');
    st.day = day; st.key = key; st.ts = Date.now();
    writeState(st);
    return;
  }

  const sent = await pushOwnerTexts(toPush);
  if (!sent.items.length) { console.error('推送失败'); process.exit(1); }
  /* 【12-31 方案C】先落统一台账（本地文件，最可靠），再回写沙箱台账：
   * 即使后面回写失败 / 进程被杀，push.js 那一步也不会把同一条计划再推一遍。 */
  crossRecord(day, 'sent', sent.items.map(x => x.name));
  await registerSandboxPushes(sent.items);
  log('已推送 ' + sent.items.length + ' 个（正文与 @ 已合并）');
  sent.items.forEach(x => { (st.pushLog[day] = st.pushLog[day] || {})[x.id] = { day, ap: x.ap, ts: Date.now() }; });
  st.day = day;
  st.key = sent.items.map(x => x.id + ':' + x.ap.toFixed(0)).join('|');
  st.ts = Date.now();
  writeState(st);
})().catch(e => { console.error('失败：' + (e && e.message)); process.exit(1); });
