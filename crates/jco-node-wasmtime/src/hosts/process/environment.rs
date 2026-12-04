//! The guest's environment: how large it may grow, and `.env` files read into it.

use std::{
    collections::BTreeMap,
    io::{self, Read as _},
    path::Path,
};

use super::{Error, syscall_error};

/// What a variable costs the host beyond its text, and counts for against the size its
/// environment may grow to.
const ENTRY_OVERHEAD: usize = 64;

pub(super) fn environment_size(environment: &BTreeMap<String, String>) -> usize {
    environment.iter().map(|(name, value)| name.len() + value.len() + ENTRY_OVERHEAD).sum()
}

/// Set a variable unless that takes the environment past `limit`. `size` is the environment's
/// size before and after.
pub(super) fn set_variable(
    environment: &mut BTreeMap<String, String>,
    size: &mut usize,
    name: String,
    value: String,
    limit: usize,
) -> Result<(), Error> {
    let old = environment.get(&name).map_or(0, |old| name.len() + old.len() + ENTRY_OVERHEAD);
    let new = name.len() + value.len() + ENTRY_OVERHEAD;
    if *size - old + new > limit {
        // What the kernel answers an `execve` whose environment is too large.
        return Err(syscall_error(libc::E2BIG, "setenv"));
    }
    *size = *size - old + new;
    environment.insert(name, value);
    Ok(())
}

/// A file's text, or `None` when it is longer than `limit` bytes. Never reads past the limit, so
/// an endless file (`/dev/zero`) costs no more than a large one.
pub(super) fn read_text(path: &Path, limit: usize) -> io::Result<Option<String>> {
    let mut text = String::new();
    std::fs::File::open(path)?.take(limit as u64 + 1).read_to_string(&mut text)?;
    Ok((text.len() <= limit).then_some(text))
}

/// Parse a `.env` file the way `process.loadEnvFile` does: `KEY=value` lines, `#` comments,
/// an optional `export ` prefix, and single, double or backtick quotes around a value.
pub(crate) fn parse_env_file(text: &str) -> Vec<(String, String)> {
    let mut entries = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let line = line.strip_prefix("export ").map_or(line, str::trim_start);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let value = value.trim();
        let quoted = ['"', '\'', '`'].into_iter().find_map(|quote| {
            let rest = value.strip_prefix(quote)?;
            let end = rest.find(quote)?;
            let inner = &rest[..end];
            Some(if quote == '"' { inner.replace("\\n", "\n") } else { inner.to_owned() })
        });
        let value = quoted.unwrap_or_else(|| value.split(" #").next().unwrap_or("").trim_end().to_owned());
        entries.push((key.to_owned(), value));
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_files_parse_like_node() {
        let entries = parse_env_file(
            "# comment\nPLAIN=value\nexport EXPORTED = spaced \nQUOTED=\"two\\nlines\"\nSINGLE='a # b'\nTAIL=x # trailing\nEMPTY=\n",
        );
        assert_eq!(
            entries,
            [
                ("PLAIN", "value"),
                ("EXPORTED", "spaced"),
                ("QUOTED", "two\nlines"),
                ("SINGLE", "a # b"),
                ("TAIL", "x"),
                ("EMPTY", ""),
            ]
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
        );
    }

    #[test]
    fn an_environment_cannot_outgrow_its_limit() {
        let mut environment = BTreeMap::new();
        let mut size = 0;
        let limit = 4096;
        let half = "x".repeat(limit / 2);
        set_variable(&mut environment, &mut size, "A".into(), half.clone(), limit).unwrap();
        let error = set_variable(&mut environment, &mut size, "B".into(), half.clone(), limit).unwrap_err();
        assert_eq!(error.code.as_deref(), Some("E2BIG"));
        assert!(!environment.contains_key("B"));

        // Replacing a value counts the difference, not the sum.
        set_variable(&mut environment, &mut size, "A".into(), half, limit).unwrap();
        assert_eq!(size, environment_size(&environment));
    }

    #[test]
    fn an_endless_file_is_not_read_to_its_end() {
        assert_eq!(read_text(Path::new("/dev/zero"), 4096).unwrap(), None);
        assert_eq!(read_text(Path::new("/dev/null"), 4096).unwrap().as_deref(), Some(""));
    }
}
