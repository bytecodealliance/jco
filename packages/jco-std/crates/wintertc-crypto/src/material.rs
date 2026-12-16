//! Key material and the operations on it.

use base64ct::{Base64UrlUnpadded, Encoding};
use hmac::{Hmac, KeyInit, Mac};
use rand_chacha::ChaCha20Rng;
use rand_chacha::rand_core::{Rng, SeedableRng};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::gcm;

/// A failed operation: the `DOMException` name and a message.
#[derive(Debug)]
pub struct Error {
    pub name: &'static str,
    pub message: String,
}

/// Build an error named `name`.
fn error(name: &'static str, message: &str) -> Error {
    Error {
        name,
        message: message.to_owned(),
    }
}

/// A hash function.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Hash {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl Hash {
    /// Parse a Web Crypto hash name.
    pub fn parse(name: &str) -> Result<Hash, Error> {
        match name {
            "SHA-1" => Ok(Hash::Sha1),
            "SHA-256" => Ok(Hash::Sha256),
            "SHA-384" => Ok(Hash::Sha384),
            "SHA-512" => Ok(Hash::Sha512),
            _ => Err(error(
                "NotSupportedError",
                &format!("unsupported hash \"{name}\""),
            )),
        }
    }
}

/// The curve of an asymmetric key.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Curve {
    P256,
    P384,
    Ed25519,
    X25519,
}

impl Curve {
    /// Parse a curve name.
    pub fn parse(name: &str) -> Result<Curve, Error> {
        match name {
            "P-256" => Ok(Curve::P256),
            "P-384" => Ok(Curve::P384),
            "Ed25519" => Ok(Curve::Ed25519),
            "X25519" => Ok(Curve::X25519),
            _ => Err(error(
                "NotSupportedError",
                &format!("unsupported curve \"{name}\""),
            )),
        }
    }

    /// The curve's name.
    pub fn name(self) -> &'static str {
        match self {
            Curve::P256 => "P-256",
            Curve::P384 => "P-384",
            Curve::Ed25519 => "Ed25519",
            Curve::X25519 => "X25519",
        }
    }
}

/// What a key holds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum KeyType {
    Secret,
    Private,
    Public,
}

impl KeyType {
    /// The Web Crypto name of the key type.
    pub fn name(self) -> &'static str {
        match self {
            KeyType::Secret => "secret",
            KeyType::Private => "private",
            KeyType::Public => "public",
        }
    }
}

/// The key-material members of a JSON Web Key; `None` for absent members.
#[derive(Default)]
pub struct JwkMaterial {
    pub k: Option<String>,
    pub x: Option<String>,
    pub y: Option<String>,
    pub d: Option<String>,
}

/// What a `key` resource holds.
pub enum Material {
    Secret(Zeroizing<Vec<u8>>),
    P256Private(p256::SecretKey),
    P256Public(p256::PublicKey),
    P384Private(p384::SecretKey),
    P384Public(p384::PublicKey),
    Ed25519Private(ed25519_dalek::SigningKey),
    /// Ed25519 public keys are checked when used, as the Web Cryptography API specifies, so any
    /// 32 bytes can be imported.
    Ed25519Public([u8; 32]),
    X25519Private(x25519_dalek::StaticSecret),
    X25519Public(x25519_dalek::PublicKey),
}

/// The digest of `data` with `hash`.
pub fn digest(hash: Hash, data: &[u8]) -> Vec<u8> {
    match hash {
        Hash::Sha1 => Sha1::digest(data).to_vec(),
        Hash::Sha256 => Sha256::digest(data).to_vec(),
        Hash::Sha384 => Sha384::digest(data).to_vec(),
        Hash::Sha512 => Sha512::digest(data).to_vec(),
    }
}

/// A `DataError`.
fn data_error(message: &str) -> Error {
    error("DataError", message)
}

/// An `OperationError`.
fn operation_error(message: &str) -> Error {
    error("OperationError", message)
}

/// An `InvalidAccessError` for a key used with the wrong algorithm.
fn wrong_key() -> Error {
    error("InvalidAccessError", "key does not support this operation")
}

/// Decode a base64url JWK member.
fn decode(member: &Option<String>, name: &str) -> Result<Zeroizing<Vec<u8>>, Error> {
    let Some(text) = member else {
        return Err(data_error(&format!("JWK member \"{name}\" is missing")));
    };
    Base64UrlUnpadded::decode_vec(text)
        .map(Zeroizing::new)
        .map_err(|_| data_error(&format!("JWK member \"{name}\" is not valid base64url")))
}

/// Decode a base64url JWK member of exactly `length` bytes.
fn decode_exact(
    member: &Option<String>,
    name: &str,
    length: usize,
) -> Result<Zeroizing<Vec<u8>>, Error> {
    let bytes = decode(member, name)?;
    if bytes.len() != length {
        return Err(data_error(&format!(
            "JWK member \"{name}\" must be {length} bytes"
        )));
    }
    Ok(bytes)
}

/// Encode bytes as a base64url JWK member.
fn encode(bytes: &[u8]) -> Option<String> {
    Some(Base64UrlUnpadded::encode_string(bytes))
}

/// A ChaCha20 generator seeded from the caller's random bytes.
fn generator(seed: &[u8]) -> Result<ChaCha20Rng, Error> {
    let Some(seed) = seed.get(..32) else {
        return Err(operation_error("seed must be at least 32 bytes"));
    };
    let mut array = Zeroizing::new([0u8; 32]);
    array.copy_from_slice(seed);
    Ok(ChaCha20Rng::from_seed(*array))
}

/// Draw 32 random bytes.
fn random_32(rng: &mut ChaCha20Rng) -> Zeroizing<[u8; 32]> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    rng.fill_bytes(bytes.as_mut_slice());
    bytes
}

/// Convert a digest to the integer ECDSA signs: shorter digests are left-padded with zeros so the
/// `ecdsa` crate accepts them (the integer value is unchanged); longer ones are truncated by it.
fn ecdsa_prehash(hash: Hash, data: &[u8], field_size: usize) -> Vec<u8> {
    let digest = digest(hash, data);
    if digest.len() >= field_size {
        return digest;
    }
    let mut padded = vec![0u8; field_size - digest.len()];
    padded.extend_from_slice(&digest);
    padded
}

/// Implement the per-curve EC operations for one NIST curve module.
macro_rules! nist_curve {
    ($module:ident, $krate:ident, $size:expr) => {
        mod $module {
            use super::*;
            use ::$krate::ecdsa::signature::hazmat::{PrehashSigner, PrehashVerifier};
            use ::$krate::ecdsa::{Signature, SigningKey, VerifyingKey};
            use ::$krate::elliptic_curve::sec1::ToSec1Point;
            use ::$krate::{PublicKey, SecretKey};

            pub const SIZE: usize = $size;

            /// A random private key.
            pub fn generate(rng: &mut ChaCha20Rng) -> SecretKey {
                loop {
                    let mut bytes = Zeroizing::new([0u8; $size]);
                    rng.fill_bytes(bytes.as_mut_slice());
                    if let Ok(secret) = SecretKey::from_slice(bytes.as_slice()) {
                        return secret;
                    }
                }
            }

            /// The uncompressed SEC1 point of a public key.
            pub fn uncompressed(public: &PublicKey) -> Vec<u8> {
                public.to_sec1_point(false).as_bytes().to_vec()
            }

            /// A public key from SEC1 bytes, compressed or not.
            pub fn public_from_sec1(bytes: &[u8]) -> Result<PublicKey, Error> {
                PublicKey::from_sec1_bytes(bytes).map_err(|_| data_error("invalid EC public key"))
            }

            /// The JWK members `x`, `y` and, for a private key, `d`.
            pub fn jwk(public: &PublicKey, private: Option<&SecretKey>) -> JwkMaterial {
                let point = uncompressed(public);
                JwkMaterial {
                    k: None,
                    x: encode(&point[1..1 + SIZE]),
                    y: encode(&point[1 + SIZE..]),
                    d: private.and_then(|secret| encode(secret.to_bytes().as_slice())),
                }
            }

            /// Keys from the JWK members.
            pub fn from_jwk(
                material: &JwkMaterial,
            ) -> Result<(PublicKey, Option<SecretKey>), Error> {
                let x = decode_exact(&material.x, "x", SIZE)?;
                let y = decode_exact(&material.y, "y", SIZE)?;
                let mut point = Vec::with_capacity(1 + 2 * SIZE);
                point.push(4);
                point.extend_from_slice(&x);
                point.extend_from_slice(&y);
                let public = public_from_sec1(&point)?;
                if material.d.is_none() {
                    return Ok((public, None));
                }
                let d = decode_exact(&material.d, "d", SIZE)?;
                let secret =
                    SecretKey::from_slice(&d).map_err(|_| data_error("invalid EC private key"))?;
                if secret.public_key() != public {
                    return Err(data_error("JWK members \"x\" and \"y\" do not match \"d\""));
                }
                Ok((public, Some(secret)))
            }

            /// Sign the `hash` digest of `data`, returning `r || s`.
            pub fn sign(secret: &SecretKey, hash: Hash, data: &[u8]) -> Result<Vec<u8>, Error> {
                let signing = SigningKey::from(secret.clone());
                let signature: Signature = signing
                    .sign_prehash(&ecdsa_prehash(hash, data, SIZE))
                    .map_err(|_| operation_error("ECDSA signing failed"))?;
                Ok(signature.to_bytes().to_vec())
            }

            /// Verify an `r || s` signature; a malformed signature is simply invalid.
            pub fn verify(public: &PublicKey, hash: Hash, data: &[u8], signature: &[u8]) -> bool {
                let Ok(signature) = Signature::from_slice(signature) else {
                    return false;
                };
                VerifyingKey::from(public)
                    .verify_prehash(&ecdsa_prehash(hash, data, SIZE), &signature)
                    .is_ok()
            }
        }
    };
}

nist_curve!(nist_p256, p256, 32);
nist_curve!(nist_p384, p384, 48);

/// HMAC of `data` under `key`.
fn hmac_bytes(hash: Hash, key: &[u8], data: &[u8]) -> Vec<u8> {
    fn run<MacAlgorithm: Mac + KeyInit>(key: &[u8], data: &[u8]) -> Vec<u8> {
        let mut mac = <MacAlgorithm as KeyInit>::new_from_slice(key)
            .expect("HMAC accepts keys of any length");
        mac.update(data);
        mac.finalize().into_bytes().to_vec()
    }
    match hash {
        Hash::Sha1 => run::<Hmac<Sha1>>(key, data),
        Hash::Sha256 => run::<Hmac<Sha256>>(key, data),
        Hash::Sha384 => run::<Hmac<Sha384>>(key, data),
        Hash::Sha512 => run::<Hmac<Sha512>>(key, data),
    }
}

/// Check a derivation length in bits and convert it to bytes.
fn derive_length(length_bits: u32) -> Result<usize, Error> {
    if !length_bits.is_multiple_of(8) {
        return Err(operation_error("length must be a multiple of 8"));
    }
    Ok((length_bits / 8) as usize)
}

impl Material {
    /// A secret key holding `bytes`.
    pub fn secret(bytes: Vec<u8>) -> Material {
        Material::Secret(Zeroizing::new(bytes))
    }

    /// A random secret key of `length_bits` bits.
    pub fn generate_secret(length_bits: u32, seed: &[u8]) -> Result<Material, Error> {
        if length_bits == 0 || !length_bits.is_multiple_of(8) {
            return Err(operation_error(
                "key length must be a positive multiple of 8",
            ));
        }
        let mut rng = generator(seed)?;
        let mut bytes = Zeroizing::new(vec![0u8; (length_bits / 8) as usize]);
        rng.fill_bytes(bytes.as_mut_slice());
        Ok(Material::Secret(bytes))
    }

    /// A random private key on `curve`.
    pub fn generate_private(curve: Curve, seed: &[u8]) -> Result<Material, Error> {
        let mut rng = generator(seed)?;
        Ok(match curve {
            Curve::P256 => Material::P256Private(nist_p256::generate(&mut rng)),
            Curve::P384 => Material::P384Private(nist_p384::generate(&mut rng)),
            Curve::Ed25519 => Material::Ed25519Private(ed25519_dalek::SigningKey::from_bytes(
                &random_32(&mut rng),
            )),
            Curve::X25519 => {
                Material::X25519Private(x25519_dalek::StaticSecret::from(*random_32(&mut rng)))
            }
        })
    }

    /// A public key from its raw form.
    pub fn import_public_raw(curve: Curve, bytes: &[u8]) -> Result<Material, Error> {
        match curve {
            Curve::P256 => nist_p256::public_from_sec1(bytes).map(Material::P256Public),
            Curve::P384 => nist_p384::public_from_sec1(bytes).map(Material::P384Public),
            Curve::Ed25519 | Curve::X25519 => {
                let array: [u8; 32] = bytes
                    .try_into()
                    .map_err(|_| data_error("public key must be 32 bytes"))?;
                Ok(match curve {
                    Curve::Ed25519 => Material::Ed25519Public(array),
                    _ => Material::X25519Public(x25519_dalek::PublicKey::from(array)),
                })
            }
        }
    }

    /// A key from JWK members.
    pub fn import_jwk(curve: Option<Curve>, material: &JwkMaterial) -> Result<Material, Error> {
        let Some(curve) = curve else {
            let k = decode(&material.k, "k")?;
            return Ok(Material::Secret(k));
        };
        match curve {
            Curve::P256 => nist_p256::from_jwk(material).map(|(public, private)| match private {
                Some(secret) => Material::P256Private(secret),
                None => Material::P256Public(public),
            }),
            Curve::P384 => nist_p384::from_jwk(material).map(|(public, private)| match private {
                Some(secret) => Material::P384Private(secret),
                None => Material::P384Public(public),
            }),
            Curve::Ed25519 | Curve::X25519 => {
                let x = decode_exact(&material.x, "x", 32)?;
                let mut public = [0u8; 32];
                public.copy_from_slice(&x);
                if material.d.is_none() {
                    return Material::import_public_raw(curve, &public);
                }
                let d = decode_exact(&material.d, "d", 32)?;
                let mut seed = Zeroizing::new([0u8; 32]);
                seed.copy_from_slice(&d);
                let private = match curve {
                    Curve::Ed25519 => {
                        Material::Ed25519Private(ed25519_dalek::SigningKey::from_bytes(&seed))
                    }
                    _ => Material::X25519Private(x25519_dalek::StaticSecret::from(*seed)),
                };
                let derived = private.public_key().and_then(|key| key.export_raw());
                if derived.as_deref() != Some(&public[..]) {
                    return Err(data_error("JWK member \"x\" does not match \"d\""));
                }
                Ok(private)
            }
        }
    }

    pub fn key_type(&self) -> KeyType {
        match self {
            Material::Secret(_) => KeyType::Secret,
            Material::P256Private(_)
            | Material::P384Private(_)
            | Material::Ed25519Private(_)
            | Material::X25519Private(_) => KeyType::Private,
            _ => KeyType::Public,
        }
    }

    pub fn curve(&self) -> Option<Curve> {
        match self {
            Material::Secret(_) => None,
            Material::P256Private(_) | Material::P256Public(_) => Some(Curve::P256),
            Material::P384Private(_) | Material::P384Public(_) => Some(Curve::P384),
            Material::Ed25519Private(_) | Material::Ed25519Public(_) => Some(Curve::Ed25519),
            Material::X25519Private(_) | Material::X25519Public(_) => Some(Curve::X25519),
        }
    }

    pub fn length_bits(&self) -> u32 {
        match self {
            Material::Secret(bytes) => (bytes.len() as u32) * 8,
            _ => 0,
        }
    }

    /// The public key of a private key.
    pub fn public_key(&self) -> Option<Material> {
        Some(match self {
            Material::P256Private(secret) => Material::P256Public(secret.public_key()),
            Material::P384Private(secret) => Material::P384Public(secret.public_key()),
            Material::Ed25519Private(signing) => {
                Material::Ed25519Public(signing.verifying_key().to_bytes())
            }
            Material::X25519Private(secret) => {
                Material::X25519Public(x25519_dalek::PublicKey::from(secret))
            }
            _ => return None,
        })
    }

    /// The raw export of a secret or public key.
    pub fn export_raw(&self) -> Option<Vec<u8>> {
        Some(match self {
            Material::Secret(bytes) => bytes.to_vec(),
            Material::P256Public(public) => nist_p256::uncompressed(public),
            Material::P384Public(public) => nist_p384::uncompressed(public),
            Material::Ed25519Public(bytes) => bytes.to_vec(),
            Material::X25519Public(public) => public.as_bytes().to_vec(),
            _ => return None,
        })
    }

    /// The JWK key-material members.
    pub fn export_jwk(&self) -> JwkMaterial {
        let okp = |x: &[u8], d: Option<&[u8]>| JwkMaterial {
            k: None,
            x: encode(x),
            y: None,
            d: d.and_then(encode),
        };
        match self {
            Material::Secret(bytes) => JwkMaterial {
                k: encode(bytes),
                x: None,
                y: None,
                d: None,
            },
            Material::P256Private(secret) => nist_p256::jwk(&secret.public_key(), Some(secret)),
            Material::P256Public(public) => nist_p256::jwk(public, None),
            Material::P384Private(secret) => nist_p384::jwk(&secret.public_key(), Some(secret)),
            Material::P384Public(public) => nist_p384::jwk(public, None),
            Material::Ed25519Private(signing) => {
                okp(signing.verifying_key().as_bytes(), Some(signing.as_bytes()))
            }
            Material::Ed25519Public(bytes) => okp(bytes, None),
            Material::X25519Private(secret) => okp(
                x25519_dalek::PublicKey::from(secret).as_bytes(),
                Some(secret.as_bytes()),
            ),
            Material::X25519Public(public) => okp(public.as_bytes(), None),
        }
    }

    /// The bytes of a secret key.
    fn secret_bytes(&self) -> Result<&[u8], Error> {
        match self {
            Material::Secret(bytes) => Ok(bytes),
            _ => Err(wrong_key()),
        }
    }

    pub fn hmac(&self, hash: Hash, data: &[u8]) -> Result<Vec<u8>, Error> {
        Ok(hmac_bytes(hash, self.secret_bytes()?, data))
    }

    pub fn hmac_verify(&self, hash: Hash, data: &[u8], signature: &[u8]) -> Result<bool, Error> {
        let expected = hmac_bytes(hash, self.secret_bytes()?, data);
        Ok(expected.len() == signature.len() && bool::from(expected.ct_eq(signature)))
    }

    pub fn hkdf(
        &self,
        hash: Hash,
        salt: &[u8],
        info: &[u8],
        length_bits: u32,
    ) -> Result<Vec<u8>, Error> {
        let ikm = self.secret_bytes()?;
        let mut out = vec![0u8; derive_length(length_bits)?];
        let expanded = match hash {
            Hash::Sha1 => hkdf::Hkdf::<Sha1>::new(Some(salt), ikm).expand(info, &mut out),
            Hash::Sha256 => hkdf::Hkdf::<Sha256>::new(Some(salt), ikm).expand(info, &mut out),
            Hash::Sha384 => hkdf::Hkdf::<Sha384>::new(Some(salt), ikm).expand(info, &mut out),
            Hash::Sha512 => hkdf::Hkdf::<Sha512>::new(Some(salt), ikm).expand(info, &mut out),
        };
        expanded.map_err(|_| operation_error("HKDF output is too long"))?;
        Ok(out)
    }

    pub fn pbkdf2(
        &self,
        hash: Hash,
        salt: &[u8],
        iterations: u32,
        length_bits: u32,
    ) -> Result<Vec<u8>, Error> {
        let password = self.secret_bytes()?;
        if iterations == 0 {
            return Err(operation_error("iterations must not be zero"));
        }
        let mut out = vec![0u8; derive_length(length_bits)?];
        match hash {
            Hash::Sha1 => pbkdf2::pbkdf2_hmac::<Sha1>(password, salt, iterations, &mut out),
            Hash::Sha256 => pbkdf2::pbkdf2_hmac::<Sha256>(password, salt, iterations, &mut out),
            Hash::Sha384 => pbkdf2::pbkdf2_hmac::<Sha384>(password, salt, iterations, &mut out),
            Hash::Sha512 => pbkdf2::pbkdf2_hmac::<Sha512>(password, salt, iterations, &mut out),
        }
        Ok(out)
    }

    pub fn aes_gcm(
        &self,
        encrypt: bool,
        iv: &[u8],
        aad: &[u8],
        tag_length_bits: u32,
        input: &[u8],
    ) -> Result<Vec<u8>, Error> {
        let key = self.secret_bytes()?;
        if !matches!(tag_length_bits, 32 | 64 | 96 | 104 | 112 | 120 | 128) {
            return Err(operation_error("invalid AES-GCM tag length"));
        }
        let tag_len = (tag_length_bits / 8) as usize;
        let result = if encrypt {
            gcm::encrypt(key, iv, aad, tag_len, input)
        } else {
            gcm::decrypt(key, iv, aad, tag_len, input)
        };
        result.map_err(|failure| match failure {
            gcm::GcmError::KeyLength => operation_error("AES key must be 128, 192 or 256 bits"),
            gcm::GcmError::IvLength => operation_error("AES-GCM iv must not be empty"),
            gcm::GcmError::Authentication => operation_error("AES-GCM decryption failed"),
        })
    }

    pub fn ecdsa_sign(&self, hash: Hash, data: &[u8]) -> Result<Vec<u8>, Error> {
        match self {
            Material::P256Private(secret) => nist_p256::sign(secret, hash, data),
            Material::P384Private(secret) => nist_p384::sign(secret, hash, data),
            _ => Err(wrong_key()),
        }
    }

    pub fn ecdsa_verify(&self, hash: Hash, data: &[u8], signature: &[u8]) -> Result<bool, Error> {
        match self {
            Material::P256Public(public) => Ok(nist_p256::verify(public, hash, data, signature)),
            Material::P384Public(public) => Ok(nist_p384::verify(public, hash, data, signature)),
            _ => Err(wrong_key()),
        }
    }

    pub fn ed25519_sign(&self, data: &[u8]) -> Result<Vec<u8>, Error> {
        use ed25519_dalek::Signer;
        match self {
            Material::Ed25519Private(signing) => Ok(signing.sign(data).to_bytes().to_vec()),
            _ => Err(wrong_key()),
        }
    }

    /// Verify with the strict rules the Web Cryptography API requires: small-order public keys and
    /// `R` values are rejected, and the equation is cofactorless.
    pub fn ed25519_verify(&self, data: &[u8], signature: &[u8]) -> Result<bool, Error> {
        let Material::Ed25519Public(public) = self else {
            return Err(wrong_key());
        };
        let Ok(signature) = ed25519_dalek::Signature::from_slice(signature) else {
            return Ok(false);
        };
        let Ok(verifying) = ed25519_dalek::VerifyingKey::from_bytes(public) else {
            return Ok(false);
        };
        Ok(verifying.verify_strict(data, &signature).is_ok())
    }

    pub fn x25519(&self, public: &Material, length_bits: Option<u32>) -> Result<Vec<u8>, Error> {
        let (Material::X25519Private(secret), Material::X25519Public(public)) = (self, public)
        else {
            return Err(wrong_key());
        };
        let shared = secret.diffie_hellman(public);
        if shared.as_bytes().iter().all(|byte| *byte == 0) {
            return Err(operation_error("X25519 shared secret is all zeros"));
        }
        let Some(length_bits) = length_bits else {
            return Ok(shared.as_bytes().to_vec());
        };
        if length_bits > 256 {
            return Err(operation_error("length is longer than the shared secret"));
        }
        let mut out = shared.as_bytes()[..length_bits.div_ceil(8) as usize].to_vec();
        let spare = (8 - length_bits % 8) % 8;
        if let Some(last) = out.last_mut() {
            *last &= 0xffu8 << spare;
        }
        Ok(out)
    }
}
