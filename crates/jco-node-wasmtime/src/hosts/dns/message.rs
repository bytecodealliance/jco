//! DNS messages (RFC 1035): the question a query asks and the answers a response carries.
//!
//! Everything read here was written by whoever answered, so the parser trusts none of it: every
//! read is bounds-checked, a name is at most [`MAX_NAME`] bytes however it is compressed, and a
//! compression pointer may only point backwards, which is what makes a pointer loop impossible.
//! A response is only parsed at all once [`Question::answered_by`] has matched it to the query.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
};

use crate::bindings::jco::node::dns::{CaaRecord, MxRecord, NaptrRecord, SoaRecord, SrvRecord, TlsaRecord};

pub(super) const A: u16 = 1;
pub(super) const NS: u16 = 2;
pub(super) const CNAME: u16 = 5;
pub(super) const SOA: u16 = 6;
pub(super) const PTR: u16 = 12;
pub(super) const MX: u16 = 15;
pub(super) const TXT: u16 = 16;
pub(super) const AAAA: u16 = 28;
pub(super) const SRV: u16 = 33;
pub(super) const NAPTR: u16 = 35;
const OPT: u16 = 41;
pub(super) const TLSA: u16 = 52;
pub(super) const ANY: u16 = 255;
pub(super) const CAA: u16 = 257;

/// The class every query here asks in: the Internet.
const IN: u16 = 1;

/// The longest label and the longest whole name, as they are encoded (RFC 1035 section 2.3.4).
const MAX_LABEL: usize = 63;
const MAX_NAME: usize = 255;

/// The fixed part every message starts with.
const HEADER: usize = 12;

/// The largest UDP response a query offers to take (EDNS), which avoids fragmentation.
pub(super) const UDP_PAYLOAD: u16 = 1232;

/// A name that cannot be asked about: an empty or over-long label, or too long in all. c-ares
/// calls it `EBADNAME`.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct BadName;

/// What one query asks, encoded once; each attempt sends it under an identifier of its own.
pub(super) struct Question {
    /// The question section: the encoded name, the type and the class.
    section: Vec<u8>,
}

impl Question {
    pub(super) fn new(name: &str, kind: u16) -> Result<Self, BadName> {
        let mut section = Vec::with_capacity(name.len() + 6);
        // A single trailing dot only says the name is complete; the root itself has no labels.
        let name = name.strip_suffix('.').unwrap_or(name);
        if !name.is_empty() {
            for label in name.split('.') {
                // Dropping or shortening a label would ask about a different name.
                if label.is_empty() || label.len() > MAX_LABEL {
                    return Err(BadName);
                }
                section.push(label.len() as u8);
                section.extend_from_slice(label.as_bytes());
            }
        }
        section.push(0);
        if section.len() > MAX_NAME {
            return Err(BadName);
        }
        section.extend_from_slice(&kind.to_be_bytes());
        section.extend_from_slice(&IN.to_be_bytes());
        Ok(Self { section })
    }

    /// The query to send under `id`.
    pub(super) fn packet(&self, id: u16) -> Vec<u8> {
        let mut packet = Vec::with_capacity(HEADER + self.section.len() + 11);
        packet.extend_from_slice(&id.to_be_bytes());
        // Recursion desired; one question, and one additional record for EDNS.
        packet.extend_from_slice(&[0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 1]);
        packet.extend_from_slice(&self.section);
        // OPT: root name, the UDP payload accepted, no extended flags, no options.
        packet.push(0);
        packet.extend_from_slice(&OPT.to_be_bytes());
        packet.extend_from_slice(&UDP_PAYLOAD.to_be_bytes());
        packet.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        packet
    }

    /// Whether `response` is a reply to this question sent under `id`: a response to a standard
    /// query, with the identifier and exactly the question echoed back. The identifier alone is
    /// sixteen bits anyone can guess; the echoed question is what ties an answer to what was
    /// asked.
    pub(super) fn answered_by(&self, id: u16, response: &[u8]) -> bool {
        let Some(header) = response.get(..HEADER) else { return false };
        let is_response = header[2] & 0x80 != 0;
        let opcode = header[2] & 0x78;
        if header[..2] != id.to_be_bytes() || !is_response || opcode != 0 || header[4..6] != [0, 1] {
            return false;
        }
        // The first name in a message has nothing before it to point back to, so an honest
        // echo is byte for byte the question sent, give or take the case of its letters.
        let Some(echoed) = response.get(HEADER..HEADER + self.section.len()) else { return false };
        let (name, kind) = self.section.split_at(self.section.len() - 4);
        let (echoed_name, echoed_kind) = echoed.split_at(name.len());
        echoed_name.eq_ignore_ascii_case(name) && echoed_kind == kind
    }
}

#[derive(Debug)]
pub(super) struct Record {
    pub kind: u16,
    pub ttl: u32,
    pub data: Data,
}

#[derive(Debug)]
pub(super) enum Data {
    Address(IpAddr),
    Name(String),
    Mx(MxRecord),
    Txt(Vec<String>),
    Soa(SoaRecord),
    Srv(SrvRecord),
    Naptr(NaptrRecord),
    Caa(CaaRecord),
    Tlsa(TlsaRecord),
    Other,
}

#[derive(Debug)]
pub(super) struct Message {
    pub truncated: bool,
    pub rcode: u8,
    pub answers: Vec<Record>,
}

fn bad() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "malformed DNS response")
}

struct Cursor<'a> {
    message: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    fn bytes(&mut self, length: usize) -> io::Result<&'a [u8]> {
        let end = self.at.checked_add(length).filter(|end| *end <= self.message.len()).ok_or_else(bad)?;
        let bytes = &self.message[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    fn u8(&mut self) -> io::Result<u8> {
        Ok(self.bytes(1)?[0])
    }

    fn u16(&mut self) -> io::Result<u16> {
        let bytes = self.bytes(2)?;
        Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
    }

    fn u32(&mut self) -> io::Result<u32> {
        let bytes = self.bytes(4)?;
        Ok(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    /// A possibly compressed name, without its trailing dot, as c-ares returns names.
    fn name(&mut self) -> io::Result<String> {
        let mut name = String::new();
        let mut at = self.at;
        // Where reading continues: after the name, or after its first pointer.
        let mut resume = None;
        // A pointer must land before the stretch being read, so each one moves strictly
        // backwards and the loop ends; the length limit bounds what the labels add up to.
        let mut stretch = at;
        let mut encoded = 1;
        loop {
            let length = *self.message.get(at).ok_or_else(bad)?;
            match length & 0xC0 {
                0xC0 => {
                    let low = *self.message.get(at + 1).ok_or_else(bad)?;
                    let target = (usize::from(length & 0x3F) << 8) | usize::from(low);
                    if target >= stretch {
                        return Err(bad());
                    }
                    resume.get_or_insert(at + 2);
                    (at, stretch) = (target, target);
                }
                0 if length == 0 => {
                    self.at = resume.unwrap_or(at + 1);
                    return Ok(name);
                }
                0 => {
                    let label = self.message.get(at + 1..at + 1 + usize::from(length)).ok_or_else(bad)?;
                    encoded += label.len() + 1;
                    if encoded > MAX_NAME {
                        return Err(bad());
                    }
                    if !name.is_empty() {
                        name.push('.');
                    }
                    push_label(&mut name, label);
                    at += label.len() + 1;
                }
                // The two label types RFC 1035 reserves.
                _ => return Err(bad()),
            }
        }
    }

    fn character_string(&mut self) -> io::Result<String> {
        let length = usize::from(self.u8()?);
        Ok(String::from_utf8_lossy(self.bytes(length)?).into_owned())
    }
}

/// Append a label as c-ares presents one: a dot or backslash inside it escaped, so it cannot
/// pass for a label separator, and a byte that does not print as `\DDD`.
fn push_label(name: &mut String, label: &[u8]) {
    for &byte in label {
        match byte {
            b'.' | b'\\' => name.extend(['\\', char::from(byte)]),
            0x20..=0x7E => name.push(char::from(byte)),
            _ => name.push_str(&format!("\\{byte:03}")),
        }
    }
}

/// The data of one record of `kind`, which is the `length` bytes at the cursor.
fn parse_data(cursor: &mut Cursor<'_>, kind: u16, length: usize) -> io::Result<Data> {
    let end = cursor.at + length;
    let data = match kind {
        A if length == 4 => {
            let bytes: [u8; 4] = cursor.bytes(4)?.try_into().map_err(|_| bad())?;
            Data::Address(IpAddr::V4(Ipv4Addr::from(bytes)))
        }
        AAAA if length == 16 => {
            let bytes: [u8; 16] = cursor.bytes(16)?.try_into().map_err(|_| bad())?;
            Data::Address(IpAddr::V6(Ipv6Addr::from(bytes)))
        }
        NS | CNAME | PTR => Data::Name(cursor.name()?),
        MX => Data::Mx(MxRecord { priority: u32::from(cursor.u16()?), exchange: cursor.name()? }),
        TXT => {
            let mut strings = Vec::new();
            while cursor.at < end {
                strings.push(cursor.character_string()?);
            }
            Data::Txt(strings)
        }
        SOA => Data::Soa(SoaRecord {
            nsname: cursor.name()?,
            hostmaster: cursor.name()?,
            serial: cursor.u32()?,
            refresh: cursor.u32()?,
            retry: cursor.u32()?,
            expire: cursor.u32()?,
            minttl: cursor.u32()?,
        }),
        SRV => Data::Srv(SrvRecord {
            priority: u32::from(cursor.u16()?),
            weight: u32::from(cursor.u16()?),
            port: cursor.u16()?,
            name: cursor.name()?,
        }),
        NAPTR => Data::Naptr(NaptrRecord {
            order: u32::from(cursor.u16()?),
            preference: u32::from(cursor.u16()?),
            flags: cursor.character_string()?,
            service: cursor.character_string()?,
            regexp: cursor.character_string()?,
            replacement: cursor.name()?,
        }),
        CAA => {
            let critical = u32::from(cursor.u8()?);
            let tag = cursor.character_string()?;
            let value = String::from_utf8_lossy(cursor.bytes(end.saturating_sub(cursor.at))?).into_owned();
            let mut record = CaaRecord {
                critical,
                issue: None,
                issuewild: None,
                iodef: None,
                contactemail: None,
                contactphone: None,
            };
            match tag.to_ascii_lowercase().as_str() {
                "issue" => record.issue = Some(value),
                "issuewild" => record.issuewild = Some(value),
                "iodef" => record.iodef = Some(value),
                "contactemail" => record.contactemail = Some(value),
                "contactphone" => record.contactphone = Some(value),
                _ => {}
            }
            Data::Caa(record)
        }
        TLSA if length >= 3 => Data::Tlsa(TlsaRecord {
            cert_usage: cursor.u8()?,
            selector: cursor.u8()?,
            match_: cursor.u8()?,
            data: cursor.bytes(length - 3)?.to_vec(),
        }),
        _ => Data::Other,
    };
    // A field that ran past the record's own length was read out of its neighbour.
    if cursor.at > end {
        return Err(bad());
    }
    cursor.at = end;
    Ok(data)
}

impl Message {
    /// Read a response's header and answers. The answer count is only a claim: each record is
    /// read from the bytes that are there, so a message holds no more records than fit in it.
    pub(super) fn parse(message: &[u8]) -> io::Result<Self> {
        let mut cursor = Cursor { message, at: 2 };
        let flags = cursor.u16()?;
        let questions = cursor.u16()?;
        let answers = cursor.u16()?;
        // NSCOUNT and ARCOUNT: authority and additional records are not read.
        cursor.bytes(4)?;
        for _ in 0..questions {
            cursor.name()?;
            cursor.bytes(4)?;
        }
        let mut records = Vec::new();
        for _ in 0..answers {
            cursor.name()?;
            let kind = cursor.u16()?;
            let _class = cursor.u16()?;
            let ttl = cursor.u32()?;
            let length = usize::from(cursor.u16()?);
            if cursor.at + length > message.len() {
                return Err(bad());
            }
            let data = parse_data(&mut cursor, kind, length)?;
            records.push(Record { kind, ttl, data });
        }
        Ok(Self { truncated: flags & 0x0200 != 0, rcode: (flags & 0x000F) as u8, answers: records })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// The response a server would give `question` sent under `id`: no error, and `answers`
    /// (each a whole record, its name included) after the echoed question.
    pub(in crate::hosts::dns) fn response(question: &Question, id: u16, answers: &[&[u8]]) -> Vec<u8> {
        let mut message = id.to_be_bytes().to_vec();
        message.extend_from_slice(&[0x81, 0x80, 0, 1, 0, answers.len() as u8, 0, 0, 0, 0]);
        message.extend_from_slice(&question.section);
        for answer in answers {
            message.extend_from_slice(answer);
        }
        message
    }

    /// An A record for the name at offset 12 (the question's), by compression pointer.
    pub(in crate::hosts::dns) const A_RECORD: &[u8] = &[0xC0, 12, 0, 1, 0, 1, 0, 0, 0x0E, 0x10, 0, 4, 93, 184, 215, 14];

    fn question(name: &str) -> Question {
        Question::new(name, A).unwrap()
    }

    /// A record of `kind` named by a pointer to the question, holding `data`.
    fn record(kind: u16, data: &[u8]) -> Vec<u8> {
        let mut record = vec![0xC0, 12];
        record.extend_from_slice(&kind.to_be_bytes());
        record.extend_from_slice(&[0, 1, 0, 0, 0, 60]);
        record.extend_from_slice(&(data.len() as u16).to_be_bytes());
        record.extend_from_slice(data);
        record
    }

    fn name_of(message: &Message) -> &str {
        match &message.answers[0].data {
            Data::Name(name) => name,
            _ => panic!("not a name"),
        }
    }

    #[test]
    fn names_are_encoded_whole_or_not_at_all() {
        let packet = question("example.com").packet(0x1234);
        assert_eq!(&packet[..2], [0x12, 0x34]);
        assert_eq!(&packet[12..29], b"\x07example\x03com\x00\x00\x01\x00\x01");
        // A trailing dot and the root name are both fine.
        assert_eq!(question("example.com.").section, question("example.com").section);
        assert_eq!(question(".").section, [0, 0, 1, 0, 1]);
        assert_eq!(question("").section, [0, 0, 1, 0, 1]);

        // A label of 63 bytes fits; one more would have been cut to a different name.
        assert!(Question::new(&format!("{}.com", "a".repeat(63)), A).is_ok());
        assert_eq!(Question::new(&format!("{}.com", "a".repeat(64)), A).err(), Some(BadName));
        // An empty label used to be dropped, turning `a..b` into `a.b`.
        assert_eq!(Question::new("a..b", A).err(), Some(BadName));
        assert_eq!(Question::new(".a", A).err(), Some(BadName));
        assert_eq!(Question::new("a..", A).err(), Some(BadName));

        // 255 bytes encoded is the limit: four labels of 62 bytes come to 253, of 63 to 257.
        let long = |label: usize| vec!["a".repeat(label); 4].join(".");
        assert!(Question::new(&long(62), A).is_ok());
        assert_eq!(Question::new(&long(63), A).err(), Some(BadName));
    }

    #[test]
    fn responses_with_compressed_names_parse() {
        let question = question("example.com");
        let message = Message::parse(&response(&question, 7, &[A_RECORD])).unwrap();
        assert_eq!(message.answers.len(), 1);
        assert_eq!(message.answers[0].ttl, 3600);
        assert!(matches!(message.answers[0].data, Data::Address(ip) if ip.to_string() == "93.184.215.14"));

        // A name in record data: `www` followed by a pointer to the question's name.
        let cname = record(CNAME, &[3, b'w', b'w', b'w', 0xC0, 12]);
        let message = Message::parse(&response(&question, 7, &[&cname])).unwrap();
        assert_eq!(name_of(&message), "www.example.com");
    }

    #[test]
    fn a_response_must_echo_the_question_it_answers() {
        let question = question("example.com");
        let good = response(&question, 7, &[A_RECORD]);
        assert!(question.answered_by(7, &good));
        // Servers may echo the name in another case.
        let mut shouting = good.clone();
        shouting[13..20].make_ascii_uppercase();
        assert!(question.answered_by(7, &shouting));

        // Another identifier, another name, another type.
        assert!(!question.answered_by(8, &good));
        assert!(!question.answered_by(7, &response(&Question::new("example.org", A).unwrap(), 7, &[A_RECORD])));
        assert!(!question.answered_by(7, &response(&Question::new("example.com", AAAA).unwrap(), 7, &[])));
        // A query (QR clear), another opcode, no question at all, a cut-off question.
        let mut query = good.clone();
        query[2] = 0x01;
        assert!(!question.answered_by(7, &query));
        let mut update = good.clone();
        update[2] = 0x81 | (5 << 3);
        assert!(!question.answered_by(7, &update));
        let mut unasked = good.clone();
        unasked[5] = 0;
        assert!(!question.answered_by(7, &unasked));
        assert!(!question.answered_by(7, &good[..20]));
        assert!(!question.answered_by(7, &[]));
    }

    #[test]
    fn pointer_loops_and_forward_pointers_are_refused() {
        let question = question("example.com");
        // The record's data starts at offset 41: a pointer to itself, then one pointing ahead.
        for target in [41, 43] {
            let message = response(&question, 7, &[&record(CNAME, &[0xC0, target, 0xC0, 41])]);
            assert_eq!(Message::parse(&message).unwrap_err().kind(), io::ErrorKind::InvalidData, "{target}");
        }
        // A label followed by a pointer back to that label.
        let message = response(&question, 7, &[&record(CNAME, &[1, b'a', 0xC0, 41])]);
        assert!(Message::parse(&message).is_err());
    }

    #[test]
    fn names_are_bounded_and_labels_cannot_run_off_the_message() {
        let question = question("example.com");
        // A label claiming more bytes than the message has.
        let message = response(&question, 7, &[&record(CNAME, &[60, b'a', b'b'])]);
        assert!(Message::parse(&message).is_err());
        // The reserved label types.
        for length in [0x40, 0x80] {
            assert!(Message::parse(&response(&question, 7, &[&record(CNAME, &[length, 0])])).is_err());
        }
        // Four 63-byte labels are 257 bytes encoded: more than any name may be.
        let mut data = Vec::new();
        for _ in 0..4 {
            data.push(63);
            data.extend_from_slice(&[b'a'; 63]);
        }
        data.push(0);
        assert!(Message::parse(&response(&question, 7, &[&record(CNAME, &data)])).is_err());
        // Three are fine.
        let mut data = data[64..].to_vec();
        data.truncate(3 * 64);
        data.push(0);
        let message = Message::parse(&response(&question, 7, &[&record(CNAME, &data)])).unwrap();
        assert_eq!(name_of(&message).len(), 3 * 63 + 2);
    }

    #[test]
    fn a_label_cannot_pass_for_several() {
        let question = question("example.com");
        let data = [8, b'a', b'.', b'b', b'\\', b'c', 0, 200, b' ', 3, b'c', b'o', b'm', 0];
        let message = Message::parse(&response(&question, 7, &[&record(PTR, &data)])).unwrap();
        assert_eq!(name_of(&message), "a\\.b\\\\c\\000\\200 .com");
    }

    #[test]
    fn counts_and_lengths_are_claims_checked_against_the_bytes() {
        let question = question("example.com");
        // 65535 answers announced, one present: the parse fails without allocating for them.
        let mut message = response(&question, 7, &[A_RECORD]);
        message[6..8].copy_from_slice(&[0xFF, 0xFF]);
        assert!(Message::parse(&message).is_err());
        // A record whose data length runs past the end of the message.
        let mut cut = response(&question, 7, &[A_RECORD]);
        cut.truncate(cut.len() - 1);
        assert!(Message::parse(&cut).is_err());
        // A record whose fields read past its own length: an MX of two bytes has no exchange.
        let mut short = record(MX, &[0, 10]);
        short.extend_from_slice(&[3, b'f', b'o', b'o', 0]);
        assert!(Message::parse(&response(&question, 7, &[&short])).is_err());
        // Every prefix of a good message fails cleanly rather than panicking.
        let good = response(&question, 7, &[A_RECORD, &record(MX, &[0, 10, 0xC0, 12])]);
        assert!(Message::parse(&good).is_ok());
        for length in 0..good.len() {
            assert!(Message::parse(&good[..length]).is_err(), "{length}");
        }
    }
}
