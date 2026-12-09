//! Integration tests against a real OpenSSH server.
//!
//! Skipped unless `TERMINDO_TEST_SSH=host:port:user:password` is set.
//! `scripts/test-sshd.sh` starts a suitable Docker container and prints the value.

use std::sync::Arc;
use std::time::Duration;

use termindo_ssh::client::{BoxFuture, InsecureAcceptAll};
use termindo_ssh::sftp::{SftpClient, TransferControl};
use termindo_ssh::shell::{open_shell, ShellEvent, ShellOptions};
use termindo_ssh::{
    AuthMethod, ConnectConfig, HostKeyInfo, Interaction, KbdRequest, SshConnection, SshError,
};
use zeroize::Zeroizing;

fn target() -> Option<(String, u16, String, String)> {
    let v = std::env::var("TERMINDO_TEST_SSH").ok()?;
    let mut it = v.splitn(4, ':');
    Some((
        it.next()?.into(),
        it.next()?.parse().ok()?,
        it.next()?.into(),
        it.next()?.into(),
    ))
}

async fn connect() -> Option<SshConnection> {
    let (host, port, user, pw) = target()?;
    let cfg = ConnectConfig::new(host, port, user, AuthMethod::Password(Zeroizing::new(pw)));
    Some(
        SshConnection::connect(cfg, Arc::new(InsecureAcceptAll))
            .await
            .expect("connect"),
    )
}

#[tokio::test]
async fn exec_and_shell() {
    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let (status, out) = conn.exec("echo hello-termindo").await.unwrap();
    assert_eq!(status, Some(0));
    assert!(String::from_utf8_lossy(&out).contains("hello-termindo"));

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let shell = open_shell(&conn, ShellOptions::default(), move |ev| {
        let _ = tx.send(ev);
    })
    .await
    .unwrap();
    shell.resize(120, 40);
    shell.write(b"stty size; echo marker-$((40+2))\r".to_vec());
    let mut buf = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !buf.contains("marker-42") {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some(ShellEvent::Data(d))) => buf.push_str(&String::from_utf8_lossy(&d)),
            other => panic!("shell ended early: {other:?}\n{buf}"),
        }
    }
    assert!(buf.contains("40 120"), "pty size not applied: {buf}");
    shell.write(b"exit 3\r".to_vec());
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Some(ShellEvent::Closed { exit_status })) => {
                assert_eq!(exit_status, Some(3));
                break;
            }
            Ok(Some(_)) => {}
            other => panic!("no close event: {other:?}"),
        }
    }
}

#[tokio::test]
async fn sftp_roundtrip_with_resume() {
    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let sftp = SftpClient::open(&conn).await.unwrap();
    let home = sftp.home_dir().await.unwrap();
    let dir = format!("{home}/termindo-test-{}", std::process::id());
    sftp.mkdir_all(&format!("{dir}/a/b")).await.unwrap();

    let tmp = tempfile::tempdir().unwrap();
    let local = tmp.path().join("big.bin");
    let data: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&local, &data).unwrap();

    // Cancelled upload, then resume.
    let remote = format!("{dir}/a/b/big.bin");
    let mut partial = None;
    let control = TransferControl::default();
    let stopped = sftp
        .upload(&local, &remote, &mut partial, &control, |done, _| {
            if done > 0 {
                control.cancel();
            }
        })
        .await;
    assert!(matches!(stopped, Err(SshError::Cancelled)));
    assert!(partial.is_some());
    let sent = sftp.stat(&remote).await.unwrap().size;
    assert!(sent > 0 && sent < data.len() as u64);
    let mut first = None;
    let n = sftp
        .upload(
            &local,
            &remote,
            &mut partial,
            &TransferControl::default(),
            |done, _| {
                first.get_or_insert(done);
            },
        )
        .await
        .unwrap();
    assert_eq!(n, data.len() as u64);
    assert_eq!(first, Some(sent), "upload did not resume");
    assert_eq!(sftp.read_file(&remote, n).await.unwrap(), data);

    // Cancelled download, then resume.
    let back = tmp.path().join("back.bin");
    let mut partial = None;
    let control = TransferControl::default();
    let stopped = sftp
        .download(&remote, &back, &mut partial, &control, |done, _| {
            if done > 0 {
                control.cancel();
            }
        })
        .await;
    assert!(matches!(stopped, Err(SshError::Cancelled)));
    let received = std::fs::metadata(&back).unwrap().len();
    assert!(received > 0 && received < data.len() as u64);
    let mut first = None;
    sftp.download(
        &remote,
        &back,
        &mut partial,
        &TransferControl::default(),
        |done, _| {
            first.get_or_insert(done);
        },
    )
    .await
    .unwrap();
    assert_eq!(first, Some(received), "download did not resume");
    assert_eq!(std::fs::read(&back).unwrap(), data);

    let listing = sftp.list(&format!("{dir}/a/b")).await.unwrap();
    assert_eq!(listing.len(), 1);
    assert_eq!(listing[0].size, data.len() as u64);

    sftp.chmod(&remote, 0o600).await.unwrap();
    assert_eq!(sftp.stat(&remote).await.unwrap().permissions, Some(0o600));
    sftp.rename(&remote, &format!("{dir}/renamed.bin"))
        .await
        .unwrap();
    assert_eq!(sftp.walk(&dir).await.unwrap().len(), 3); // a, a/b, renamed.bin

    sftp.remove(&dir).await.unwrap();
    assert!(!sftp.exists(&dir).await.unwrap());
}

/// A file that was already at the destination, or a partial of an older version of the
/// source, must be overwritten rather than appended to.
#[tokio::test]
async fn sftp_never_appends_to_unrelated_data() {
    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let sftp = SftpClient::open(&conn).await.unwrap();
    let home = sftp.home_dir().await.unwrap();
    let remote = format!("{home}/termindo-stale-{}", std::process::id());
    let tmp = tempfile::tempdir().unwrap();
    let local = tmp.path().join("src.bin");
    let back = tmp.path().join("back.bin");
    let new = vec![b'n'; 600_000];
    std::fs::write(&local, &new).unwrap();

    // Existing destinations, both shorter than and as long as the source.
    for old_len in [1_000, new.len()] {
        let old = vec![b'o'; old_len];
        sftp.write_file(&remote, &old).await.unwrap();
        sftp.upload(
            &local,
            &remote,
            &mut None,
            &TransferControl::default(),
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(sftp.read_file(&remote, 1 << 20).await.unwrap(), new);

        std::fs::write(&back, &old).unwrap();
        sftp.download(
            &remote,
            &back,
            &mut None,
            &TransferControl::default(),
            |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&back).unwrap(), new);
    }

    // Source replaced between two attempts: upload.
    let mut partial = None;
    let control = TransferControl::default();
    let _ = sftp
        .upload(&local, &remote, &mut partial, &control, |done, _| {
            if done > 0 {
                control.cancel();
            }
        })
        .await;
    let changed = vec![b'c'; 700_000];
    std::fs::write(&local, &changed).unwrap();
    sftp.upload(
        &local,
        &remote,
        &mut partial,
        &TransferControl::default(),
        |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(sftp.read_file(&remote, 1 << 20).await.unwrap(), changed);

    // Source replaced between two attempts: download.
    let mut partial = None;
    let control = TransferControl::default();
    let _ = sftp
        .download(&remote, &back, &mut partial, &control, |done, _| {
            if done > 0 {
                control.cancel();
            }
        })
        .await;
    let changed = vec![b'd'; 800_000];
    sftp.write_file(&remote, &changed).await.unwrap();
    sftp.download(
        &remote,
        &back,
        &mut partial,
        &TransferControl::default(),
        |_, _| {},
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&back).unwrap(), changed);

    sftp.remove(&remote).await.unwrap();
}

#[tokio::test]
async fn public_key_auth_with_generated_key() {
    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let (private, public) = termindo_ssh::keys::generate_ed25519("it@termindo").unwrap();
    let (status, _) = conn
        .exec(&format!("mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '{public}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"))
        .await
        .unwrap();
    assert_eq!(status, Some(0));

    let (host, port, user, _) = target().unwrap();
    let cfg = ConnectConfig::new(
        host.clone(),
        port,
        user.clone(),
        AuthMethod::PrivateKey {
            pem: private,
            passphrase: None,
        },
    );
    let key_conn = SshConnection::connect(cfg, Arc::new(InsecureAcceptAll))
        .await
        .expect("key auth");
    let (status, out) = key_conn.exec("whoami").await.unwrap();
    assert_eq!(status, Some(0));
    assert_eq!(String::from_utf8_lossy(&out).trim(), user);

    // A wrong password must fail with an auth error, not hang.
    let bad = ConnectConfig::new(
        host,
        port,
        user,
        AuthMethod::Password(Zeroizing::new("definitely-wrong".into())),
    );
    match SshConnection::connect(bad, Arc::new(InsecureAcceptAll)).await {
        Err(termindo_ssh::SshError::Auth(_)) => {}
        Err(e) => panic!("expected auth error, got {e}"),
        Ok(_) => panic!("wrong password accepted"),
    }
}

/// A user who takes longer than the connect timeout to answer a prompt must not be cut off.
#[tokio::test]
async fn slow_host_key_approval_is_not_a_timeout() {
    struct SlowApproval;
    impl Interaction for SlowApproval {
        fn verify_host_key(&self, _info: HostKeyInfo) -> BoxFuture<'_, bool> {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(3)).await;
                true
            })
        }
        fn keyboard_interactive(&self, _req: KbdRequest) -> BoxFuture<'_, Option<Vec<String>>> {
            Box::pin(async { None })
        }
    }

    let Some((host, port, user, pw)) = target() else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let mut cfg = ConnectConfig::new(host, port, user, AuthMethod::Password(Zeroizing::new(pw)));
    cfg.connect_timeout = Duration::from_secs(2);
    let conn = SshConnection::connect(cfg, Arc::new(SlowApproval))
        .await
        .expect("connect after a slow approval");
    assert_eq!(conn.exec("true").await.unwrap().0, Some(0));
}

/// An authentication error must say which host in a jump chain rejected us.
#[tokio::test]
async fn jump_host_auth_failure_names_the_hop() {
    let Some((host, port, user, pw)) = target() else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let cfg = |password: &str, jump: Option<ConnectConfig>| {
        let auth = AuthMethod::Password(Zeroizing::new(password.into()));
        let mut c = ConnectConfig::new(host.clone(), port, user.clone(), auth);
        c.jump = jump.map(Box::new);
        c
    };
    // The innermost host (hop 2) is the one with the wrong password.
    let chain = cfg(&pw, Some(cfg(&pw, Some(cfg("definitely-wrong", None)))));
    match SshConnection::connect(chain, Arc::new(InsecureAcceptAll)).await {
        Err(termindo_ssh::SshError::JumpAuth { hop: 2, .. }) => {}
        Err(e) => panic!("expected an auth error at hop 2, got {e}"),
        Ok(_) => panic!("wrong password accepted"),
    }
}

#[tokio::test]
async fn local_forward_reaches_dest() {
    use termindo_ssh::forward::{start_local, ForwardEvent};
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpStream;

    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    // sshd inside the container listens on 2222, whatever port the host maps it to.
    let fwd = start_local(
        Arc::new(conn),
        ("127.0.0.1".into(), 0),
        ("127.0.0.1".into(), 2222),
        move |ev| {
            let _ = tx.send(ev);
        },
    )
    .await
    .unwrap();
    let port = fwd.port();

    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut buf = [0u8; 8];
    tokio::time::timeout(Duration::from_secs(10), tcp.read_exact(&mut buf))
        .await
        .expect("banner timeout")
        .unwrap();
    assert_eq!(&buf, b"SSH-2.0-");
    assert_eq!(rx.recv().await, Some(ForwardEvent::Opened));

    drop(fwd);
    // Abort takes effect when the runtime next polls the task.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        TcpStream::connect(("127.0.0.1", port)).await.is_err(),
        "listener still open after the handle was dropped"
    );
}

#[tokio::test]
async fn dynamic_forward_connects() {
    use termindo_ssh::forward::start_dynamic;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let fwd = start_dynamic(Arc::new(conn), ("127.0.0.1".into(), 0), |_| {})
        .await
        .unwrap();
    let mut tcp = TcpStream::connect(("127.0.0.1", fwd.port())).await.unwrap();
    let io = async {
        tcp.write_all(&[5, 1, 0]).await?;
        let mut greeting = [0u8; 2];
        tcp.read_exact(&mut greeting).await?;
        assert_eq!(greeting, [5, 0]);
        // CONNECT 127.0.0.1:2222, the container's own sshd.
        let mut req = vec![5, 1, 0, 1, 127, 0, 0, 1];
        req.extend_from_slice(&2222u16.to_be_bytes());
        tcp.write_all(&req).await?;
        let mut reply = [0u8; 10];
        tcp.read_exact(&mut reply).await?;
        assert_eq!(reply[1], 0, "SOCKS reply code");
        let mut banner = [0u8; 8];
        tcp.read_exact(&mut banner).await?;
        std::io::Result::Ok(banner)
    };
    let banner = tokio::time::timeout(Duration::from_secs(10), io)
        .await
        .expect("SOCKS timeout")
        .unwrap();
    assert_eq!(&banner, b"SSH-2.0-");
}

#[tokio::test]
async fn remote_forward_reaches_local() {
    use termindo_ssh::forward::{start_local, start_remote};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    let Some(conn) = connect().await else {
        return eprintln!("TERMINDO_TEST_SSH not set, skipping");
    };
    let conn = Arc::new(conn);
    // A service on this machine.
    let service = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let service_port = service.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = service.accept().await {
            let _ = s.write_all(b"pong").await;
        }
    });

    let remote = start_remote(
        conn.clone(),
        ("127.0.0.1".into(), 0),
        ("127.0.0.1".into(), service_port),
        |_| {},
    )
    .await
    .unwrap();
    let server_port = remote.port();
    assert_ne!(server_port, 0, "server did not report the port it picked");

    // Reach the server-side port through a local forward on the same connection: the data
    // goes to the server and comes back over forwarded-tcpip.
    let local = start_local(
        conn.clone(),
        ("127.0.0.1".into(), 0),
        ("127.0.0.1".into(), server_port),
        |_| {},
    )
    .await
    .unwrap();
    let read_all = |port: u16| async move {
        let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), tcp.read_to_end(&mut out))
            .await
            .expect("read timeout")
            .unwrap();
        out
    };
    assert_eq!(read_all(local.port()).await, b"pong");

    // Cancelled on drop: the server port no longer leads anywhere.
    drop(remote);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(read_all(local.port()).await.is_empty());

    // Explicit port: the server answers 0, the handle must still report the asked port.
    let explicit = start_remote(
        conn.clone(),
        ("127.0.0.1".into(), 40123),
        ("127.0.0.1".into(), service_port),
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(explicit.port(), 40123);
    let local = start_local(
        conn.clone(),
        ("127.0.0.1".into(), 0),
        ("127.0.0.1".into(), 40123),
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(read_all(local.port()).await, b"pong");
}
