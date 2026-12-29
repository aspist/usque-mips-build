'use strict';
'require view';
'require rpc';
/* LuCI view for the usque-app engine on OpenWrt.
 *
 * Layout, wording and colour language follow apps/usque_gui (the Flutter GUI):
 *   ShellScreen  -> four sections 首页 / 配置 / 代理 / 设置
 *   HomeHero     -> connection ring + status headline + session readouts
 *   HomeTraffic  -> download/upload rates and a sparkline
 *   Settings     -> 连接与保护 / 代理与路由 / 工具 / 应用 groups
 * Engine data comes from ConnectionSnapshot / ProfileList / Capabilities over
 * the protobuf IPC bridge (usque-ctl), exposed only through the ACL-limited
 * /usr/bin/usque-engine-luci-ctl.sh script. No upstream Go-version config is
 * read anywhere in this page.
 */

var CTL = '/usr/bin/usque-engine-luci-ctl.sh';

var callCtl = rpc.declare({
	object: 'file',
	method: 'exec',
	params: [ 'command', 'params' ],
	/* 空键 = 不解包, 保留完整 {code, stdout, stderr} */
	expect: { '': {} }
});

var callUciSet = rpc.declare({
	object: 'uci',
	method: 'set',
	params: [ 'config', 'section', 'values' ]
});

var callUciCommit = rpc.declare({
	object: 'uci',
	method: 'commit',
	params: [ 'config' ]
});

/* 兼容 stdout 两种形态: 旧版 ubus 逐行数组, 25.12 jsonrpc 返回整段字符串 */
function ctlLine(res) {
	var out = (res && res.stdout) || '';
	if (Array.isArray(out))
		return out.join('').trim();
	return String(out).trim();
}

function ctl() {
	var args = Array.prototype.slice.call(arguments);
	return callCtl(CTL, args).then(function (res) {
		var line = ctlLine(res);
		if (line === '')
			return { ok: false, error: { message: 'ctl 无输出' } };
		try {
			return JSON.parse(line);
		}
		catch (e) {
			return { ok: false, error: { message: 'JSON 解析失败: ' + line } };
		}
	}).catch(function (e) {
		return { ok: false, error: { message: String(e) } };
	});
}

/* ---- usque-app 的连接呈现 (core/connection_presentation.dart) ---- */
var PHASE = {
	'DISCONNECTED':      { mode: 'idle',   tone: 'neutral', label: '未连接',            action: '连接', cmd: 'connect' },
	'PREPARING':         { mode: 'scan',   tone: 'brand',   label: '正在准备安全隧道…',  action: '取消', cmd: 'disconnect' },
	'CONNECTING_HTTP3':   { mode: 'scan',   tone: 'brand',   label: '正在连接…',          action: '取消', cmd: 'disconnect' },
	'CONNECTING_HTTP2':   { mode: 'scan',   tone: 'brand',   label: '正在连接…',          action: '取消', cmd: 'disconnect' },
	'CONNECTED':         { mode: 'steady', tone: 'success', label: '已连接',            action: '断开', cmd: 'disconnect' },
	'DEGRADED':          { mode: 'steady', tone: 'caution', label: '连接受限',          action: '断开', cmd: 'disconnect', recoverable: true },
	'RECONNECTING':      { mode: 'scan',   tone: 'caution', label: '正在重连…',         action: '取消', cmd: 'disconnect' },
	'DISCONNECTING':     { mode: 'scan',   tone: 'neutral', label: '正在断开…',         action: '断开中', cmd: null },
	'ERROR':             { mode: 'fault',  tone: 'danger',  label: '连接错误',          action: '连接', cmd: 'connect', recoverable: true },
	'UNSPECIFIED':       { mode: 'idle',   tone: 'neutral', label: '未知',              action: '连接', cmd: 'connect' }
};

function phasePres(name) {
	return PHASE[name] || PHASE.UNSPECIFIED;
}

/* ---- 格式化 ---- */
function fmtBytes(n) {
	n = Number(n) || 0;
	var u = [ 'B', 'KB', 'MB', 'GB', 'TB' ], i = 0;
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
	return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
}

function fmtRate(n) { return fmtBytes(n) + '/s'; }

function fmtDuration(sec) {
	sec = Math.max(0, Math.floor(Number(sec) || 0));
	var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
	var p = function (v) { return (v < 10 ? '0' : '') + v; };
	return p(h) + ':' + p(m) + ':' + p(s);
}

function dash(v) { return (v === null || v === undefined || v === '') ? '—' : String(v); }

function esc(s) {
	return String(s === null || s === undefined ? '' : s)
		.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* ---- 引擎响应解包 ---- */
function payload(r, key) {
	var p = r && r.response && r.response.payload;
	return (p && (p[key] || p[key.charAt(0).toLowerCase() + key.slice(1)])) || {};
}

function snapshot(status) {
	var e = (status && status.engine) || {};
	return payload(e, 'Status');
}

function errText(r) {
	if (!r || r.ok) return '';
	var e = r.error;
	if (!e) return '操作失败';
	if (typeof e === 'string') return e;
	return [ e.code, e.message ].filter(function (x) { return x; }).join(': ') || '操作失败';
}

/* ---- 通用 DOM 构件 ---- */
function el(tag, cls, text) {
	return E(tag, { 'class': cls || '' }, text === undefined ? [] : String(text));
}

function chip(text, tone) {
	return el('span', 'uq-chip' + (tone ? ' uq-chip--' + tone : ''), text);
}

function panel(title, subtitle, children) {
	var head = E('div', { 'class': 'uq-panel-head' }, [
		E('div', {}, [ el('h3', 'uq-panel-title', title) ])
	]);
	if (subtitle)
		head.appendChild(el('p', 'uq-panel-sub', subtitle));
	var box = E('div', { 'class': 'uq-panel' }, [ head ]);
	(children || []).forEach(function (c) { if (c) box.appendChild(c); });
	return box;
}

function metric(label, value, extraCls) {
	return E('div', { 'class': 'uq-metric' + (extraCls ? ' ' + extraCls : '') }, [
		el('div', 'uq-metric-label', label),
		el('div', 'uq-metric-value', dash(value))
	]);
}

function rows(list) {
	var box = el('div', 'uq-rows');
	(list || []).forEach(function (r) {
		box.appendChild(E('div', { 'class': 'uq-row' }, [
			el('span', 'uq-row-label', r[0]),
			el('span', 'uq-row-value', dash(r[1]))
		]));
	});
	return box;
}

var CSS = [
'.uq-app{--uq-canvas:#f5f4f1;--uq-surface:#fff;--uq-ink:#1c1b18;--uq-muted:#6f6b63;',
'--uq-hairline:#e4e1da;--uq-hairline-strong:#cfcabf;--uq-brand:#c2500c;--uq-brand-soft:#ffeddd;',
'--uq-success:#128257;--uq-caution:#a15c00;--uq-danger:#b3261e;--uq-inbound:#17708c;--uq-outbound:#7a4cc9;',
'max-width:1120px;margin:0 auto;color:var(--uq-ink);font-size:14px}',
'@media (prefers-color-scheme:dark){.uq-app{--uq-canvas:#0e0e10;--uq-surface:#1a1a1d;',
'--uq-ink:#f5f4f1;--uq-muted:#a9a6a0;--uq-hairline:#2a2a2f;--uq-hairline-strong:#3c3c43;',
'--uq-brand:#ffa45c;--uq-brand-soft:#2a1a0e;--uq-success:#4ade9c;--uq-caution:#f2b24c;--uq-danger:#ffb4ab;',
'--uq-inbound:#7fcee8;--uq-outbound:#c4a5ff}}',
'.uq-app *{box-sizing:border-box}',
'.uq-brand{display:flex;align-items:center;gap:12px;margin:6px 0 18px}',
'.uq-logo{width:34px;height:34px;border-radius:50%;border:5px solid var(--uq-brand);',
'display:flex;align-items:center;justify-content:center;flex:0 0 auto}',
'.uq-logo i{width:10px;height:10px;border-radius:50%;background:var(--uq-brand);display:block}',
'.uq-brand-name{font-size:22px;font-weight:700;letter-spacing:.2px;line-height:1.1}',
'.uq-brand-sub{font-size:12px;color:var(--uq-muted);margin-top:3px}',
'.uq-nav{display:flex;gap:6px;border-bottom:1px solid var(--uq-hairline);margin-bottom:20px;flex-wrap:wrap}',
'.uq-tab{border:0;background:transparent;color:var(--uq-muted);padding:10px 16px;cursor:pointer;',
'font:inherit;font-weight:600;border-bottom:2px solid transparent;display:flex;align-items:center;gap:8px}',
'.uq-tab:hover{color:var(--uq-brand)}',
'.uq-tab--active{color:var(--uq-brand);border-bottom-color:var(--uq-brand)}',
'.uq-tab svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}',
'.uq-page{display:none}.uq-page--active{display:block}',
'.uq-grid{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:16px;align-items:start}',
'@media (max-width:900px){.uq-grid{grid-template-columns:1fr}}',
'.uq-panel{background:var(--uq-surface);border:1px solid var(--uq-hairline);border-radius:18px;',
'padding:18px 20px;margin-bottom:16px;box-shadow:0 1px 2px rgba(0,0,0,.03)}',
'.uq-panel-head{margin-bottom:14px}',
'.uq-panel-title{font-size:15px;font-weight:700;margin:0}',
'.uq-panel-sub{font-size:12px;color:var(--uq-muted);margin:4px 0 0}',
'.uq-notice{display:none;border-radius:12px;padding:10px 14px;margin-bottom:14px;font-size:13px;',
'background:var(--uq-brand-soft);color:var(--uq-ink);border:1px solid var(--uq-hairline)}',
'.uq-notice--danger{background:rgba(179,38,30,.1);border-color:rgba(179,38,30,.35)}',
'.uq-notice--success{background:rgba(18,130,87,.1);border-color:rgba(18,130,87,.35)}',
'.uq-hero-body{display:flex;gap:32px;align-items:center;flex-wrap:wrap}',
'.uq-ring{width:196px;height:196px;border-radius:50%;border:10px solid var(--uq-hairline-strong);',
'position:relative;display:flex;align-items:center;justify-content:center;flex:0 0 auto}',
'.uq-ring:before{content:"";position:absolute;inset:-10px;border-radius:50%;border:10px solid transparent}',
'.uq-ring--scan:before{border-top-color:var(--uq-brand);animation:uq-spin 1.4s linear infinite}',
'.uq-ring--steady{border-color:var(--uq-success)}',
'.uq-ring--fault{border-color:var(--uq-danger);border-style:dashed}',
'@keyframes uq-spin{to{transform:rotate(360deg)}}',
'.uq-ring-btn{width:150px;height:150px;border-radius:50%;border:0;background:var(--uq-surface);',
'color:var(--uq-brand);font:inherit;font-size:19px;font-weight:700;cursor:pointer}',
'.uq-ring-btn:hover{background:var(--uq-brand-soft)}',
'.uq-ring-btn:disabled{color:var(--uq-muted);cursor:default}',
'.uq-session{flex:1 1 260px;min-width:0}',
'.uq-eyebrow{display:flex;align-items:center;gap:7px;color:var(--uq-muted);font-size:12px;font-weight:600;margin-bottom:8px}',
'.uq-headline{display:flex;align-items:center;gap:9px;font-size:22px;font-weight:700;margin-bottom:16px}',
'.uq-lamp{width:10px;height:10px;border-radius:50%;background:var(--uq-hairline-strong);flex:0 0 auto}',
'.uq-tone-neutral .uq-lamp{background:var(--uq-hairline-strong)}',
'.uq-tone-brand .uq-lamp{background:var(--uq-brand);box-shadow:0 0 8px var(--uq-brand)}',
'.uq-tone-success .uq-lamp{background:var(--uq-success);box-shadow:0 0 8px var(--uq-success)}',
'.uq-tone-caution .uq-lamp{background:var(--uq-caution);box-shadow:0 0 8px var(--uq-caution)}',
'.uq-tone-danger .uq-lamp{background:var(--uq-danger);box-shadow:0 0 8px var(--uq-danger)}',
'.uq-metrics{display:flex;gap:28px;flex-wrap:wrap}',
'.uq-metric-label{font-size:11px;color:var(--uq-muted);margin-bottom:3px}',
'.uq-metric-value{font-size:16px;font-weight:650;letter-spacing:.2px}',
'.uq-protection{display:flex;gap:18px;flex-wrap:wrap;margin-top:16px;padding-top:14px;',
'border-top:1px solid var(--uq-hairline);font-size:12px;color:var(--uq-muted)}',
'.uq-protection b{color:var(--uq-ink);font-weight:650;margin-left:5px}',
'.uq-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px}',
'.uq-btn{border:1px solid var(--uq-hairline-strong);background:var(--uq-surface);color:var(--uq-ink);',
'border-radius:12px;padding:7px 14px;font:inherit;font-size:13px;cursor:pointer}',
'.uq-btn:hover{border-color:var(--uq-brand);color:var(--uq-brand)}',
'.uq-btn--action{background:var(--uq-brand);border-color:var(--uq-brand);color:#fff;font-weight:650}',
'.uq-btn--action:hover{opacity:.9;color:#fff}',
'.uq-btn:disabled{opacity:.5;cursor:default}',
'.uq-input{border:1px solid var(--uq-hairline-strong);background:var(--uq-surface);color:var(--uq-ink);',
'border-radius:10px;padding:7px 10px;font:inherit;font-size:13px;min-width:200px}',
'.uq-chart{height:110px;width:100%;margin-top:10px;background:var(--uq-canvas);border-radius:12px;overflow:hidden}',
'.uq-rate-row{display:flex;gap:36px;flex-wrap:wrap}',
'.uq-rate-label{font-size:12px;color:var(--uq-muted);display:flex;align-items:center;gap:7px}',
'.uq-dot{width:9px;height:9px;border-radius:50%;display:inline-block}',
'.uq-dot--in{background:var(--uq-inbound)}.uq-dot--out{background:var(--uq-outbound)}',
'.uq-rate-value{font-size:20px;font-weight:700;margin-top:3px}',
'.uq-rows{border-top:1px solid var(--uq-hairline);margin-top:4px}',
'.uq-row{display:flex;justify-content:space-between;gap:16px;padding:8px 0;',
'border-bottom:1px solid var(--uq-hairline);font-size:13px}',
'.uq-row-label{color:var(--uq-muted)}.uq-row-value{font-weight:600;text-align:right;word-break:break-all}',
'.uq-chip{display:inline-block;border:1px solid var(--uq-hairline-strong);border-radius:999px;',
'padding:2px 9px;font-size:11px;font-weight:600;color:var(--uq-muted);margin:0 6px 6px 0}',
'.uq-chip--brand{color:var(--uq-brand);border-color:var(--uq-brand);background:var(--uq-brand-soft)}',
'.uq-chip--success{color:var(--uq-success);border-color:rgba(18,130,87,.45)}',
'.uq-chip--danger{color:var(--uq-danger);border-color:rgba(179,38,30,.45)}',
'.uq-card{border:1px solid var(--uq-hairline);border-radius:14px;padding:14px 16px;margin-bottom:12px}',
'.uq-card--active{border-color:var(--uq-brand);background:var(--uq-brand-soft)}',
'.uq-card-title{font-size:15px;font-weight:700;display:flex;align-items:center;gap:9px;flex-wrap:wrap}',
'.uq-card-body{font-size:12px;color:var(--uq-muted);margin-top:8px;line-height:1.7;word-break:break-all}',
'.uq-log{background:var(--uq-canvas);border-radius:12px;padding:12px;max-height:240px;overflow:auto;',
'font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-all}',
'.uq-group-title{font-size:12px;font-weight:700;color:var(--uq-muted);text-transform:uppercase;',
'letter-spacing:.6px;margin:20px 0 8px}',
'.uq-foot{font-size:11px;color:var(--uq-muted);text-align:center;margin:18px 0 4px}'
].join('');

var ICONS = {
	home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20h13V9.5"/><path d="M10 20v-6h4v6"/>',
	profiles: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
	proxy: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.2 7.3 15.8 16.7M8.2 16.7 15.8 7.3"/>',
	settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M4.9 4.9 7 7m10 10 2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/>'
};

var TABS = [
	{ id: 'home', label: '首页', icon: 'home' },
	{ id: 'profiles', label: '配置', icon: 'profiles' },
	{ id: 'proxy', label: '代理', icon: 'proxy' },
	{ id: 'settings', label: '设置', icon: 'settings' }
];

return view.extend({
	load: function () {
		return Promise.all([
			ctl('status'), ctl('capabilities'), ctl('profiles'),
			ctl('identity_state'), ctl('config')
		]);
	},

	/* ---- 页面状态 ---- */
	initState: function (data) {
		this.state = {
			status: data[0] || {},
			caps: payload(data[1], 'Capabilities'),
			profiles: payload(data[2], 'ProfileList'),
			identity: payload(data[3], 'InitialIdentityState'),
			config: data[4] || {},
			samples: []
		};
	},

	setNotice: function (text, tone) {
		if (!this.noticeBox) return;
		this.noticeBox.className = 'uq-notice' + (tone ? ' uq-notice--' + tone : '');
		this.noticeBox.textContent = text;
		this.noticeBox.style.display = text ? 'block' : 'none';
		if (text) {
			var self = this;
			window.clearTimeout(this.noticeTimer);
			this.noticeTimer = window.setTimeout(function () {
				self.noticeBox.style.display = 'none';
			}, 8000);
		}
	},

	act: function () {
		var self = this, args = Array.prototype.slice.call(arguments);
		return ctl.apply(null, args).then(function (r) {
			if (r && r.ok)
				self.setNotice(args[0] + ' 已完成', 'success');
			else
				self.setNotice(errText(r), 'danger');
			return self.refresh();
		});
	},

	refresh: function () {
		var self = this;
		return ctl('status').then(function (s) {
			self.state.status = s || {};
			self.renderHome();
			self.renderProxy();
			return s;
		});
	},

	refreshAll: function () {
		var self = this;
		return Promise.all([
			ctl('status'), ctl('capabilities'), ctl('profiles'),
			ctl('identity_state'), ctl('config')
		]).then(function (d) {
			self.initState(d);
			self.renderHome();
			self.renderProfiles();
			self.renderProxy();
			self.renderSettings();
		});
	},

	selectTab: function (id) {
		var self = this;
		TABS.forEach(function (t) {
			var btn = self.tabs[t.id], page = self.pages[t.id];
			if (btn) btn.className = 'uq-tab' + (t.id === id ? ' uq-tab--active' : '');
			if (page) page.className = 'uq-page' + (t.id === id ? ' uq-page--active' : '');
		});
	},

	/* ---- 首页: ConnectionRing / 状态读数 / 流量 / 连接详情 ---- */
	renderHome: function () {
		var self = this, s = this.state.status, st = snapshot(s);
		var e = s.engine || {}, phase = e.phase_name || 'UNSPECIFIED', pres = phasePres(phase);
		var stats = st.statistics || {};
		var profile = this.activeProfile();

		var ring = this.ring;
		ring.className = 'uq-ring uq-ring--' + pres.mode;
		this.ringBtn.textContent = pres.action;
		this.ringBtn.disabled = !pres.cmd;
		this.ringBtn.onclick = pres.cmd ? function () { return self.act(pres.cmd); } : null;

		this.eyebrow.textContent = '当前账户: ' + (profile.name || '—');
		this.headline.className = 'uq-headline uq-tone-' + pres.tone;
		this.headline.innerHTML = '<span class="uq-lamp"></span><span>' + esc(pres.label) + '</span>';

		this.metrics.innerHTML = '';
		[ [ '协议', st.transport ], [ 'IP 类型', st.address_family ],
		  [ '持续时间', stats.connected_seconds ? fmtDuration(stats.connected_seconds) : '—' ] ]
			.forEach(function (m) { self.metrics.appendChild(metric(m[0], m[1])); });

		/* 出口位置 + 保护状态, 对应 HomeExitLocation / HomeProtectionLine */
		var loc = st.exit;
		var locText = loc ? (loc.ipv4_location && loc.ipv4_location.country
			? loc.ipv4_location.country + ' · ' + (loc.ipv4 || '—')
			: (loc.ipv4 || '—')) : '等待连接';
		var killMap = { 1: '不适用', 2: '未激活', 3: '已启用', 5: '错误' };
		var lockMap = { 1: '不支持', 2: '已关闭', 3: '已启用', 4: '未知' };
		this.protection.innerHTML = '';
		[ [ '出口位置', locText ],
		  [ 'Kill Switch', killMap[st.kill_switch_state] || '—' ],
		  [ '锁定', lockMap[st.lockdown_state] || '—' ],
		  [ '开机自启', s.service_enabled ? '开' : '关' ] ]
			.forEach(function (r) {
				self.protection.appendChild(E('span', {}, [
					document.createTextNode(r[0]),
					E('b', {}, r[1])
				]));
			});

		this.homeActions.innerHTML = '';
		var btn = function (label, cmd, primary) {
			return E('button', {
				'class': 'uq-btn' + (primary ? ' uq-btn--action' : ''),
				'click': function () { return self.act(cmd); }
			}, label);
		};
		this.homeActions.appendChild(btn('刷新', 'refresh'));
		if (pres.recoverable) this.homeActions.appendChild(btn('重试', 'retry'));
		this.homeActions.appendChild(btn(s.running ? '停止服务' : '启动服务', s.running ? 'stop' : 'start'));
		/* "刷新" 是本页内部动作, 不经过 ctl */
		this.homeActions.firstChild.onclick = function () {
			return self.refreshAll().then(function () { self.setNotice('状态已刷新'); });
		};

		/* 流量: 下载/上传速率 + sparkline */
		var down = Number(stats.download_bytes_per_second) || 0;
		var up = Number(stats.upload_bytes_per_second) || 0;
		this.rateDown.textContent = fmtRate(down);
		this.rateUp.textContent = fmtRate(up);
		this.totals.innerHTML = '';
		[ [ '累计下载', fmtBytes(stats.bytes_received) ],
		  [ '累计上传', fmtBytes(stats.bytes_sent) ],
		  [ '重连次数', dash(st.reconnect_count) ] ]
			.forEach(function (r) { self.totals.appendChild(metric(r[0], r[1])); });

		var samples = this.state.samples;
		samples.push([ down, up ]);
		if (samples.length > 40) samples.shift();
		this.drawChart(samples);

		/* 连接详情 */
		var failure = st.failure || {}, serr = st.error || {};
		var detail = [
			[ '阶段', phase + (e.phase ? ' (' + e.phase + ')' : '') ],
			[ '数据平面', st.data_plane === 2 ? 'L4 代理' : (st.data_plane === 1 ? 'Connect-IP' : '—') ],
			[ '活动监听器', (st.active_listeners || []).length ? (st.active_listeners || []).join(', ') : '—' ],
			[ 'IPv4 / IPv6', (st.ipv4_available ? '可用' : '不可用') + ' / ' + (st.ipv6_available ? '可用' : '不可用') ],
			[ '服务端点来源', st.endpoint_source ]
		];
		if (serr.code) detail.push([ '引擎错误', serr.code + (serr.message ? ' · ' + serr.message : '') ]);
		if (failure.code) detail.push([ '失败原因', failure.code + (failure.sanitized_detail ? ' · ' + failure.sanitized_detail : '') ]);
		(st.warnings || []).forEach(function (w, i) {
			detail.push([ '警告 ' + (i + 1), w.code + ' · ' + w.message ]);
		});
		this.details.innerHTML = '';
		this.details.appendChild(rows(detail));

		/* 启停按钮状态 */
		this.serviceState.textContent = s.running ? '服务运行中' : '服务未运行';
		this.serviceState.className = 'uq-chip ' + (s.running ? 'uq-chip--success' : '');
	},

	drawChart: function (samples) {
		if (!this.chart) return;
		var w = 600, h = 110, pad = 6;
		var max = 1;
		samples.forEach(function (s) { max = Math.max(max, s[0], s[1]); });
		var line = function (idx) {
			if (samples.length < 2) return '';
			var pts = samples.map(function (s, i) {
				return (pad + i * (w - 2 * pad) / (samples.length - 1)).toFixed(1) + ',' +
					(h - pad - (s[idx] / max) * (h - 2 * pad)).toFixed(1);
			});
			return '<polyline fill="none" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" stroke="' +
				(idx === 0 ? 'var(--uq-inbound)' : 'var(--uq-outbound)') + '" points="' + pts.join(' ') + '"/>';
		};
		this.chart.innerHTML = '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" ' +
			'style="width:100%;height:100%;display:block">' +
			'<line x1="0" y1="' + (h / 2) + '" x2="' + w + '" y2="' + (h / 2) +
			'" stroke="var(--uq-hairline)" stroke-width="1"/>' +
			line(0) + line(1) + '</svg>';
	},

	activeProfile: function () {
		var pl = this.state.profiles, list = (pl && pl.profiles) || [];
		var id = pl && pl.active_profile_id;
		for (var i = 0; i < list.length; i++)
			if (list[i].id === id) return list[i];
		return list[0] || {};
	},

	/* ---- 配置: 配置档 / 当前账户 (ProfilesScreen) ---- */
	renderProfiles: function () {
		var self = this, pl = this.state.profiles, list = (pl && pl.profiles) || [];
		var activeId = pl && pl.active_profile_id;

		this.profileList.innerHTML = '';
		if (!list.length)
			this.profileList.appendChild(el('p', 'uq-panel-sub', '引擎未返回配置档。'));
		list.forEach(function (p) {
			var active = p.id === activeId;
			var head = E('div', { 'class': 'uq-card-title' }, [
				document.createTextNode(p.name || '未命名'),
				active ? chip('当前账户', 'brand') : chip('配置档')
			]);
			var transportMap = { 1: '自动', 2: 'HTTP/3', 3: 'HTTP/2' };
			var ipMap = { 1: '自动', 2: '优先 IPv4', 3: '优先 IPv6', 4: '仅 IPv4', 5: '仅 IPv6' };
			var ep = p.endpoint || {};
			var body = [
				'端点 ' + (ep.ipv4 || '—') + ':' + (ep.port || 443) + ' · SNI ' + (ep.sni || '—'),
				'传输 ' + (transportMap[p.transport] || '—') + ' · IP 策略 ' + (ipMap[p.ip_policy] || '—') +
					' · MTU ' + (p.mtu || '—'),
				'DNS ' + ((p.dns_servers || []).join(', ') || '—'),
				'ID ' + (p.id || '—')
			].join('\n');
			var chips = el('div', 'uq-card-body');
			[ [ 'Kill Switch', !!p.kill_switch ], [ '自动连接', !!p.auto_connect ],
			  [ '允许局域网', !!p.allow_lan ], [ '禁用 QUIC', !!p.disable_quic ] ]
				.forEach(function (c) {
					chips.appendChild(chip(c[0] + (c[1] ? ': 开' : ': 关'), c[1] ? 'success' : ''));
				});
			self.profileList.appendChild(E('div', {
				'class': 'uq-card' + (active ? ' uq-card--active' : '')
			}, [ head, el('div', 'uq-card-body', body), chips ]));
		});

		/* 当前账户 / WARP 身份: 对应 ProfileIdentityDialog + ZeroTrustEnrollmentEditor */
		var idp = { 0: '未知', 1: '空闲', 2: '进行中', 3: '已中断', 4: '已完成', 5: '失败' };
		var id = this.state.identity || {};
		this.identityInfo.innerHTML = '';
		this.identityInfo.appendChild(rows([
			[ '配置档', this.activeProfile().name || '—' ],
			[ '身份阶段', idp[id.phase] || '—' ],
			[ '状态', id.reused ? '已复用现有身份' : '尚未初始化' ],
			[ '错误码', id.error_code ]
		]));

		this.identityActions.innerHTML = '';
		var btn = function (label, fn, primary) {
			return E('button', {
				'class': 'uq-btn' + (primary ? ' uq-btn--action' : ''),
				'click': fn
			}, label);
		};
		this.identityActions.appendChild(btn('设置 WARP 账户', function () {
			return self.act('register');
		}, true));
		this.identityActions.appendChild(E('span', { 'style': 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [
			E('input', { 'class': 'uq-input', 'type': 'text', 'id': 'uq-license', 'placeholder': 'WARP License Key' }),
			btn('使用许可证', function () {
				var key = document.getElementById('uq-license').value.trim();
				if (!key) { self.setNotice('请输入 WARP License Key', 'danger'); return; }
				return self.act('license', key);
			})
		]));
		this.identityActions.appendChild(E('span', { 'style': 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' }, [
			E('input', { 'class': 'uq-input', 'type': 'text', 'id': 'uq-team', 'placeholder': '组织团队名' }),
			btn('Zero Trust 登录', function () {
				var team = document.getElementById('uq-team').value.trim();
				if (!team) { self.setNotice('请输入组织团队名', 'danger'); return; }
				return self.act('zerotrust', team);
			})
		]));
	},

	/* ---- 代理: 本地代理 / 前端 / 分流 (HomeLocalProxies, ProxySection) ---- */
	renderProxy: function () {
		var p = this.activeProfile(), st = snapshot(this.state.status);
		var px = p.proxy || {}, fe = p.frontends || {};
		var active = st.active_listeners || [];

		var self = this;
		this.proxyCards.innerHTML = '';
		var card = function (title, listeners, enabled) {
			self.proxyCards.appendChild(E('div', { 'class': 'uq-card' }, [
				E('div', { 'class': 'uq-card-title' }, [
					document.createTextNode(title),
					chip(enabled ? '已启用' : '未启用', enabled ? 'success' : '')
				]),
				el('div', 'uq-card-body',
					(listeners || []).length ? (listeners || []).join('\n') : '未设置监听器')
			]));
		};
		card('SOCKS5', px.socks5_listeners, fe.socks5);
		card('HTTP 代理', px.http_listeners, fe.http);
		card('TUN 隧道', [], fe.tunnel);

		this.proxyDetails.innerHTML = '';
		this.proxyDetails.appendChild(rows([
			[ '活动监听器', active.length ? active.join(', ') : '—' ],
			[ '共享认证用户', px.auth_username ],
			[ '代理 DNS', (px.dns_servers || []).join(', ') || '—' ],
			[ 'UDP 空闲超时', px.udp_idle_timeout_seconds ? px.udp_idle_timeout_seconds + ' s' : '—' ],
			[ '系统代理', px.system_proxy ? '开' : '关' ],
			[ '直连国家', (p.geo_direct_countries || []).join(', ') ],
			[ '绕过域名', (p.bypass_domains || []).join(', ') ],
			[ 'MASQUE 连接数', p.masque_connections ]
		]));

		this.frontendList.innerHTML = '';
		var kinds = { 1: 'TUNNEL', 2: 'SOCKS5', 3: 'HTTP', 4: 'SYSTEM_PROXY' };
		var phases = { 1: '已禁用', 2: '准备中', 3: '活动', 4: '降级', 5: '重连中', 6: '错误' };
		var fs = st.frontends || [];
		if (!fs.length)
			this.frontendList.appendChild(el('p', 'uq-panel-sub', '当前会话无前端状态（未连接）。'));
		fs.forEach(function (f) {
			self.frontendList.appendChild(E('div', { 'class': 'uq-card' }, [
				E('div', { 'class': 'uq-card-title' }, [
					document.createTextNode(kinds[f.kind] || ('前端 ' + f.kind)),
					chip(phases[f.phase] || '—', f.phase === 3 ? 'success' : '')
				]),
				el('div', 'uq-card-body', (f.listeners || []).join(', ') || '—')
			]));
		});
	},

	/* ---- 设置: 连接与保护 / 代理与路由 / 工具 / 应用 (SettingsScreen) ---- */
	renderSettings: function () {
		var self = this, c = this.state.config, caps = this.state.caps, p = this.activeProfile();
		var s = this.state.status;

		this.serviceActions.innerHTML = '';
		var btn = function (label, cmd, primary) {
			return E('button', {
				'class': 'uq-btn' + (primary ? ' uq-btn--action' : ''),
				'click': function () { return self.act(cmd); }
			}, label);
		};
		[ [ '启动服务', 'start' ], [ '停止服务', 'stop' ], [ '重启服务', 'restart' ],
		  [ s.service_enabled ? '关闭开机自启' : '开启开机自启', s.service_enabled ? 'disable' : 'enable' ] ]
			.forEach(function (b, i) { self.serviceActions.appendChild(btn(b[0], b[1], i === 0)); });

		this.settingsDetails.innerHTML = '';
		this.settingsDetails.appendChild(rows([
			[ '运行状态', s.running ? '运行中' : '未运行' ],
			[ '开机自启 (UCI)', c.enabled === '1' ? '开' : '关' ],
			[ 'Kill Switch', p.kill_switch ? '开' : '关' ],
			[ '自动连接', p.auto_connect ? '开' : '关' ],
			[ '配置文件', c.config_file ],
			[ 'IPC socket', c.socket ]
		]));

		this.capDetails.innerHTML = '';
		this.capDetails.appendChild(rows([
			[ '操作系统 / 架构', (caps.operating_system || '—') + ' / ' + (caps.architecture || '—') ],
			[ '可用传输', (caps.transports || []).join(', ') || '—' ],
			[ 'VPN 模式', caps.vpn ? '支持' : '不支持' ],
			[ 'SOCKS5 / HTTP 代理', (caps.socks5 ? 'SOCKS5 ' : '') + (caps.http_proxy ? 'HTTP' : '') || '—' ],
			[ '安全存储', caps.secure_storage ? '支持' : '不支持' ],
			[ '热重配置', caps.hot_reconfigure ? '支持' : '不支持' ],
			[ '网络质量 / 诊断', (caps.network_quality ? '网络质量 ' : '') + (caps.diagnostics_sessions ? '诊断会话' : '') || '—' ],
			[ '最大 MASQUE 连接', caps.max_masque_connections ],
			[ '控制协议', 'protobuf v1 · Unix socket' ],
			[ '移植目标', 'CR6608 · mipsel_24kc · musl' ]
		]));

		/* UCI 配置编辑: 沿用 usque-engine 独立命名空间 */
		this.uciEnabled.checked = (c.enabled === '1' || c.enabled === 1);
		this.uciConfig.value = c.config_file || '';
		this.uciSocket.value = c.socket || '';
		this.uciSave.onclick = function () {
			return callUciSet('usque-engine', 'main', {
				enabled: self.uciEnabled.checked ? '1' : '0',
				config_file: self.uciConfig.value,
				socket: self.uciSocket.value
			}).then(function () {
				return callUciCommit('usque-engine');
			}).then(function () {
				return ctl('restart');
			}).then(function () {
				self.setNotice('已保存并重启服务', 'success');
				return self.refreshAll();
			}).catch(function (e) {
				self.setNotice('保存失败: ' + String(e), 'danger');
			});
		};

		this.logRefresh.onclick = function () {
			return ctl('log').then(function (r) {
				self.logBox.textContent = r.log || errText(r) || '无日志';
			});
		};
		this.toolRefresh.onclick = function () {
			return self.refreshAll().then(function () { self.setNotice('状态已刷新'); });
		};
		this.toolRetry.onclick = function () { return self.act('retry'); };
	},

	render: function (data) {
		this.initState(data);
		var self = this;

		var app = el('div', 'uq-app');
		app.appendChild(E('style', { 'type': 'text/css' }, CSS));

		/* 品牌栏 (ShellScreen _RailLeading) */
		app.appendChild(E('div', { 'class': 'uq-brand' }, [
			E('div', { 'class': 'uq-logo' }, [ E('i') ]),
			E('div', {}, [
				el('div', 'uq-brand-name', 'Usque'),
				el('div', 'uq-brand-sub', 'OpenWrt · mipsel_24kc · usque-app 引擎')
			])
		]));

		/* 四段导航 */
		var nav = el('div', 'uq-nav');
		this.tabs = {};
		TABS.forEach(function (t) {
			var btn = E('button', { 'class': 'uq-tab', 'click': function () { self.selectTab(t.id); } });
			btn.innerHTML = '<svg viewBox="0 0 24 24">' + ICONS[t.icon] + '</svg><span>' + t.label + '</span>';
			self.tabs[t.id] = btn;
			nav.appendChild(btn);
		});
		app.appendChild(nav);

		this.noticeBox = el('div', 'uq-notice');
		app.appendChild(this.noticeBox);

		this.pages = {};
		TABS.forEach(function (t) {
			var page = el('div', 'uq-page');
			self.pages[t.id] = page;
			app.appendChild(page);
		});
		this.selectTab('home');

		/* ============ 首页 ============ */
		var home = this.pages.home;
		this.serviceState = chip('服务未运行');
		this.ring = el('div', 'uq-ring');
		this.ringBtn = E('button', { 'class': 'uq-ring-btn' }, '连接');
		this.ring.appendChild(this.ringBtn);
		this.eyebrow = el('div', 'uq-eyebrow', '当前账户: —');
		this.headline = el('div', 'uq-headline');
		this.metrics = el('div', 'uq-metrics');
		this.protection = el('div', 'uq-protection');
		this.homeActions = el('div', 'uq-actions');

		var hero = E('div', { 'class': 'uq-panel' }, [
			E('div', { 'class': 'uq-panel-head' }, [
				E('div', { 'style': 'display:flex;align-items:center;gap:10px' }, [
					el('h3', 'uq-panel-title', '连接'),
					this.serviceState
				]),
				el('p', 'uq-panel-sub', '一个连接控制、一个状态读数，以及证明隧道在工作的实时数字。')
			]),
			E('div', { 'class': 'uq-hero-body' }, [
				this.ring,
				E('div', { 'class': 'uq-session' }, [
					this.eyebrow, this.headline, this.metrics, this.protection, this.homeActions
				])
			])
		]);
		home.appendChild(hero);

		this.rateDown = el('div', 'uq-rate-value', '—');
		this.rateUp = el('div', 'uq-rate-value', '—');
		this.chart = el('div', 'uq-chart');
		this.totals = el('div', 'uq-metrics');
		this.details = el('div');
		var traffic = E('div', { 'class': 'uq-panel' }, [
			E('div', { 'class': 'uq-panel-head' }, [
				el('h3', 'uq-panel-title', '流量'),
				el('p', 'uq-panel-sub', '每秒采样 · 蓝色为下载，紫色为上传。')
			]),
			E('div', { 'class': 'uq-rate-row' }, [
				E('div', {}, [
					E('div', { 'class': 'uq-rate-label' }, [ E('span', { 'class': 'uq-dot uq-dot--in' }), '下载' ]),
					this.rateDown
				]),
				E('div', {}, [
					E('div', { 'class': 'uq-rate-label' }, [ E('span', { 'class': 'uq-dot uq-dot--out' }), '上传' ]),
					this.rateUp
				])
			]),
			this.chart,
			E('div', { 'style': 'margin-top:14px' }, [ this.totals ])
		]);
		var detailsPanel = panel('连接详情', '来自引擎 ConnectionSnapshot 的会话读数。', [ this.details ]);
		home.appendChild(E('div', { 'class': 'uq-grid' }, [ traffic, detailsPanel ]));

		/* ============ 配置 ============ */
		var profiles = this.pages.profiles;
		this.profileList = el('div');
		this.identityInfo = el('div');
		this.identityActions = el('div', 'uq-actions');
		profiles.appendChild(panel('配置档', '引擎 ProfileList 中的场景与账户。', [ this.profileList ]));
		profiles.appendChild(panel('当前账户', 'WARP 身份由引擎自身注册与管理。', [
			this.identityInfo, this.identityActions
		]));

		/* ============ 代理 ============ */
		var proxy = this.pages.proxy;
		this.proxyCards = el('div');
		this.proxyDetails = el('div');
		this.frontendList = el('div');
		proxy.appendChild(panel('本地代理', '配置档中的共享监听地址。', [ this.proxyCards ]));
		proxy.appendChild(E('div', { 'class': 'uq-grid' }, [
			panel('代理与路由', '监听器、DNS 与分流规则。', [ this.proxyDetails ]),
			panel('前端状态', '当前会话的前端阶段。', [ this.frontendList ])
		]));

		/* ============ 设置 ============ */
		var settings = this.pages.settings;
		this.serviceActions = el('div', 'uq-actions');
		this.settingsDetails = el('div');
		this.capDetails = el('div');
		this.uciEnabled = E('input', { 'type': 'checkbox', 'id': 'uq-uci-enabled' });
		this.uciConfig = E('input', { 'type': 'text', 'class': 'uq-input', 'id': 'uq-uci-config' });
		this.uciSocket = E('input', { 'type': 'text', 'class': 'uq-input', 'id': 'uq-uci-socket' });
		this.uciSave = E('button', { 'class': 'uq-btn uq-btn--action' }, '保存并重启');
		this.logBox = el('pre', 'uq-log', '点击「刷新日志」查看');
		this.logRefresh = E('button', { 'class': 'uq-btn' }, '刷新日志');
		this.toolRefresh = E('button', { 'class': 'uq-btn' }, '刷新状态');
		this.toolRetry = E('button', { 'class': 'uq-btn' }, '重试连接');

		settings.appendChild(el('div', 'uq-group-title', '连接与保护'));
		settings.appendChild(panel('服务', '通过 procd 管理引擎进程。', [
			this.settingsDetails, this.serviceActions
		]));
		settings.appendChild(el('div', 'uq-group-title', '工具'));
		settings.appendChild(panel('诊断与日志', '引擎结构化日志与刷新操作。', [
			E('div', { 'class': 'uq-actions' }, [ this.toolRefresh, this.toolRetry, this.logRefresh ]),
			this.logBox
		]));
		settings.appendChild(el('div', 'uq-group-title', '应用'));
		settings.appendChild(E('div', { 'class': 'uq-grid' }, [
			panel('引擎能力', 'Capabilities 报告的本机支持范围。', [ this.capDetails ]),
			panel('UCI 设置', '独立的 usque-engine 配置节。', [
				E('div', { 'class': 'uq-row' }, [
					el('span', 'uq-row-label', '开机自启'),
					E('span', { 'class': 'uq-row-value' }, [ this.uciEnabled ])
				]),
				E('div', { 'class': 'uq-row' }, [
					el('span', 'uq-row-label', '配置文件'),
					E('span', { 'class': 'uq-row-value' }, [ this.uciConfig ])
				]),
				E('div', { 'class': 'uq-row' }, [
					el('span', 'uq-row-label', 'IPC socket'),
					E('span', { 'class': 'uq-row-value' }, [ this.uciSocket ])
				]),
				E('div', { 'style': 'margin-top:12px' }, [ this.uciSave ]),
				el('p', 'uq-panel-sub', '修改 socket 路径时请确保父目录为 root 拥有的 0700。')
			])
		]));

		app.appendChild(el('div', 'uq-foot', 'Usque on OpenWrt · 控制链路: LuCI → rpcd ACL → usque-ctl → protobuf IPC'));

		this.renderHome();
		this.renderProfiles();
		this.renderProxy();
		this.renderSettings();

		/* 每 5 秒采样一次状态, 与 HomeTrafficCard 的节奏一致 */
		var root = app;
		var timer = window.setInterval(function () {
			if (!document.body.contains(root)) { window.clearInterval(timer); return; }
			return self.refresh();
		}, 5000);

		return app;
	}
});
