//! `jco:node/crypto-kdf`: the key derivations `node:crypto` leaves to the host.
//!
//! A derivation is slow and hungry on purpose, and here the host pays for it. So each one is
//! held to Node's own argument ranges and then to ceilings of the host's, runs off the async
//! workers, and waits its turn: a derivation cannot be interrupted, and one whose guest has gone
//! away still runs to its end.

use std::{
    sync::{Arc, LazyLock},
    thread::available_parallelism,
};

use hmac::{Hmac, SimpleHmac};
use sha2::Digest;
use tokio::sync::Semaphore;

use crate::{
    NodeCtxView,
    bindings::jco::node::crypto_kdf::{Error, Host},
    errno::NodeError,
    hosts::require,
    limits::KdfLimits,
    state::Capability,
};

type KdfResult = wasmtime::Result<Result<Vec<u8>, Error>>;

/// The most `info` Node lets HKDF mix in.
const MAX_INFO: usize = 1024;

/// The most derivations the default pool runs at once, which holds scrypt to 2 GiB in total under
/// the default memory limit.
const MAX_DEFAULT_CONCURRENCY: usize = 8;

/// Bounds how many derivations run at once, and so the CPU and memory they use together.
///
/// Clones share the bound. The default is one pool for the whole process, of half the available
/// cores and at most eight. A derivation cannot be interrupted, so guests that share a pool can
/// make each other wait: give each tenant its own pool to keep them apart.
#[derive(Debug, Clone)]
pub struct KdfPool(Arc<Semaphore>);

impl KdfPool {
    /// Create a pool that runs up to `concurrency` derivations at once, and at least one.
    pub fn new(concurrency: usize) -> Self {
        Self(Arc::new(Semaphore::new(concurrency.clamp(1, Semaphore::MAX_PERMITS))))
    }

    /// Run one derivation on a blocking thread, once there is room for it.
    pub(crate) async fn derive<E: Send + 'static>(
        &self,
        work: impl FnOnce() -> Result<Vec<u8>, E> + Send + 'static,
    ) -> wasmtime::Result<Result<Vec<u8>, E>> {
        let turn = self.0.clone().acquire_owned().await?;
        Ok(tokio::task::spawn_blocking(move || {
            // Held until the work ends, not until the guest stops waiting for it.
            let _turn = turn;
            work()
        })
        .await?)
    }
}

impl Default for KdfPool {
    fn default() -> Self {
        static SHARED: LazyLock<KdfPool> = LazyLock::new(|| {
            let cores = available_parallelism().map_or(1, usize::from);
            KdfPool::new((cores / 2).min(MAX_DEFAULT_CONCURRENCY))
        });
        SHARED.clone()
    }
}

fn coded(name: &str, code: &str, message: impl Into<String>) -> Error {
    NodeError::coded(name, code, message).into()
}

fn invalid_digest(digest: &str) -> Error {
    coded("TypeError", "ERR_CRYPTO_INVALID_DIGEST", format!("Invalid digest: {digest}"))
}

fn out_of_range(name: &str, range: &str, received: impl std::fmt::Display) -> Error {
    let message = format!("The value of \"{name}\" is out of range. It must be {range}. Received {received}");
    coded("RangeError", "ERR_OUT_OF_RANGE", message)
}

fn key_length(length: u32, limits: &KdfLimits) -> Result<usize, Error> {
    if length > limits.max_key_length {
        return Err(out_of_range("keylen", &format!(">= 0 && <= {}", limits.max_key_length), length));
    }
    Ok(length as usize)
}

/// Run `$body` with `$hash` and `$mac` bound to the digest a Node digest name selects and its HMAC.
///
/// The SHA-3 types have no block-level API, which leaves them the slower `SimpleHmac`.
macro_rules! with_digest {
    ($name:expr, |$hash:ident, $mac:ident| $body:expr) => {{
        // OpenSSL matches digest names without regard to case, and accepts both spellings.
        match $name.to_ascii_lowercase().replace('_', "-").as_str() {
            "sha1" | "sha-1" => {
                type $hash = sha1::Sha1;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha224" | "sha-224" => {
                type $hash = sha2::Sha224;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha256" | "sha-256" => {
                type $hash = sha2::Sha256;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha384" | "sha-384" => {
                type $hash = sha2::Sha384;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha512" | "sha-512" => {
                type $hash = sha2::Sha512;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha512-224" => {
                type $hash = sha2::Sha512_224;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha512-256" => {
                type $hash = sha2::Sha512_256;
                type $mac = Hmac<$hash>;
                Ok($body)
            }
            "sha3-224" => {
                type $hash = sha3::Sha3_224;
                type $mac = SimpleHmac<$hash>;
                Ok($body)
            }
            "sha3-256" => {
                type $hash = sha3::Sha3_256;
                type $mac = SimpleHmac<$hash>;
                Ok($body)
            }
            "sha3-384" => {
                type $hash = sha3::Sha3_384;
                type $mac = SimpleHmac<$hash>;
                Ok($body)
            }
            "sha3-512" => {
                type $hash = sha3::Sha3_512;
                type $mac = SimpleHmac<$hash>;
                Ok($body)
            }
            _ => Err(invalid_digest(&$name)),
        }
    }};
}

fn pbkdf2(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    length: u32,
    digest: &str,
    limits: &KdfLimits,
) -> Result<Vec<u8>, Error> {
    const MAX_ITERATIONS: u32 = i32::MAX as u32;
    if !(1..=MAX_ITERATIONS).contains(&iterations) {
        return Err(out_of_range("iterations", &format!(">= 1 && <= {MAX_ITERATIONS}"), iterations));
    }
    let length = key_length(length, limits)?;
    with_digest!(digest, |Hash, Mac| {
        // Each block of output costs every iteration again.
        let blocks = length.div_ceil(Hash::output_size()).max(1) as u64;
        if u64::from(iterations) * blocks > limits.max_pbkdf2_work {
            let most = limits.max_pbkdf2_work / blocks;
            return Err(out_of_range("iterations", &format!("<= {most} for a key of {length} bytes"), iterations));
        }
        let mut output = vec![0u8; length];
        pbkdf2::pbkdf2::<Mac>(password, salt, iterations, &mut output)
            .map_err(|_| coded("Error", "ERR_CRYPTO_OPERATION_FAILED", "PBKDF2 failed"))?;
        output
    })
}

fn hkdf(digest: &str, key: &[u8], salt: &[u8], info: &[u8], length: u32) -> Result<Vec<u8>, Error> {
    if info.len() > MAX_INFO {
        // The doubled verb is Node's.
        return Err(out_of_range("info", "must not contain more than 1024 bytes", info.len()));
    }
    with_digest!(digest, |Hash, Mac| {
        // Expansion yields at most 255 blocks, which is checked before making room for more.
        if length as usize > 255 * Hash::output_size() {
            return Err(coded("RangeError", "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"));
        }
        let mut output = vec![0u8; length as usize];
        hkdf::GenericHkdf::<Mac>::new(Some(salt), key)
            .expand(info, &mut output)
            .map_err(|_| coded("RangeError", "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"))?;
        output
    })
}

#[allow(clippy::too_many_arguments, reason = "Node's arguments, and the host's limits")]
fn scrypt(
    password: &[u8],
    salt: &[u8],
    length: u32,
    cost: u32,
    block_size: u32,
    parallelization: u32,
    maxmem: u64,
    limits: &KdfLimits,
) -> Result<Vec<u8>, Error> {
    let invalid = |reason: &str| {
        coded("RangeError", "ERR_CRYPTO_INVALID_SCRYPT_PARAMS", format!("Invalid scrypt params: {reason}"))
    };
    let length = key_length(length, limits)?;
    if cost < 2 || !cost.is_power_of_two() {
        return Err(invalid("N must be a power of two greater than one"));
    }
    // OpenSSL's bound: the block mixing state must fit in `maxmem`. The caller chooses that, so
    // the host's own limit applies as well.
    let (cost_wide, block_size_wide, parallelization_wide) =
        (u128::from(cost), u128::from(block_size), u128::from(parallelization));
    let needed = 128 * block_size_wide * (cost_wide + parallelization_wide);
    if needed > u128::from(maxmem.min(limits.max_scrypt_memory)) {
        return Err(invalid("memory limit exceeded"));
    }
    // Memory bounds `N * r` and `r * p`, but not how often `p` has the whole of it mixed.
    if cost_wide * block_size_wide * parallelization_wide > u128::from(limits.max_scrypt_work) {
        return Err(invalid("N * r * p is more than this host derives"));
    }
    if length == 0 {
        return Ok(Vec::new());
    }
    let parameters = scrypt::Params::new(cost.trailing_zeros() as u8, block_size, parallelization)
        .map_err(|_| invalid("invalid r or p"))?;
    let mut output = vec![0u8; length];
    scrypt::scrypt(password, salt, &parameters, &mut output).map_err(|_| invalid("invalid output length"))?;
    Ok(output)
}

impl Host for NodeCtxView<'_> {
    async fn pbkdf2(
        &mut self,
        password: Vec<u8>,
        salt: Vec<u8>,
        iterations: u32,
        length: u32,
        digest: String,
    ) -> KdfResult {
        require!(self, Capability::CryptoKdf);
        let limits = self.ctx.limits.kdf.clone();
        self.ctx.kdf_pool.derive(move || pbkdf2(&password, &salt, iterations, length, &digest, &limits)).await
    }

    async fn hkdf(&mut self, digest: String, key: Vec<u8>, salt: Vec<u8>, info: Vec<u8>, length: u32) -> KdfResult {
        require!(self, Capability::CryptoKdf);
        // Cheap for most keys, but the key and salt are hashed whole and can be any size.
        self.ctx.kdf_pool.derive(move || hkdf(&digest, &key, &salt, &info, length)).await
    }

    async fn scrypt(
        &mut self,
        password: Vec<u8>,
        salt: Vec<u8>,
        length: u32,
        cost: u32,
        block_size: u32,
        parallelization: u32,
        maxmem: u64,
    ) -> KdfResult {
        require!(self, Capability::CryptoKdf);
        let limits = self.ctx.limits.kdf.clone();
        self.ctx
            .kdf_pool
            .derive(move || scrypt(&password, &salt, length, cost, block_size, parallelization, maxmem, &limits))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    #[test]
    fn an_ungranted_call_is_refused_in_jcos_words() {
        let error = Error::from(crate::state::Denied(Capability::CryptoKdf));
        assert_eq!(error.code.as_deref(), Some("ERR_JCO_UNSUPPORTED_NODE_API"));
        assert_eq!(
            error.message,
            "node:crypto host derivation is not supported in a WebAssembly component: map a key derivation provider"
        );
    }

    /// PBKDF2 within the host's default limits.
    fn pbkdf2(password: &[u8], salt: &[u8], iterations: u32, length: u32, digest: &str) -> Result<Vec<u8>, Error> {
        super::pbkdf2(password, salt, iterations, length, digest, &KdfLimits::default())
    }

    /// scrypt within the host's default limits, for `(N, r, p)`.
    fn scrypt(
        password: &[u8],
        salt: &[u8],
        length: u32,
        cost: u32,
        block_size: u32,
        parallelization: u32,
        maxmem: u64,
    ) -> Result<Vec<u8>, Error> {
        super::scrypt(password, salt, length, cost, block_size, parallelization, maxmem, &KdfLimits::default())
    }

    fn refusal(result: Result<Vec<u8>, Error>) -> (String, String) {
        let error = result.unwrap_err();
        (error.code.unwrap(), error.message)
    }

    // Expected values are what Node's `crypto.*Sync` return for the same inputs.
    #[test]
    fn pbkdf2_matches_node() {
        assert_eq!(
            hex(&pbkdf2(b"password", b"salt", 1, 20, "sha1").unwrap()),
            "0c60c80f961f0e71f3a9b524af6012062fe037a6"
        );
        assert_eq!(
            hex(&pbkdf2(b"password", b"salt", 2, 32, "SHA256").unwrap()),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        assert_eq!(pbkdf2(b"p", b"s", 1, 8, "nope").unwrap_err().code.as_deref(), Some("ERR_CRYPTO_INVALID_DIGEST"));
        assert!(pbkdf2(b"p", b"s", 1, 0, "sha256").unwrap().is_empty());
    }

    #[test]
    fn pbkdf2_is_bounded() {
        for iterations in [0, 1 << 31, u32::MAX] {
            let (code, message) = refusal(pbkdf2(b"p", b"s", iterations, 8, "sha256"));
            assert_eq!(code, "ERR_OUT_OF_RANGE");
            assert_eq!(
                message,
                format!(
                    "The value of \"iterations\" is out of range. It must be >= 1 && <= 2147483647. \
                     Received {iterations}"
                )
            );
        }

        // The host's ceiling counts every block of output, so a longer key gets fewer iterations.
        let (code, message) = refusal(pbkdf2(b"p", b"s", (1 << 22) + 1, 32, "sha256"));
        assert_eq!(code, "ERR_OUT_OF_RANGE");
        assert_eq!(
            message,
            "The value of \"iterations\" is out of range. It must be <= 4194304 for a key of 32 bytes. \
             Received 4194305"
        );
        assert_eq!(refusal(pbkdf2(b"p", b"s", (1 << 21) + 1, 33, "sha256")).0, "ERR_OUT_OF_RANGE");
        assert_eq!(refusal(pbkdf2(b"p", b"s", (1 << 21) + 1, 65, "sha512")).0, "ERR_OUT_OF_RANGE");

        let (code, message) = refusal(pbkdf2(b"p", b"s", 1, u32::MAX, "sha256"));
        assert_eq!(code, "ERR_OUT_OF_RANGE");
        assert!(message.starts_with("The value of \"keylen\" is out of range. It must be >= 0 && <= 67108864."));

        // The ceilings are the embedder's to move, and the refusals say where they are.
        let limits = KdfLimits { max_key_length: 16, max_pbkdf2_work: 100, ..KdfLimits::default() };
        let (_, message) = refusal(super::pbkdf2(b"p", b"s", 101, 16, "sha256", &limits));
        assert!(message.contains("It must be <= 100 for a key of 16 bytes."), "{message}");
        let (_, message) = refusal(super::pbkdf2(b"p", b"s", 1, 17, "sha256", &limits));
        assert!(message.contains("It must be >= 0 && <= 16."), "{message}");
    }

    #[test]
    fn hkdf_matches_rfc_5869() {
        let key = [0x0b; 22];
        let salt: Vec<u8> = (0..=0x0c).collect();
        let info: Vec<u8> = (0xf0..=0xf9).collect();
        assert_eq!(
            hex(&hkdf("sha256", &key, &salt, &info, 42).unwrap()),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
        assert_eq!(hkdf("sha256", &key, &salt, &info, 255 * 32).unwrap().len(), 255 * 32);
        for length in [255 * 32 + 1, u32::MAX] {
            assert_eq!(refusal(hkdf("sha256", &key, &salt, &info, length)).0, "ERR_CRYPTO_INVALID_KEYLEN");
        }
    }

    #[test]
    fn hkdf_info_is_bounded_as_in_node() {
        assert_eq!(hkdf("sha512", b"key", b"salt", &[0; 1024], 64).unwrap().len(), 64);
        let (code, message) = refusal(hkdf("sha512", b"key", b"salt", &[0; 1025], 64));
        assert_eq!(code, "ERR_OUT_OF_RANGE");
        assert_eq!(
            message,
            "The value of \"info\" is out of range. It must be must not contain more than 1024 bytes. Received 1025"
        );
    }

    #[test]
    fn scrypt_matches_rfc_7914() {
        assert_eq!(
            hex(&scrypt(b"", b"", 64, 16, 1, 1, 32 << 20).unwrap()),
            "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442\
             fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906"
        );
        assert_eq!(
            scrypt(b"", b"", 64, 1 << 20, 8, 1, 32 << 20).unwrap_err().code.as_deref(),
            Some("ERR_CRYPTO_INVALID_SCRYPT_PARAMS")
        );
    }

    #[test]
    fn scrypt_is_bounded_whatever_maxmem_says() {
        let memory = "Invalid scrypt params: memory limit exceeded";
        let work = "Invalid scrypt params: N * r * p is more than this host derives";
        for (cost, block_size, parallelization, reason) in [
            // 16 GiB, then terabytes, of block mixing state.
            (1 << 24, 8, 1, memory),
            (1 << 31, 8, 1, memory),
            (2, 1 << 15, 1 << 15, memory),
            (2, u32::MAX, u32::MAX, memory),
            // Little memory, mixed a million times over.
            (1 << 10, 1, 1 << 20, work),
        ] {
            let (code, message) = refusal(scrypt(b"", b"", 64, cost, block_size, parallelization, u64::MAX));
            assert_eq!(code, "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
            assert_eq!(message, reason, "N={cost} r={block_size} p={parallelization}");
        }
        assert_eq!(refusal(scrypt(b"", b"", u32::MAX, 16, 1, 1, u64::MAX)).0, "ERR_OUT_OF_RANGE");
        for (block_size, parallelization) in [(0, 1), (1, 0)] {
            let (code, _) = refusal(scrypt(b"", b"", 64, 16, block_size, parallelization, u64::MAX));
            assert_eq!(code, "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
        }
    }

    #[tokio::test]
    async fn derivations_run_off_the_async_workers() {
        let pool = KdfPool::new(1);
        let key = pool.derive(|| pbkdf2(b"password", b"salt", 1, 20, "sha1")).await.unwrap().unwrap();
        assert_eq!(hex(&key), "0c60c80f961f0e71f3a9b524af6012062fe037a6");
        assert_eq!(pool.0.available_permits(), 1);
    }

    #[tokio::test]
    async fn a_full_pool_holds_up_only_its_own_guests() {
        let busy = KdfPool::new(1);
        let _turn = busy.0.acquire().await.unwrap();
        let waiting = busy.clone();
        let mut waiting = std::pin::pin!(waiting.derive(|| Ok::<_, Error>(vec![1])));
        tokio::select! {
            biased;
            _ = &mut waiting => panic!("the pool has no room"),
            key = async { KdfPool::new(1).derive(|| Ok::<_, Error>(vec![2])).await } => assert_eq!(key.unwrap().unwrap(), [2]),
        }
    }

    #[test]
    fn sha3_digests_match_node() {
        for (digest, pbkdf2_key, hkdf_key) in [
            ("sha3-224", "7979d7e05025f5b056e995939694ad55c644f43f", "e18e75d320ad4bdb6e71db3001c8ad6bfe6cb0da"),
            ("sha3-256", "4c915baedd1773383e77fcfe38114ca7514010ad", "7c0ef77d81593534a377e29e61bed4e29ffad92b"),
            ("sha3-384", "0a163df94a9e97f05fb5bf609c4b02854299dc46", "1a93888f0e34c22d0bef3e311969466ac055222c"),
            ("sha3-512", "d6824ab17801706ad465f3196eb80dde20378696", "bdc190fe6b334e28a00988073218af4cc9dbfaac"),
        ] {
            assert_eq!(hex(&pbkdf2(b"password", b"salt", 2, 20, digest).unwrap()), pbkdf2_key, "{digest}");
            assert_eq!(hex(&hkdf(digest, b"key", b"salt", b"info", 20).unwrap()), hkdf_key, "{digest}");
        }
    }
}
