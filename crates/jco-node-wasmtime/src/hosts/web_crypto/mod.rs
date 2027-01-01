//! `jco:wintertc/crypto`: the cryptography behind `crypto.subtle` in jco-std's WinterTC APIs.
//!
//! A component cannot keep key material from the rest of itself, so it holds none: a key is a
//! resource in the store's table, its material stays here, and one created as non-extractable is
//! never given back. The guest checks algorithm parameters as the Web Cryptography API has them;
//! this side checks the keys and what depends on them.
//!
//! What an instance can make the host hold is bounded by `Limits::web_crypto`. PBKDF2 is the one
//! operation whose cost the guest chooses, so it is held to `Limits::kdf` and takes its turn in
//! the store's [`KdfPool`](crate::KdfPool). The others cost in proportion to the bytes the guest
//! passes, and run where they are called.

mod gcm;
mod material;

use wasmtime::component::Resource;
use zeroize::Zeroizing;

use self::material::{Curve, Hash, Material};
use crate::{
    NodeCtxView,
    bindings::jco::wintertc::crypto::{Error, Host, HostKey, JwkMaterial},
    hosts::require,
    state::{Capability, Denied},
};

type CryptoResult<T> = wasmtime::Result<Result<T, Error>>;

/// A key a guest holds: its material, and whether the guest may have it back.
pub struct Key {
    material: Material,
    extractable: bool,
}

impl From<material::Error> for Error {
    fn from(error: material::Error) -> Self {
        Self { name: error.name.to_owned(), message: error.message }
    }
}

impl From<Denied> for Error {
    /// What `crypto.subtle` rejects with when the host has no Web Crypto to offer.
    fn from(denied: Denied) -> Self {
        Self { name: "NotSupportedError".to_owned(), message: denied.message() }
    }
}

fn failure(name: &str, message: &str) -> Error {
    Error { name: name.to_owned(), message: message.to_owned() }
}

/// An absent JWK member is an empty string in the interface.
fn member(text: String) -> Option<String> {
    (!text.is_empty()).then_some(text)
}

/// A secret key from derived `bytes`, which are all of it unless `length_bits` says otherwise.
fn derived(bytes: Vec<u8>, length_bits: u32) -> Result<Material, material::Error> {
    Material::secret(Zeroizing::new(bytes), length_bits)
}

impl NodeCtxView<'_> {
    /// The key behind a guest's handle. A handle the guest was not given traps.
    fn key(&self, key: &Resource<Key>) -> wasmtime::Result<&Material> {
        Ok(&self.table.get(key)?.material)
    }

    /// Give the guest a handle to `material`, within the keys an instance may hold.
    fn hold(&mut self, material: Result<Material, material::Error>, extractable: bool) -> CryptoResult<Resource<Key>> {
        let material = match material {
            Ok(material) => material,
            Err(error) => return Ok(Err(error.into())),
        };
        let limits = &self.ctx.limits.web_crypto;
        if self.ctx.web_crypto_keys >= limits.max_keys {
            return Ok(Err(failure("OperationError", "this host holds no more keys for the component")));
        }
        if material.secret_bytes().is_ok_and(|bytes| bytes.len() > limits.max_secret_length) {
            return Ok(Err(failure("DataError", "this host holds no secret key that long")));
        }
        // Anyone may export a public key.
        let extractable = extractable || material.is_public();
        let key = self.table.push(Key { material, extractable })?;
        self.ctx.web_crypto_keys += 1;
        Ok(Ok(key))
    }

    /// Discard a key the guest gave back or dropped.
    fn discard(&mut self, key: Resource<Key>) -> wasmtime::Result<()> {
        self.table.delete(key)?;
        self.ctx.web_crypto_keys = self.ctx.web_crypto_keys.saturating_sub(1);
        Ok(())
    }

    /// The material of a key that may leave the host.
    fn exportable(&self, key: &Resource<Key>) -> wasmtime::Result<Result<&Material, Error>> {
        let key = self.table.get(key)?;
        Ok(if key.extractable {
            Ok(&key.material)
        } else {
            Err(failure("InvalidAccessError", "key is not extractable"))
        })
    }

    /// Run `operation` on a key with a named hash.
    fn with_hash<T>(
        &self,
        key: &Resource<Key>,
        hash: &str,
        operation: impl FnOnce(&Material, Hash) -> Result<T, material::Error>,
    ) -> CryptoResult<T> {
        let material = self.key(key)?;
        Ok(Hash::parse(hash).and_then(|hash| operation(material, hash)).map_err(Error::from))
    }

    /// PBKDF2 from a secret key, off the async workers and in the store's pool.
    async fn pbkdf2(
        &mut self,
        key: &Resource<Key>,
        hash: &str,
        salt: Vec<u8>,
        iterations: u32,
        length_bits: u32,
    ) -> CryptoResult<Vec<u8>> {
        let password = self.key(key)?.secret_bytes().map(|bytes| Zeroizing::new(bytes.to_vec()));
        let (password, hash) = match (password, Hash::parse(hash)) {
            (Ok(password), Ok(hash)) => (password, hash),
            (Err(error), _) | (_, Err(error)) => return Ok(Err(error.into())),
        };
        let limits = &self.ctx.limits.kdf;
        let limits = (limits.max_key_length, limits.max_pbkdf2_work);
        self.ctx
            .kdf_pool
            .derive(move || {
                material::pbkdf2(&password, hash, &salt, iterations, length_bits, limits).map_err(Error::from)
            })
            .await
    }
}

impl HostKey for NodeCtxView<'_> {
    async fn drop(&mut self, key: Resource<Key>) -> wasmtime::Result<()> {
        self.discard(key)
    }
}

impl Host for NodeCtxView<'_> {
    async fn digest(&mut self, hash: String, data: Vec<u8>) -> CryptoResult<Vec<u8>> {
        require!(self, Capability::WebCrypto);
        Ok(Hash::parse(&hash).map(|hash| material::digest(hash, &data)).map_err(Error::from))
    }

    async fn import_secret(
        &mut self,
        material: Vec<u8>,
        length_bits: u32,
        extractable: bool,
    ) -> CryptoResult<Resource<Key>> {
        require!(self, Capability::WebCrypto);
        self.hold(Material::secret(Zeroizing::new(material), length_bits), extractable)
    }

    async fn generate_secret(&mut self, length_bits: u32, extractable: bool) -> CryptoResult<Resource<Key>> {
        require!(self, Capability::WebCrypto);
        self.hold(Material::generate_secret(length_bits), extractable)
    }

    async fn generate_private(&mut self, curve: String, extractable: bool) -> CryptoResult<Resource<Key>> {
        require!(self, Capability::WebCrypto);
        self.hold(Curve::parse(&curve).and_then(Material::generate_private), extractable)
    }

    async fn import_public_raw(&mut self, curve: String, material: Vec<u8>) -> CryptoResult<Resource<Key>> {
        require!(self, Capability::WebCrypto);
        self.hold(Curve::parse(&curve).and_then(|curve| Material::import_public_raw(curve, &material)), true)
    }

    async fn import_jwk(
        &mut self,
        curve: String,
        material: JwkMaterial,
        private: bool,
        length_bits: u32,
        extractable: bool,
    ) -> CryptoResult<Resource<Key>> {
        require!(self, Capability::WebCrypto);
        let members = material::JwkMaterial {
            k: member(material.k),
            x: member(material.x),
            y: member(material.y),
            d: member(material.d),
        };
        let curve = if curve.is_empty() { Ok(None) } else { Curve::parse(&curve).map(Some) };
        self.hold(curve.and_then(|curve| Material::import_jwk(curve, &members, private, length_bits)), extractable)
    }

    async fn public_key(&mut self, key: Resource<Key>) -> CryptoResult<Resource<Key>> {
        let public = self.key(&key)?.public_key();
        self.hold(public.ok_or_else(|| material::Error::new("InvalidAccessError", "key is not a private key")), true)
    }

    async fn secret_length(&mut self, key: Resource<Key>) -> wasmtime::Result<u32> {
        Ok(self.key(&key)?.length_bits())
    }

    async fn dispose_key(&mut self, key: Resource<Key>) -> wasmtime::Result<()> {
        self.discard(key)
    }

    async fn export_raw(&mut self, key: Resource<Key>) -> CryptoResult<Vec<u8>> {
        Ok(self.exportable(&key)?.and_then(|material| {
            material.export_raw().ok_or_else(|| failure("InvalidAccessError", "key cannot be exported as raw"))
        }))
    }

    async fn export_jwk(&mut self, key: Resource<Key>) -> CryptoResult<JwkMaterial> {
        Ok(self.exportable(&key)?.map(|material| {
            let members = material.export_jwk();
            JwkMaterial {
                k: members.k.unwrap_or_default(),
                x: members.x.unwrap_or_default(),
                y: members.y.unwrap_or_default(),
                d: members.d.unwrap_or_default(),
            }
        }))
    }

    async fn hmac_sign(&mut self, key: Resource<Key>, hash: String, data: Vec<u8>) -> CryptoResult<Vec<u8>> {
        self.with_hash(&key, &hash, |key, hash| key.hmac(hash, &data))
    }

    async fn hmac_verify(
        &mut self,
        key: Resource<Key>,
        hash: String,
        data: Vec<u8>,
        signature: Vec<u8>,
    ) -> CryptoResult<bool> {
        self.with_hash(&key, &hash, |key, hash| key.hmac_verify(hash, &data, &signature))
    }

    async fn hkdf_derive(
        &mut self,
        key: Resource<Key>,
        hash: String,
        salt: Vec<u8>,
        info: Vec<u8>,
        length_bits: u32,
    ) -> CryptoResult<Vec<u8>> {
        self.with_hash(&key, &hash, |key, hash| key.hkdf(hash, &salt, &info, length_bits))
    }

    async fn pbkdf2_derive(
        &mut self,
        key: Resource<Key>,
        hash: String,
        salt: Vec<u8>,
        iterations: u32,
        length_bits: u32,
    ) -> CryptoResult<Vec<u8>> {
        self.pbkdf2(&key, &hash, salt, iterations, length_bits).await
    }

    async fn x25519_derive(
        &mut self,
        private_key: Resource<Key>,
        public_key: Resource<Key>,
        truncate: bool,
        length_bits: u32,
    ) -> CryptoResult<Vec<u8>> {
        let (own, theirs) = (self.key(&private_key)?, self.key(&public_key)?);
        Ok(own.x25519(theirs, truncate.then_some(length_bits)).map_err(Error::from))
    }

    async fn hkdf_derive_key(
        &mut self,
        key: Resource<Key>,
        hash: String,
        salt: Vec<u8>,
        info: Vec<u8>,
        length_bits: u32,
        extractable: bool,
    ) -> CryptoResult<Resource<Key>> {
        match self.with_hash(&key, &hash, |key, hash| key.hkdf(hash, &salt, &info, length_bits))? {
            Ok(bytes) => self.hold(derived(bytes, 0), extractable),
            Err(error) => Ok(Err(error)),
        }
    }

    async fn pbkdf2_derive_key(
        &mut self,
        key: Resource<Key>,
        hash: String,
        salt: Vec<u8>,
        iterations: u32,
        length_bits: u32,
        extractable: bool,
    ) -> CryptoResult<Resource<Key>> {
        match self.pbkdf2(&key, &hash, salt, iterations, length_bits).await? {
            Ok(bytes) => self.hold(derived(bytes, 0), extractable),
            Err(error) => Ok(Err(error)),
        }
    }

    async fn x25519_derive_key(
        &mut self,
        private_key: Resource<Key>,
        public_key: Resource<Key>,
        truncate: bool,
        length_bits: u32,
        extractable: bool,
    ) -> CryptoResult<Resource<Key>> {
        let (own, theirs) = (self.key(&private_key)?, self.key(&public_key)?);
        // A truncated secret keeps its length in bits.
        let secret = own
            .x25519(theirs, truncate.then_some(length_bits))
            .and_then(|bytes| derived(bytes, if truncate { length_bits } else { 0 }));
        self.hold(secret, extractable)
    }

    async fn aes_gcm_encrypt(
        &mut self,
        key: Resource<Key>,
        iv: Vec<u8>,
        additional_data: Vec<u8>,
        tag_length_bits: u32,
        plaintext: Vec<u8>,
    ) -> CryptoResult<Vec<u8>> {
        let key = self.key(&key)?;
        Ok(key.aes_gcm(true, &iv, &additional_data, tag_length_bits, &plaintext).map_err(Error::from))
    }

    async fn aes_gcm_decrypt(
        &mut self,
        key: Resource<Key>,
        iv: Vec<u8>,
        additional_data: Vec<u8>,
        tag_length_bits: u32,
        ciphertext: Vec<u8>,
    ) -> CryptoResult<Vec<u8>> {
        let key = self.key(&key)?;
        Ok(key.aes_gcm(false, &iv, &additional_data, tag_length_bits, &ciphertext).map_err(Error::from))
    }

    async fn ecdsa_sign(&mut self, key: Resource<Key>, hash: String, data: Vec<u8>) -> CryptoResult<Vec<u8>> {
        self.with_hash(&key, &hash, |key, hash| key.ecdsa_sign(hash, &data))
    }

    async fn ecdsa_verify(
        &mut self,
        key: Resource<Key>,
        hash: String,
        data: Vec<u8>,
        signature: Vec<u8>,
    ) -> CryptoResult<bool> {
        self.with_hash(&key, &hash, |key, hash| key.ecdsa_verify(hash, &data, &signature))
    }

    async fn ed25519_sign(&mut self, key: Resource<Key>, data: Vec<u8>) -> CryptoResult<Vec<u8>> {
        Ok(self.key(&key)?.ed25519_sign(&data).map_err(Error::from))
    }

    async fn ed25519_verify(&mut self, key: Resource<Key>, data: Vec<u8>, signature: Vec<u8>) -> CryptoResult<bool> {
        Ok(self.key(&key)?.ed25519_verify(&data, &signature).map_err(Error::from))
    }
}
