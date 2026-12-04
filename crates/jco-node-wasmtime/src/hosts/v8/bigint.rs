//! BigInts between the graph's decimal text and V8's sign and little-endian 64-bit digits.
//!
//! Both conversions are quadratic in the number's length, so the length is capped (`max_words`,
//! in 64-bit digits) well below V8's own limit of 2^30 bits: a guest cannot buy seconds of host
//! CPU with one long number.

use super::Failure;

/// A 64-bit digit holds 19 decimal digits, and no more than 20.
const WORD_DIGITS: usize = 19;
const WORD_BASE: u64 = 10_000_000_000_000_000_000;

/// The sign and digits of a decimal BigInt of at most `max_words` digits, zero having none.
pub fn parse(text: &str, max_words: usize) -> Result<(bool, Vec<u64>), Failure> {
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    if digits.is_empty() || !digits.bytes().all(|digit| digit.is_ascii_digit()) {
        return Err(Failure::Graph);
    }
    if digits.len() > max_words.saturating_mul(WORD_DIGITS + 1) {
        return Err(Failure::BigInt);
    }
    let mut words: Vec<u64> = Vec::new();
    for chunk in digits.as_bytes().chunks(WORD_DIGITS) {
        // words = words * 10^len + chunk
        let mut carry = chunk.iter().fold(0u64, |value, digit| value * 10 + u64::from(digit - b'0'));
        let scale = 10u128.pow(chunk.len() as u32);
        for word in &mut words {
            let product = u128::from(*word) * scale + u128::from(carry);
            *word = product as u64;
            carry = (product >> 64) as u64;
        }
        if carry > 0 {
            words.push(carry);
        }
    }
    if words.len() > max_words {
        return Err(Failure::BigInt);
    }
    Ok((negative && !words.is_empty(), words))
}

/// The digits V8 serialized, at most `max_words` of them, from their bytes; a last partial digit
/// is zero-extended.
pub fn words(bytes: &[u8], max_words: usize) -> Result<Vec<u64>, Failure> {
    if bytes.len() > max_words.saturating_mul(8) {
        return Err(Failure::BigInt);
    }
    let mut words: Vec<u64> = bytes
        .chunks(8)
        .map(|chunk| {
            let mut word = [0u8; 8];
            word[..chunk.len()].copy_from_slice(chunk);
            u64::from_le_bytes(word)
        })
        .collect();
    while words.last() == Some(&0) {
        words.pop();
    }
    Ok(words)
}

/// The decimal text of a BigInt with no leading zero digit.
pub fn format(negative: bool, mut words: Vec<u64>) -> String {
    // Peel 19 decimal digits off the low end at a time.
    let mut parts = Vec::new();
    while !words.is_empty() {
        let mut remainder = 0u128;
        for word in words.iter_mut().rev() {
            let value = (remainder << 64) | u128::from(*word);
            *word = (value / u128::from(WORD_BASE)) as u64;
            remainder = value % u128::from(WORD_BASE);
        }
        while words.last() == Some(&0) {
            words.pop();
        }
        parts.push(remainder as u64);
    }
    let mut text = String::from(if negative { "-" } else { "" });
    text.push_str(&parts.pop().unwrap_or(0).to_string());
    for part in parts.iter().rev() {
        text.push_str(&format!("{part:019}"));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The default limit: 2^18 bits, about 79 000 decimal digits.
    const WORDS: usize = 4096;

    fn parse(text: &str) -> Result<(bool, Vec<u64>), Failure> {
        super::parse(text, WORDS)
    }

    fn words(bytes: &[u8]) -> Result<Vec<u64>, Failure> {
        super::words(bytes, WORDS)
    }

    #[test]
    fn round_trips() {
        let long = format!("-1{}", "0123456789".repeat(40));
        for text in ["0", "123", "-18446744073709551616", "340282366920938463463374607431768211455", &long] {
            let (negative, words) = parse(text).unwrap();
            assert_eq!(format(negative, words), text);
        }
        assert_eq!(parse("-0").unwrap(), (false, vec![]));
        assert_eq!(parse("18446744073709551616").unwrap(), (false, vec![0, 1]));
    }

    #[test]
    fn refuses_what_is_not_a_decimal_integer() {
        for text in ["", "-", "+1", "1.5", "0x10", "1n", " 1"] {
            assert_eq!(parse(text), Err(Failure::Graph), "{text:?}");
        }
    }

    #[test]
    fn caps_the_length() {
        // 2^(64 * WORDS) - 1 is the largest BigInt converted; one more digit is too many.
        let largest = format(false, vec![u64::MAX; WORDS]);
        assert_eq!(parse(&largest).unwrap().1, vec![u64::MAX; WORDS]);
        let larger = format(false, [vec![0; WORDS], vec![1]].concat());
        assert_eq!(parse(&larger), Err(Failure::BigInt));
        assert_eq!(parse(&"9".repeat(WORDS * 21)), Err(Failure::BigInt));
        assert_eq!(words(&vec![1; WORDS * 8 + 1]), Err(Failure::BigInt));
        assert_eq!(words(&vec![0xFF; WORDS * 8]).unwrap().len(), WORDS);
    }
}
