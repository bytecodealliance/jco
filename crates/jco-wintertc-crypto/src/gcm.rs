//! AES-GCM with the key, IV and tag lengths chosen at run time, over the `aes-gcm` crate, where they
//! are types.
//!
//! IVs may be 12 bytes (what nearly every protocol uses), 16 or 32. Web Crypto allows any length,
//! but each one supported is compiled separately, and others are rare.

use aes_gcm::aead::array::ArraySize;
use aes_gcm::aead::consts::{U4, U8, U12, U13, U14, U15, U16, U32};
use aes_gcm::aead::{Aead, KeyInit, Nonce, Payload};
use aes_gcm::aes::cipher::{BlockCipherEncrypt, BlockSizeUser};
use aes_gcm::aes::{Aes128, Aes192, Aes256};
use aes_gcm::{AesGcm, TagSize};

/// Why a GCM operation failed.
#[derive(Debug, PartialEq)]
pub enum GcmError {
    /// The key is not 16, 24 or 32 bytes.
    KeyLength,
    /// The IV is empty.
    EmptyIv,
    /// The IV is not 12, 16 or 32 bytes.
    IvLength,
    /// The tag is not 4, 8 or 12 to 16 bytes.
    TagLength,
    /// The ciphertext is shorter than the tag, or the tag does not match.
    Authentication,
}

/// Call `$function::<Aes, IvSize>` with the types for the lengths of `$key` and `$iv`.
macro_rules! with_sizes {
    ($function:ident($key:expr, $iv:expr $(, $argument:expr)*)) => {
        match $key.len() {
            16 => with_sizes!(@iv Aes128, $function($key, $iv $(, $argument)*)),
            24 => with_sizes!(@iv Aes192, $function($key, $iv $(, $argument)*)),
            32 => with_sizes!(@iv Aes256, $function($key, $iv $(, $argument)*)),
            _ => Err(GcmError::KeyLength),
        }
    };
    (@iv $aes:ty, $function:ident($key:expr, $iv:expr $(, $argument:expr)*)) => {
        match $iv.len() {
            0 => Err(GcmError::EmptyIv),
            12 => $function::<$aes, U12>($key, $iv $(, $argument)*),
            16 => $function::<$aes, U16>($key, $iv $(, $argument)*),
            32 => $function::<$aes, U32>($key, $iv $(, $argument)*),
            _ => Err(GcmError::IvLength),
        }
    };
}

/// Encrypt `plaintext`, returning the ciphertext followed by a `tag_len`-byte tag.
pub fn encrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    plaintext: &[u8],
) -> Result<Vec<u8>, GcmError> {
    if !matches!(tag_len, 4 | 8 | 12..=16) {
        return Err(GcmError::TagLength);
    }
    let mut out = with_sizes!(seal(key, iv, aad, plaintext))?;
    // A shorter tag is the start of the full one (SP 800-38D, section 7.1).
    out.truncate(plaintext.len() + tag_len);
    Ok(out)
}

/// Decrypt `ciphertext` (with its `tag_len`-byte tag at the end), checking the tag.
pub fn decrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    ciphertext: &[u8],
) -> Result<Vec<u8>, GcmError> {
    with_sizes!(open(key, iv, aad, tag_len, ciphertext))
}

/// Encrypt with a full 16-byte tag.
fn seal<Aes, IvSize>(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, GcmError>
where
    Aes: BlockSizeUser<BlockSize = U16> + BlockCipherEncrypt + KeyInit,
    IvSize: ArraySize,
{
    let cipher =
        AesGcm::<Aes, IvSize, U16>::new_from_slice(key).map_err(|_| GcmError::KeyLength)?;
    let iv = Nonce::<AesGcm<Aes, IvSize, U16>>::try_from(iv).map_err(|_| GcmError::IvLength)?;
    let payload = Payload {
        msg: plaintext,
        aad,
    };
    cipher
        .encrypt(&iv, payload)
        .map_err(|_| GcmError::Authentication)
}

/// Decrypt with a tag of `tag_len` bytes.
fn open<Aes, IvSize>(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    ciphertext: &[u8],
) -> Result<Vec<u8>, GcmError>
where
    Aes: BlockSizeUser<BlockSize = U16> + BlockCipherEncrypt + KeyInit,
    IvSize: ArraySize,
{
    match tag_len {
        4 => open_tagged::<Aes, IvSize, U4>(key, iv, aad, ciphertext),
        8 => open_tagged::<Aes, IvSize, U8>(key, iv, aad, ciphertext),
        12 => open_tagged::<Aes, IvSize, U12>(key, iv, aad, ciphertext),
        13 => open_tagged::<Aes, IvSize, U13>(key, iv, aad, ciphertext),
        14 => open_tagged::<Aes, IvSize, U14>(key, iv, aad, ciphertext),
        15 => open_tagged::<Aes, IvSize, U15>(key, iv, aad, ciphertext),
        16 => open_tagged::<Aes, IvSize, U16>(key, iv, aad, ciphertext),
        _ => Err(GcmError::TagLength),
    }
}

fn open_tagged<Aes, IvSize, Tag>(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, GcmError>
where
    Aes: BlockSizeUser<BlockSize = U16> + BlockCipherEncrypt + KeyInit,
    IvSize: ArraySize,
    Tag: TagSize,
{
    let cipher =
        AesGcm::<Aes, IvSize, Tag>::new_from_slice(key).map_err(|_| GcmError::KeyLength)?;
    let iv = Nonce::<AesGcm<Aes, IvSize, Tag>>::try_from(iv).map_err(|_| GcmError::IvLength)?;
    let payload = Payload {
        msg: ciphertext,
        aad,
    };
    cipher
        .decrypt(&iv, payload)
        .map_err(|_| GcmError::Authentication)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
            .collect()
    }

    // Test case 4 from the GCM specification (McGrew and Viega), AES-128.
    const KEY: &str = "feffe9928665731c6d6a8f9467308308";
    const PLAINTEXT: &str = "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39";
    const AAD: &str = "feedfacedeadbeeffeedfacedeadbeefabaddad2";

    #[test]
    fn test_case_4_96_bit_iv() {
        let out = encrypt(
            &hex(KEY),
            &hex("cafebabefacedbaddecaf888"),
            &hex(AAD),
            16,
            &hex(PLAINTEXT),
        )
        .ok()
        .unwrap();
        let expected = "42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e0915bc94fbc3221a5db94fae95ae7121a47";
        assert_eq!(out, hex(expected));
        let back = decrypt(
            &hex(KEY),
            &hex("cafebabefacedbaddecaf888"),
            &hex(AAD),
            16,
            &out,
        )
        .ok()
        .unwrap();
        assert_eq!(back, hex(PLAINTEXT));
    }

    #[test]
    fn every_length_round_trips() {
        for key_len in [16, 24, 32] {
            for iv_len in [12, 16, 32] {
                let (key, iv) = (vec![7; key_len], vec![9; iv_len]);
                let full = encrypt(&key, &iv, b"aad", 16, b"plaintext").unwrap();
                for tag_len in [4, 8, 12, 13, 14, 15, 16] {
                    let mut out = encrypt(&key, &iv, b"aad", tag_len, b"plaintext").unwrap();
                    assert_eq!(out, full[..9 + tag_len]);
                    let back = decrypt(&key, &iv, b"aad", tag_len, &out);
                    assert_eq!(back.unwrap(), b"plaintext");
                    *out.last_mut().unwrap() ^= 1;
                    let tampered = decrypt(&key, &iv, b"aad", tag_len, &out);
                    assert_eq!(tampered, Err(GcmError::Authentication));
                }
            }
        }
    }

    #[test]
    fn unsupported_lengths() {
        for (key_len, iv_len, tag_len, error) in [
            (15, 12, 16, GcmError::KeyLength),
            (16, 0, 16, GcmError::EmptyIv),
            (16, 60, 16, GcmError::IvLength),
            (16, 12, 5, GcmError::TagLength),
        ] {
            let (key, iv) = (vec![0; key_len], vec![0; iv_len]);
            assert_eq!(encrypt(&key, &iv, &[], tag_len, &[]).as_ref(), Err(&error));
            assert_eq!(decrypt(&key, &iv, &[], tag_len, &[0; 16]), Err(error));
        }
    }

    #[test]
    fn truncated_tag_and_tamper() {
        let iv = hex("cafebabefacedbaddecaf888");
        let out = encrypt(&hex(KEY), &iv, &hex(AAD), 4, &hex(PLAINTEXT))
            .ok()
            .unwrap();
        assert_eq!(&out[out.len() - 4..], &hex("5bc94fbc")[..]);
        let mut bad = out.clone();
        bad[0] ^= 1;
        assert!(decrypt(&hex(KEY), &iv, &hex(AAD), 4, &bad).is_err());
    }
}
