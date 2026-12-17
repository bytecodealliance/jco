# WASI TLS 0.3 client contract

An unmodified copy of [WebAssembly/wasi-tls](https://github.com/WebAssembly/wasi-tls/tree/52e5f815c5b535a51f7a6b03fe68bfe3b4602f40/wit-0.3.0-draft)
`wit-0.3.0-draft` at revision `52e5f815c5b535a51f7a6b03fe68bfe3b4602f40`, under the W3C Community Contributor
License Agreement (see LICENSE.md). It matches the interface Wasmtime's
`wasmtime-wasi-tls` links for WASI 0.3 components.

`--with-nodejs-tls-via wasi-tls` implements `node:tls` clients on its
`client` interface. The interface takes only a server name: trust, client
identity, ALPN and protocol settings are host policy.
