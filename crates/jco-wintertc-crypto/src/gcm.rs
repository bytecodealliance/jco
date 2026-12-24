//! AES-GCM (NIST SP 800-38D) over the `aes`, `ctr` and `ghash` crates.
//!
//! Web Crypto allows any nonzero IV length and tags of 32 to 128 bits, which the `aes-gcm` crate
//! fixes at compile time. Building GCM from its parts handles every combination with one code path:
//! a tag of `t` bits is the first `t` bits of the full tag (SP 800-38D, section 7.1), so decryption
//! recomputes the full tag and compares the prefix in constant time.

use aes::cipher::{
    Block, BlockCipherEncrypt, BlockSizeUser, InnerIvInit, KeyInit, StreamCipher, consts::U16,
};
use aes::{Aes128, Aes192, Aes256};
use ghash::GHash;
use ghash::universal_hash::UniversalHash;
use subtle::ConstantTimeEq;

/// Why a GCM operation failed.
pub enum GcmError {
    /// The key is not 16, 24 or 32 bytes.
    KeyLength,
    /// The IV is empty.
    IvLength,
    /// The ciphertext is shorter than the tag, or the tag does not match.
    Authentication,
}

/// Encrypt `plaintext`, returning the ciphertext followed by a `tag_len`-byte tag.
pub fn encrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    plaintext: &[u8],
) -> Result<Vec<u8>, GcmError> {
    match key.len() {
        16 => seal::<Aes128>(key, iv, aad, tag_len, plaintext),
        24 => seal::<Aes192>(key, iv, aad, tag_len, plaintext),
        32 => seal::<Aes256>(key, iv, aad, tag_len, plaintext),
        _ => Err(GcmError::KeyLength),
    }
}

/// Decrypt `ciphertext` (with its `tag_len`-byte tag at the end), checking the tag.
pub fn decrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    ciphertext: &[u8],
) -> Result<Vec<u8>, GcmError> {
    match key.len() {
        16 => open::<Aes128>(key, iv, aad, tag_len, ciphertext),
        24 => open::<Aes192>(key, iv, aad, tag_len, ciphertext),
        32 => open::<Aes256>(key, iv, aad, tag_len, ciphertext),
        _ => Err(GcmError::KeyLength),
    }
}

/// The block cipher, hash subkey and pre-counter block (`J0`) for one message.
struct Setup<Cipher: BlockSizeUser> {
    cipher: Cipher,
    hash_key: Block<Cipher>,
    j0: Block<Cipher>,
}

/// Derive the hash subkey `H = E(K, 0)` and `J0` from the key and IV.
fn setup<Cipher>(key: &[u8], iv: &[u8]) -> Result<Setup<Cipher>, GcmError>
where
    Cipher: BlockCipherEncrypt + BlockSizeUser<BlockSize = U16> + KeyInit,
{
    if iv.is_empty() {
        return Err(GcmError::IvLength);
    }
    let cipher = Cipher::new_from_slice(key).map_err(|_| GcmError::KeyLength)?;
    let mut hash_key = Block::<Cipher>::default();
    cipher.encrypt_block(&mut hash_key);

    // A 96-bit IV is used directly with a counter of 1; any other length is hashed together with
    // its bit length.
    let mut j0 = Block::<Cipher>::default();
    if iv.len() == 12 {
        j0[..12].copy_from_slice(iv);
        j0[15] = 1;
    } else {
        let mut ghash = GHash::new(&hash_key);
        ghash.update_padded(iv);
        let mut lengths = ghash::Block::default();
        lengths[8..].copy_from_slice(&((iv.len() as u64) * 8).to_be_bytes());
        ghash.update(&[lengths]);
        j0.copy_from_slice(&ghash.finalize());
    }
    Ok(Setup {
        cipher,
        hash_key,
        j0,
    })
}

/// Apply the keystream starting at `inc32(J0)` to `data` in place.
fn keystream<Cipher>(setup: &Setup<Cipher>, data: &mut [u8])
where
    Cipher: BlockCipherEncrypt + BlockSizeUser<BlockSize = U16> + KeyInit + Clone,
{
    let mut counter = setup.j0;
    let low =
        u32::from_be_bytes([counter[12], counter[13], counter[14], counter[15]]).wrapping_add(1);
    counter[12..].copy_from_slice(&low.to_be_bytes());
    let core = ctr::CtrCore::<Cipher, ctr::flavors::Ctr32BE>::inner_iv_init(
        setup.cipher.clone(),
        &counter,
    );
    let mut ctr = ctr::Ctr32BE::<Cipher>::from_core(core);
    ctr.apply_keystream(data);
}

/// The full 16-byte tag over `aad` and `ciphertext`.
fn full_tag<Cipher>(setup: &Setup<Cipher>, aad: &[u8], ciphertext: &[u8]) -> [u8; 16]
where
    Cipher: BlockCipherEncrypt + BlockSizeUser<BlockSize = U16> + KeyInit,
{
    let mut ghash = GHash::new(&setup.hash_key);
    ghash.update_padded(aad);
    ghash.update_padded(ciphertext);
    let mut lengths = ghash::Block::default();
    lengths[..8].copy_from_slice(&((aad.len() as u64) * 8).to_be_bytes());
    lengths[8..].copy_from_slice(&((ciphertext.len() as u64) * 8).to_be_bytes());
    ghash.update(&[lengths]);
    let hash = ghash.finalize();

    let mut mask = setup.j0;
    setup.cipher.encrypt_block(&mut mask);
    let mut tag = [0u8; 16];
    for (index, byte) in tag.iter_mut().enumerate() {
        *byte = hash[index] ^ mask[index];
    }
    tag
}

fn seal<Cipher>(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    plaintext: &[u8],
) -> Result<Vec<u8>, GcmError>
where
    Cipher: BlockCipherEncrypt + BlockSizeUser<BlockSize = U16> + KeyInit + Clone,
{
    let setup = setup::<Cipher>(key, iv)?;
    let mut out = plaintext.to_vec();
    keystream(&setup, &mut out);
    let tag = full_tag(&setup, aad, &out);
    out.extend_from_slice(&tag[..tag_len]);
    Ok(out)
}

fn open<Cipher>(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    tag_len: usize,
    input: &[u8],
) -> Result<Vec<u8>, GcmError>
where
    Cipher: BlockCipherEncrypt + BlockSizeUser<BlockSize = U16> + KeyInit + Clone,
{
    let setup = setup::<Cipher>(key, iv)?;
    if input.len() < tag_len {
        return Err(GcmError::Authentication);
    }
    let (ciphertext, tag) = input.split_at(input.len() - tag_len);
    let expected = full_tag(&setup, aad, ciphertext);
    if !bool::from(expected[..tag_len].ct_eq(tag)) {
        return Err(GcmError::Authentication);
    }
    let mut out = ciphertext.to_vec();
    keystream(&setup, &mut out);
    Ok(out)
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

    // Test cases 4 and 6 from the GCM specification (McGrew and Viega), AES-128.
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
    fn test_case_6_long_iv() {
        let iv = "9313225df88406e555909c5aff5269aa6a7a9538534f7da1e4c303d2a318a728c3c0c95156809539fcf0e2429a6b525416aedbf5a0de6a57a637b39b";
        let out = encrypt(&hex(KEY), &hex(iv), &hex(AAD), 16, &hex(PLAINTEXT))
            .ok()
            .unwrap();
        let expected = "8ce24998625615b603a033aca13fb894be9112a5c3a211a8ba262a3cca7e2ca701e4a9a4fba43c90ccdcb281d48c7c6fd62875d2aca417034c34aee5619cc5aefffe0bfa462af43c1699d050";
        assert_eq!(out, hex(expected));
        let back = decrypt(&hex(KEY), &hex(iv), &hex(AAD), 16, &out)
            .ok()
            .unwrap();
        assert_eq!(back, hex(PLAINTEXT));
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
