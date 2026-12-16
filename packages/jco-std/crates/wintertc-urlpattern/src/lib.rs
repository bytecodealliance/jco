//! The `jco:wintertc/urlpattern` component: the URLPattern standard, using Deno's `urlpattern`
//! crate.
//!
//! Regular expression groups compile with the Rust `regex` crate, so they follow its syntax and
//! semantics rather than ECMAScript's (no lookaround, no backreferences).

use std::borrow::Cow;
use std::sync::{Arc, Mutex, PoisonError};

use urlpattern::quirks::{self, StringOrInit};
use urlpattern::regexp::RegExp;
use urlpattern::{RegexSyntax, UrlPattern, UrlPatternComponentResult, UrlPatternOptions};

wit_bindgen::generate!({
    path: "../../wit/wintertc-0.1.0",
    world: "wintertc-urlpattern",
});

use exports::jco::wintertc::urlpattern::{Compiled, ComponentResult, Group, Guest, Input, Matched};

struct Component;

export!(Component);

/// A Rust `regex` that honours the `i` flag, which `urlpattern`'s own `regex::Regex` support
/// ignores (it would make `ignoreCase` patterns match case-sensitively).
#[derive(Debug)]
struct Regex(regex::Regex);

impl RegExp for Regex {
    fn syntax() -> RegexSyntax {
        RegexSyntax::Rust
    }

    fn parse(pattern: &str, flags: &str, _force_eval: bool) -> Result<Self, ()> {
        regex::RegexBuilder::new(pattern)
            .case_insensitive(flags.contains('i'))
            .build()
            .map(Regex)
            .map_err(|_| ())
    }

    fn matches<'a>(&self, text: &'a str) -> Option<Vec<Option<&'a str>>> {
        let captures = self.0.captures(text)?;
        Some(
            captures
                .iter()
                .skip(1)
                .map(|group| group.map(|matched| matched.as_str()))
                .collect(),
        )
    }

    fn pattern_string(&self) -> &str {
        self.0.as_str()
    }
}

/// Convert a WIT `input` to the crate's string-or-dictionary input and base URL.
fn input(input: &Input) -> (StringOrInit<'static>, Option<String>) {
    let base = input.has_base.then(|| input.base.clone());
    if !input.is_init {
        return (StringOrInit::String(Cow::Owned(input.text.clone())), base);
    }
    let mut init = quirks::UrlPatternInit::default();
    for member in &input.members {
        let value = Some(member.value.clone());
        match member.name.as_str() {
            "protocol" => init.protocol = value,
            "username" => init.username = value,
            "password" => init.password = value,
            "hostname" => init.hostname = value,
            "port" => init.port = value,
            "pathname" => init.pathname = value,
            "search" => init.search = value,
            "hash" => init.hash = value,
            "base-url" => init.base_url = value,
            _ => {}
        }
    }
    (StringOrInit::Init(init), base)
}

/// A cache key identifying a pattern's constructor arguments.
fn cache_key(pattern: &Input, ignore_case: bool) -> String {
    // Length-prefixed fields, so different arguments never produce the same key.
    let mut key = String::new();
    let mut field = |text: &str| {
        key.push_str(&text.len().to_string());
        key.push(':');
        key.push_str(text);
    };
    field(if ignore_case { "i" } else { "" });
    field(if pattern.is_init { "init" } else { "text" });
    field(&pattern.text);
    for member in &pattern.members {
        field(&member.name);
        field(&member.value);
    }
    field(if pattern.has_base { "base" } else { "" });
    field(&pattern.base);
    key
}

/// How many compiled patterns to keep.
const CACHE_SIZE: usize = 64;

/// Recently compiled patterns, most recently used last. Not `thread_local!`: on wasm32-wasip3
/// thread-local storage belongs to the current task, so the cache would be empty on every call.
static CACHE: Mutex<Vec<(String, Arc<UrlPattern<Regex>>)>> = Mutex::new(Vec::new());

/// Run `f` on the pattern cache.
fn with_cache<Output>(
    action: impl FnOnce(&mut Vec<(String, Arc<UrlPattern<Regex>>)>) -> Output,
) -> Output {
    action(&mut CACHE.lock().unwrap_or_else(PoisonError::into_inner))
}

/// Compile `pattern`, or take it from the cache.
fn compile(pattern: &Input, ignore_case: bool) -> Result<Arc<UrlPattern<Regex>>, String> {
    let key = cache_key(pattern, ignore_case);
    let cached = with_cache(|cache| {
        let index = cache.iter().position(|(cached, _)| *cached == key)?;
        let entry = cache.remove(index);
        let compiled = entry.1.clone();
        cache.push(entry);
        Some(compiled)
    });
    if let Some(compiled) = cached {
        return Ok(compiled);
    }

    let (pattern, base) = input(pattern);
    let compiled = quirks::process_construct_pattern_input(pattern, base.as_deref())
        .and_then(|init| {
            UrlPattern::<Regex>::parse(
                init,
                UrlPatternOptions {
                    regex_syntax: RegexSyntax::Rust,
                    ignore_case,
                },
            )
        })
        .map_err(|error| error.to_string())?;
    let compiled = Arc::new(compiled);
    with_cache(|cache| {
        if cache.len() >= CACHE_SIZE {
            cache.remove(0);
        }
        cache.push((key, compiled.clone()));
    });
    Ok(compiled)
}

/// Convert one component's match, listing groups in the pattern's order.
fn component_result(
    component: &urlpattern::component::Component<Regex>,
    mut result: UrlPatternComponentResult,
) -> ComponentResult {
    let groups = component
        .group_name_list
        .iter()
        .map(|name| {
            let value = result.groups.remove(name).flatten();
            Group {
                name: name.clone(),
                matched: value.is_some(),
                value: value.unwrap_or_default(),
            }
        })
        .collect();
    ComponentResult {
        input: result.input,
        groups,
    }
}

/// An empty component result, for failures and non-matches.
fn empty() -> ComponentResult {
    ComponentResult {
        input: String::new(),
        groups: Vec::new(),
    }
}

/// A `matched` record with no match.
fn no_match(ok: bool, error: String) -> Matched {
    Matched {
        ok,
        error,
        found: false,
        protocol: empty(),
        username: empty(),
        password: empty(),
        hostname: empty(),
        port: empty(),
        pathname: empty(),
        search: empty(),
        hash: empty(),
    }
}

impl Guest for Component {
    fn compile(pattern: Input, ignore_case: bool) -> Compiled {
        match compile(&pattern, ignore_case) {
            Ok(pattern) => Compiled {
                ok: true,
                error: String::new(),
                protocol: pattern.protocol().to_owned(),
                username: pattern.username().to_owned(),
                password: pattern.password().to_owned(),
                hostname: pattern.hostname().to_owned(),
                port: pattern.port().to_owned(),
                pathname: pattern.pathname().to_owned(),
                search: pattern.search().to_owned(),
                hash: pattern.hash().to_owned(),
                has_regexp_groups: pattern.has_regexp_groups(),
            },
            Err(error) => Compiled {
                ok: false,
                error,
                protocol: String::new(),
                username: String::new(),
                password: String::new(),
                hostname: String::new(),
                port: String::new(),
                pathname: String::new(),
                search: String::new(),
                hash: String::new(),
                has_regexp_groups: false,
            },
        }
    }

    fn exec(pattern: Input, ignore_case: bool, target: Input) -> Matched {
        let pattern = match compile(&pattern, ignore_case) {
            Ok(pattern) => pattern,
            Err(error) => return no_match(false, error),
        };
        let (target, base) = input(&target);
        let matched = match quirks::process_match_input(target, base.as_deref()) {
            Ok(Some((target, _inputs))) => pattern.exec(target),
            Ok(None) => return no_match(true, String::new()),
            Err(error) => return no_match(false, error.to_string()),
        };
        let result = match matched {
            Ok(Some(result)) => result,
            Ok(None) => return no_match(true, String::new()),
            Err(error) => return no_match(false, error.to_string()),
        };

        Matched {
            ok: true,
            error: String::new(),
            found: true,
            protocol: component_result(&pattern.protocol, result.protocol),
            username: component_result(&pattern.username, result.username),
            password: component_result(&pattern.password, result.password),
            hostname: component_result(&pattern.hostname, result.hostname),
            port: component_result(&pattern.port, result.port),
            pathname: component_result(&pattern.pathname, result.pathname),
            search: component_result(&pattern.search, result.search),
            hash: component_result(&pattern.hash, result.hash),
        }
    }
}
