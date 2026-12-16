//! Optional TLS termination for the lab harness (plan §5 C4).
//!
//! `server.py` serves HTTPS when `SCANLAB_TLS=1`, loading
//! `ROOT/certs/cert.pem` and `ROOT/certs/key.pem` into an `ssl.SSLContext`.
//! This module is the Rust equivalent: it loads the same PEM pair into a
//! `rustls` server configuration and exposes a `TcpListener`-shaped object that
//! `axum::serve` can drive, so the application layer is identical over HTTP and
//! HTTPS.
//!
//! The crypto provider is `ring` (already cached on the build host, and avoids
//! the heavier aws-lc-rs native build). Only the server side is needed: the lab
//! never presents a client certificate.

use std::fmt;
use std::fs::File;
use std::io::{self, BufReader};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use axum::serve::Listener;
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::rustls::crypto::ring;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

/// Why the TLS setup failed.
#[derive(Debug)]
pub enum TlsError {
    /// A certificate or key file could not be read or parsed.
    Io(io::Error),
    /// The PEM pair did not contain a usable certificate chain.
    NoCertificates,
    /// The key file did not contain a recognisable private key.
    NoPrivateKey,
    /// The rustls configuration could not be built.
    Config(String),
}

impl fmt::Display for TlsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(e) => write!(f, "TLS material io error: {e}"),
            Self::NoCertificates => "no PEM certificates found".to_owned().fmt(f),
            Self::NoPrivateKey => "no PEM private key found".to_owned().fmt(f),
            Self::Config(e) => write!(f, "TLS config error: {e}"),
        }
    }
}

impl std::error::Error for TlsError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            Self::NoCertificates | Self::NoPrivateKey | Self::Config(_) => None,
        }
    }
}

impl From<io::Error> for TlsError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// Read the PEM certificate chain from `path`.
fn load_certs(path: &Path) -> Result<Vec<CertificateDer<'static>>, TlsError> {
    let mut reader = BufReader::new(File::open(path)?);
    let certs: Result<Vec<CertificateDer<'static>>, _> =
        rustls_pemfile::certs(&mut reader).collect();
    let certs = certs?;
    if certs.is_empty() {
        return Err(TlsError::NoCertificates);
    }
    Ok(certs)
}

/// Read the first private key from `path`, accepting PKCS#8, PKCS#1 (RSA) and
/// SEC1 (EC) encodings, as `openssl` may emit any of them.
fn load_private_key(path: &Path) -> Result<PrivateKeyDer<'static>, TlsError> {
    let mut reader = BufReader::new(File::open(path)?);
    if let Some(key) = rustls_pemfile::pkcs8_private_keys(&mut reader).flatten().next() {
        return Ok(PrivateKeyDer::from(key));
    }
    let mut reader = BufReader::new(File::open(path)?);
    if let Some(key) = rustls_pemfile::rsa_private_keys(&mut reader).flatten().next() {
        return Ok(PrivateKeyDer::from(key));
    }
    let mut reader = BufReader::new(File::open(path)?);
    if let Some(key) = rustls_pemfile::ec_private_keys(&mut reader).flatten().next() {
        return Ok(PrivateKeyDer::from(key));
    }
    Err(TlsError::NoPrivateKey)
}

/// Build a `rustls` server configuration from the PEM pair at
/// `cert_path`/`key_path`, mirroring `server.py`'s `SSLContext.load_cert_chain`.
///
/// # Errors
///
/// [`TlsError`] when the files cannot be read, contain no certificate/key, or
/// the resulting configuration is rejected.
// `ring::default_provider` is deprecated upstream (it lacks post-quantum
// key agreement), but `ring` is the provider we deliberately choose for this
// lab harness: it is already cached on the build host and avoids the heavier
// `aws-lc-rs` native build. The deprecation is therefore expected and muted.
#[allow(deprecated)]
pub fn load_server_config(cert_path: &Path, key_path: &Path) -> Result<ServerConfig, TlsError> {
    let certs = load_certs(cert_path)?;
    let key = load_private_key(key_path)?;
    let provider = Arc::new(ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| TlsError::Config(e.to_string()))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| TlsError::Config(e.to_string()))?;
    Ok(config)
}

/// A TLS-terminating listener: wraps a plain `TcpListener` and completes the
/// `rustls` server handshake on each accepted connection before handing the
/// stream to `axum::serve`.
///
/// Per the `axum::serve::Listener` contract, transient accept and handshake
/// errors are logged here and retried rather than surfaced, so a misbehaving or
/// aborted client cannot take the service down.
pub struct TlsListener {
    tcp: TcpListener,
    acceptor: TlsAcceptor,
}

impl TlsListener {
    /// Wrap an already-bound `TcpListener` with a TLS acceptor.
    #[must_use]
    pub fn new(tcp: TcpListener, config: ServerConfig) -> Self {
        Self {
            tcp,
            acceptor: TlsAcceptor::from(Arc::new(config)),
        }
    }
}

impl Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.tcp.accept().await {
                Ok((stream, addr)) => match self.acceptor.accept(stream).await {
                    Ok(tls) => return (tls, addr),
                    Err(err) => eprintln!("cardscan-lab: TLS handshake failed: {err}"),
                },
                Err(err) => {
                    eprintln!("cardscan-lab: TCP accept failed: {err}");
                    // Brief backoff so a persistent accept error cannot busy-loop.
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.tcp.local_addr()
    }
}