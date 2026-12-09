//! TCP port forwarding over an established [`SshConnection`].

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use russh::ChannelOpenFailure;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::client::SshConnection;
use crate::error::{Result, SshError};
use crate::socks;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForwardEvent {
    /// A client connected.
    Opened,
    /// That client disconnected.
    Closed,
    /// Per-connection error; the forward keeps running.
    Error(String),
}

/// Running forward. Dropping it stops the listener and closes its connections.
pub struct ForwardHandle {
    task: tokio::task::AbortHandle,
    port: u16,
}

impl ForwardHandle {
    /// The port actually listened on (useful when 0 was requested).
    pub fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for ForwardHandle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Where a client connection goes.
#[derive(Clone)]
enum Target {
    /// `-L`: always this destination.
    Fixed((String, u16)),
    /// `-D`: chosen by the client through SOCKS5.
    Socks,
}

/// `-L`: listen on `bind` here, connect each client to `dest` as seen by the server.
pub async fn start_local(
    conn: Arc<SshConnection>,
    bind: (String, u16),
    dest: (String, u16),
    on_event: impl Fn(ForwardEvent) + Send + Sync + 'static,
) -> Result<ForwardHandle> {
    listen(conn, bind, Target::Fixed(dest), Arc::new(on_event)).await
}

/// `-D`: SOCKS5 proxy on `bind` here; each client picks its destination.
pub async fn start_dynamic(
    conn: Arc<SshConnection>,
    bind: (String, u16),
    on_event: impl Fn(ForwardEvent) + Send + Sync + 'static,
) -> Result<ForwardHandle> {
    listen(conn, bind, Target::Socks, Arc::new(on_event)).await
}

type OnEvent = Arc<dyn Fn(ForwardEvent) + Send + Sync>;

async fn listen(
    conn: Arc<SshConnection>,
    bind: (String, u16),
    target: Target,
    on_event: OnEvent,
) -> Result<ForwardHandle> {
    // Bound here, not in the task, so "port in use" reaches the caller.
    let listener = TcpListener::bind((bind.0.as_str(), bind.1))
        .await
        .map_err(|e| bind_error(e, &bind))?;
    let port = listener.local_addr()?.port();
    let task = tokio::spawn(async move {
        // Owned by this task, so aborting it closes every client connection too.
        let mut clients = JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok((tcp, peer)) => {
                        clients.spawn(serve(conn.clone(), tcp, peer, target.clone(), on_event.clone()));
                    }
                    Err(e) => {
                        on_event(ForwardEvent::Error(format!("accept failed: {e}")));
                        // Avoid spinning when e.g. out of file descriptors.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                },
                Some(_) = clients.join_next(), if !clients.is_empty() => {}
            }
        }
    });
    Ok(ForwardHandle {
        task: task.abort_handle(),
        port,
    })
}

async fn serve(
    conn: Arc<SshConnection>,
    mut tcp: TcpStream,
    peer: SocketAddr,
    target: Target,
    on_event: OnEvent,
) {
    let socks = matches!(target, Target::Socks);
    let dest = match target {
        Target::Fixed(dest) => dest,
        Target::Socks => match socks::handshake(&mut tcp).await {
            Ok(dest) => dest,
            Err(e) => return on_event(ForwardEvent::Error(e.to_string())),
        },
    };
    let channel = conn
        .handle()
        .channel_open_direct_tcpip(
            dest.0.clone(),
            dest.1 as u32,
            peer.ip().to_string(),
            peer.port() as u32,
        )
        .await;
    match channel {
        Ok(channel) => {
            // SOCKS success is only sent once the server has opened the channel.
            if socks && socks::reply(&mut tcp, socks::SUCCEEDED).await.is_err() {
                return;
            }
            on_event(ForwardEvent::Opened);
            let _ = tokio::io::copy_bidirectional(&mut tcp, &mut channel.into_stream()).await;
            on_event(ForwardEvent::Closed);
        }
        Err(e) => {
            if socks {
                let _ = socks::reply(&mut tcp, socks::CONNECTION_REFUSED).await;
            }
            on_event(ForwardEvent::Error(open_error(&e, &dest)))
        }
    }
}

fn bind_error(e: io::Error, bind: &(String, u16)) -> SshError {
    let (host, port) = bind;
    SshError::Forward(match e.kind() {
        io::ErrorKind::AddrInUse => format!("port {port} is already in use by another application"),
        io::ErrorKind::PermissionDenied => {
            format!("port {port} needs administrator rights (ports below 1024)")
        }
        io::ErrorKind::AddrNotAvailable => format!("address {host} does not exist on this machine"),
        _ => format!("cannot listen on {host}:{port}: {e}"),
    })
}

fn open_error(e: &russh::Error, dest: &(String, u16)) -> String {
    match e {
        russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited) => {
            "the server has port forwarding disabled (AllowTcpForwarding in sshd_config)".into()
        }
        _ => format!("the server cannot reach {}:{}: {e}", dest.0, dest.1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_messages_name_the_cause() {
        let bind = ("127.0.0.1".to_string(), 5433);
        let msg = |k| bind_error(io::Error::from(k), &bind).to_string();
        assert!(msg(io::ErrorKind::AddrInUse).contains("already in use"));
        assert!(msg(io::ErrorKind::PermissionDenied).contains("administrator"));
        assert!(msg(io::ErrorKind::AddrNotAvailable).contains("127.0.0.1"));

        let dest = ("db".to_string(), 5432);
        let denied =
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited);
        assert!(open_error(&denied, &dest).contains("AllowTcpForwarding"));
        let failed = russh::Error::ChannelOpenFailure(ChannelOpenFailure::ConnectFailed);
        assert!(open_error(&failed, &dest).contains("db:5432"));
    }
}
