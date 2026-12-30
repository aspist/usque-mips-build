//! OpenWrt DNS backend: UCI-managed dnsmasq upstream servers.
//!
//! Desktop Linux uses systemd-resolved D-Bus or NetworkManager. OpenWrt 25.12
//! instead runs dnsmasq as the LAN resolver, with its upstream servers in UCI
//! `dhcp.@dnsmasq[0].server` (and `resolvfile` normally pointing at WAN DNS).
//! Setting `noresolv=1` plus `server=<plan.dns_servers>` makes dnsmasq forward
//! every query to the tunnel DNS servers; the agent's `ip rule` already routes
//! those destinations through the owned TUN, so queries cannot leak to WAN.
//! The exact prior UCI values are stored in the agent recovery journal and
//! restored only when the current values still match what this operation wrote.

use std::{fs, io, net::IpAddr};

use super::{
    command::{self, Tool},
    dns::{DnsReceipt, OpenWrtDns},
    journal::Resources,
};
use crate::plan::ValidatedTunnelPlan;

const RESOLV_AUTO: &str = "/tmp/resolv.conf.d/resolv.conf.auto";
const DNSMASQ_SECTION: &str = "dhcp.@dnsmasq[0]";
const MAX_SERVERS: usize = 16;

pub fn probe() -> io::Result<DnsReceipt> {
    let previous = capture()?;
    Ok(DnsReceipt::OpenWrt { previous })
}

pub fn capture() -> io::Result<OpenWrtDns> {
    // `uci -q get` prints list values on ONE space-separated line, e.g.
    // "1.1.1.1 2606:4700:4700::1111"; splitting on lines would collapse them
    // into a single bogus server and fail the post-apply readback check.
    let servers: Vec<String> =
        match uci_optional(&["-q", "get", &format!("{DNSMASQ_SECTION}.server")])? {
            Some(text) => text.split_whitespace().map(str::to_owned).collect(),
            None => Vec::new(),
        };
    if servers.len() > MAX_SERVERS {
        return Err(unavailable("OpenWrt dnsmasq has too many upstream servers"));
    }
    let noresolv = uci_optional(&["-q", "get", &format!("{DNSMASQ_SECTION}.noresolv")])?;
    Ok(OpenWrtDns { servers, noresolv })
}

/// Physical DNS as seen by netifd/dnsmasq on the WAN side. Used only for
/// validating exact socket leases (registration/probe), never for routing.
pub fn physical_dns() -> io::Result<Vec<IpAddr>> {
    let content = fs::read_to_string(RESOLV_AUTO)
        .or_else(|_| fs::read_to_string("/etc/resolv.conf"))?;
    if content.len() > 64 * 1024 {
        return Err(unavailable("OpenWrt resolver configuration exceeds limit"));
    }
    let mut servers = Vec::new();
    for line in content.lines() {
        let mut words = line
            .split(['#', ';'])
            .next()
            .unwrap_or_default()
            .split_whitespace();
        if words.next() == Some("nameserver")
            && let Some(address) = words.next()
            && let Ok(ip) = address.parse::<IpAddr>()
            && !ip.is_loopback()
            && !ip.is_unspecified()
            && !ip.is_multicast()
        {
            servers.push(ip);
        }
    }
    servers.sort();
    servers.dedup();
    servers.truncate(8);
    Ok(servers)
}

pub fn apply(previous: &OpenWrtDns, dns_servers: &[IpAddr]) -> io::Result<()> {
    let expected: Vec<String> = dns_servers.iter().map(ToString::to_string).collect();
    if expected.is_empty() || expected.len() > MAX_SERVERS {
        return Err(unavailable("invalid OpenWrt tunnel DNS server list"));
    }
    uci_delete_optional(&format!("{DNSMASQ_SECTION}.server"))?;
    for server in &expected {
        // OpenWrt uci only accepts the assignment form: add_list <key>=<value>.
        // The split form (<key> <value>) exits 255 with a usage error.
        let assignment = format!("{DNSMASQ_SECTION}.server={server}");
        uci(&["-q", "add_list", assignment.as_str()])?;
    }
    uci(&["-q", "set", &format!("{DNSMASQ_SECTION}.noresolv=1")])?;
    uci(&["commit", "dhcp"])?;
    restart_dnsmasq()?;
    if capture()?.servers != expected || capture()?.noresolv.as_deref() != Some("1") {
        return Err(denied("OpenWrt DNS configuration could not be verified"));
    }
    let _ = previous;
    Ok(())
}

/// Compare-and-restore: never overwrite values changed by another actor after
/// this operation wrote them.
pub fn restore(previous: &OpenWrtDns, dns_servers: &[IpAddr]) -> io::Result<()> {
    let expected: Vec<String> = dns_servers.iter().map(ToString::to_string).collect();
    let current = capture()?;
    if current.servers != expected || current.noresolv.as_deref() != Some("1") {
        return Ok(());
    }
    uci_delete_optional(&format!("{DNSMASQ_SECTION}.server"))?;
    for server in &previous.servers {
        let assignment = format!("{DNSMASQ_SECTION}.server={server}");
        uci(&["-q", "add_list", assignment.as_str()])?;
    }
    match &previous.noresolv {
        Some(value) => {
            uci(&[
                "-q",
                "set",
                &format!("{DNSMASQ_SECTION}.noresolv={value}"),
            ])?;
        }
        None => {
            uci_delete_optional(&format!("{DNSMASQ_SECTION}.noresolv"))?;
        }
    }
    uci(&["commit", "dhcp"])?;
    restart_dnsmasq()
}

pub fn inspect(plan: &ValidatedTunnelPlan) -> io::Result<bool> {
    let expected: Vec<String> = plan.dns_servers.iter().map(ToString::to_string).collect();
    let current = capture()?;
    Ok(current.servers == expected && current.noresolv.as_deref() == Some("1"))
}

pub fn inspect_platform(resources: &Resources, plan: &ValidatedTunnelPlan) -> io::Result<bool> {
    let _ = resources;
    inspect(plan)
}

fn uci(args: &[&str]) -> io::Result<()> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    command::run(Tool::Uci, &args, None).map(|_| ())
}

/// `uci -q delete` exits 1 (or 4 on some builds) when the option is absent.
/// Recovery must treat that as "already restored" rather than failing, so the
/// kill switch can always be released even after a partially applied plan.
fn uci_delete_optional(key: &str) -> io::Result<()> {
    match uci(&["-q", "delete", key]) {
        Ok(()) => Ok(()),
        Err(error)
            if usque_ipc::linux_failure::detail(&error)
                .is_some_and(|detail| matches!(detail.exit_code, Some(1) | Some(4))) =>
        {
            Ok(())
        }
        Err(error) => Err(error),
    }
}

fn uci_output(args: &[&str]) -> io::Result<String> {
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let bytes = command::run(Tool::Uci, &args, None)?;
    String::from_utf8(bytes).map_err(|_| unavailable("invalid OpenWrt UCI response"))
}

fn uci_optional(args: &[&str]) -> io::Result<Option<String>> {
    match uci_output(args) {
        Ok(text) => Ok(Some(text.trim().to_owned())),
        Err(error)
            if usque_ipc::linux_failure::detail(&error)
                .is_some_and(|detail| matches!(detail.exit_code, Some(1) | Some(4))) =>
        {
            // `uci -q get` exits 1 (or 4 on some builds) when an option is absent.
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn restart_dnsmasq() -> io::Result<()> {
    command::run(Tool::DnsmasqInit, &["restart".into()], None).map(|_| ())
}

fn denied(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}
fn unavailable(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::Unsupported, message)
}
