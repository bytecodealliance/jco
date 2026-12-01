use heck::ToLowerCamelCase;
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hash};

#[derive(Default)]
pub struct LocalNames {
    // map from exact name to generated local name
    local_name_ids: HashMap<u64, String>,
    local_names: HashSet<String>,
    random_state: RandomState,
}

impl<'a> LocalNames {
    /// provide known global identifier names to exclude from being assigned
    pub fn exclude_globals(&mut self, globals: &[&str]) {
        for name in globals {
            self.local_names.insert(name.to_string());
        }
    }

    /// get a unique identifier name for a string once (can't be looked up again)
    pub fn create_once(&'a mut self, goal_name: &str) -> &'a str {
        let goal_name = if let Some(last_char) = goal_name.rfind('/') {
            &goal_name[last_char + 1..]
        } else {
            goal_name
        };
        let mut goal = to_js_identifier(goal_name);
        if self.local_names.contains(&goal) {
            let mut idx = 1;
            loop {
                let valid_name_suffixed = format!("{goal}${idx}");
                if !self.local_names.contains(&valid_name_suffixed) {
                    goal = valid_name_suffixed;
                    break;
                }
                idx += 1;
            }
        }
        self.local_names.insert(goal.to_string());
        self.local_names.get(&goal).unwrap()
    }

    pub fn get<H: Hash>(&'a self, unique_id: H) -> &'a str {
        let hash = self.random_state.hash_one(&unique_id);
        if !self.local_name_ids.contains_key(&hash) {
            panic!("Internal error, no name defined in local names map");
        }
        &self.local_name_ids[&hash]
    }

    pub fn try_get<H: Hash>(&'a self, unique_id: H) -> Option<&'a str> {
        let hash = self.random_state.hash_one(&unique_id);
        if !self.local_name_ids.contains_key(&hash) {
            return None;
        }
        Some(&self.local_name_ids[&hash])
    }

    /// Get or create a unique identifier for a string while storing the lookup by unique id
    ///
    /// NOTE: we must be careful here to ensure that the object being hashed w/ a similar goal name
    /// are *the same* hashable object -- (ex. `Id<T>` vs `ResourceIndex`)
    pub fn get_or_create<H: Hash>(&'a mut self, unique_id: H, goal_name: &str) -> (&'a str, bool) {
        let hash = self.random_state.hash_one(&unique_id);
        let mut seen = true;
        #[allow(clippy::map_entry)]
        if !self.local_name_ids.contains_key(&hash) {
            let goal = self.create_once(goal_name).to_string();
            self.local_name_ids.insert(hash, goal);
            seen = false;
        }
        (self.local_name_ids.get(&hash).unwrap(), seen)
    }
}

// Convert an arbitrary string to a similar close js identifier
pub fn to_js_identifier(goal_name: &str) -> String {
    if is_valid_js_identifier(goal_name) {
        goal_name.to_string()
    } else {
        let goal = goal_name.to_lower_camel_case();
        let mut identifier = String::new();
        for char in goal.chars() {
            let valid_char = if identifier.is_empty() {
                is_valid_js_identifier_start(char)
            } else {
                is_valid_js_identifier_char(char)
            };
            if valid_char {
                identifier.push(char);
            } else {
                identifier.push(match char {
                    '.' => '_',
                    _ => '$',
                });
            }
        }
        if !is_valid_js_identifier(&identifier) {
            identifier = format!("_{identifier}");
            if !is_valid_js_identifier(&identifier) {
                panic!("Unable to generate valid identifier {identifier} for '{goal_name}'");
            }
        }
        identifier
    }
}

/// Where a WIT function is bound in JavaScript.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Placement {
    Freestanding,
    Method,
    Static,
    Constructor,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Accessor {
    #[cfg_attr(
        not(feature = "wit-parser-262"),
        allow(dead_code, reason = "wit-parser 0.259 has no getters")
    )]
    Get,
    Set,
}

impl Accessor {
    pub(crate) fn keyword(self) -> &'static str {
        match self {
            Self::Get => "get",
            Self::Set => "set",
        }
    }

    /// ES modules expose world-level accessors as functions. A dollar prefix
    /// keeps the binding distinct from an ordinary WIT function like get-size.
    pub(crate) fn world_name(self, item: &str) -> String {
        use heck::ToUpperCamelCase;
        format!("${}{}", self.keyword(), item.to_upper_camel_case())
    }
}

/// Name of the static member of a JS resource class that holds the WIT
/// static function `item_name`.
///
/// A class cannot have a static member named `prototype`,
/// so that function is held by the member `prototype_` instead.
pub fn static_member_name(item_name: &str) -> String {
    let name = item_name.to_lower_camel_case();
    if name == "prototype" {
        "prototype_".to_string()
    } else {
        name
    }
}

/// Name of the function expression that implements the class member `name`.
///
/// A member can be named after a reserved word, or after `arguments` or `eval`,
/// but strict mode code cannot bind a function to any of those names.
pub fn function_expression_name(name: &str) -> String {
    if is_js_reserved_word(name) || matches!(name, "arguments" | "eval") {
        format!("${name}")
    } else {
        name.to_string()
    }
}

/// Whether assigning to the static member `name` of a class throws.
///
/// These members are either read-only on a class,
/// or inherited accessors that reject every write,
/// so they have to be made writable before they are assigned.
pub fn is_readonly_class_static(name: &str) -> bool {
    matches!(name, "name" | "length" | "caller" | "arguments")
}

pub fn is_valid_js_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    if let Some(char) = chars.next() {
        if !is_valid_js_identifier_start(char) {
            return false;
        }
    } else {
        return false;
    }
    for char in chars {
        if !is_valid_js_identifier_char(char) {
            return false;
        }
    }
    !is_js_reserved_word(s)
}

pub fn is_js_reserved_word(s: &str) -> bool {
    RESERVED_KEYWORDS.binary_search(&s).is_ok()
}

// https://tc39.es/ecma262/#prod-IdentifierStartChar
// Unicode ID_Start | "$" | "_"
fn is_valid_js_identifier_start(code: char) -> bool {
    match code {
        'A'..='Z' | 'a'..='z' | '$' | '_' => true,
        // leaving out non-ascii for now...
        _ => false,
    }
}

// https://tc39.es/ecma262/#prod-IdentifierPartChar
// Unicode ID_Continue | "$" | U+200C | U+200D
fn is_valid_js_identifier_char(code: char) -> bool {
    match code {
        '0'..='9' | 'A'..='Z' | 'a'..='z' | '$' | '_' => true,
        // leaving out non-ascii for now...
        _ => false,
    }
}

/// Render `name` as an object property key, quoting it as a string literal
/// unless it is a plain identifier.
///
/// Names from core modules are only required to be UTF-8, so they must be
/// fully escaped before they reach generated code.
pub fn maybe_quote_id(name: &str) -> String {
    if is_valid_js_identifier(name) {
        name.to_string()
    } else {
        js_string_literal(name)
    }
}

/// Render `name` as a member access, using a computed member with an escaped
/// string literal unless it is a plain identifier.
pub fn maybe_quote_member(name: &str) -> String {
    if name == "*" {
        "".to_string()
    } else if is_valid_js_identifier(name) {
        format!(".{name}")
    } else {
        format!("[{}]", js_string_literal(name))
    }
}

/// Quote arbitrary text as a JavaScript string literal.
pub fn js_string_literal(value: &str) -> String {
    let mut literal = String::with_capacity(value.len() + 2);
    literal.push('"');
    for ch in value.chars() {
        match ch {
            '"' => literal.push_str("\\\""),
            '\\' => literal.push_str("\\\\"),
            '\n' => literal.push_str("\\n"),
            '\r' => literal.push_str("\\r"),
            '\t' => literal.push_str("\\t"),
            '\u{08}' => literal.push_str("\\b"),
            '\u{0c}' => literal.push_str("\\f"),
            '\u{2028}' => literal.push_str("\\u2028"),
            '\u{2029}' => literal.push_str("\\u2029"),
            ch if ch.is_control() => {
                use std::fmt::Write as _;
                write!(literal, "\\u{:04x}", ch as u32).unwrap();
            }
            ch => literal.push(ch),
        }
    }
    literal.push('"');
    literal
}

pub(crate) const RESERVED_KEYWORDS: &[&str] = &[
    "await",
    "break",
    "case",
    "catch",
    "class",
    "const",
    "continue",
    "debugger",
    "default",
    "delete",
    "do",
    "else",
    "enum",
    "eval",
    "export",
    "extends",
    "false",
    "finally",
    "for",
    "function",
    "if",
    "implements",
    "import",
    "in",
    "instanceof",
    "interface",
    "let",
    "new",
    "null",
    "package",
    "private",
    "protected",
    "public",
    "return",
    "static",
    "super",
    "switch",
    "this",
    "throw",
    "true",
    "try",
    "typeof",
    "var",
    "void",
    "while",
    "with",
    "yield",
];

#[cfg(test)]
mod tests {
    use super::*;

    /// RESERVED_KEYWORDS must stay sorted: `is_js_reserved_word` relies on
    /// `binary_search`, and a misplaced entry makes the search miss keywords
    /// (e.g. `eval` when placed before `else`/`enum`).
    #[test]
    fn reserved_keywords_are_sorted_and_searchable() {
        assert!(
            RESERVED_KEYWORDS.windows(2).all(|w| w[0] < w[1]),
            "RESERVED_KEYWORDS must be sorted for binary_search"
        );
        for keyword in RESERVED_KEYWORDS {
            assert!(
                is_js_reserved_word(keyword),
                "binary_search must find reserved keyword: {keyword}"
            );
            assert!(
                !is_valid_js_identifier(keyword),
                "reserved keyword must not be a valid JS identifier: {keyword}"
            );
        }
    }

    /// Regression test: a component export named `eval` must be renamed to a
    /// valid strict-mode-safe binding (see #1898).
    #[test]
    fn eval_is_sanitized() {
        assert!(!is_valid_js_identifier("eval"));
        assert_ne!(to_js_identifier("eval"), "eval");
        assert!(is_valid_js_identifier(&to_js_identifier("eval")));
    }

    #[test]
    fn quotes_javascript_string_literals() {
        assert_eq!(
            js_string_literal("pkg/\"quoted\"\\path\u{2028}"),
            "\"pkg/\\\"quoted\\\"\\\\path\\u2028\""
        );
    }
}
