# Changelog

## [0.0.1] - 2026-12-02

### 🚀 Features

- _(p1-shim)_ add storage adapters for preopens by @vados-cosmonic

- _(p1-shim)_ implement the Node.js host over node:fs by @vados-cosmonic

- _(p1-shim)_ add WASI Preview 1 hosts for Node.js and browsers by @vados-cosmonic

### 🐛 Bug Fixes

- _(p1-shim)_ make the in-memory host the default entry everywhere by @vados-cosmonic

- _(p1-shim)_ report CPU-time clocks in the browser host by @vados-cosmonic

- _(p1-shim)_ support shared memory and match native path errors by @vados-cosmonic

### 🚜 Refactor

- _(p1-shim)_ configure guests through WASIShim like the other shims by @vados-cosmonic

### ⚡ Performance

- _(p1-shim)_ cut host filesystem calls per lookup by @vados-cosmonic

### 🧪 Testing

- _(p1-shim)_ cover Node.js, Chromium and WASI conformance by @vados-cosmonic

### ⚙️ Miscellaneous Tasks

- _(p1-shim)_ leave the changelog to git-cliff and set the license copyright by @vados-cosmonic

- _(p1-shim)_ start at version 0.0.0 so the first release is 0.0.1 by @vados-cosmonic
