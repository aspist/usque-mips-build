'use strict';
'require view';
'require rpc';
'require form';
/* LuCI 视图: 服务 -> usque Engine (Rust)
 * 纯客户端页面。所有敏感操作走 /usr/bin/usque-engine-luci-ctl.sh
 * (rpcd ACL luci-app-usque-engine 限定), 该脚本再调 usque-ctl 走 protobuf IPC。
 * 依赖声明必须是 'require xxx' 字符串字面量 — LuCI 加载器逐行扫描这种行。 */

var callCtl = rpc.declare({
	object: 'file',
	method: 'exec',
	params: [ 'command', 'params' ],
	/* 空键 = 不解包, 保留完整 {code, stdout, stderr};
	 * expect:{'code':0} 会把结果解包成退出码数字, stdout 丢失 */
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
	return callCtl('/usr/bin/usque-engine-luci-ctl.sh', args).then(function (res) {
		var line = ctlLine(res);
		if (line === '')
			return { ok: false, error: 'ctl 无输出' };
		try {
			return JSON.parse(line);
		}
		catch (e) {
			return { ok: false, error: 'JSON 解析失败: ' + line };
		}
	}).catch(function (e) {
		return { ok: false, error: String(e) };
	});
}

var PHASE_TEXT = {
	'DISCONNECTED': '未连接',
	'PREPARING': '准备中',
	'CONNECTING_HTTP3': '连接中 (HTTP/3)',
	'CONNECTING_HTTP2': '连接中 (HTTP/2)',
	'CONNECTED': '已连接',
	'DEGRADED': '连接质量下降',
	'RECONNECTING': '重连中',
	'DISCONNECTING': '断开中',
	'ERROR': '连接错误',
	'UNSPECIFIED': '未知'
};

function phaseText(name) {
	return PHASE_TEXT[name] || name || '未知';
}

return view.extend({
	load: function () {
		return Promise.all([ ctl('status'), ctl('config') ]);
	},

	reloadStatus: function () {
		var self = this;
		return ctl('status').then(function (s) {
			if (self.statusBox) {
				self.statusBox.innerHTML = '';
				self.statusBox.appendChild(self.renderStatus(s));
			}
			return s;
		});
	},

	handleAction: function (cmd) {
		var self = this;
		return ctl(cmd).then(function (r) {
			if (!r.ok) {
				var e = (r.error && typeof r.error === 'object') ? (r.error.message || r.error.code) : r.error;
				alert(_('操作失败') + ': ' + (e || cmd));
			}
			return self.reloadStatus();
		});
	},

	handleSaveConfig: function (values) {
		var self = this;
		return callUciSet('usque-engine', 'main', values).then(function () {
			return callUciCommit('usque-engine');
		}).then(function () {
			return ctl('restart');
		}).then(function () {
			return self.reloadStatus();
		}).catch(function (e) {
			alert(_('保存失败') + ': ' + String(e));
		});
	},

	renderStatus: function (s) {
		var engine = s.engine || {}, phase = engine.phase_name || 'UNSPECIFIED';
		var err = engine.error && engine.error.message ? engine.error.message : null;
		var dot = s.running ? 'ok' : 'off';
		var state = s.running ? _('服务运行中') : _('服务未运行');

		var rows = [
			E('div', { 'class': 'cbi-section-node' }, [
				E('div', { 'style': 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' }, [
					E('span', { 'class': 'label label-' + (s.running ? 'success' : 'default') }, state),
					E('strong', {}, phaseText(phase)),
					E('span', { 'class': 'label' }, 'phase ' + (engine.phase || 0))
				]),
				E('p', { 'style': 'color:#888;font-size:90%' },
					err ? _('引擎错误: %s').format(err) :
						_('开机自启: %s   ·   配置文件: %s   ·   引擎版本协议: protobuf v1')
							.format(s.service_enabled ? _('是') : _('否'), s.config_present ? _('存在') : _('缺失')))
			])
		];

		var btn = function (label, cmd, cls) {
			return E('button', {
				'class': 'btn ' + (cls || 'c-button'),
				'click': L.bind(this.handleAction, this, cmd)
			}, label);
		}.bind(this);

		rows.push(E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;margin-top:10px' }, [
			btn(_('启动服务'), 'start'),
			btn(_('停止服务'), 'stop'),
			btn(_('重启服务'), 'restart'),
			btn(s.service_enabled ? _('关闭自启') : _('开启自启'), s.service_enabled ? 'disable' : 'enable', 'c-button')
		]));
		rows.push(E('div', { 'style': 'display:flex;gap:8px;flex-wrap:wrap;margin-top:8px' }, [
			btn(_('连接'), 'connect', 'c-button-action'),
			btn(_('断开'), 'disconnect'),
			btn(_('重连'), 'retry'),
			btn(_('导入 WARP 凭据'), 'provision')
		]));

		if (!engine.ok)
			rows.push(E('p', { 'style': 'color:#c00' },
				_('无法读取引擎状态: %s').format(engine.error || _('引擎未启动'))));

		return E('div', {}, rows);
	},

	render: function (data) {
		var status = data[0] || { ok: false }, cfg = data[1] || {};
		var self = this;

		this.statusBox = E('div');
		this.statusBox.appendChild(this.renderStatus(status));

		var field = function (label, name, value) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, label),
				E('div', { 'class': 'cbi-value-field' },
					E('input', { 'type': 'text', 'class': 'cbi-input-text', 'id': 'usque-engine-' + name, 'value': value || '', 'style': 'width:100%' }))
			]);
		};

		var enabled = E('input', { 'type': 'checkbox', 'id': 'usque-engine-enabled' });
		enabled.checked = (cfg.enabled === '1' || cfg.enabled === 1);

		var settings = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('服务设置 (UCI)')),
			E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, _('启用服务')),
				E('div', { 'class': 'cbi-value-field' }, enabled)
			]),
			field(_('配置文件'), 'config_file', cfg.config_file),
			field(_('IPC socket'), 'socket', cfg.socket),
			E('div', { 'style': 'margin-top:10px' }, [
				E('button', {
					'class': 'btn c-button-action',
					'click': function () {
						return self.handleSaveConfig({
							enabled: enabled.checked ? '1' : '0',
							config_file: document.getElementById('usque-engine-config_file').value,
							socket: document.getElementById('usque-engine-socket').value
						});
					}
				}, _('保存并重启')),
				E('span', { 'style': 'color:#888;margin-left:10px;font-size:90%' },
					_('修改 socket 路径时请确保父目录为 root 拥有的 0700'))
			])
		]);

		var logBox = E('pre', { 'style': 'max-height:260px;overflow:auto;background:#f5f5f5;padding:8px;font-size:90%' }, _('点击"刷新日志"查看'));
		var logSection = E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, _('运行日志')),
			E('button', {
				'class': 'btn c-button',
				'click': function () {
					return ctl('log').then(function (r) { logBox.textContent = r.log || r.error || ''; });
				}
			}, _('刷新日志')),
			logBox
		]);

		return E('div', {}, [
			E('h2', {}, _('usque Engine (Rust) — CR6608 / mipsel_24kc')),
			E('p', { 'style': 'color:#888' },
				_('本页管理 Rust 版 usque-engine；原有的 Go 版在"usque WARP"页面。控制协议经 usque-ctl 走 protobuf Unix socket。')),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('状态')),
				this.statusBox,
				E('button', {
					'class': 'btn c-button',
					'style': 'margin-top:10px',
					'click': L.bind(this.reloadStatus, this)
				}, _('刷新状态'))
			]),
			settings,
			logSection
		]);
	}
});
