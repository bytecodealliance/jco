//! `fs.glob`: patterns of `*`, `?`, `[a-z]`, `{a,b}` and `**`, matched against the guest's tree.
//!
//! Patterns come from the guest, so nothing here recurses on them or backtracks without bound:
//! braces expand through a work list with a ceiling, a segment is matched by the linear
//! two-pointer wildcard algorithm, and the directory walk keeps its own stack, visits each
//! (directory, position in the pattern) once, and stops at a fixed amount of work.
//!
//! The walk happens in the guest's path space. Every directory it lists is resolved through the
//! instance's roots first, so a `..`, an absolute pattern or a link in the tree reaches only what
//! the guest could have named directly.

use std::{
    collections::HashSet,
    ffi::OsString,
    fs::{self, Metadata},
    path::{Path as StdPath, PathBuf},
};

use super::{error::os, resolve::written, stat::dirent};
use crate::{
    bindings::jco::node::fs::{GlobEntry, GlobExclude, GlobOptions},
    errno::NodeError,
    limits::FsLimits,
    paths::{self, Access, Links},
    state::NodeInstance,
};

fn too_complex(what: &str) -> NodeError {
    NodeError::coded("RangeError", "ERR_OUT_OF_RANGE", format!("The glob {what}"))
}

/// One element of a wildcard segment.
#[derive(Debug, PartialEq)]
enum Token {
    /// `*`: any run of characters.
    Star,
    /// `?`: any one character.
    Any,
    Literal(char),
    /// `[a-c]`, `[!a]`: one character in (or, negated, outside) the ranges.
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

impl Token {
    fn matches(&self, character: char) -> bool {
        match self {
            Token::Star | Token::Any => true,
            Token::Literal(literal) => *literal == character,
            Token::Class { negated, ranges } => {
                ranges.iter().any(|(low, high)| (*low..=*high).contains(&character)) != *negated
            }
        }
    }
}

/// One `/`-separated part of a pattern.
#[derive(Debug, PartialEq)]
enum Segment {
    /// `**`: zero or more directories.
    Globstar,
    /// A name with no wildcard in it.
    Literal(String),
    /// A name pattern; `dotted` when it spells its own leading dot, which a wildcard never
    /// matches.
    Wild { tokens: Vec<Token>, dotted: bool },
}

impl Segment {
    fn parse(text: &str) -> Self {
        if text == "**" {
            return Segment::Globstar;
        }
        if !text.contains(['*', '?', '[']) {
            return Segment::Literal(text.to_owned());
        }
        let characters: Vec<char> = text.chars().collect();
        let mut tokens = Vec::new();
        let mut index = 0;
        while index < characters.len() {
            tokens.push(match characters[index] {
                '*' => Token::Star,
                '?' => Token::Any,
                '[' => match class(&characters[index + 1..]) {
                    Some((class, length)) => {
                        index += length;
                        class
                    }
                    // An unclosed bracket is an ordinary character.
                    None => Token::Literal('['),
                },
                literal => Token::Literal(literal),
            });
            index += 1;
        }
        Segment::Wild { tokens, dotted: text.starts_with('.') }
    }

    fn matches(&self, name: &str) -> bool {
        match self {
            Segment::Globstar => true,
            Segment::Literal(literal) => literal == name,
            Segment::Wild { tokens, .. } => {
                let name: Vec<char> = name.chars().collect();
                wildcard(tokens, &name, |token| *token == Token::Star, |token, character| token.matches(*character))
            }
        }
    }
}

/// The character class opening `rest` (what follows a `[`), and how many characters it takes
/// including the `]`. `None` when there is no closing bracket or nothing inside.
fn class(rest: &[char]) -> Option<(Token, usize)> {
    let close = rest.iter().position(|character| *character == ']').filter(|close| *close > 0)?;
    let (negated, members) = match rest[..close].split_first() {
        Some((&('!' | '^'), members)) => (true, members),
        _ => (false, &rest[..close]),
    };
    let mut ranges = Vec::new();
    let mut index = 0;
    while index < members.len() {
        if index + 2 < members.len() && members[index + 1] == '-' {
            ranges.push((members[index], members[index + 2]));
            index += 3;
        } else {
            ranges.push((members[index], members[index]));
            index += 1;
        }
    }
    Some((Token::Class { negated, ranges }, close + 1))
}

/// Whether `pattern` matches the whole of `input`, where an element that `is_star` stands for
/// any run of input and every other element for the one input `matches` accepts.
///
/// Only the latest star is ever retried, which is enough because elements match independently
/// of each other: the cost is at most pattern x input comparisons, with no recursion. Used for
/// characters within a name and for names within a path.
fn wildcard<P, T>(pattern: &[P], input: &[T], is_star: impl Fn(&P) -> bool, matches: impl Fn(&P, &T) -> bool) -> bool {
    let (mut at, mut taken) = (0, 0);
    // Where to resume when the match fails after a star: (pattern position, input position).
    let mut retry = None;
    while taken < input.len() {
        if pattern.get(at).is_some_and(&is_star) {
            retry = Some((at + 1, taken));
            at += 1;
        } else if pattern.get(at).is_some_and(|element| matches(element, &input[taken])) {
            at += 1;
            taken += 1;
        } else if let Some((after_star, consumed)) = retry {
            // Let the star take one more input and try the rest of the pattern again.
            retry = Some((after_star, consumed + 1));
            at = after_star;
            taken = consumed + 1;
        } else {
            return false;
        }
    }
    pattern[at..].iter().all(is_star)
}

/// Whether the exclude pattern `pattern` matches the result `path`.
fn path_matches(pattern: &[Segment], path: &str) -> bool {
    let names: Vec<&str> = path.split('/').collect();
    wildcard(pattern, &names, |segment| *segment == Segment::Globstar, |segment, name| segment.matches(name))
}

/// A pattern split around its first balanced `{...}`.
struct BraceGroup<'a> {
    before: &'a str,
    /// What the braces hold, split at their top-level commas.
    alternatives: Vec<&'a str>,
    after: &'a str,
}

fn brace_group(pattern: &str) -> Option<BraceGroup<'_>> {
    let open = pattern.find('{')?;
    let mut alternatives = Vec::new();
    let mut start = open + 1;
    let mut depth = 0usize;
    for (index, character) in pattern.char_indices().skip_while(|(index, _)| *index < open) {
        match character {
            '{' => depth += 1,
            '}' if depth == 1 => {
                alternatives.push(&pattern[start..index]);
                return Some(BraceGroup { before: &pattern[..open], alternatives, after: &pattern[index + 1..] });
            }
            '}' => depth -= 1,
            ',' if depth == 1 => {
                alternatives.push(&pattern[start..index]);
                start = index + 1;
            }
            _ => {}
        }
    }
    None
}

/// Expand `{a,b}` alternatives into plain patterns, in the order written. `budget` is how many
/// more patterns (finished or still holding braces) may be produced; `None` once it is spent,
/// which is what stops `{a,b}{a,b}{a,b}...` from doubling without end.
fn expand_braces(pattern: &str, budget: &mut usize) -> Option<Vec<String>> {
    let mut expanded = Vec::new();
    // Patterns that may still hold braces, next one last.
    let mut pending = vec![pattern.to_owned()];
    while let Some(pattern) = pending.pop() {
        *budget = budget.checked_sub(1)?;
        let Some(BraceGroup { before, alternatives, after }) = brace_group(&pattern) else {
            expanded.push(pattern);
            continue;
        };
        let chosen = alternatives.iter().rev().map(|alternative| format!("{before}{alternative}{after}"));
        pending.extend(chosen.collect::<Vec<_>>());
    }
    Some(expanded)
}

/// Every brace-free pattern `patterns` stand for, within the call's limits: `budget` is what is
/// left of the patterns the call may come to.
fn expand(patterns: &[String], budget: &mut usize, limits: &FsLimits) -> Result<Vec<String>, NodeError> {
    let (max_bytes, max_patterns) = (limits.glob_max_pattern_bytes, limits.glob_max_patterns);
    let mut expanded = Vec::new();
    for pattern in patterns {
        if pattern.len() > max_bytes {
            return Err(too_complex(&format!("pattern must be at most {max_bytes} bytes long")));
        }
        let plain = expand_braces(pattern, budget)
            .ok_or_else(|| too_complex(&format!("patterns must expand to at most {max_patterns} alternatives")))?;
        expanded.extend(plain);
    }
    Ok(expanded)
}

/// A path the walk matched: as the guest is shown it, and as the guest would name it.
struct Match {
    shown: String,
    guest: PathBuf,
}

/// One call's walk over the guest's tree.
struct Walk<'a> {
    node: &'a NodeInstance,
    /// Work left before the call is refused: directory entries and walk states to look at.
    steps: usize,
    found: Vec<Match>,
    /// What is in `found`, so that two patterns matching one path report it once.
    reported: HashSet<String>,
}

impl Walk<'_> {
    fn spend(&mut self, steps: usize) -> Result<(), NodeError> {
        // Node has no such limit; the nearest thing it reports is the host running out of room.
        self.steps =
            self.steps.checked_sub(steps).ok_or_else(|| NodeError::io(&os(libc::ENOMEM), "scandir", None, None))?;
        Ok(())
    }

    /// The names in the guest directory `directory`, each with whether it is a directory itself
    /// (a link to one is not). Nothing for a directory that cannot be listed, which includes one
    /// outside the instance's roots.
    fn list(&mut self, directory: &StdPath) -> Result<Vec<(OsString, bool)>, NodeError> {
        // The anchor is held for as long as the listing is read.
        let Ok(directory) = self.node.anchored_path(directory, Access::Read, Links::Follow) else {
            return Ok(Vec::new());
        };
        let mut names = Vec::new();
        for entry in fs::read_dir(&directory).into_iter().flatten().flatten() {
            self.spend(1)?;
            names.push((entry.file_name(), entry.file_type().is_ok_and(|kind| kind.is_dir())));
        }
        Ok(names)
    }

    /// Collect what `segments` match below the guest directory `base`.
    fn run(&mut self, base: &StdPath, segments: &[Segment], absolute: bool) -> Result<(), NodeError> {
        // (path below `base` as shown, the same as a guest path, position in `segments`), next
        // one last.
        let mut pending = vec![(String::new(), base.to_path_buf(), 0)];
        // `a/**/b/**/c` reaches one directory at one position by many routes; each is walked once.
        let mut visited = HashSet::new();

        while let Some((relative, guest, position)) = pending.pop() {
            self.spend(1)?;
            if !visited.insert((guest.clone(), position)) {
                continue;
            }
            let Some(segment) = segments.get(position) else {
                let shown = if absolute { format!("/{relative}") } else { relative };
                if !shown.is_empty() && self.reported.insert(shown.clone()) {
                    self.found.push(Match { shown, guest });
                }
                continue;
            };
            let below = |name: &OsString, position| {
                let name_shown = paths::shown(name);
                let shown = if relative.is_empty() { name_shown } else { format!("{relative}/{name_shown}") };
                (shown, guest.join(name), position)
            };

            let mut next = Vec::new();
            match segment {
                Segment::Literal(name) => {
                    let name = OsString::from(name);
                    if lstat(self.node, &guest.join(&name)).is_some() {
                        next.push(below(&name, position + 1));
                    }
                }
                Segment::Globstar => {
                    // Zero directories first, then each directory below, hidden ones excepted.
                    next.push((relative.clone(), guest.clone(), position + 1));
                    let last = position + 1 == segments.len();
                    for (name, is_directory) in self.list(&guest)? {
                        if name.as_encoded_bytes().starts_with(b".") {
                            continue;
                        }
                        if is_directory {
                            next.push(below(&name, position));
                        } else if last {
                            // A trailing `**` matches the files below as well.
                            next.push(below(&name, position + 1));
                        }
                    }
                }
                Segment::Wild { dotted, .. } => {
                    for (name, _) in self.list(&guest)? {
                        let hidden = name.as_encoded_bytes().starts_with(b".");
                        if (!hidden || *dotted) && segment.matches(&paths::shown(&name)) {
                            next.push(below(&name, position + 1));
                        }
                    }
                }
            }
            pending.extend(next.into_iter().rev());
        }
        Ok(())
    }
}

/// What is at the guest path `path`, a final link not followed; `None` when there is nothing or
/// the instance may not look.
fn lstat(node: &NodeInstance, path: &StdPath) -> Option<Metadata> {
    node.anchored_path(path, Access::Read, Links::NoFollow).and_then(fs::symlink_metadata).ok()
}

pub(super) fn glob(
    node: &NodeInstance,
    patterns: &[String],
    options: &GlobOptions,
) -> Result<Vec<GlobEntry>, NodeError> {
    // Where relative patterns start: a directory the instance may not read is an error, one
    // that is missing simply matches nothing.
    let cwd = options.cwd.as_ref().map(written).transpose()?.map(PathBuf::from);
    let base = cwd.clone().unwrap_or_default();
    node.host_path(&base, Access::Read, Links::Follow).map_err(|error| {
        NodeError::io(&error, "scandir", cwd.as_ref().map(|cwd| paths::shown(cwd.as_os_str())).as_deref(), None)
    })?;

    // Patterns, compiled once.
    let excluded: &[String] = match &options.exclude {
        None => &[],
        Some(GlobExclude::Pattern(pattern)) => std::slice::from_ref(pattern),
        Some(GlobExclude::Patterns(patterns)) => patterns,
    };
    let limits = &node.limits.fs;
    let mut budget = limits.glob_max_patterns;
    let included = expand(patterns, &mut budget, limits)?;
    let excluded: Vec<Vec<Segment>> = expand(excluded, &mut budget, limits)?
        .iter()
        .map(|pattern| pattern.split('/').map(Segment::parse).collect())
        .collect();

    // The walk, one pattern after another.
    let mut walk = Walk { node, steps: limits.glob_max_steps, found: Vec::new(), reported: HashSet::new() };
    for pattern in &included {
        let absolute = pattern.starts_with('/');
        let segments: Vec<Segment> =
            pattern.split('/').filter(|segment| !segment.is_empty() && *segment != ".").map(Segment::parse).collect();
        walk.run(if absolute { StdPath::new("/") } else { &base }, &segments, absolute)?;
    }

    // The results, as paths or as directory entries named the way the guest reads them.
    let shown_base = cwd.unwrap_or_else(|| node.guest_path(""));
    Ok(walk
        .found
        .into_iter()
        .filter(|found| !excluded.iter().any(|pattern| path_matches(pattern, &found.shown)))
        .map(|found| {
            if !options.with_file_types {
                return GlobEntry::Path(found.shown);
            }
            let full = shown_base.join(&found.shown);
            let parent = full.parent().map(|parent| paths::shown(parent.as_os_str())).unwrap_or_default();
            let name = found.guest.file_name().unwrap_or(found.guest.as_os_str());
            GlobEntry::Dirent(dirent(name, &parent, lstat(node, &found.guest).as_ref()))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn matches(pattern: &str, name: &str) -> bool {
        Segment::parse(pattern).matches(name)
    }

    fn braces(pattern: &str) -> Option<Vec<String>> {
        let mut budget = FsLimits::default().glob_max_patterns;
        expand_braces(pattern, &mut budget)
    }

    fn excludes(pattern: &str, path: &str) -> bool {
        braces(pattern)
            .unwrap()
            .iter()
            .any(|pattern| path_matches(&pattern.split('/').map(Segment::parse).collect::<Vec<_>>(), path))
    }

    #[test]
    fn segments_match_like_a_shell() {
        assert!(matches("*.txt", "a.txt"));
        assert!(!matches("*.txt", "a.txt.bak"));
        assert!(matches("file-?", "file-1"));
        assert!(!matches("file-?", "file-"));
        assert!(matches("[a-c]x", "bx"));
        assert!(!matches("[!a-c]x", "bx"));
        assert!(matches("[!a-c]x", "dx"));
        assert!(matches("a*b*c", "a-b-b-c"));
        assert!(!matches("a*b*c", "a-b-b"));
        assert!(matches("***", ""));
        // An unclosed bracket stands for itself.
        assert!(matches("a[b*", "a[bcd"));
    }

    #[test]
    fn braces_expand_in_order_and_nest() {
        let expand = |pattern: &str| braces(pattern).unwrap();
        assert_eq!(expand("a.{js,ts}"), ["a.js", "a.ts"]);
        assert_eq!(expand("{a,b{c,d}}/x"), ["a/x", "bc/x", "bd/x"]);
        assert_eq!(expand("{a,b}{1,2}"), ["a1", "a2", "b1", "b2"]);
        assert_eq!(expand("plain"), ["plain"]);
        // Unbalanced braces are ordinary text.
        assert_eq!(expand("a{b"), ["a{b"]);
        assert_eq!(expand("a}b{c}"), ["a}bc"]);
    }

    #[test]
    fn exclude_patterns_match_whole_paths() {
        assert!(excludes("**/node_modules/**", "pkg/node_modules/x/index.js"));
        assert!(excludes("**/*.{md,txt}", "docs/deep/readme.md"));
        assert!(!excludes("*.md", "docs/readme.md"));
        assert!(excludes("a/**", "a"));
        assert!(!excludes("a/**/b", "a/x/y/c"));
    }

    #[test]
    fn brace_expansion_is_bounded() {
        // 2^30 alternatives: refused after a few hundred, not expanded.
        assert_eq!(braces(&"{a,b}".repeat(30)), None);
        // One group per frame would overflow the stack if this recursed.
        assert_eq!(braces(&"{a}".repeat(100_000)), None);
    }

    #[test]
    fn matching_is_iterative_and_polynomial() {
        // A frame per pattern character would overflow the stack here.
        let stars = "*".repeat(1_000_000);
        assert!(matches(&stars, "name"));
        // Backtracking over every star would take longer than the universe has.
        let name = "a".repeat(255);
        assert!(!matches(&format!("{}b", "*a".repeat(60)), &name));
        let deep = vec!["a"; 200].join("/");
        assert!(!excludes(&format!("{}b", "**/a/".repeat(60)), &deep));
    }
}
