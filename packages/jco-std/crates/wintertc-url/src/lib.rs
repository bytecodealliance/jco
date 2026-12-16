//! The `jco:wintertc/url` component: WHATWG URL parsing, setters and serialization, using
//! Servo's `url` crate (and its `idna` dependency for domain names).

use url::{Url, quirks};

wit_bindgen::generate!({
    path: "../../wit/wintertc-0.1.0",
    world: "wintertc-url",
});

use exports::jco::wintertc::url::{Guest, UrlRecord};

struct Component;

export!(Component);

/// Read every attribute of `url` the way the `URL` getters return them.
fn record(url: &Url) -> UrlRecord {
    UrlRecord {
        ok: true,
        href: quirks::href(url).to_owned(),
        origin: quirks::origin(url),
        protocol: quirks::protocol(url).to_owned(),
        username: quirks::username(url).to_owned(),
        password: quirks::password(url).to_owned(),
        host: quirks::host(url).to_owned(),
        hostname: quirks::hostname(url).to_owned(),
        port: quirks::port(url).to_owned(),
        pathname: quirks::pathname(url).to_owned(),
        search: quirks::search(url).to_owned(),
        hash: quirks::hash(url).to_owned(),
    }
}

/// The record of a failed parse or setter.
fn failure() -> UrlRecord {
    UrlRecord {
        ok: false,
        href: String::new(),
        origin: String::new(),
        protocol: String::new(),
        username: String::new(),
        password: String::new(),
        host: String::new(),
        hostname: String::new(),
        port: String::new(),
        pathname: String::new(),
        search: String::new(),
        hash: String::new(),
    }
}

/// Run the basic URL parser on `input` against an optional `base`.
fn parse(input: &str, base: Option<&str>) -> Option<Url> {
    let base = match base {
        Some(base) => Some(Url::parse(base).ok()?),
        None => None,
    };
    Url::options().base_url(base.as_ref()).parse(input).ok()
}

/// Run the setter for `attribute`. Returns `None` if `attribute` is unknown, or it is `href` and
/// `value` is not a valid URL.
fn set(url: &mut Url, attribute: &str, value: &str) -> Option<()> {
    // Only the href setter reports failure; the others leave the URL unchanged when the new value
    // is invalid, so their `Err(())` results are deliberately ignored.
    match attribute {
        "href" => quirks::set_href(url, value).ok()?,
        "protocol" => quirks::set_protocol(url, value).unwrap_or(()),
        "username" => quirks::set_username(url, value).unwrap_or(()),
        "password" => quirks::set_password(url, value).unwrap_or(()),
        "host" => quirks::set_host(url, value).unwrap_or(()),
        "hostname" => quirks::set_hostname(url, value).unwrap_or(()),
        "port" => quirks::set_port(url, value).unwrap_or(()),
        "pathname" => quirks::set_pathname(url, value),
        "search" => quirks::set_search(url, value),
        "hash" => quirks::set_hash(url, value),
        _ => return None,
    }
    Some(())
}

impl Guest for Component {
    fn parse(input: String, has_base: bool, base: String) -> UrlRecord {
        match parse(&input, has_base.then_some(base.as_str())) {
            Some(url) => record(&url),
            None => failure(),
        }
    }

    fn can_parse(input: String, has_base: bool, base: String) -> bool {
        parse(&input, has_base.then_some(base.as_str())).is_some()
    }

    fn set(href: String, attribute: String, value: String) -> UrlRecord {
        let Ok(mut url) = Url::parse(&href) else {
            return failure();
        };
        match set(&mut url, &attribute, &value) {
            Some(()) => record(&url),
            None => failure(),
        }
    }
}
