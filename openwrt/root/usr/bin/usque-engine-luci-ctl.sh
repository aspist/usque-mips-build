#!/bin/sh
# /usr/bin/usque-engine-luci-ctl.sh
# LuCI 页面与 Rust usque-engine 之间的唯一桥接脚本。
# 所有子命令输出单行 JSON；rpcd ACL (luci-app-usque-engine) 只授权本脚本，
# 不开放通用 exec。控制协议由 /usr/bin/usque-ctl (protobuf over Unix socket)
# 负责，本脚本只做进程/服务管理与 JSON 组装。
#
# 子命令:
#   status                 服务状态 + 引擎 ConnectionSnapshot
#   start | stop | restart   procd 服务启停
#   enable | disable        开机自启
#   connect [profile-id]    发起 MASQUE 连接 (默认用 config.json 的 active_profile_id)
#   disconnect | retry      断开 / 重连
#   capabilities | profiles 引擎能力 / 配置档列表
#   register                使用引擎注册 WARP 账户 (usque-app 的"设置 WARP 账户")
#   license <key>           使用 WARP License Key 注册
#   zerotrust <team>         使用 Cloudflare Zero Trust 组织账户
#   import <file>           显式导入 WARP 凭据文件 (不设默认路径)
#   identity_state          初始身份状态
#   log                     最近日志
#   config                 当前 UCI 配置

CTL_BIN="/usr/bin/usque-ctl"
INITD="/etc/init.d/usque-engine"
ENGINE_DIR="/etc/usque-engine"

# stdin -> JSON 字符串 (转义 \ " 换行, 剥 \r)
jesc() {
    awk 'BEGIN{ORS="";printf "%s","\""}
         {gsub(/\r/,""); gsub(/\\/,"\\\\"); gsub(/"/,"\\\"");
          if (NR>1) printf "%s","\\n"; printf "%s",$0}
         END{printf "%s","\""}'
}

ok() { echo '{"ok":true}'; }
fail() {
    local v
    v=$(printf '%s' "$1" | jesc)
    echo "{\"ok\":false,\"error\":$v}"
    exit 0
}

# usque-ctl 即使失败也会打印单行 JSON; 空输出时兜底
run_ctl() {
    local out
    out=$("$CTL_BIN" "$@" 2>/dev/null)
    [ -n "$out" ] || out='{"ok":false,"error":"usque-ctl 无输出 (引擎未启动?)"}'
    printf '%s' "$out"
}

cmd_status() {
    local RUNNING=false AGENT_RUNNING=false AGENT_SOCK=false ENABLED=false CFG=false UCI_EN=false RAW p
    # pgrep -f would match the invoking shell's own command line; read comm instead.
    for p in /proc/[0-9]*/comm; do
        case "$(cat "$p" 2>/dev/null)" in
            usque-engine) RUNNING=true ;;
            usque-agent) AGENT_RUNNING=true ;;
        esac
    done
    [ -S "$ENGINE_DIR/agent.sock" ] && AGENT_SOCK=true
    ls /etc/rc.d/*usque-engine >/dev/null 2>&1 && ENABLED=true
    [ -f "$ENGINE_DIR/config.json" ] && CFG=true
    [ "$(uci -q get usque-engine.main.enabled)" = "1" ] && UCI_EN=true
    RAW=$(run_ctl status)
    echo "{\"ok\":true,\"running\":$RUNNING,\"agent_running\":$AGENT_RUNNING,\"agent_socket\":$AGENT_SOCK,\"service_enabled\":$ENABLED,\"uci_enabled\":$UCI_EN,\"config_present\":$CFG,\"engine\":$RAW}"
}

cmd_start()     { "$INITD" start   >/dev/null 2>&1 || fail "init.d start 失败, 查看日志: logread | grep usque-engine"; ok; }
cmd_stop()      { "$INITD" stop    >/dev/null 2>&1 || fail "init.d stop 失败"; ok; }
cmd_restart()   { "$INITD" restart >/dev/null 2>&1 || fail "init.d restart 失败"; ok; }
cmd_enable()    { "$INITD" enable  >/dev/null 2>&1 || fail "init.d enable 失败"; ok; }
cmd_disable()   { "$INITD" disable >/dev/null 2>&1 || true; rm -f /etc/rc.d/*usque-engine 2>/dev/null; ok; }
cmd_connect()    { run_ctl connect "$@"; }
cmd_disconnect() { run_ctl disconnect; }
cmd_retry()     { run_ctl retry; }
cmd_capabilities() { run_ctl capabilities; }
cmd_profiles()  { run_ctl profiles; }
cmd_register()   { run_ctl register; }
cmd_license()    { shift; run_ctl license "$@"; }
cmd_zerotrust()  { shift; run_ctl zerotrust "$@"; }
cmd_import()     { shift; run_ctl import "$@"; }
cmd_identity_state() { shift; run_ctl identity_state "$@"; }

cmd_log() {
    local v
    v=$(logread 2>/dev/null | grep -i 'usque-engine' | tail -40 | jesc)
    echo "{\"ok\":true,\"log\":$v}"
}

cmd_config() {
    local enabled config_file socket
    enabled=$(uci -q get usque-engine.main.enabled || echo 0)
    config_file=$(uci -q get usque-engine.main.config_file || echo "$ENGINE_DIR/config.json")
    socket=$(uci -q get usque-engine.main.socket || echo "$ENGINE_DIR/engine.sock")
    printf '{"ok":true,"enabled":%s,"config_file":%s,"socket":%s}\n' \
        "$(printf '%s' "$enabled" | jesc)" \
        "$(printf '%s' "$config_file" | jesc)" \
        "$(printf '%s' "$socket" | jesc)"
}

case "$1" in
    status)        cmd_status ;;
    start)         cmd_start ;;
    stop)          cmd_stop ;;
    restart)       cmd_restart ;;
    enable)        cmd_enable ;;
    disable)       cmd_disable ;;
    connect)       shift; cmd_connect "$@" ;;
    disconnect)    cmd_disconnect ;;
    retry)         cmd_retry ;;
    capabilities)  cmd_capabilities ;;
    profiles)      cmd_profiles ;;
    register)      cmd_register ;;
    license)       cmd_license "$@" ;;
    zerotrust)     cmd_zerotrust "$@" ;;
    import)        cmd_import "$@" ;;
    identity_state) cmd_identity_state "$@" ;;
    log)           cmd_log ;;
    config)        cmd_config ;;
    *) echo '{"ok":false,"error":"未知子命令"}' ;;
esac
