//! Configurable limits on work performed for a component instance.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Declare one group of limits: a struct of numbers, each with its default.
macro_rules! limits {
    ($(#[$group_doc:meta])* $group:ident { $($(#[$doc:meta])* $field:ident: $kind:ty = $default:expr,)* }) => {
        $(#[$group_doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(default, deny_unknown_fields)]
        #[non_exhaustive]
        pub struct $group {
            $($(#[$doc])* pub $field: $kind,)*
        }

        impl Default for $group {
            fn default() -> Self {
                Self { $($field: $default,)* }
            }
        }
    };
}

limits! {
    /// `jco:node/crypto-kdf`.
    KdfLimits {
        /// A derived key. Node's own limit is 2^31 - 1 bytes, which no guest can use.
        max_key_length: u32 = 64 << 20,
        /// PBKDF2 iterations times output blocks. The default is several seconds of one core, and
        /// several times the 600,000 iterations OWASP advises for hashing passwords with SHA-256.
        max_pbkdf2_work: u64 = 1 << 22,
        /// scrypt's memory, whatever `maxmem` says (Node's default for that is 32 MiB),
        max_scrypt_memory: u64 = 256 << 20,
        /// and its `N * r * p`: by default a few seconds of one core.
        max_scrypt_work: u64 = 1 << 22,
    }
}

limits! {
    /// `jco:node/zlib`.
    ZlibLimits {
        /// What one call returns, whatever `maxOutputLength` says: a few kilobytes of input
        /// can expand without end, and all of it is held before the guest sees any.
        max_output: usize = 512 << 20,
        /// Streams an instance holds open. Each owns its library's state (a window, hash
        /// tables, a chunk) until the guest closes it.
        max_engines: usize = 128,
        /// The window a guest may ask for or a compressed stream may declare, as the logarithm of
        /// its size. The default is zstd's own for decoding; beyond it one stream's tables run to
        /// gigabytes. A zstd compression level brings its own window, of at most 2^27 bytes.
        max_window_log: u32 = 27,
        /// The buffer a stream is worked through, whatever `chunkSize` says: the guest sees
        /// the chunks joined, so a bigger one is honored without being allocated.
        max_chunk: usize = 1 << 20,
    }
}

limits! {
    /// `jco:wintertc/crypto`. PBKDF2 there is held to the `kdf` limits.
    WebCryptoLimits {
        /// Keys an instance holds at once. Each stays in the host until the guest disposes of it
        /// or drops it.
        max_keys: usize = 4096,
        /// The bytes of one secret key: an HMAC key, or the password PBKDF2 derives from.
        max_secret_length: usize = 64 << 10,
    }
}

/// Limits available to each instance.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
#[non_exhaustive]
pub struct Limits {
    pub kdf: KdfLimits,
    pub web_crypto: WebCryptoLimits,
    pub zlib: ZlibLimits,
}

impl Limits {
    /// The name of every limit, as [`set`](Self::set) takes it: `group.field`.
    pub fn names() -> Vec<String> {
        let Ok(Value::Object(groups)) = serde_json::to_value(Self::default()) else { return Vec::new() };
        let fields = |(group, fields): (&String, &Value)| {
            let names: Vec<String> = fields.as_object()?.keys().map(|field| format!("{group}.{field}")).collect();
            Some(names)
        };
        groups.iter().filter_map(fields).flatten().collect()
    }

    /// Set the limit called `name` (`group.field`) to `value`: bytes for a size, milliseconds
    /// for a duration, a count otherwise. Fails for a name that is no limit, listing those
    /// that are, and for a value its limit cannot hold.
    pub fn set(&mut self, name: &str, value: u64) -> Result<(), String> {
        let unknown = || format!("{name} is not a limit; the limits are: {}", Self::names().join(", "));
        let (group, field) = name.split_once('.').ok_or_else(unknown)?;
        let mut all = serde_json::to_value(&*self).map_err(|error| error.to_string())?;
        let slot = all.get_mut(group).and_then(|group| group.get_mut(field)).ok_or_else(unknown)?;
        *slot = Value::from(value);
        *self = serde_json::from_value(all).map_err(|_| format!("{value} is too large for {name}"))?;
        Ok(())
    }
}
