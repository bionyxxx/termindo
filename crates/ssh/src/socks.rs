//! Minimal SOCKS5 server side for dynamic forwarding: no auth, CONNECT only (RFC 1928).

use std::net::{Ipv4Addr, Ipv6Addr};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::error::{Result, SshError};

pub(crate) const SUCCEEDED: u8 = 0x00;
pub(crate) const CONNECTION_REFUSED: u8 = 0x05;
const COMMAND_NOT_SUPPORTED: u8 = 0x07;
const ADDRESS_NOT_SUPPORTED: u8 = 0x08;

fn err(msg: impl Into<String>) -> SshError {
    SshError::Forward(format!("SOCKS: {}", msg.into()))
}

/// Read the client's greeting and CONNECT request; returns the destination.
/// On unsupported requests the proper error reply is sent before returning `Err`.
pub(crate) async fn handshake<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
) -> Result<(String, u16)> {
    let mut head = [0u8; 2];
    s.read_exact(&mut head).await?;
    if head[0] != 5 {
        return Err(err(format!(
            "unsupported version {} (only SOCKS5)",
            head[0]
        )));
    }
    let mut methods = vec![0u8; head[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        s.write_all(&[5, 0xFF]).await?;
        return Err(err(
            "client requires authentication, which is not supported",
        ));
    }
    s.write_all(&[5, 0]).await?;

    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    if req[1] != 1 {
        reply(s, COMMAND_NOT_SUPPORTED).await?;
        return Err(err(format!(
            "command {} not supported (only CONNECT)",
            req[1]
        )));
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            Ipv4Addr::from(a).to_string()
        }
        3 => {
            let len = s.read_u8().await? as usize;
            let mut name = vec![0u8; len];
            s.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| err("domain name is not UTF-8"))?
        }
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            Ipv6Addr::from(a).to_string()
        }
        t => {
            reply(s, ADDRESS_NOT_SUPPORTED).await?;
            return Err(err(format!("address type {t} not supported")));
        }
    };
    let port = s.read_u16().await?;
    Ok((host, port))
}

/// Answer the CONNECT request (bound address left as 0.0.0.0:0).
pub(crate) async fn reply<S: AsyncWrite + Unpin>(s: &mut S, code: u8) -> Result<()> {
    s.write_all(&[5, code, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    /// Run the handshake against `client` bytes; returns its result and what the server wrote.
    async fn run(client: &[u8]) -> (Result<(String, u16)>, Vec<u8>) {
        let (mut a, mut b) = duplex(1024);
        a.write_all(client).await.unwrap();
        let res = handshake(&mut b).await;
        drop(b);
        let mut out = Vec::new();
        a.read_to_end(&mut out).await.unwrap();
        (res, out)
    }

    #[tokio::test]
    async fn ipv4_connect() {
        let (res, out) = run(&[5, 1, 0, 5, 1, 0, 1, 10, 0, 0, 7, 0x15, 0x38]).await;
        assert_eq!(res.unwrap(), ("10.0.0.7".into(), 5432));
        assert_eq!(out, [5, 0]);
    }

    #[tokio::test]
    async fn domain_connect() {
        let mut msg = vec![5, 2, 2, 0, 5, 1, 0, 3, 11];
        msg.extend_from_slice(b"db.internal");
        msg.extend_from_slice(&443u16.to_be_bytes());
        let (res, _) = run(&msg).await;
        assert_eq!(res.unwrap(), ("db.internal".into(), 443));
    }

    #[tokio::test]
    async fn ipv6_connect() {
        let mut msg = vec![5, 1, 0, 5, 1, 0, 4];
        msg.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        msg.extend_from_slice(&22u16.to_be_bytes());
        assert_eq!(run(&msg).await.0.unwrap(), ("::1".into(), 22));
    }

    #[tokio::test]
    async fn unsupported_command_is_refused() {
        // BIND (0x02)
        let (res, out) = run(&[5, 1, 0, 5, 2, 0, 1, 127, 0, 0, 1, 0, 80]).await;
        assert!(res.is_err());
        assert_eq!(out[..2], [5, 0]);
        assert_eq!(out[2..4], [5, COMMAND_NOT_SUPPORTED]);
    }

    #[tokio::test]
    async fn auth_only_client_is_refused() {
        let (res, out) = run(&[5, 1, 2]).await;
        assert!(res.is_err());
        assert_eq!(out, [5, 0xFF]);
    }

    #[tokio::test]
    async fn socks4_is_rejected() {
        assert!(run(&[4, 1, 0, 80]).await.0.is_err());
    }
}
