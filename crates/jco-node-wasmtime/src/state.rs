//! Grants and environment for a single component instance.

use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};

use crate::Limits;

/// One interface of `jco:node@0.1.0`, as a thing a workload can be granted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Capability {
    Console,
    CryptoKdf,
}

impl Capability {
    pub const ALL: [Capability; 2] = [Capability::Console, Capability::CryptoKdf];

    /// The interface's name in WIT, e.g. `crypto-kdf`.
    pub fn interface(self) -> &'static str {
        match self {
            Capability::Console => "console",
            Capability::CryptoKdf => "crypto-kdf",
        }
    }

    /// The `node:` module the interface backs, as Jco's refusal messages name it.
    pub fn module(self) -> &'static str {
        match self {
            Capability::Console => "node:console",
            Capability::CryptoKdf => "node:crypto",
        }
    }

    /// The message Jco's default provider refuses the interface's calls with.
    pub fn denied_message(self) -> String {
        match self {
            Capability::CryptoKdf => "node:crypto host derivation is not supported in a WebAssembly component: map a \
                                      key derivation provider"
                .into(),
            Capability::Console => format!("{} requires an application-provided host adapter", self.module()),
        }
    }

    /// The code Jco's guest shims raise when the interface has no provider:
    /// `ERR_JCO_<MODULE>_ADAPTER_REQUIRED`. Key derivation is the exception: Jco always maps it,
    /// to a provider that refuses every call as an unsupported API.
    pub fn denied_code(self) -> String {
        if self == Capability::CryptoKdf {
            return "ERR_JCO_UNSUPPORTED_NODE_API".into();
        }
        let module = self.module().trim_start_matches("node:").to_uppercase();
        format!("ERR_JCO_{module}_ADAPTER_REQUIRED")
    }

    pub fn from_interface(name: &str) -> Option<Capability> {
        Capability::ALL.into_iter().find(|capability| capability.interface() == name)
    }
}

/// A call refused because its interface was not granted: the error Jco's own default provider
/// raises for that interface, in whichever shape the interface reports errors.
///
/// Interfaces with an `error` record convert it with `From`. Console calls use [`trap`](Self::trap).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Denied(pub Capability);

impl Denied {
    /// `ERR_JCO_<MODULE>_ADAPTER_REQUIRED` (`ERR_JCO_UNSUPPORTED_NODE_API` for `crypto-kdf`).
    pub fn code(self) -> String {
        self.0.denied_code()
    }

    pub fn message(self) -> String {
        self.0.denied_message()
    }

    /// For an interface whose functions return no `result`. Jco's JavaScript host throws a coded
    /// `Error` there; a WIT function with no error case has nothing to carry one in, so the call
    /// traps with the same code and message.
    pub fn trap(self) -> wash_runtime::wasmtime::Error {
        wash_runtime::wasmtime::Error::msg(format!(
            "{}: {} (grant jco:node/{} to the workload)",
            self.code(),
            self.message(),
            self.0.interface()
        ))
    }
}

impl From<Denied> for wash_runtime::wasmtime::Error {
    fn from(denied: Denied) -> Self {
        denied.trap()
    }
}

/// The interfaces one workload component may use. Everything else is linked but refuses, the way
/// Jco's default providers do, so a guest can catch the refusal instead of failing to start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Grants(HashSet<Capability>);

impl Grants {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn all() -> Self {
        Self(Capability::ALL.into_iter().collect())
    }

    pub fn grant(&mut self, capability: Capability) {
        self.0.insert(capability);
    }

    pub fn allows(&self, capability: Capability) -> bool {
        self.0.contains(&capability)
    }

    pub fn iter(&self) -> impl Iterator<Item = Capability> + '_ {
        let mut sorted: Vec<_> = self.0.iter().copied().collect();
        sorted.sort();
        sorted.into_iter()
    }
}

impl FromIterator<Capability> for Grants {
    fn from_iter<I: IntoIterator<Item = Capability>>(iter: I) -> Self {
        Self(iter.into_iter().collect())
    }
}

/// Settings copied into each instance of a component.
#[derive(Debug, Clone, Default)]
pub struct InstanceTemplate {
    pub grants: Grants,
    /// Environment visible to Node console color detection.
    pub environment: BTreeMap<String, String>,
    pub limits: Arc<Limits>,
}

/// The state shared by Node host calls from one store.
pub struct NodeInstance {
    pub grants: Grants,
    pub environment: BTreeMap<String, String>,
    pub limits: Arc<Limits>,
}

impl NodeInstance {
    /// Create the Node state for one instance from its template.
    pub fn new(template: &InstanceTemplate) -> Arc<Self> {
        Arc::new(Self {
            grants: template.grants.clone(),
            environment: template.environment.clone(),
            limits: template.limits.clone(),
        })
    }

    /// Whether the instance may use the interface.
    pub fn allows(&self, capability: Capability) -> bool {
        self.grants.allows(capability)
    }

    /// Refuse a call on an interface that was not granted.
    pub fn require(&self, capability: Capability) -> Result<(), Denied> {
        if self.allows(capability) { Ok(()) } else { Err(Denied(capability)) }
    }
}
