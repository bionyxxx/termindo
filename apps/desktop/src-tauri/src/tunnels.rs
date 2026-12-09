//! Running port forwards: one SSH connection per host, shared by that host's forwards.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use termindo_ssh::forward::{ForwardEvent, ForwardHandle};
use termindo_ssh::SshConnection;

use crate::state::AppState;

pub struct HostTunnels {
    pub conn: Arc<SshConnection>,
    /// Forward id -> running forward.
    pub running: HashMap<String, ForwardHandle>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TunnelState {
    Starting,
    Active,
    Stopped,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub host_id: String,
    pub forward_id: String,
    pub state: TunnelState,
    pub connections: u32,
    /// Remote forwards: the port listened on at the server (picked by it when 0 was asked).
    pub bound_port: Option<u16>,
    /// Last error.
    pub error: Option<String>,
}

/// Change a forward's status and tell the UI.
pub fn update(app: &AppHandle, host_id: &str, forward_id: &str, f: impl FnOnce(&mut TunnelStatus)) {
    let state = app.state::<AppState>();
    let mut map = state.tunnel_status.lock().unwrap();
    let status = map
        .entry(forward_id.to_string())
        .or_insert_with(|| TunnelStatus {
            host_id: host_id.to_string(),
            forward_id: forward_id.to_string(),
            state: TunnelState::Stopped,
            connections: 0,
            bound_port: None,
            error: None,
        });
    f(status);
    let _ = app.emit("tunnel-update", status.clone());
}

pub fn set_state(
    app: &AppHandle,
    host_id: &str,
    forward_id: &str,
    s: TunnelState,
    error: Option<String>,
) {
    update(app, host_id, forward_id, |t| {
        t.state = s;
        t.error = error;
        if s != TunnelState::Active {
            t.connections = 0;
        }
    });
}

/// Callback for a running forward's connection events.
pub fn on_event(
    app: AppHandle,
    host_id: String,
    forward_id: String,
) -> impl Fn(ForwardEvent) + Send + Sync + 'static {
    move |ev| {
        update(&app, &host_id, &forward_id, |t| match ev {
            ForwardEvent::Opened => t.connections += 1,
            ForwardEvent::Closed => t.connections = t.connections.saturating_sub(1),
            ForwardEvent::Error(e) => t.error = Some(e),
        })
    }
}

/// Mark every forward of a dropped host entry as failed (its handles close the listeners).
pub fn fail_all(app: &AppHandle, host_id: &str, tunnels: HostTunnels, reason: &str) {
    for id in tunnels.running.keys() {
        set_state(
            app,
            host_id,
            id,
            TunnelState::Failed,
            Some(reason.to_string()),
        );
    }
}

/// Fail the host's forwards once its connection drops.
pub fn watch(app: AppHandle, host_id: String, conn: Arc<SshConnection>) {
    tauri::async_runtime::spawn(async move {
        loop {
            // shortcut: polling every 5 s, switch to a close signal from russh if one becomes available.
            tokio::time::sleep(Duration::from_secs(5)).await;
            if !conn.is_closed() {
                continue;
            }
            let state = app.state::<AppState>();
            let mut map = state.tunnels.lock().await;
            // Already replaced or stopped by the user.
            if !map
                .get(&host_id)
                .is_some_and(|t| Arc::ptr_eq(&t.conn, &conn))
            {
                return;
            }
            let tunnels = map.remove(&host_id).unwrap();
            fail_all(&app, &host_id, tunnels, "SSH connection lost");
            return;
        }
    });
}
