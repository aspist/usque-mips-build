//! Minimal control-plane client for the OpenWrt/MIPS port of usque-engine.
//!
//! The desktop Flutter GUI talks to `ControlService` over a length-prefixed
//! protobuf Unix socket. LuCI has no protobuf runtime, so this binary is the
//! bridge: it speaks the exact `usque-ipc` framing and prints one JSON line
//! per invocation for `usque-engine-luci-ctl.sh` to consume.
//!
//! This file is injected as `crates/usque-engine/src/bin/usque-ctl.rs` by the
//! cross-build workflow; it is never committed to the upstream repository.

use std::{env, path::PathBuf, process::ExitCode};

use bytes::Bytes;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use usque_ipc::{
    decode_frame, encode_frame,
    v1::{
        ConnectRequest, ControlRequest, ControlResponse, DisconnectRequest,
        GetCapabilitiesRequest, GetInitialIdentityStateRequest, GetStatusRequest,
        ListProfilesRequest, ProvisionIdentityRequest, RetryRequest, control_request,
    },
};

const DEFAULT_SOCKET: &str = "/etc/usque-engine/engine.sock";
const DEFAULT_CONFIG: &str = "/etc/usque-engine/config.json";
const MAX_FRAME_SIZE: usize = 4 * 1024 * 1024;

fn phase_name(phase: i32) -> &'static str {
    match phase {
        1 => "DISCONNECTED",
        2 => "PREPARING",
        3 => "CONNECTING_HTTP3",
        4 => "CONNECTING_HTTP2",
        5 => "CONNECTED",
        6 => "DEGRADED",
        7 => "RECONNECTING",
        8 => "DISCONNECTING",
        10 => "ERROR",
        _ => "UNSPECIFIED",
    }
}

fn fail(message: impl std::fmt::Display) -> ExitCode {
    println!("{}", json!({ "ok": false, "error": message.to_string() }));
    ExitCode::FAILURE
}

async fn round_trip(socket: &str, payload: control_request::Payload) -> Result<ControlResponse, String> {
    let mut stream = UnixStream::connect(socket)
        .await
        .map_err(|error| format!("cannot connect to {socket}: {error}"))?;
    let request = ControlRequest {
        request_id: "usque-ctl".to_owned(),
        payload: Some(payload),
    };
    let frame = encode_frame(&request).map_err(|error| error.to_string())?;
    stream
        .write_all(&frame)
        .await
        .map_err(|error| format!("control write failed: {error}"))?;
    let mut header = [0_u8; 4];
    stream
        .read_exact(&mut header)
        .await
        .map_err(|error| format!("control header read failed: {error}"))?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > MAX_FRAME_SIZE {
        return Err(format!("invalid control frame length {length}"));
    }
    let mut body = vec![0_u8; length];
    stream
        .read_exact(&mut body)
        .await
        .map_err(|error| format!("control body read failed: {error}"))?;
    let mut frame = Vec::with_capacity(4 + length);
    frame.extend_from_slice(&header);
    frame.extend_from_slice(&body);
    decode_frame::<ControlResponse>(Bytes::from(frame)).map_err(|error| error.to_string())
}

/// The Engine keeps credentials in its vault; the non-secret active profile id
/// lives in the config JSON. Connect requires an explicit, parseable UUID.
fn active_profile_id(config: &str) -> Result<String, String> {
    let text = std::fs::read_to_string(config)
        .map_err(|error| format!("cannot read {config}: {error}"))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| format!("invalid JSON in {config}: {error}"))?;
    value["active_profile_id"]
        .as_str()
        .map(str::to_owned)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| format!("active_profile_id missing in {config}"))
}

fn emit(command: &str, response: &ControlResponse) -> ExitCode {
    let error = response.error.as_ref();
    let structured = json!({
        "code": error.map(|e| e.code.clone()).unwrap_or_default(),
        "message": error.map(|e| e.message.clone()).unwrap_or_default(),
    });
    // prost-generated messages derive serde::Serialize in usque-ipc's build.rs.
    let payload: Value = serde_json::to_value(response).unwrap_or_else(|_| json!({}));
    let phase = payload
        .get("payload")
        .and_then(|p| p.get("Status"))
        .and_then(|s| s.get("phase"))
        .and_then(Value::as_i64)
        .unwrap_or(0) as i32;
    println!(
        "{}",
        json!({
            "ok": error.is_none(),
            "command": command,
            "phase": phase,
            "phase_name": phase_name(phase),
            "error": structured,
            "response": payload,
        })
    );
    if error.is_some() { ExitCode::FAILURE } else { ExitCode::SUCCESS }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut args = env::args().skip(1);
    let command = match args.next() {
        Some(command) => command,
        None => {
            eprintln!("usage: usque-ctl <status|capabilities|profiles|connect|disconnect|retry|provision|identity_state> [args]");
            return ExitCode::FAILURE;
        }
    };
    let socket = env::var("USQUE_ENGINE_SOCKET")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(DEFAULT_SOCKET));
    let config = env::var("USQUE_ENGINE_CONFIG").unwrap_or_else(|_| DEFAULT_CONFIG.to_owned());
    let socket = socket.to_string_lossy().into_owned();

    let payload = match command.as_str() {
        "status" => control_request::Payload::GetStatus(GetStatusRequest {}),
        "capabilities" => control_request::Payload::GetCapabilities(GetCapabilitiesRequest {}),
        "profiles" => control_request::Payload::ListProfiles(ListProfilesRequest {
            metadata_only: true,
        }),
        "disconnect" => control_request::Payload::Disconnect(DisconnectRequest {}),
        "retry" => control_request::Payload::Retry(RetryRequest { continuous: false }),
        "connect" => {
            let id = match args.next() {
                Some(id) => id,
                None => match active_profile_id(&config) {
                    Ok(id) => id,
                    Err(error) => return fail(error),
                },
            };
            control_request::Payload::Connect(ConnectRequest {
                profile_id: id,
                continuous: false,
                background: false,
            })
        }
        // Import an upstream (Go) usque config.json into the file-backed vault.
        // The IMPORT_SECRET path contacts no registration endpoint.
        "provision" => {
            let secret_path = args
                .next()
                .unwrap_or_else(|| "/etc/usque/config.json".to_owned());
            let warp_secret = match std::fs::read(&secret_path) {
                Ok(bytes) => bytes,
                Err(error) => return fail(format!("cannot read {secret_path}: {error}")),
            };
            let id = match args.next() {
                Some(id) => id,
                None => match active_profile_id(&config) {
                    Ok(id) => id,
                    Err(error) => return fail(error),
                },
            };
            control_request::Payload::ProvisionIdentity(ProvisionIdentityRequest {
                profile_id: id,
                warp_secret,
                terms_accepted: true,
                locale: "en_US".to_owned(),
                device_name: "CR6608".to_owned(),
                license_key: Vec::new(),
                method: 2, // IDENTITY_PROVISIONING_METHOD_IMPORT_SECRET
                zero_trust: None,
                use_p384: false,
            })
        }
        "identity_state" => {
            let id = match args.next() {
                Some(id) => id,
                None => match active_profile_id(&config) {
                    Ok(id) => id,
                    Err(error) => return fail(error),
                },
            };
            control_request::Payload::GetInitialIdentityState(GetInitialIdentityStateRequest {
                profile_id: id,
                allow_keychain_interaction: false,
            })
        }
        other => return fail(format!("unknown command: {other}")),
    };

    match round_trip(&socket, payload).await {
        Ok(response) => emit(&command, &response),
        Err(error) => fail(error),
    }
}
