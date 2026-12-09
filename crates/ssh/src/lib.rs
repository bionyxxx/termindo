//! Termindo SSH layer built on `russh` (pure Rust, async).
//!
//! * [`client`]: connection setup, host key verification, authentication, ProxyJump
//! * [`shell`]: interactive PTY shell channels
//! * [`forward`]: TCP port forwarding
//! * [`sftp`]: SFTP file operations and resumable transfers
//! * [`keys`]: key generation and parsing

pub mod client;
pub mod error;
pub mod forward;
pub mod keys;
mod prompt_timeout;
pub mod sftp;
pub mod shell;
mod socks;

pub use client::{
    AuthMethod, ConnectConfig, HostKeyInfo, Interaction, KbdPrompt, KbdRequest, SshConnection,
};
pub use error::{Result, SshError};
pub use shell::{ShellEvent, ShellHandle, ShellOptions};
