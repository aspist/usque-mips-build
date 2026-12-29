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
        ListProfilesRequest, ProvisionIdentityRequest, RetryRequest, ZeroTrustEnrollment,
        control_request,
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
            eprintln!("usage: usque-ctl <status|capabilities|profiles|connect|disconnect|retry|register|license|zerotrust|import|identity_state> [args]");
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
        // Engine-native identity provisioning, matching the desktop GUI's
        // "Set up WARP account" / license key / Zero Trust flows. No upstream
        // config.json is read: the identity comes from the engine only.
        "register" | "license" | "zerotrust" => {
            let (method, license_key, zero_trust) = match command.as_str() {
                "license" => {
                    let key = match args.next() {
                        Some(key) if !key.is_empty() => key.into_bytes(),
                        _ => return fail("missing license key"),
                    };
                    (3, key, None) // IDENTITY_PROVISIONING_METHOD_REGISTER_WITH_LICENSE
                }
                "zerotrust" => {
                    let team = match args.next() {
                        Some(team) if !team.is_empty() => team,
                        _ => return fail("missing organization team name"),
                    };
                    (
                        4, // IDENTITY_PROVISIONING_METHOD_REGISTER_ZERO_TRUST
                        Vec::new(),
                        Some(ZeroTrustEnrollment {
                            team_name: team,
                            callback_uri: Vec::new(),
                        }),
                    )
                }
                _ => (1, Vec::new(), None), // IDENTITY_PROVISIONING_METHOD_REGISTER
            };
            let id = match active_profile_id(&config) {
                Ok(id) => id,
                Err(error) => return fail(error),
            };
            control_request::Payload::ProvisionIdentity(ProvisionIdentityRequest {
                profile_id: id,
                warp_secret: Vec::new(),
                terms_accepted: true,
                locale: "zh_CN".to_owned(),
                device_name: "CR6608".to_owned(),
                license_key,
                method,
                zero_trust,
                use_p384: false,
            })
        }
        // Optional: import a WARP credential file carried by the caller.
        // The path is always explicit; no platform-specific default exists.
        "import" => {
            let secret_path = match args.next() {
                Some(path) => path,
                None => return fail("missing credential file path"),
            };
            let warp_secret = match std::fs::read(&secret_path) {
                Ok(bytes) => bytes,
                Err(error) => return fail(format!("cannot read {secret_path}: {error}")),
            };
            let id = match active_profile_id(&config) {
                Ok(id) => id,
                Err(error) => return fail(error),
            };
            control_request::Payload::ProvisionIdentity(ProvisionIdentityRequest {
                profile_id: id,
                warp_secret,
                terms_accepted: true,
                locale: "zh_CN".to_owned(),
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
