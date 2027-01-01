//! Certificates as Node's `getPeerCertificate()` describes them, and `tls.checkServerIdentity`.

use std::net::IpAddr;

use rustls::pki_types::CertificateDer;
use sha1::Digest as _;
use x509_parser::{
    asn1_rs::Tag,
    certificate::X509Certificate,
    extensions::GeneralName,
    objects::{oid_registry, oid2sn},
    prelude::FromDer,
    x509::{AttributeTypeAndValue, X509Name},
};

use super::wire::{Value, error_with};

fn fingerprint(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02X}")).collect::<Vec<_>>().join(":")
}

/// An attribute's text, whichever of ASN.1's string types holds it.
fn text(attribute: &AttributeTypeAndValue<'_>) -> Option<String> {
    if let Ok(text) = attribute.as_str() {
        return Some(text.to_owned());
    }
    let value = attribute.attr_value();
    let units = |width: usize| value.data.chunks_exact(width);
    match value.tag() {
        // Latin-1 in practice, as OpenSSL reads it.
        Tag::T61String => Some(value.data.iter().map(|byte| char::from(*byte)).collect()),
        Tag::BmpString => {
            let units: Vec<u16> = units(2).map(|unit| u16::from_be_bytes([unit[0], unit[1]])).collect();
            String::from_utf16(&units).ok()
        }
        Tag::UniversalString => {
            units(4).map(|unit| char::from_u32(u32::from_be_bytes([unit[0], unit[1], unit[2], unit[3]]))).collect()
        }
        _ => None,
    }
}

/// A distinguished name as Node's object of short names (`{ CN: "localhost", O: "…" }`), an
/// attribute given more than once becoming an array of its values.
fn name(name: &X509Name<'_>) -> Value {
    let mut entries: Vec<(String, Value)> = Vec::new();
    for attribute in name.iter_attributes() {
        let Ok(key) = oid2sn(attribute.attr_type(), oid_registry()) else { continue };
        let Some(value) = text(attribute).map(Value::Text) else { continue };
        match entries.iter_mut().find(|(known, _)| known == key) {
            Some((_, Value::Array(values))) => values.push(value),
            Some((_, first)) => *first = Value::Array(vec![first.clone(), value]),
            None => entries.push((key.to_owned(), value)),
        }
    }
    Value::Object(entries)
}

/// OpenSSL's `ASN1_TIME_print`: `Nov 18 00:00:00 2026 GMT`.
fn time(time: x509_parser::time::ASN1Time) -> String {
    let time = time.to_datetime();
    let month = time.month().to_string();
    format!(
        "{} {:>2} {:02}:{:02}:{:02} {} GMT",
        &month[..3],
        time.day(),
        time.hour(),
        time.minute(),
        time.second(),
        time.year()
    )
}

/// The address in a subject alternative name.
fn address(bytes: &[u8]) -> Option<IpAddr> {
    match bytes.len() {
        4 => Some(IpAddr::from(<[u8; 4]>::try_from(bytes).ok()?)),
        16 => Some(IpAddr::from(<[u8; 16]>::try_from(bytes).ok()?)),
        _ => None,
    }
}

/// OpenSSL's rendering of an IP address in a subject alternative name.
fn ip(address: IpAddr) -> String {
    match address {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => v6.segments().iter().map(|group| format!("{group:X}")).collect::<Vec<_>>().join(":"),
    }
}

/// One name of `subjectaltname`, as Node writes it since CVE-2021-44532: as it stands when it
/// cannot be mistaken for anything else, else as a JSON string. A name holding `, DNS:` would
/// otherwise read as a second entry to whoever splits the list, `checkServerIdentity` included.
fn alt_name(kind: &str, name: &str) -> String {
    let safe = name.chars().all(|char| matches!(char, ' '..='~') && !matches!(char, '"' | '\\' | ',' | '\''));
    if safe {
        return format!("{kind}:{name}");
    }
    let mut quoted = format!("{kind}:\"");
    for char in name.chars() {
        match char {
            '"' | '\\' => quoted.extend(['\\', char]),
            ' '..='~' if char != ',' => quoted.push(char),
            other => {
                let mut units = [0u16; 2];
                quoted.extend(other.encode_utf16(&mut units).iter().map(|unit| format!("\\u{unit:04x}")));
            }
        }
    }
    quoted.push('"');
    quoted
}

/// `subjectaltname`: the names Node lists, in the certificate's order.
fn subject_alt_names(names: &[GeneralName<'_>]) -> String {
    let rendered = names.iter().filter_map(|general| match general {
        GeneralName::DNSName(dns) => Some(alt_name("DNS", dns)),
        GeneralName::IPAddress(bytes) => address(bytes).map(|address| format!("IP Address:{}", ip(address))),
        GeneralName::RFC822Name(email) => Some(alt_name("email", email)),
        GeneralName::URI(uri) => Some(alt_name("URI", uri)),
        _ => None,
    });
    rendered.collect::<Vec<_>>().join(", ")
}

struct Parsed {
    entries: Vec<(String, Value)>,
    self_issued: bool,
}

fn parse(der: &[u8]) -> Option<Parsed> {
    let (_, certificate) = X509Certificate::from_der(der).ok()?;
    let mut entries =
        vec![("subject".to_owned(), name(certificate.subject())), ("issuer".to_owned(), name(certificate.issuer()))];
    if let Ok(Some(names)) = certificate.subject_alternative_name() {
        entries.push(("subjectaltname".to_owned(), Value::Text(subject_alt_names(&names.value.general_names))));
    }
    let serial = certificate.tbs_certificate.raw_serial();
    let serial = serial.iter().skip_while(|byte| **byte == 0).map(|byte| format!("{byte:02X}")).collect::<String>();
    entries.extend([
        ("ca".to_owned(), Value::Bool(certificate.is_ca())),
        ("pubkey".to_owned(), Value::Bytes(certificate.public_key().raw.to_vec())),
        ("valid_from".to_owned(), Value::Text(time(certificate.validity().not_before))),
        ("valid_to".to_owned(), Value::Text(time(certificate.validity().not_after))),
        ("serialNumber".to_owned(), Value::Text(if serial.is_empty() { "00".into() } else { serial })),
        ("fingerprint".to_owned(), Value::Text(fingerprint(&sha1::Sha1::digest(der)))),
        ("fingerprint256".to_owned(), Value::Text(fingerprint(&sha2::Sha256::digest(der)))),
        ("fingerprint512".to_owned(), Value::Text(fingerprint(&sha2::Sha512::digest(der)))),
        ("raw".to_owned(), Value::Bytes(der.to_vec())),
    ]);
    Some(Parsed { entries, self_issued: certificate.subject().as_raw() == certificate.issuer().as_raw() })
}

/// The first certificate of `chain` as `getPeerCertificate(detailed)` returns it: `{}` with no
/// certificate; with `detailed`, each certificate's `issuerCertificate` is the next one in the
/// chain, and a self-signed certificate's is itself.
pub(crate) fn describe(chain: &[CertificateDer<'_>], detailed: bool) -> Value {
    fn build(chain: &[CertificateDer<'_>], detailed: bool) -> Value {
        let Some(parsed) = chain.first().and_then(|der| parse(der)) else { return Value::Object(Vec::new()) };
        let mut entries = parsed.entries;
        if detailed {
            if parsed.self_issued {
                entries.push(("issuerCertificate".to_owned(), Value::Parent));
            } else if chain.len() > 1 {
                entries.push(("issuerCertificate".to_owned(), build(&chain[1..], detailed)));
            }
        }
        Value::Object(entries)
    }
    build(chain, detailed)
}

/// Node's match of a host's labels against one name of a certificate: compared without regard to
/// case; a single `*` allowed within the first of at least three labels, and
/// never in a punycode label.
fn name_matches(host: &[&str], pattern: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let pattern = pattern.strip_suffix('.').unwrap_or(&pattern);
    let parts: Vec<&str> = pattern.split('.').collect();
    // Names with blanks, control characters or anything outside ASCII never match.
    let bad = |part: &&str| part.is_empty() || !part.chars().all(|char| matches!(char, '!'..='\x7f'));
    if parts.len() != host.len() || parts.iter().any(bad) || parts[1..] != host[1..] {
        return false;
    }
    let (first, label) = (parts[0], host[0]);
    match first.split_once('*') {
        Some((prefix, suffix)) if !first.contains("xn--") => {
            !suffix.contains('*')
                && parts.len() > 2
                && label.len() >= prefix.len() + suffix.len()
                && label.starts_with(prefix)
                && label.ends_with(suffix)
        }
        _ => first == label,
    }
}

/// The names of a certificate that `checkServerIdentity` matches a host against.
#[derive(Debug, Default, PartialEq)]
struct AltNames {
    dns: Vec<String>,
    ips: Vec<IpAddr>,
}

impl AltNames {
    /// The names in a certificate itself.
    fn of(der: &[u8]) -> Option<Self> {
        let (_, certificate) = X509Certificate::from_der(der).ok()?;
        let mut names = Self::default();
        let Ok(Some(extension)) = certificate.subject_alternative_name() else { return Some(names) };
        for general in &extension.value.general_names {
            match general {
                GeneralName::DNSName(dns) => names.dns.push((*dns).to_owned()),
                GeneralName::IPAddress(bytes) => names.ips.extend(address(bytes)),
                _ => {}
            }
        }
        Some(names)
    }

    /// The names in a `subjectaltname` string, split as Node splits it: at the commas outside
    /// its JSON strings. `None` for a string that cannot be split.
    fn parse(altnames: &str) -> Option<Self> {
        let mut names = Self::default();
        let mut keep = |entry: &str| {
            if let Some(dns) = entry.strip_prefix("DNS:") {
                names.dns.push(dns.to_owned());
            } else if let Some(address) = entry.strip_prefix("IP Address:").and_then(|ip| ip.parse().ok()) {
                names.ips.push(address);
            }
        };
        let (mut entry, mut rest) = (String::new(), altnames);
        while !rest.is_empty() {
            let (separator, quote) = (rest.find(','), rest.find('"'));
            match (separator, quote) {
                (separator, Some(quote)) if separator.is_none_or(|separator| quote < separator) => {
                    entry.push_str(&rest[..quote]);
                    let mut strings = serde_json::Deserializer::from_str(&rest[quote..]).into_iter::<String>();
                    entry.push_str(&strings.next()?.ok()?);
                    rest = &rest[quote + strings.byte_offset()..];
                }
                (Some(separator), _) => {
                    entry.push_str(&rest[..separator]);
                    keep(&std::mem::take(&mut entry));
                    rest = rest.get(separator + 2..).unwrap_or_default();
                }
                (None, _) => {
                    entry.push_str(rest);
                    rest = "";
                }
            }
        }
        keep(&entry);
        Some(names)
    }
}

/// `tls.checkServerIdentity(hostname, cert)`: `undefined` if `cert` (as `describe` returns it)
/// names `hostname`, else Node's `ERR_TLS_CERT_ALTNAME_INVALID` error.
///
/// The names come from the certificate itself (`raw`) when the guest passes it, and only
/// otherwise from the `subjectaltname` string, so what a certificate's names contain cannot add
/// to them.
pub(crate) fn check_identity(hostname: &str, certificate: &Value) -> Value {
    // The certificate's names.
    let altnames = certificate.get("subjectaltname").and_then(Value::text).unwrap_or("");
    let names = match certificate.get("raw") {
        Some(Value::Bytes(raw)) => AltNames::of(raw),
        _ => None,
    };
    let Some(names) = names.or_else(|| AltNames::parse(altnames)) else {
        let mut invalid =
            error_with(Some("ERR_TLS_CERT_ALTNAME_FORMAT"), "Invalid subject alternative name string", []);
        if let Value::Error(name, _) = &mut invalid {
            *name = "SyntaxError".into();
        }
        return invalid;
    };

    // The host against them: an address against the addresses, a name against the DNS names, or
    // against the common name when there are none.
    let hostname = hostname.strip_suffix('.').unwrap_or(hostname);
    let reason = if let Ok(address) = hostname.parse::<IpAddr>() {
        let listed: Vec<String> = names.ips.iter().map(IpAddr::to_string).collect();
        (!names.ips.contains(&address))
            .then(|| format!("IP: {hostname} is not in the cert's list: {}", listed.join(", ")))
    } else {
        let host = hostname.to_ascii_lowercase();
        let labels: Vec<&str> = host.split('.').collect();
        let common: Vec<&str> = match certificate.get("subject").and_then(|subject| subject.get("CN")) {
            Some(Value::Text(common)) => vec![common],
            Some(Value::Array(several)) => several.iter().filter_map(Value::text).collect(),
            _ => Vec::new(),
        };
        if !names.dns.is_empty() {
            (!names.dns.iter().any(|pattern| name_matches(&labels, pattern)))
                .then(|| format!("Host: {hostname}. is not in the cert's altnames: {altnames}"))
        } else if !common.is_empty() {
            (!common.iter().any(|pattern| name_matches(&labels, pattern)))
                .then(|| format!("Host: {hostname}. is not cert's CN: {}", common.join(",")))
        } else {
            Some("Cert does not contain a DNS name".to_owned())
        }
    };
    match reason {
        None => Value::Undefined,
        Some(reason) => error_with(
            Some("ERR_TLS_CERT_ALTNAME_INVALID"),
            format!("Hostname/IP does not match certificate's altnames: {reason}"),
            [("reason", reason.into()), ("host", hostname.into())],
        ),
    }
}

/// `certificate` as one PEM block, as `tls.rootCertificates` lists them.
pub(crate) fn pem(der: &[u8]) -> String {
    use base64::Engine as _;
    let body = base64::engine::general_purpose::STANDARD.encode(der);
    let lines: Vec<&str> =
        body.as_bytes().chunks(64).map(|line| std::str::from_utf8(line).unwrap_or_default()).collect();
    format!("-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----", lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use rcgen::SanType;

    use super::*;
    use crate::hosts::{
        tls::wire::object,
        tls_config::testing::{named, self_signed},
    };

    fn certificate(altnames: &str) -> Value {
        object([("subjectaltname", altnames.into())])
    }

    fn accepts(hostname: &str, certificate: &Value) -> bool {
        check_identity(hostname, certificate) == Value::Undefined
    }

    #[test]
    fn identity_follows_nodes_rules() {
        assert!(accepts("localhost", &certificate("DNS:localhost")));
        assert!(accepts("LocalHost.", &certificate("DNS:localhost")));
        assert!(accepts("127.0.0.1", &certificate("DNS:localhost, IP Address:127.0.0.1")));
        assert!(accepts("::1", &certificate("IP Address:0:0:0:0:0:0:0:1")));
        assert!(!accepts("127.0.0.2", &certificate("DNS:127.0.0.2, IP Address:127.0.0.1")));
        let mismatch = check_identity("wrong.example", &certificate("DNS:localhost"));
        assert_eq!(mismatch.get("code"), Some(&Value::Text("ERR_TLS_CERT_ALTNAME_INVALID".into())));
        assert_eq!(
            mismatch.get("message").and_then(Value::text),
            Some(
                "Hostname/IP does not match certificate's altnames: Host: wrong.example. is not in the cert's altnames: DNS:localhost"
            )
        );

        // The common name counts only for a certificate without DNS names; it may be several.
        let common = |names: Value, altnames: &str| {
            object([("subject", object([("CN", names)])), ("subjectaltname", altnames.into())])
        };
        assert!(accepts("a.example", &common("a.example".into(), "")));
        assert!(accepts("b.example", &common(Value::Array(vec!["a.example".into(), "b.example".into()]), "")));
        assert!(!accepts("a.example", &common("a.example".into(), "DNS:other.example")));
        assert!(!accepts("a.example", &certificate("")));
    }

    #[test]
    fn wildcards_follow_nodes_rules() {
        let matches = |host: &str, pattern: &str| accepts(host, &certificate(&format!("DNS:{pattern}")));
        assert!(matches("a.example.com", "*.example.com"));
        assert!(matches("A.Example.com", "*.EXAMPLE.com"));
        assert!(matches("abc.example.com", "a*c.example.com"));
        assert!(matches("ac.example.com", "a*c.example.com"));
        // One label, the first, of at least three, and one wildcard.
        assert!(!matches("a.b.example.com", "*.example.com"));
        assert!(!matches("example.com", "*.example.com"));
        assert!(!matches("example.com", "*.com"));
        assert!(!matches("a.example.com", "a.*.com"));
        assert!(!matches("abc.example.com", "*b*.example.com"));
        assert!(!matches("a.example.com", "ab*.example.com"));
        // Never within a punycode label, which matches only as it stands.
        assert!(!matches("xn--abc.example.com", "xn--*.example.com"));
        assert!(!matches("axn--b.example.com", "*xn--b.example.com"));
        assert!(matches("xn--abc.example.com", "xn--abc.example.com"));
        // Names with blanks or empty labels match nothing.
        assert!(!matches("a.example.com", "* .example.com"));
        assert!(!matches("a..com", "a..com"));
    }

    #[test]
    fn a_certificates_name_cannot_add_names_to_it() {
        // The SANs of CVE-2021-44532: read unquoted, each holds a DNS name of its own.
        let mut params = named("victim.example");
        params.subject_alt_names.extend([
            SanType::URI("http://x/, DNS:bank.example".try_into().unwrap()),
            SanType::Rfc822Name("who@x, DNS:bank.example".try_into().unwrap()),
        ]);
        let described = describe(&[self_signed(params).der], false);
        let altnames = described.get("subjectaltname").and_then(Value::text).unwrap();
        let quoted = r#"DNS:victim.example, URI:"http://x/^2c DNS:bank.example", email:"who@x^2c DNS:bank.example""#;
        assert_eq!(altnames, quoted.replace('^', "\\u00"));

        // From the certificate itself, and from the string alone, as a guest may pass either.
        for certificate in [described.clone(), certificate(altnames)] {
            assert!(accepts("victim.example", &certificate));
            assert!(!accepts("bank.example", &certificate));
        }
        let names = AltNames::parse(altnames).unwrap();
        assert_eq!(names.dns, ["victim.example"]);

        // A string that does not split is no certificate's.
        let invalid = check_identity("bank.example", &certificate(r#"URI:"http://x/, DNS:bank.example"#));
        assert_eq!(invalid.get("code"), Some(&Value::Text("ERR_TLS_CERT_ALTNAME_FORMAT".into())));
    }

    #[test]
    fn names_read_as_openssl_writes_them() {
        assert_eq!(alt_name("DNS", "a.example"), "DNS:a.example");
        assert_eq!(alt_name("DNS", "a\"b\\c'd"), r#"DNS:"a\"b\\c'd""#);
        assert_eq!(alt_name("URI", "http://\u{e9}/\n"), r#"URI:"http://^e9/^0a""#.replace('^', "\\u00"));
        assert_eq!(ip("::1".parse().unwrap()), "0:0:0:0:0:0:0:1");
        assert_eq!(ip("2001:db8::ff".parse().unwrap()), "2001:DB8:0:0:0:0:0:FF");
    }
}
