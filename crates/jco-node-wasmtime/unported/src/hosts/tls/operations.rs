//! `socket-operation` and `server-operation`: what the guest's `TLSSocket` and `tls.Server` ask
//! of the host beyond reading and writing.

use std::sync::Arc;

use super::{
    certificate,
    events::{Events, error_value},
    info::address,
    options,
    server::ServerShared,
    socket::{Command, Control},
    wire::{Value, object},
};
use crate::{
    bindings::jco::node::tls::{ServerOperationKind, SocketOperationKind},
    errno::NodeError,
    hosts::tls_config,
    plugin::NodeView,
    state::lock,
};

fn closed() -> NodeError {
    NodeError::coded("Error", "ERR_SOCKET_CLOSED", "Socket is closed")
}

/// `exportKeyingMaterial(length, label, context)`, for a `length` of at most `max`.
async fn export_keying_material(socket: &Control, args: &Value, max: usize) -> Result<Value, NodeError> {
    // The arguments.
    if lock(&socket.info).connecting {
        let message = "TLS socket connection must be securely established";
        return Err(NodeError::coded("Error", "ERR_TLS_INVALID_STATE", message));
    }
    let length = args.at(0).and_then(Value::number).filter(|length| (0.0..=max as f64).contains(length));
    let Some(length) = length else {
        return Err(NodeError::coded("RangeError", "ERR_OUT_OF_RANGE", "The value of \"length\" is out of range."));
    };
    let label = args.at(1).and_then(Value::material).unwrap_or_default();
    let context = args.at(2).and_then(Value::material);

    // The socket's task holds the connection, and answers at once: it never waits on the peer
    // with a command in hand.
    let (reply, answer) = tokio::sync::oneshot::channel();
    socket
        .send(Command::ExportKeyingMaterial { length: length as usize, label, context, reply })
        .map_err(|_| closed())?;
    match answer.await {
        Ok(Ok(material)) => Ok(Value::Bytes(material)),
        Ok(Err(failure)) => Err(NodeError::coded("Error", "ERR_CRYPTO_OPERATION_FAILED", failure)),
        Err(_) => Err(closed()),
    }
}

impl NodeView<'_> {
    pub(super) async fn socket_operation(
        &mut self,
        id: u32,
        operation: SocketOperationKind,
        args: Value,
    ) -> Result<Value, NodeError> {
        let registry = self.registry();
        let socket = lock(&registry).socket(id).ok_or_else(closed)?;
        let info = &socket.info;
        let send = |command: Command| {
            // A socket whose task has ended takes settings without complaint, as Node's does.
            let _ = socket.send(command);
            Ok(Value::Undefined)
        };
        let argument = |index: usize| args.at(index).cloned().unwrap_or(Value::Undefined);
        let unsupported =
            |api: &str, reason: &str| Err(NodeError::unsupported(&format!("tls.TLSSocket.{api}()"), reason));
        use SocketOperationKind as Kind;
        match operation {
            Kind::State => Ok(lock(info).state()),
            Kind::Address => Ok(address(lock(info).local)),
            Kind::Certificate => Ok(lock(info)
                .own_certificate
                .as_ref()
                .map_or(Value::Object(Vec::new()), |own| certificate::describe(std::slice::from_ref(own), false))),
            Kind::PeerCertificate => {
                Ok(certificate::describe(&lock(info).peer_chain, argument(0).boolean().unwrap_or(false)))
            }
            Kind::Cipher => Ok(lock(info).cipher()),
            Kind::EphemeralKeyInfo => Ok(lock(info).ephemeral_key()),
            Kind::Protocol => Ok(lock(info).protocol.map_or(Value::Null, Value::from)),
            Kind::SessionReused => Ok(lock(info).resumed.into()),
            // rustls keeps sessions and tickets to itself, and doesn't expose Finished messages.
            Kind::Finished | Kind::PeerFinished | Kind::Session | Kind::TlsTicket => Ok(Value::Undefined),
            Kind::SharedSigalgs => Ok(Value::Array(Vec::new())),
            Kind::ExportKeyingMaterial => export_keying_material(&socket, &args, self.node.limits.tls.max_export).await,
            // rustls never renegotiates, which is what disabling renegotiation asks for.
            Kind::DisableRenegotiation => Ok(Value::Undefined),
            Kind::MaxSendFragment => {
                let size = argument(0).number().unwrap_or(0.0);
                let valid = (512.0..=16_384.0).contains(&size);
                if valid {
                    let _ = socket.send(Command::MaxFragment(size as usize));
                }
                Ok(Value::Bool(valid))
            }
            Kind::Timeout => send(Command::Timeout(argument(0).number().unwrap_or(0.0).max(0.0) as u32)),
            Kind::NoDelay => send(Command::NoDelay(argument(0).boolean().unwrap_or(true))),
            Kind::KeepAlive => send(Command::KeepAlive(
                argument(0).boolean().unwrap_or(false),
                argument(1).number().unwrap_or(0.0).max(0.0) as u32,
            )),
            Kind::Resume => send(Command::Resume),
            Kind::Pause => send(Command::Pause),
            // The host keeps running for its embedder, whatever the guest's sockets.
            Kind::Ref | Kind::Unref => Ok(Value::Undefined),
            Kind::Destroy => {
                lock(&registry).release(id);
                Ok(Value::Undefined)
            }
            Kind::Renegotiate => {
                // TLS 1.3 has no renegotiation, and rustls does not renegotiate TLS 1.2.
                let failure =
                    NodeError::coded("Error", "ERR_TLS_RENEGOTIATE", "Attempt to renegotiate TLS session failed");
                let outcome = object([("token", argument(1)), ("error", error_value(failure))]);
                Events::new(id, self.node.jobs.clone()).send("renegotiate", outcome);
                Ok(Value::Bool(false))
            }
            Kind::EnableTrace => unsupported("enableTrace", "rustls has no protocol trace"),
            Kind::KeyCert => unsupported("setKeyCert", "rustls cannot change a connection's certificate"),
            Kind::SetSession => unsupported("setSession", "rustls keeps its sessions to itself"),
            Kind::SetServername => unsupported("setServername", "the server name is sent from tls.connect()'s options"),
        }
    }

    /// `server.listen(options)`.
    async fn listen(&mut self, server: &Arc<ServerShared>, options: &Value) -> Result<Value, NodeError> {
        if options.get("path").and_then(Value::text).is_some() {
            return Err(NodeError::unsupported("tls.Server.listen({ path })", "it listens on TCP only"));
        }
        let port = options::port(options, 0)?;
        let host = options.get("host").and_then(Value::text);
        let registry = Arc::downgrade(&self.registry());
        server.listen(host, port, &self.node.network, registry, self.node.jobs.clone()).await?;
        Ok(Value::Undefined)
    }

    /// `server.addContext(hostname, context)`, the context a secure context's id or its options.
    fn add_context(&mut self, server: &ServerShared, hostname: &Value, context: Value) -> Result<Value, NodeError> {
        let Some(hostname) = hostname.text() else {
            let message = "The \"hostname\" argument must be of type string";
            return Err(NodeError::coded("TypeError", "ERR_INVALID_ARG_TYPE", message));
        };
        let context = match context {
            Value::Number(id) => self.context_for(&object([("contextId", id.into())]))?,
            options => self.context_for(&options)?,
        };
        lock(&server.identities).add(hostname, &context)?;
        Ok(Value::Undefined)
    }

    pub(super) async fn server_operation(
        &mut self,
        id: u32,
        operation: ServerOperationKind,
        args: Value,
    ) -> Result<Value, NodeError> {
        let registry = self.registry();
        let server = lock(&registry)
            .server(id)
            .ok_or_else(|| NodeError::coded("Error", "ERR_SERVER_NOT_RUNNING", "Server is not running."))?;
        let argument = |index: usize| args.at(index).cloned().unwrap_or(Value::Undefined);
        use ServerOperationKind as Kind;
        match operation {
            Kind::State => {
                let state = lock(&server.state);
                Ok(object([
                    ("listening", state.listening().into()),
                    ("maxConnections", state.max_connections.into()),
                    ("dropMaxConnection", state.drop_max_connection.into()),
                ]))
            }
            Kind::Address => {
                let local = lock(&server.state).address;
                Ok(if local.is_some() { address(local) } else { Value::Null })
            }
            Kind::Listen => self.listen(&server, &argument(0)).await,
            Kind::Close => {
                server.close(argument(0));
                Ok(Value::Undefined)
            }
            Kind::Connections => {
                let count = object([("token", argument(0)), ("count", server.connections().into())]);
                server.events.send("connections", count);
                Ok(Value::Undefined)
            }
            Kind::Ref | Kind::Unref => Ok(Value::Undefined),
            // rustls makes, rotates and keeps its own ticket keys, so there are none of the
            // server's to hand out or take: `getTicketKeys` gets 48 bytes that are nobody's key,
            // and keys set are checked and left unused. Sessions resume on this server only.
            Kind::TicketKeys => {
                let mut keys = vec![0u8; 48];
                let random = tls_config::crypto().secure_random.fill(&mut keys);
                random
                    .map_err(|_| NodeError::coded("Error", "ERR_CRYPTO_OPERATION_FAILED", "no secure random source"))?;
                Ok(Value::Bytes(keys))
            }
            Kind::SetTicketKeys => match argument(0) {
                Value::Bytes(keys) if keys.len() == 48 => Ok(Value::Undefined),
                _ => {
                    let message = "Session ticket keys must be a 48-byte buffer";
                    Err(NodeError::coded("TypeError", "ERR_INVALID_ARG_VALUE", message))
                }
            },
            Kind::SecureContext => {
                let context = self.context_for(&argument(0))?;
                lock(&server.identities).set_default(&context)?;
                Ok(Value::Undefined)
            }
            Kind::AddContext => self.add_context(&server, &argument(0), argument(1)),
            Kind::MaxConnections => {
                lock(&server.state).max_connections = argument(0).number();
                Ok(Value::Undefined)
            }
            Kind::DropMaxConnection => {
                lock(&server.state).drop_max_connection = argument(0).boolean().unwrap_or(false);
                Ok(Value::Undefined)
            }
        }
    }
}
