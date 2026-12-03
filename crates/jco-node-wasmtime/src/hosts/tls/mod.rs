//! `jco:node/tls`: TLS for the guest's `node:tls`, `node:https` and secure `node:http2`.
//!
//! - `start-tls` upgrades a pair of `wasi:io` streams to a `wasi:tls` client connection, using
//!   the same rustls-backed `wasi:tls@0.2.0-draft` implementation this plugin links.
//! - Secure contexts (`create-context`), which the HTTP and HTTP/2 hosts use as well, through
//!   [`tls_config`].
//! - Node's TLS sockets and servers (`connect`, `create-server` and their operations), on rustls:
//!   see [`socket`] and [`server`]. Their events reach the guest through `jco:node/tls-callbacks`.
//!
//! Values cross as Jco's wire graph ([`wire`]), as with its Node provider.

mod certificate;
mod events;
mod info;
mod operations;
mod options;
mod registry;
mod server;
mod socket;
#[cfg(test)]
mod tests;
mod wire;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use rustls::pki_types::CertificateDer;
use tokio::sync::OnceCell;
use wash_runtime::wasmtime::{self, component::Resource};
use wasmtime_wasi::p2::{DynInputStream, DynOutputStream};
use wasmtime_wasi_tls::{
    WasiTlsCtxView,
    p2::{HostFutureClientStreams, bindings::types::HostClientHandshake},
};
use zeroize::Zeroizing;

use self::{
    events::Events,
    registry::Registry,
    server::{Identities, ServerShared},
    socket::{Command, Connect},
    wire::{Value, decode, strings},
};
use crate::{
    bindings::jco::node::tls::{Error, Host, QueryOperation, ServerOperationKind, SocketOperationKind},
    errno::NodeError,
    hosts::{require, tls_config},
    plugin::NodeView,
    state::{Capability, lock},
};

type TlsResult<T> = wasmtime::Result<Result<T, Error>>;

crate::node_error_from!(Error {});

/// Decode a function's graph text, refusing what is not one.
fn decoded(text: &str) -> Result<Value, NodeError> {
    decode(text)
        .ok_or_else(|| NodeError::coded("Error", "ERR_INVALID_ARG_VALUE", "the TLS options could not be decoded"))
}

/// Key material and trust settings from a guest's `tls.createSecureContext` options.
#[derive(Clone, Default)]
pub(crate) struct SecureContext {
    /// Shared rather than copied between the contexts made from this one, and wiped when the
    /// last of them goes.
    pub(crate) key: Option<Arc<Zeroizing<Vec<u8>>>>,
    pub(crate) cert: Option<Vec<u8>>,
    /// Certificates in PEM or DER, each checked to be one when the context is made.
    pub(crate) ca: Vec<Vec<u8>>,
    pub(crate) reject_unauthorized: Option<bool>,
    /// Whether a server asks its clients for a certificate. Jco's `https` and `http2` pass
    /// `requestCert` with the context's options, having no other way to say it.
    pub(crate) request_cert: Option<bool>,
    /// The name a client verifies the server's certificate against (and sends as SNI), when it
    /// is not the host connected to.
    pub(crate) servername: Option<String>,
}

impl SecureContext {
    /// The context `options` describe, trusting `default_ca` if it names no CAs of its own.
    /// As `tls.createSecureContext` does, it refuses `ca` it cannot read.
    fn from_options(options: &Value, default_ca: &[Vec<u8>]) -> Result<Self, NodeError> {
        let named = options.get("ca").map(Value::materials).unwrap_or_default();
        let named: Vec<_> = named.into_iter().filter(|ca| !ca.is_empty()).collect();
        let ca = if named.is_empty() { default_ca.to_vec() } else { named };
        tls_config::authorities(&ca)?;
        Ok(SecureContext {
            key: options.get("key").and_then(Value::material).map(|key| Arc::new(Zeroizing::new(key))),
            cert: options.get("cert").and_then(Value::material),
            ca,
            reject_unauthorized: options.get("rejectUnauthorized").and_then(Value::boolean),
            request_cert: options.get("requestCert").and_then(Value::boolean),
            servername: options
                .get("servername")
                .and_then(Value::text)
                .filter(|name| !name.is_empty())
                .map(str::to_owned),
        })
    }

    fn own_certificate(&self) -> Option<CertificateDer<'static>> {
        self.cert.as_deref().and_then(|cert| tls_config::certificates(cert).into_iter().next())
    }
}

#[derive(Default)]
pub(crate) struct Contexts {
    next: u32,
    contexts: HashMap<u32, Arc<SecureContext>>,
    /// `tls.setDefaultCACertificates`: DER certificates, each a valid CA.
    default_ca: Vec<Vec<u8>>,
    /// Held here alone, so the instance going away drops it and with it every socket and server.
    registry: Arc<Mutex<Registry>>,
}

impl Contexts {
    /// Context `id`, trusting the default CAs if it has none of its own.
    fn context(&self, id: u32) -> Option<Arc<SecureContext>> {
        let context = self.contexts.get(&id)?;
        if !context.ca.is_empty() || self.default_ca.is_empty() {
            return Some(context.clone());
        }
        Some(Arc::new(SecureContext { ca: self.default_ca.clone(), ..(**context).clone() }))
    }
}

/// `certificates` as the PEM blocks `tls.getCACertificates` returns.
fn pems<'a>(certificates: impl IntoIterator<Item = &'a [u8]>) -> Vec<String> {
    certificates.into_iter().map(certificate::pem).collect()
}

/// The operating system's trust store. Reading it walks the file system, so it is read off the
/// async workers, and once: Node reads it once per process too.
async fn system_certificates() -> Vec<String> {
    static SYSTEM: OnceCell<Vec<String>> = OnceCell::const_new();
    let load = || async {
        let loaded = tokio::task::spawn_blocking(|| rustls_native_certs::load_native_certs().certs).await;
        pems(loaded.unwrap_or_default().iter().map(AsRef::as_ref))
    };
    SYSTEM.get_or_init(load).await.clone()
}

/// `tls.getCACertificates(kind)`, `defaults` being what `tls.setDefaultCACertificates` set.
async fn ca_certificates(kind: &str, defaults: Vec<Vec<u8>>) -> Result<Value, NodeError> {
    let pems = match kind {
        // What connections trust when they name no CA: the guest's defaults, else the bundled
        // roots, which are the ones `tls_config` verifies against.
        "default" if !defaults.is_empty() => pems(defaults.iter().map(Vec::as_slice)),
        "default" | "bundled" => pems(webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().map(AsRef::as_ref)),
        "system" => system_certificates().await,
        // What `NODE_EXTRA_CA_CERTS` names, which a component has none of.
        "extra" => Vec::new(),
        other => {
            let message = format!("The argument 'type' is invalid. Received '{other}'");
            return Err(NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", message));
        }
    };
    Ok(strings(pems))
}

impl NodeView<'_> {
    /// The secure context `id`, for the HTTP and HTTP/2 hosts. One that names no CAs of its own
    /// trusts those `tls.setDefaultCACertificates` set, whether before or after it was created.
    pub(crate) fn secure_context(&self, id: u32) -> Option<Arc<SecureContext>> {
        lock(&self.node.tls_contexts).context(id)
    }

    fn registry(&self) -> Arc<Mutex<Registry>> {
        lock(&self.node.tls_contexts).registry.clone()
    }

    /// The context options name: by `contextId` (a `secureContext`), else their own key material.
    fn context_for(&self, options: &Value) -> Result<SecureContext, NodeError> {
        let contexts = lock(&self.node.tls_contexts);
        match options.get("contextId").and_then(Value::number) {
            Some(id) => contexts.context(id as u32).map(|context| (*context).clone()).ok_or_else(|| {
                let message = "SecureContext belongs to another TLS provider or has been released";
                NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", message)
            }),
            None => SecureContext::from_options(options, &contexts.default_ca),
        }
    }

    /// `tls.setDefaultCACertificates(certs)`: as Jco's provider, the valid certificates of
    /// `certs` replace the defaults, and an array with none is an error.
    fn set_default_certificates(&self, certs: &Value) -> Result<(), NodeError> {
        let invalid = |message: &str| NodeError::coded("TypeError", "ERR_INVALID_ARG_TYPE", message);
        let Value::Array(certs) = certs else { return Err(invalid("certs must be an array")) };
        let mut valid: Vec<Vec<u8>> = Vec::new();
        for entry in certs {
            let material = match entry {
                Value::Text(_) | Value::Bytes(_) => entry.material().unwrap_or_default(),
                _ => return Err(invalid("certs entries must be strings or ArrayBuffer views")),
            };
            for certificate in tls_config::certificates(&material) {
                let certificate = certificate.to_vec();
                let usable = tls_config::authorities(std::slice::from_ref(&certificate)).is_ok();
                if usable && !valid.contains(&certificate) {
                    valid.push(certificate);
                }
            }
        }
        if !certs.is_empty() && valid.is_empty() {
            let message = "No valid certificates found in the provided array";
            return Err(NodeError::coded("Error", "ERR_CRYPTO_OPERATION_FAILED", message));
        }
        lock(&self.node.tls_contexts).default_ca = valid;
        Ok(())
    }

    fn new_context(&self, options: &Value) -> Result<u32, NodeError> {
        let mut contexts = lock(&self.node.tls_contexts);
        let context = SecureContext::from_options(options, &contexts.default_ca)?;
        if contexts.contexts.len() >= self.node.limits.tls.max_contexts || contexts.next >= i32::MAX as u32 {
            return Err(NodeError::coded("RangeError", "ERR_OUT_OF_RANGE", "TLS context handle space exhausted"));
        }
        contexts.next += 1;
        let id = contexts.next;
        contexts.contexts.insert(id, Arc::new(context));
        Ok(id)
    }

    fn new_client(&self, id: u32, options: &Value) -> Result<(), NodeError> {
        // Where to, and as which socket.
        if options.get("path").and_then(Value::text).is_some() {
            return Err(NodeError::unsupported("tls.connect({ path })", "it connects over TCP only"));
        }
        let registry = self.registry();
        if !lock(&registry).available(id) {
            return Err(NodeError::coded("Error", "ERR_INVALID_STATE", format!("TLS handle {id} is already in use")));
        }
        let host = options.get("host").and_then(Value::text).filter(|host| !host.is_empty()).unwrap_or("localhost");
        let port = options::port(options, 1)?;

        // How: the TLS setup is checked now, so a bad option is `tls.connect`'s own error.
        let context = self.context_for(options)?;
        let setup = tls_config::client_setup(Some(&context), host, &options::client(options)?)?;
        let timeout = options::milliseconds(options, "timeout");
        let (policy, limits) = (self.node.network.clone(), self.node.limits.tls.clone());
        let plan = Connect { host: host.to_owned(), port, setup, timeout, policy, limits };
        socket::start_client(&registry, id, plan, context.own_certificate(), self.node.jobs.clone());
        Ok(())
    }

    fn new_server(&self, id: u32, options: &Value) -> Result<(), NodeError> {
        let context = self.context_for(options)?;
        let limits = &self.node.limits.tls;
        let identities = Identities::new(&context, options, limits)?;
        let registry = self.registry();
        let mut registry = lock(&registry);
        if !registry.available(id) {
            return Err(NodeError::coded("Error", "ERR_INVALID_STATE", format!("TLS handle {id} is already in use")));
        }
        registry.add_server(id, ServerShared::new(Events::new(id, self.node.jobs.clone()), identities, limits));
        Ok(())
    }

    /// Send `command` to socket `id`'s task.
    fn command(&self, id: u32, command: Command) -> Result<(), NodeError> {
        let socket = lock(&self.registry()).socket(id).ok_or_else(socket::destroyed)?;
        socket.send(command)
    }
}

// ---- Bindings ---------------------------------------------------------------------------------

impl Host for NodeView<'_> {
    async fn is_available(&mut self) -> wasmtime::Result<bool> {
        Ok(self.node.allows(Capability::Tls))
    }

    async fn start_tls(
        &mut self,
        server_name: String,
        input: Resource<DynInputStream>,
        output: Resource<DynOutputStream>,
    ) -> wasmtime::Result<Resource<HostFutureClientStreams>> {
        if let Err(error) = self.node.require(Capability::Tls).map_err(Error::from) {
            return Err(wasmtime::Error::msg(format!("{}: {}", error.code.unwrap_or_default(), error.message)));
        }
        // The same handshake `wasi:tls/types.client-handshake` performs, on the same context.
        let mut view = WasiTlsCtxView { table: &mut *self.table, ctx: &mut self.ctx.tls };
        let handshake = HostClientHandshake::new(&mut view, server_name, input, output)?;
        HostClientHandshake::finish(&mut view, handshake)
    }

    async fn query(&mut self, operation: QueryOperation, args: String) -> TlsResult<String> {
        require!(self, Capability::Tls);
        let args = match decoded(&args) {
            Ok(args) => args,
            Err(failure) => return Ok(Err(failure.into())),
        };
        let value = match operation {
            // The suites the rustls provider offers, named as OpenSSL (and so Node) names them.
            QueryOperation::Ciphers => Ok(strings(
                [
                    "tls_aes_128_gcm_sha256",
                    "tls_aes_256_gcm_sha384",
                    "tls_chacha20_poly1305_sha256",
                    "ecdhe-ecdsa-aes128-gcm-sha256",
                    "ecdhe-ecdsa-aes256-gcm-sha384",
                    "ecdhe-ecdsa-chacha20-poly1305",
                    "ecdhe-rsa-aes128-gcm-sha256",
                    "ecdhe-rsa-aes256-gcm-sha384",
                    "ecdhe-rsa-chacha20-poly1305",
                ]
                .map(String::from),
            )),
            QueryOperation::CompressionAlgorithms => Ok(strings([])),
            QueryOperation::CaCertificates => {
                let defaults = lock(&self.node.tls_contexts).default_ca.clone();
                ca_certificates(args.at(0).and_then(Value::text).unwrap_or("default"), defaults).await
            }
            QueryOperation::CheckIdentity => {
                let hostname = args.at(0).and_then(Value::text).unwrap_or_default();
                Ok(certificate::check_identity(hostname, args.at(1).unwrap_or(&Value::Undefined)))
            }
        };
        Ok(value.map(|value| value.encode()).map_err(Error::from))
    }

    async fn set_default_ca(&mut self, certs: String) -> TlsResult<()> {
        require!(self, Capability::Tls);
        Ok(decoded(&certs).and_then(|certs| self.set_default_certificates(&certs)).map_err(Error::from))
    }

    async fn create_context(&mut self, options: String) -> TlsResult<u32> {
        require!(self, Capability::Tls);
        Ok(decoded(&options).and_then(|options| self.new_context(&options)).map_err(Error::from))
    }

    async fn release_context(&mut self, id: u32) -> wasmtime::Result<()> {
        lock(&self.node.tls_contexts).contexts.remove(&id);
        Ok(())
    }

    async fn connect(&mut self, id: u32, options: String) -> TlsResult<()> {
        require!(self, Capability::Tls);
        Ok(decoded(&options).and_then(|options| self.new_client(id, &options)).map_err(Error::from))
    }

    async fn create_server(&mut self, id: u32, options: String) -> TlsResult<()> {
        require!(self, Capability::Tls);
        Ok(decoded(&options).and_then(|options| self.new_server(id, &options)).map_err(Error::from))
    }

    async fn socket_operation(&mut self, id: u32, operation: SocketOperationKind, args: String) -> TlsResult<String> {
        require!(self, Capability::Tls);
        let args = match decoded(&args) {
            Ok(args) => args,
            Err(failure) => return Ok(Err(failure.into())),
        };
        let outcome = NodeView::socket_operation(self, id, operation, args).await;
        Ok(outcome.map(|value| value.encode()).map_err(Error::from))
    }

    async fn server_operation(&mut self, id: u32, operation: ServerOperationKind, args: String) -> TlsResult<String> {
        require!(self, Capability::Tls);
        let args = match decoded(&args) {
            Ok(args) => args,
            Err(failure) => return Ok(Err(failure.into())),
        };
        let outcome = NodeView::server_operation(self, id, operation, args).await;
        Ok(outcome.map(|value| value.encode()).map_err(Error::from))
    }

    async fn write(&mut self, id: u32, token: u32, data: Vec<u8>) -> TlsResult<()> {
        require!(self, Capability::Tls);
        Ok(self.command(id, Command::Write { token, data }).map_err(Error::from))
    }

    async fn end(&mut self, id: u32, token: u32) -> TlsResult<()> {
        require!(self, Capability::Tls);
        Ok(self.command(id, Command::End { token }).map_err(Error::from))
    }

    async fn release(&mut self, id: u32) -> wasmtime::Result<()> {
        // A socket's task ends with its handle; a server stops accepting.
        let server = lock(&self.registry()).release(id);
        if let Some(server) = server {
            server.close(Value::Undefined);
        }
        Ok(())
    }
}
