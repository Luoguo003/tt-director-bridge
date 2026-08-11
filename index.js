// tt-director-bridge — 让 TauriTavern 充当外部导演引擎
// 轮询 roleplay-bus 的导演请求队列，取玩家扮演，用 generateQuietPrompt 生成旁白，回传结果。
//
// 拉模式（避免 WebView 内起监听端口）：
//   roleplay-bus (:31339) 暴露 /poll (取待处理请求) 和 /result (回传旁白/错误)
//   本扩展主动轮询，生成完 POST 回去。
//
// 无 DevTools 时诊断：所有日志转发到队列 server 的 /extlog，并心跳 /ping，
// 可在 roleplay-bus 的 tt-ext.log 看到扩展是否真被加载执行。

const DEFAULT_BRIDGE = 'http://127.0.0.1:31339';
function _extSettings() {
  try {
    // 兼容不同宿主：extension_settings 可能是 undefined（ReferenceError），用 typeof 保护
    if (typeof extension_settings !== 'undefined' && extension_settings?.['tt-director-bridge']) {
      return extension_settings['tt-director-bridge'];
    }
  } catch (_) {}
  return {};
}
let BRIDGE_BASE = (() => {
  const s = _extSettings();
  if (s && s.bridgeUrl) return String(s.bridgeUrl).replace(/\/$/, '');
  return DEFAULT_BRIDGE;
})();
const POLL_MS = (() => {
  const s = _extSettings();
  if (s && s.pollIntervalMs) return Number(s.pollIntervalMs) || 1500;
  return 1500;
})();
let ENABLED = (() => {
  const s = _extSettings();
  return s && s.enabled !== false;
})();

// 日志转发（替代 DevTools console，落盘到 tt-ext.log）
function log2(level, ...args) {
  const text = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try {
    fetch(`${BRIDGE_BASE}/extlog`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level, text }),
    }).catch(() => {});
  } catch (_) {}
  // 仍保留 console（有 DevTools 时可见）
  (console[level] || console.log)('[tt-director-bridge]', ...args);
}
const log = (...a) => log2('log', ...a);
const err = (...a) => log2('error', ...a);

async function ping(stage, extra = {}) {
  try {
    await fetch(`${BRIDGE_BASE}/ping`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage, bridge: BRIDGE_BASE, ...extra }),
    });
  } catch (_) {}
}

// 拿到核心生成函数。与内置扩展相同方式：从 script.js 动态 import。
let generateQuietPrompt = null;
let getContext = null;

async function loadCore() {
  if (generateQuietPrompt) return true;
  try {
    // TauriTavern 内置扩展用 '../../../script.js' 相对路径导入核心函数
    const mod = await import('../../../script.js');
    generateQuietPrompt = mod.generateQuietPrompt || mod.generate || null;
    getContext = mod.getContext || null;
    if (!generateQuietPrompt) {
      // 回退：globalThis.SillyTavern 命名空间
      const st = globalThis.SillyTavern;
      generateQuietPrompt = st?.generateQuietPrompt || st?.generate || null;
      getContext = st?.getContext || null;
    }
    log('core loaded:', !!generateQuietPrompt);
    ping('core-loaded', { core: !!generateQuietPrompt });
    return !!generateQuietPrompt;
  } catch (e) {
    err('加载核心生成函数失败:', e?.message || e);
    ping('core-failed', { msg: String(e?.message || e) });
    return false;
  }
}

async function pollOnce() {
  if (!ENABLED) return;
  let req = null;
  try {
    const r = await fetch(`${BRIDGE_BASE}/poll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (r.status === 204) return; // 无待处理
    if (!r.ok) return;
    req = await r.json();
  } catch (e) {
    return; // 队列未起或网络错，下一轮重试
  }
  if (!req || !req.request_id) return;

  try {
    if (!(await loadCore())) throw new Error('生成函数不可用');
    const ctx = getContext ? getContext() : null;
    const prompt = buildPrompt(req);
    const narration = await generateQuietPrompt({ quietPrompt: prompt, removeReasoning: true });
    const text = typeof narration === 'string' ? narration : (narration?.text || JSON.stringify(narration));
    await fetch(`${BRIDGE_BASE}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: req.request_id, narration: text || '' }),
    });
    log('回传旁白 round', req.request_id?.slice(0, 8));
  } catch (e) {
    err('生成失败:', e?.message || e);
    try {
      await fetch(`${BRIDGE_BASE}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request_id: req.request_id, error: String(e?.message || e) }),
      });
    } catch (_) {}
  }
}

function buildPrompt(req) {
  const parts = [];
  if (req.user_action) parts.push(`【旅人】${req.user_action}`);
  if (req.player_action) parts.push(`【玩家AI】${req.player_action}`);
  const body = parts.join('\n') || '（请推进剧情）';
  if (req.notes === 'opening') {
    return '（系统：请以当前角色卡身份生成开场旁白，描写场景与在场人物。）\n' + body;
  }
  return '（请以当前角色卡的视角与基调，回应以下玩家行动并推进剧情）\n' + body;
}

function loop() {
  pollOnce().finally(() => {
    setTimeout(loop, POLL_MS);
  });
}

// 监听设置变更
if (typeof eventSource !== 'undefined' && event_types?.SETTINGS_UPDATED) {
  eventSource.on(event_types.SETTINGS_UPDATED, () => {
    try {
      const s = extension_settings?.['tt-director-bridge'];
      if (s) {
        ENABLED = s.enabled !== false;
        if (s.bridgeUrl) BRIDGE_BASE = s.bridgeUrl.replace(/\/$/, '');
      }
    } catch (_) {}
  });
}

// 启动
(async () => {
  log('脚本开始执行 — index.js 已被 TauriTavern 加载');
  ping('script-start');
  // 等宿主就绪
  await (globalThis.__TAURITAVERN__?.ready ?? globalThis.__TAURITAVERN_MAIN_READY__);
  log('宿主就绪，桥接地址', BRIDGE_BASE, '启用=', ENABLED);
  ping('host-ready', { enabled: ENABLED });
  // 先验证队列可达
  try {
    const t = await fetch(`${BRIDGE_BASE}/ping`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage: 'connectivity-check' }) });
    log('队列连通性检查:', t.status);
  } catch (e) {
    err('队列不可达（TauriTavern 侧网络/DNS 问题）:', e?.message || e);
  }
  loop();
})();
