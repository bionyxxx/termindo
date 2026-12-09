//! Port forwarding commands.

use std::collections::HashMap;
use std::sync::Arc;

use tauri::{AppHandle, State};
use termindo_core::models::ForwardKind;
use termindo_ssh::forward::{start_dynamic, start_local, start_remote};

use crate::commands::ssh::{connect_host, resolve_target, ConnectTarget};
use crate::error::{CmdError, CmdResult};
use crate::state::AppState;
use crate::tunnels::{self, HostTunnels, TunnelState, TunnelStatus};

#[tauri::command]
pub async fn tunnel_start(
    app: AppHandle,
    state: State<'_, AppState>,
    target: ConnectTarget,
    forward_id: String,
) -> CmdResult<()> {
    if target.host_id.is_none() {
        return Err(CmdError::invalid("port forwarding needs a saved host"));
    }
    let host = resolve_target(&state, &target)?;
    let fwd = host
        .options
        .forwards
        .iter()
        .find(|f| f.id == forward_id)
        .cloned()
        .ok_or_else(|| CmdError::not_found("port forward not found"))?;
    fwd.validate().map_err(CmdError::invalid)?;

    // Held across connect, so two quick clicks don't open two connections to the host.
    let mut map = state.tunnels.lock().await;
    if map
        .get(&host.id)
        .is_some_and(|t| t.running.contains_key(&forward_id))
    {
        return Ok(());
    }
    if map.get(&host.id).is_some_and(|t| t.conn.is_closed()) {
        let old = map.remove(&host.id).unwrap();
        tunnels::fail_all(&app, &host.id, old, "SSH connection lost");
    }
    tunnels::set_state(&app, &host.id, &forward_id, TunnelState::Starting, None);

    let conn = match map.get(&host.id) {
        Some(t) => t.conn.clone(),
        None => match connect_host(&app, &host, &target).await {
            Ok((conn, _log)) => {
                let conn = Arc::new(conn);
                tunnels::watch(app.clone(), host.id.clone(), conn.clone());
                map.insert(
                    host.id.clone(),
                    HostTunnels {
                        conn: conn.clone(),
                        running: HashMap::new(),
                    },
                );
                conn
            }
            Err(e) => {
                tunnels::set_state(
                    &app,
                    &host.id,
                    &forward_id,
                    TunnelState::Failed,
                    Some(e.message.clone()),
                );
                return Err(e);
            }
        },
    };

    let events = tunnels::on_event(app.clone(), host.id.clone(), forward_id.clone());
    let bind = (fwd.bind_host.clone(), fwd.bind_port);
    let dest = (fwd.dest_host.clone(), fwd.dest_port);
    let started = match fwd.kind {
        ForwardKind::Dynamic => start_dynamic(conn, bind, events).await,
        ForwardKind::Local => start_local(conn, bind, dest, events).await,
        ForwardKind::Remote => start_remote(conn, bind, dest, events).await,
    };
    let entry = map.get_mut(&host.id).unwrap();
    match started {
        Ok(handle) => {
            let bound = (fwd.kind == ForwardKind::Remote).then(|| handle.port());
            entry.running.insert(forward_id.clone(), handle);
            tunnels::update(&app, &host.id, &forward_id, |t| {
                t.state = TunnelState::Active;
                t.error = None;
                t.bound_port = bound;
            });
            Ok(())
        }
        Err(e) => {
            if entry.running.is_empty() {
                let t = map.remove(&host.id).unwrap();
                t.conn.disconnect().await;
            }
            let e = CmdError::from(e);
            tunnels::set_state(
                &app,
                &host.id,
                &forward_id,
                TunnelState::Failed,
                Some(e.message.clone()),
            );
            Err(e)
        }
    }
}

#[tauri::command]
pub async fn tunnel_stop(
    app: AppHandle,
    state: State<'_, AppState>,
    host_id: String,
    forward_id: String,
) -> CmdResult<()> {
    let mut map = state.tunnels.lock().await;
    if let Some(t) = map.get_mut(&host_id) {
        t.running.remove(&forward_id);
        if t.running.is_empty() {
            let t = map.remove(&host_id).unwrap();
            t.conn.disconnect().await;
        }
    }
    tunnels::set_state(&app, &host_id, &forward_id, TunnelState::Stopped, None);
    Ok(())
}

#[tauri::command]
pub fn tunnel_list(state: State<'_, AppState>) -> Vec<TunnelStatus> {
    state
        .tunnel_status
        .lock()
        .unwrap()
        .values()
        .cloned()
        .collect()
}
