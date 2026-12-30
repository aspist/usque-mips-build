#!/usr/bin/env python3
"""Apply OpenWrt (CR6608 / OpenWrt 25.12) Agent port patches in the builder.

Usage: python3 apply_openwrt_agent.py <checkout-dir> <port-assets/agent-dir>

Every replacement is asserted against its exact anchor so an upstream change
fails the build loudly instead of silently producing a broken Agent. The
upstream desktop Linux code in the git repository is never modified.
"""
from __future__ import annotations

import pathlib
import shutil
import sys

ROOT = pathlib.Path(sys.argv[1]).resolve()
ASSETS = pathlib.Path(sys.argv[2]).resolve()


def sub(rel: str, old: str, new: str, count: int = 1) -> None:
    path = ROOT / rel
    text = path.read_text(encoding="utf-8")
    found = text.count(old)
    assert found >= count, f"anchor missing in {rel} ({found} < {count}): {old[:120]!r}"
    path.write_text(text.replace(old, new, count), encoding="utf-8")
    print(f"patched {rel}: {old.splitlines()[0][:70]}")


# ---------------------------------------------------------------------------
# 1. Protobuf enums: additive values for the OpenWrt DNS/command adapters.
# ---------------------------------------------------------------------------
sub(
    "proto/usque/agent/v1/agent.proto",
    "  LINUX_DNS_BACKEND_NETWORK_MANAGER = 2;\n}",
    "  LINUX_DNS_BACKEND_NETWORK_MANAGER = 2;\n"
    "  LINUX_DNS_BACKEND_OPENWRT_DNSMASQ = 3;\n}",
)
sub(
    "proto/usque/agent/v1/agent.proto",
    "  LINUX_COMMAND_ADAPTER_BUSCTL = 2;\n}",
    "  LINUX_COMMAND_ADAPTER_BUSCTL = 2;\n"
    "  LINUX_COMMAND_ADAPTER_OPENWRT_UCI = 3;\n"
    "  LINUX_COMMAND_ADAPTER_OPENWRT_INIT = 4;\n}",
)

# ---------------------------------------------------------------------------
# 2. Fixed paths and module registration.
#    /run and /var are symlinks into tmpfs on OpenWrt; strict root-owned
#    parent checks therefore require the real /etc/usque-engine directory.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/mod.rs",
    """pub mod network;
pub mod server;
pub mod transport;

pub const SOCKET_PATH: &str = "/run/usque/agent.sock";
pub const INSTALL_RECORD_PATH: &str = "/etc/usque/install.json";
pub const ENGINE_PATH: &str = "/usr/lib/usque/usque-engine";
pub const JOURNAL_PATH: &str = "/var/lib/usque/agent-linux.json";""",
    """pub mod network;
pub mod openwrt_dns;
pub mod server;
pub mod transport;

// OpenWrt keeps all runtime state inside the root-owned 0700 Engine directory;
// /run -> /var/run -> /tmp/run are symlinks and fail strict parent checks.
pub const SOCKET_PATH: &str = "/etc/usque-engine/agent.sock";
pub const INSTALL_RECORD_PATH: &str = "/etc/usque-engine/install.json";
pub const ENGINE_PATH: &str = "/usr/bin/usque-engine";
pub const JOURNAL_PATH: &str = "/etc/usque-engine/agent-linux.json";""",
)
shutil.copyfile(
    ASSETS / "openwrt_dns.rs",
    ROOT / "crates/usque-agent/src/linux/openwrt_dns.rs",
)

# ---------------------------------------------------------------------------
# 3. Command adapter: UCI + dnsmasq init script replace systemd D-Bus tools.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/command.rs",
    'const BUSCTL_CANDIDATES: &[&str] = &["/usr/bin/busctl"];',
    'const BUSCTL_CANDIDATES: &[&str] = &["/usr/bin/busctl"];\n'
    'const UCI_CANDIDATES: &[&str] = &["/sbin/uci", "/usr/bin/uci", "/usr/sbin/uci"];\n'
    'const DNSMASQ_INIT_CANDIDATES: &[&str] = &["/etc/init.d/dnsmasq"];',
)
sub(
    "crates/usque-agent/src/linux/command.rs",
    """pub enum Tool {
    Nft,
    Busctl,
}""",
    """pub enum Tool {
    Nft,
    Busctl,
    Uci,
    DnsmasqInit,
}""",
)
sub(
    "crates/usque-agent/src/linux/command.rs",
    """            Self::Busctl => BUSCTL_CANDIDATES,
        }
    }""",
    """            Self::Busctl => BUSCTL_CANDIDATES,
            Self::Uci => UCI_CANDIDATES,
            Self::DnsmasqInit => DNSMASQ_INIT_CANDIDATES,
        }
    }""",
)
sub(
    "crates/usque-agent/src/linux/command.rs",
    """            Self::Busctl => LinuxCommandAdapter::Busctl,
        }
    }""",
    """            Self::Busctl => LinuxCommandAdapter::Busctl,
            Self::Uci => LinuxCommandAdapter::OpenwrtUci,
            Self::DnsmasqInit => LinuxCommandAdapter::OpenwrtInit,
        }
    }""",
)

# ---------------------------------------------------------------------------
# 4. Caller policy: mipsel + apk install record, root Engine on OpenWrt.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/auth.rs",
    """            "x86_64" => "amd64",
            "aarch64" => "arm64",
            _ => {""",
    """            "x86_64" => "amd64",
            "aarch64" => "arm64",
            "mips" => "mips",
            _ => {""",
)
sub(
    "crates/usque-agent/src/linux/auth.rs",
    '|| !matches!(self.format.as_str(), "deb" | "rpm" | "appimage")',
    '|| !matches!(self.format.as_str(), "deb" | "rpm" | "appimage" | "apk")',
)
sub(
    "crates/usque-agent/src/linux/auth.rs",
    """        if peer.uid == 0 {
            return Err(denied(
                Rejection::RootCaller,
                "the Engine must run as a regular user",
            ));
        }
        // A pidfd pins the process independently of PID reuse.""",
    """        // OpenWrt has no unprivileged service account: Engine and Agent both
        // run as root. Caller integrity is still enforced by the exact
        // installed Engine digest, /proc/<pid>/exe inode and executable maps.
        // A pidfd pins the process independently of PID reuse.""",
)

# The recovery journal rejects a zero uid because desktop Linux runs the
# Engine as an ordinary user. On OpenWrt there is no such account, so the
# root Engine allowed by auth.rs must also be accepted here; caller
# integrity still comes from the installed Engine digest and /proc checks.
sub(
    "crates/usque-agent/src/linux/journal.rs",
    """        if owner.uid == 0 || owner.process_id == 0 || owner.process_start_time == 0 {
            return Err(invalid("invalid Linux owner"));
        }""",
    """        if owner.process_id == 0 || owner.process_start_time == 0 {
            return Err(invalid("invalid Linux owner"));
        }""",
)

# OpenWrt procd injects LD_PRELOAD=/lib/libsetlbf.so into every service for
# UBIFS. Permit only that exact root-owned system library; all other LD_*
# overrides stay rejected.
sub(
    "crates/usque-agent/src/linux/auth.rs",
    """        let key = variable
            .split(|byte| *byte == b'=')
            .next()
            .unwrap_or_default();
        if unsafe_loader_variable(key) {""",
    """        if unsafe_loader_variable(variable) {""",
)
sub(
    "crates/usque-agent/src/linux/auth.rs",
    """fn unsafe_loader_variable(key: &[u8]) -> bool {
    key.starts_with(b"LD_")""",
    """fn unsafe_loader_variable(variable: &[u8]) -> bool {
    let (key, value) = match variable.iter().position(|byte| *byte == b'=') {
        Some(index) => (&variable[..index], &variable[index + 1..]),
        None => (variable, &b""[..]),
    };
    if key == b"LD_PRELOAD" && value == b"/lib/libsetlbf.so" {
        return !open_trusted_system_file(Path::new("/lib/libsetlbf.so"))
            .and_then(|file| Ok(file.metadata().is_ok_and(|m| m.is_file())))
            .unwrap_or(false);
    }
    key.starts_with(b"LD_")""",
)

# OpenWrt kernels commonly disable CONFIG_PROC_PAGE_MONITOR, so /proc/<pid>/smaps
# does not exist. Fall back to /proc/<pid>/maps and keep the exact root-owned
# path/device/inode verification; smaps page accounting is unavailable there.
sub(
    "crates/usque-agent/src/linux/auth.rs",
    """    let mut mappings = String::new();
    File::open(format!("/proc/{pid}/smaps"))?
        .take(8 * 1024 * 1024 + 1)
        .read_to_string(&mut mappings)?;
    if mappings.len() > 8 * 1024 * 1024 {
        return Err(denied(
            Rejection::ExecutableMapping,
            "Engine memory mappings exceed limit",
        ));
    }
    verify_mappings(
        &executable_mappings(&mappings)?,
        known,
        trusted_file_has_identity,
    )
}""",
    """    let mut mappings = String::new();
    let smaps_available = match File::open(format!("/proc/{pid}/smaps")) {
        Ok(mut file) => {
            file.take(8 * 1024 * 1024 + 1)
                .read_to_string(&mut mappings)?;
            true
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    if mappings.len() > 8 * 1024 * 1024 {
        return Err(denied(
            Rejection::ExecutableMapping,
            "Engine memory mappings exceed limit",
        ));
    }
    let executable = if smaps_available {
        executable_mappings(&mappings)?
    } else {
        mappings.clear();
        File::open(format!("/proc/{pid}/maps"))?
            .take(8 * 1024 * 1024 + 1)
            .read_to_string(&mut mappings)?;
        if mappings.len() > 8 * 1024 * 1024 {
            return Err(denied(
                Rejection::ExecutableMapping,
                "Engine memory mappings exceed limit",
            ));
        }
        executable_mapping_lines(&mappings)
    };
    verify_mappings(&executable, known, trusted_file_has_identity)
}

/// Address/permission/inode lines in /proc/<pid>/maps (no smaps page accounting).
fn executable_mapping_lines(maps: &str) -> Vec<&str> {
    maps.lines()
        .filter(|line| {
            let mut parts = line.split_whitespace();
            let address = parts.next().unwrap_or_default();
            let is_range = address.split_once('-').is_some_and(|(start, end)| {
                !start.is_empty()
                    && !end.is_empty()
                    && start
                        .bytes()
                        .chain(end.bytes())
                        .all(|byte| byte.is_ascii_hexdigit())
            });
            is_range
                && parts
                    .next()
                    .is_some_and(|permissions| permissions.contains('x'))
        })
        .collect()
}""",
)

# ---------------------------------------------------------------------------
# 5. DnsReceipt: journaled OpenWrt dnsmasq upstream snapshot.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/dns.rs",
    """pub enum DnsReceipt {
    #[default]
    Resolved,
    NetworkManager {
        previous: GlobalDns,
    },
}""",
    """pub enum DnsReceipt {
    #[default]
    Resolved,
    NetworkManager {
        previous: GlobalDns,
    },
    OpenWrt {
        previous: OpenWrtDns,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct OpenWrtDns {
    pub servers: Vec<String>,
    pub noresolv: Option<String>,
}""",
)

# ---------------------------------------------------------------------------
# 6. NativeBackend: replace systemd-resolved with OpenWrt dnsmasq UCI.
#    nftables JSON guard and raw netlink TUN/routes are shared unchanged.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """        command::resolve(Tool::Nft)?;
        command::resolve(Tool::Busctl)?;
        Ok(())""",
    """        command::resolve(Tool::Nft)?;
        command::resolve(Tool::Uci)?;
        command::resolve(Tool::DnsmasqInit)?;
        Ok(())""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    "        resources.dns = select_dns_backend(active_resolver(), super::dns::capture_network_manager)?;",
    "        resources.dns = super::openwrt_dns::probe()?;",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """                match &resources.dns {
                    super::dns::DnsReceipt::Resolved => configure_dns(resources, plan)?,
                    super::dns::DnsReceipt::NetworkManager { previous } => {
                        super::dns::apply_network_manager(previous, &plan.dns_servers)?
                    }
                }""",
    """                match &resources.dns {
                    super::dns::DnsReceipt::OpenWrt { previous } => {
                        super::openwrt_dns::apply(previous, &plan.dns_servers)?
                    }
                    _ => return Err(unavailable("unexpected OpenWrt DNS receipt")),
                }""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """            Step::Dns => match &resources.dns {
                super::dns::DnsReceipt::Resolved => restore_dns(resources, plan)?,
                super::dns::DnsReceipt::NetworkManager { previous } => {
                    super::dns::restore_network_manager(previous, &plan.dns_servers)?
                }
            },""",
    """            Step::Dns => match &resources.dns {
                super::dns::DnsReceipt::OpenWrt { previous } => {
                    super::openwrt_dns::restore(previous, &plan.dns_servers)?
                }
                _ => return Err(unavailable("unexpected OpenWrt DNS receipt")),
            },""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """            match backend {
                super::dns::DnsReceipt::Resolved => LinuxDnsBackend::Resolved,
                super::dns::DnsReceipt::NetworkManager { .. } => LinuxDnsBackend::NetworkManager,
            },""",
    """            match backend {
                super::dns::DnsReceipt::Resolved => LinuxDnsBackend::Resolved,
                super::dns::DnsReceipt::NetworkManager { .. } => LinuxDnsBackend::NetworkManager,
                super::dns::DnsReceipt::OpenWrt { .. } => LinuxDnsBackend::OpenwrtDnsmasq,
            },""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """fn physical_snapshot_inner(backend: &super::dns::DnsReceipt) -> io::Result<Vec<PhysicalInterface>> {
    let mut interfaces = network::physical_interfaces()?;
    match backend {""",
    """fn physical_snapshot_inner(backend: &super::dns::DnsReceipt) -> io::Result<Vec<PhysicalInterface>> {
    if matches!(backend, super::dns::DnsReceipt::OpenWrt { .. }) {
        let dns = super::openwrt_dns::physical_dns()?;
        let mut interfaces = network::physical_interfaces()?;
        for link in &mut interfaces {
            link.dns_servers = dns.clone();
        }
        return Ok(interfaces);
    }
    let mut interfaces = network::physical_interfaces()?;
    match backend {""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """        let dns = match &resources.dns {
            super::dns::DnsReceipt::Resolved => (|| {""",
    """        let dns = match &resources.dns {
            super::dns::DnsReceipt::OpenWrt { .. } => super::openwrt_dns::inspect(plan),
            super::dns::DnsReceipt::Resolved => (|| {""",
)
sub(
    "crates/usque-agent/src/linux/backend.rs",
    """    match backend {
        super::dns::DnsReceipt::Resolved => {
            (|| -> io::Result<()> {""",
    """    match backend {
        super::dns::DnsReceipt::OpenWrt { .. } => unreachable!("OpenWrt handled above"),
        super::dns::DnsReceipt::Resolved => {
            (|| -> io::Result<()> {""",
)
# MIPS32 musl defines libc::Ioctl as i32 (c_ulong on x86_64/aarch64). MIPS
# also uses a different _IOC encoding: NONE=1, READ=2, WRITE=4, DIRSHIFT=29
# (asm-generic uses 0/2/1 and 30). On MIPS TUNGETIFF=_IOR('T',210,int) is
# 0x4004_54d2 and TUNSETIFF=_IOW('T',202,int) is 0x8004_54ca -- the generic
# encodings are swapped, so passing them makes tun_chr_ioctl fall through to
# an unattached tun_file and return EBADFD ("File descriptor in bad state").
sub(
    "crates/usque-agent/src/linux/network.rs",
    "0x8004_54d2 as libc::c_ulong,",
    "0x4004_54d2_u32 as libc::Ioctl,",
)
sub(
    "crates/usque-agent/src/linux/network.rs",
    "0x4004_54ca as libc::c_ulong,",
    "0x8004_54ca_u32 as libc::Ioctl,",
)
sub(
    "crates/usque-agent/src/linux/coordinator.rs",
    """                        super::dns::DnsReceipt::NetworkManager { .. } => {
                            usque_ipc::agent_v1::LinuxDnsBackend::NetworkManager
                        }
                    } as i32;""",
    """                        super::dns::DnsReceipt::NetworkManager { .. } => {
                            usque_ipc::agent_v1::LinuxDnsBackend::NetworkManager
                        }
                        super::dns::DnsReceipt::OpenWrt { .. } => {
                            usque_ipc::agent_v1::LinuxDnsBackend::OpenwrtDnsmasq
                        }
                    } as i32;""",
)

# ---------------------------------------------------------------------------
# 6b. OpenWrt router LAN offload: policy-route br-lan ingress into the owned
#     TUN table, NAT LAN clients into the single WARP address, and keep the
#     forward kill switch (only LAN<->TUN and conntrack replies are accepted).
# ---------------------------------------------------------------------------
sub(
    "crates/usque-agent/src/linux/firewall.rs",
    """    // Forwarding must not bypass the host output policy, including IPv6.
    commands.push(json!({"add":{"chain":{"family":"inet","table":table,"name":"forward","type":"filter","hook":"forward","prio":-200,"policy":"drop"}}}));
    json!({"nftables":commands})""",
    """    // Forwarding must not bypass the host output policy, including IPv6.
    commands.push(json!({"add":{"chain":{"family":"inet","table":table,"name":"forward","type":"filter","hook":"forward","prio":-200,"policy":"drop"}}}));
    // OpenWrt is a router: permit LAN clients through the owned TUN and
    // conntrack replies, while still dropping any direct LAN->WAN leak.
    commands.push(rule(
        table,
        "forward",
        vec![
            // nft's JSON delinearizer canonicalizes a bare ct-state list to
            // {"|": [...]}; guard verification is a strict JSON comparison.
            matches(json!({"ct":{"key":"state"}}), json!({"|": ["established", "related"]})),
            json!({"accept":null}),
        ],
    ));
    commands.push(rule(
        table,
        "forward",
        vec![
            matches(json!({"meta":{"key":"iifname"}}), json!("br-lan")),
            matches(json!({"meta":{"key":"oifname"}}), json!(resources.interface_name)),
            json!({"accept":null}),
        ],
    ));
    commands.push(rule(
        table,
        "forward",
        vec![
            matches(json!({"meta":{"key":"iifname"}}), json!("br-lan")),
            matches(json!({"meta":{"key":"oifname"}}), json!("br-lan")),
            json!({"accept":null}),
        ],
    ));
    // Single assigned WARP address: masquerade LAN sources leaving via TUN.
    commands.push(json!({"add":{"chain":{"family":"inet","table":table,"name":"postrouting","type":"nat","hook":"postrouting","prio":100,"policy":"accept"}}}));
    commands.push(rule(
        table,
        "postrouting",
        vec![
            matches(json!({"meta":{"key":"oifname"}}), json!(resources.interface_name)),
            json!({"masquerade":null}),
        ],
    ));
    json!({"nftables":commands})""",
)

sub(
    "crates/usque-agent/src/linux/network.rs",
    """        request_ack(RTM_NEWRULE, CREATE_EXCLUSIVE, rule(resources, family))?;
    }
    Ok(())
}""",
    """        request_ack(RTM_NEWRULE, CREATE_EXCLUSIVE, rule(resources, family))?;
        request_ack(RTM_NEWRULE, CREATE_EXCLUSIVE, lan_rule(resources, family))?;
    }
    Ok(())
}""",
)
sub(
    "crates/usque-agent/src/linux/network.rs",
    """                if table != resources.route_table
                    && !(kind == RTM_GETRULE && priority == Some(resources.rule_priority))
                {""",
    """                if table != resources.route_table
                    && !(kind == RTM_GETRULE
                        && matches!(
                            priority,
                            Some(p) if p == resources.rule_priority || p == resources.rule_priority + 1
                        ))
                {""",
)
sub(
    "crates/usque-agent/src/linux/network.rs",
    """        let expected_rules = if expected_active {
            vec![canonical_route(
                rule(resources, family),
                true,
                loopback_index,
            )?]
        } else {
            Vec::new()
        };""",
    """        let expected_rules = if expected_active {
            vec![
                canonical_route(rule(resources, family), true, loopback_index)?,
                canonical_route(lan_rule(resources, family), true, loopback_index)?,
            ]
        } else {
            Vec::new()
        };""",
)
sub(
    "crates/usque-agent/src/linux/network.rs",
    """        remove_exact(RTM_DELRULE, rule(resources, family))?;""",
    """        remove_exact(RTM_DELRULE, rule(resources, family))?;
        remove_exact(RTM_DELRULE, lan_rule(resources, family))?;""",
)
sub(
    "crates/usque-agent/src/linux/network.rs",
    """fn required_index(resources: &Resources) -> io::Result<u32> {""",
    """/// OpenWrt router ingress rule: send LAN client traffic into the owned TUN
/// table. RFC1918 exclusions are throw routes there, so LAN stays direct.
fn lan_rule(resources: &Resources, family: u8) -> Vec<u8> {
    let mut payload = vec![family, 0, 0, 0, 0, 0, 0, 1];
    payload.extend_from_slice(&0_u32.to_ne_bytes());
    attribute(
        &mut payload,
        6,
        &(resources.rule_priority + 1).to_ne_bytes(),
    );
    attribute(&mut payload, 3, b"br-lan\\0");
    attribute(&mut payload, 15, &resources.route_table.to_ne_bytes());
    attribute(&mut payload, 21, &[ROUTE_PROTOCOL]);
    payload
}

fn required_index(resources: &Resources) -> io::Result<u32> {""",
)

# ---------------------------------------------------------------------------
# 7. Agent server: lock path and root-only socket permissions.
# ---------------------------------------------------------------------------
# The shared 32-bit atomic pass rewrites `std::sync::{OnceLock, atomic::AtomicU64}`
# into an invalid nested path; repair it to a proper top-level import.
sub(
    "crates/usque-agent/src/linux/server.rs",
    """    use std::sync::{OnceLock, portable_atomic::AtomicU64};""",
    """    use std::sync::OnceLock;
    use portable_atomic::AtomicU64;""",
)
sub(
    "crates/usque-agent/src/linux/server.rs",
    'let path = Path::new("/run/usque/agent.lock");',
    'let path = Path::new("/etc/usque-engine/agent.lock");',
)
sub(
    "crates/usque-agent/src/linux/server.rs",
    "fs::set_permissions(SOCKET_PATH, fs::Permissions::from_mode(0o666))?;",
    "fs::set_permissions(SOCKET_PATH, fs::Permissions::from_mode(0o600))?;",
)
# Port-only diagnostic: log the exact AgentError returned to the Engine so
# OpenWrt failures are visible in logread instead of an empty Engine detail.
sub(
    "crates/usque-agent/src/linux/server.rs",
    """            Err(error) => (
                AgentResponse {
                    request_id: request.request_id,
                    error: Some(agent_error(error)),
                    payload: None,
                },
                None,
            ),""",
    """            Err(error) => {
                // EvidenceError::Display only carries stage/reason, so walk
                // the source chain to expose the concrete io error text.
                let mut chain = String::new();
                let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&error);
                while let Some(err) = source {
                    if !chain.is_empty() {
                        chain.push_str(" <- ");
                    }
                    chain.push_str(&err.to_string());
                    source = err.source();
                }
                let agent_error = agent_error(error);
                tracing::warn!(
                    agent_error_code = agent_error.code.as_str(),
                    agent_error_chain = %chain,
                    "Linux Agent request failed: {}",
                    agent_error.message
                );
                (
                    AgentResponse {
                        request_id: request.request_id,
                        error: Some(agent_error),
                        payload: None,
                    },
                    None,
                )
            }""",
)

# ---------------------------------------------------------------------------
# 8. Engine side: match agent socket, observation paths, MIPS seccomp arch.
# ---------------------------------------------------------------------------
sub(
    "crates/usque-engine/src/linux_agent.rs",
    'pub(crate) const SOCKET_PATH: &str = "/run/usque/agent.sock";',
    'pub(crate) const SOCKET_PATH: &str = "/etc/usque-engine/agent.sock";',
)
sub(
    "crates/usque-engine/src/linux_agent.rs",
    '        for path in [Path::new("/run"), Path::new("/run/usque")] {',
    '        for path in [Path::new("/etc"), Path::new("/etc/usque-engine")] {',
)
sub(
    "crates/usque-engine/src/linux_service.rs",
    'let runtime_directory = present("/run/usque", |m| m.is_dir() && m.mode() & 0o022 == 0);',
    'let runtime_directory = present("/etc/usque-engine", |m| m.is_dir() && m.mode() & 0o022 == 0);',
)
sub(
    "crates/usque-engine/src/linux_service.rs",
    'agent_file: present("/usr/lib/usque/usque-agent", |m| {',
    'agent_file: present("/usr/bin/usque-agent", |m| {',
)
sub(
    "crates/usque-engine/src/linux_observation.rs",
    '"/etc/usque/install.json"',
    '"/etc/usque-engine/install.json"',
)
sub(
    "crates/usque-engine/src/tunnel_host/sandbox.rs",
    """    let arch = if cfg!(target_arch = "x86_64") {
        0xc000003e
    } else {
        0xc00000b7
    };""",
    """    let arch = if cfg!(target_arch = "x86_64") {
        0xc000_003e
    } else if cfg!(target_arch = "mips") {
        0x4000_0008 // AUDIT_ARCH_MIPSEL
    } else {
        0xc000_00b7
    };""",
)
sub(
    "crates/usque-engine/src/tunnel_host/sandbox.rs",
    "jump(0x15, libc::SYS_io_uring_setup as u32, 0, 1),",
    "// asm-generic io_uring_setup; libc omits the alias on some MIPS targets\n        jump(0x15, 425_u32, 0, 1),",
)

print("all OpenWrt Agent patches applied cleanly")
