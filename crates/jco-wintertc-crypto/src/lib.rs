//! The `jco:wintertc/crypto` component: Web Crypto primitives over RustCrypto crates.
//!
//! Key material stays in a table inside the component, addressed by `u32` handles. The component
//! has no randomness source of its own; key generation takes a random seed from the caller and
//! expands it with ChaCha20.

mod gcm;
mod material;

wit_bindgen::generate!({
    path: "../../packages/jco-std/wit/wintertc-0.1.0",
    world: "wintertc-crypto",
});

use std::collections::BTreeMap;
use std::sync::{Mutex, PoisonError};

use exports::jco::wintertc::crypto::{
    BytesOutcome, Guest, JwkMaterial as WitJwk, JwkOutcome, KeyInfo, KeyOutcome, VerifyOutcome,
};
use material::{Curve, Error, Hash, JwkMaterial, KeyType, Material};

#[cfg_attr(not(target_family = "wasm"), allow(dead_code))]
struct Component;

// The export names (`jco:wintertc/crypto@0.1.0#digest`) are not valid in native linkers' symbol
// lists, so host builds of the workspace compile, lint and unit-test this crate without exporting
// them.
#[cfg(target_family = "wasm")]
export!(Component);

/// A key in the table.
struct Entry {
    material: Material,
    extractable: bool,
}

impl Entry {
    /// Whether the material may leave the component.
    fn may_export(&self) -> bool {
        self.extractable || self.material.key_type() == KeyType::Public
    }
}

/// The live keys, by handle.
struct Table {
    keys: BTreeMap<u32, Entry>,
    next: u32,
}

/// The instance's state. Not `thread_local!`: on wasm32-wasip3 thread-local storage belongs to the
/// current task, so it would be lost between export calls.
static TABLE: Mutex<Table> = Mutex::new(Table {
    keys: BTreeMap::new(),
    next: 1,
});

/// Run `f` on the instance's state.
fn with_table<Output>(action: impl FnOnce(&mut Table) -> Output) -> Output {
    action(&mut TABLE.lock().unwrap_or_else(PoisonError::into_inner))
}

/// Store a key and return its handle.
fn insert(material: Material, extractable: bool) -> u32 {
    with_table(|table| {
        // Handles are never 0 and never reused while live.
        let mut handle = table.next;
        while handle == 0 || table.keys.contains_key(&handle) {
            handle = handle.wrapping_add(1);
        }
        table.next = handle.wrapping_add(1);
        table.keys.insert(
            handle,
            Entry {
                material,
                extractable,
            },
        );
        handle
    })
}

/// Run `f` on the key behind `handle`.
fn with_key<Value>(
    handle: u32,
    action: impl FnOnce(&Entry) -> Result<Value, Error>,
) -> Result<Value, Error> {
    with_table(|table| match table.keys.get(&handle) {
        Some(entry) => action(entry),
        None => Err(Error {
            name: "InvalidAccessError",
            message: "unknown key handle".to_owned(),
        }),
    })
}

/// Run `f` on the materials behind two handles.
fn with_keys<Value>(
    first: u32,
    second: u32,
    action: impl FnOnce(&Material, &Material) -> Result<Value, Error>,
) -> Result<Value, Error> {
    with_table(
        |table| match (table.keys.get(&first), table.keys.get(&second)) {
            (Some(first_entry), Some(second_entry)) => {
                action(&first_entry.material, &second_entry.material)
            }
            _ => Err(Error {
                name: "InvalidAccessError",
                message: "unknown key handle".to_owned(),
            }),
        },
    )
}

fn bytes(result: Result<Vec<u8>, Error>) -> BytesOutcome {
    match result {
        Ok(value) => BytesOutcome {
            ok: true,
            value,
            error_name: String::new(),
            message: String::new(),
        },
        Err(err) => BytesOutcome {
            ok: false,
            value: Vec::new(),
            error_name: err.name.to_owned(),
            message: err.message,
        },
    }
}

fn verified(result: Result<bool, Error>) -> VerifyOutcome {
    match result {
        Ok(valid) => VerifyOutcome {
            ok: true,
            valid,
            error_name: String::new(),
            message: String::new(),
        },
        Err(err) => VerifyOutcome {
            ok: false,
            valid: false,
            error_name: err.name.to_owned(),
            message: err.message,
        },
    }
}

/// Store a new key, or report why it couldn't be created.
fn key(result: Result<Material, Error>, extractable: bool) -> KeyOutcome {
    match result {
        Ok(material) => KeyOutcome {
            ok: true,
            handle: insert(material, extractable),
            error_name: String::new(),
            message: String::new(),
        },
        Err(err) => KeyOutcome {
            ok: false,
            handle: 0,
            error_name: err.name.to_owned(),
            message: err.message,
        },
    }
}

/// A non-empty string as a present JWK member.
fn member(text: String) -> Option<String> {
    if text.is_empty() { None } else { Some(text) }
}

impl Guest for Component {
    fn digest(hash: String, data: Vec<u8>) -> BytesOutcome {
        bytes(Hash::parse(&hash).map(|hash| material::digest(hash, &data)))
    }

    fn import_secret(material: Vec<u8>, extractable: bool) -> KeyOutcome {
        key(Ok(Material::secret(material)), extractable)
    }

    fn generate_secret(length_bits: u32, seed: Vec<u8>, extractable: bool) -> KeyOutcome {
        key(Material::generate_secret(length_bits, &seed), extractable)
    }

    fn generate_private(curve: String, seed: Vec<u8>, extractable: bool) -> KeyOutcome {
        key(
            Curve::parse(&curve).and_then(|curve| Material::generate_private(curve, &seed)),
            extractable,
        )
    }

    fn import_public_raw(curve: String, material: Vec<u8>) -> KeyOutcome {
        key(
            Curve::parse(&curve).and_then(|curve| Material::import_public_raw(curve, &material)),
            true,
        )
    }

    fn import_jwk(curve: String, material: WitJwk, private: bool, extractable: bool) -> KeyOutcome {
        let curve = if curve.is_empty() {
            Ok(None)
        } else {
            Curve::parse(&curve).map(Some)
        };
        // Absent members arrive as empty strings; `d` is present exactly when `private` is set.
        let jwk = JwkMaterial {
            k: Some(material.k),
            x: member(material.x),
            y: member(material.y),
            d: if private { Some(material.d) } else { None },
        };
        let is_secret = matches!(curve, Ok(None));
        let extractable = extractable || !(private || is_secret);
        key(
            curve.and_then(|curve| Material::import_jwk(curve, &jwk)),
            extractable,
        )
    }

    fn public_key(handle: u32) -> KeyOutcome {
        let public = with_key(handle, |entry| {
            entry.material.public_key().ok_or(Error {
                name: "InvalidAccessError",
                message: "key is not a private key".to_owned(),
            })
        });
        key(public, true)
    }

    fn describe_key(handle: u32) -> KeyInfo {
        let info = with_key(handle, |entry| {
            Ok(KeyInfo {
                key_type: entry.material.key_type().name().to_owned(),
                curve: entry
                    .material
                    .curve()
                    .map(Curve::name)
                    .unwrap_or_default()
                    .to_owned(),
                length_bits: entry.material.length_bits(),
                extractable: entry.extractable,
            })
        });
        info.unwrap_or(KeyInfo {
            key_type: String::new(),
            curve: String::new(),
            length_bits: 0,
            extractable: false,
        })
    }

    fn free_key(handle: u32) {
        with_table(|table| table.keys.remove(&handle));
    }

    fn export_raw(handle: u32) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            if !entry.may_export() {
                return Err(Error {
                    name: "InvalidAccessError",
                    message: "key is not extractable".to_owned(),
                });
            }
            entry.material.export_raw().ok_or(Error {
                name: "InvalidAccessError",
                message: "key cannot be exported as raw".to_owned(),
            })
        }))
    }

    fn export_jwk(handle: u32) -> JwkOutcome {
        let result = with_key(handle, |entry| {
            if !entry.may_export() {
                return Err(Error {
                    name: "InvalidAccessError",
                    message: "key is not extractable".to_owned(),
                });
            }
            Ok(entry.material.export_jwk())
        });
        match result {
            Ok(jwk) => JwkOutcome {
                ok: true,
                material: WitJwk {
                    k: jwk.k.unwrap_or_default(),
                    x: jwk.x.unwrap_or_default(),
                    y: jwk.y.unwrap_or_default(),
                    d: jwk.d.unwrap_or_default(),
                },
                error_name: String::new(),
                message: String::new(),
            },
            Err(err) => JwkOutcome {
                ok: false,
                material: WitJwk {
                    k: String::new(),
                    x: String::new(),
                    y: String::new(),
                    d: String::new(),
                },
                error_name: err.name.to_owned(),
                message: err.message,
            },
        }
    }

    fn hmac_sign(handle: u32, hash: String, data: Vec<u8>) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry.material.hmac(Hash::parse(&hash)?, &data)
        }))
    }

    fn hmac_verify(handle: u32, hash: String, data: Vec<u8>, signature: Vec<u8>) -> VerifyOutcome {
        verified(with_key(handle, |entry| {
            entry
                .material
                .hmac_verify(Hash::parse(&hash)?, &data, &signature)
        }))
    }

    fn hkdf_derive(
        handle: u32,
        hash: String,
        salt: Vec<u8>,
        info: Vec<u8>,
        length_bits: u32,
    ) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry
                .material
                .hkdf(Hash::parse(&hash)?, &salt, &info, length_bits)
        }))
    }

    fn pbkdf2_derive(
        handle: u32,
        hash: String,
        salt: Vec<u8>,
        iterations: u32,
        length_bits: u32,
    ) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry
                .material
                .pbkdf2(Hash::parse(&hash)?, &salt, iterations, length_bits)
        }))
    }

    fn aes_gcm_encrypt(
        handle: u32,
        iv: Vec<u8>,
        additional_data: Vec<u8>,
        tag_length_bits: u32,
        plaintext: Vec<u8>,
    ) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry
                .material
                .aes_gcm(true, &iv, &additional_data, tag_length_bits, &plaintext)
        }))
    }

    fn aes_gcm_decrypt(
        handle: u32,
        iv: Vec<u8>,
        additional_data: Vec<u8>,
        tag_length_bits: u32,
        ciphertext: Vec<u8>,
    ) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry
                .material
                .aes_gcm(false, &iv, &additional_data, tag_length_bits, &ciphertext)
        }))
    }

    fn ecdsa_sign(handle: u32, hash: String, data: Vec<u8>) -> BytesOutcome {
        bytes(with_key(handle, |entry| {
            entry.material.ecdsa_sign(Hash::parse(&hash)?, &data)
        }))
    }

    fn ecdsa_verify(handle: u32, hash: String, data: Vec<u8>, signature: Vec<u8>) -> VerifyOutcome {
        verified(with_key(handle, |entry| {
            entry
                .material
                .ecdsa_verify(Hash::parse(&hash)?, &data, &signature)
        }))
    }

    fn ed25519_sign(handle: u32, data: Vec<u8>) -> BytesOutcome {
        bytes(with_key(handle, |entry| entry.material.ed25519_sign(&data)))
    }

    fn ed25519_verify(handle: u32, data: Vec<u8>, signature: Vec<u8>) -> VerifyOutcome {
        verified(with_key(handle, |entry| {
            entry.material.ed25519_verify(&data, &signature)
        }))
    }

    fn x25519_derive(
        private_handle: u32,
        public_handle: u32,
        truncate: bool,
        length_bits: u32,
    ) -> BytesOutcome {
        let length = if truncate { Some(length_bits) } else { None };
        bytes(with_keys(
            private_handle,
            public_handle,
            |private, public| private.x25519(public, length),
        ))
    }
}
