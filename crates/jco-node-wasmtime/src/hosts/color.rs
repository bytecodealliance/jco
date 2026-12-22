//! `tty.WriteStream.prototype.getColorDepth`, over the guest's environment.

// MIT License

// Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (sindresorhus.com)

// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:

// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.

// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

// Adapted from nodejs/node v24.20.0, commit 71b8b174857e25106d39b61a9e6f30d927da8b01,
// lib/internal/tty.js, without the Windows branch: a guest is never a Windows process.

use std::collections::BTreeMap;

const COLORS_2: u8 = 1;
const COLORS_16: u8 = 4;
const COLORS_256: u8 = 8;
const COLORS_16M: u8 = 24;

// Some entries were taken from `dircolors`
// (https://linux.die.net/man/1/dircolors). The corresponding terminals might
// support more than 16 colors, but this was not tested for.
//
// Copyright (C) 1996-2016 Free Software Foundation, Inc. Copying and
// distribution of this file, with or without modification, are permitted
// provided the copyright notice and this notice are preserved.
fn known_terminal(name: &str) -> Option<u8> {
    match name {
        "eterm" | "cons25" | "console" | "cygwin" | "dtterm" | "gnome" | "hurd" | "jfbterm" | "konsole" | "kterm"
        | "mlterm" | "putty" | "st" => Some(COLORS_16),
        "mosh" | "rxvt-unicode-24bit" | "terminator" | "xterm-kitty" => Some(COLORS_16M),
        _ => None,
    }
}

const CI_VARIABLES: [(&str, u8); 8] = [
    ("APPVEYOR", COLORS_256),
    ("BUILDKITE", COLORS_256),
    ("CIRCLECI", COLORS_16M),
    ("DRONE", COLORS_256),
    ("GITEA_ACTIONS", COLORS_16M),
    ("GITHUB_ACTIONS", COLORS_16M),
    ("GITLAB_CI", COLORS_256),
    ("TRAVIS", COLORS_256),
];

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `/^con[0-9]*x[0-9]/`
fn is_sized_console(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("con") else { return false };
    let rest = rest.trim_start_matches(|digit: char| digit.is_ascii_digit());
    rest.strip_prefix('x').is_some_and(|rest| rest.starts_with(|digit: char| digit.is_ascii_digit()))
}

fn has_16_colors(name: &str) -> bool {
    ["ansi", "color", "linux", "direct"].iter().any(|part| name.contains(part))
        || ["rxvt", "screen", "xterm", "vt100", "vt220"].iter().any(|prefix| name.starts_with(prefix))
        || is_sized_console(name)
}

/// TeamCity supports colors from 9.1: `/^(9\.(0*[1-9]\d*)\.|\d{2,}\.)/`
fn teamcity_has_colors(version: &str) -> bool {
    let Some((major, rest)) = version.split_once('.') else { return false };
    if major == "9" {
        return rest
            .split_once('.')
            .is_some_and(|(minor, _)| all_digits(minor) && minor.bytes().any(|byte| byte != b'0'));
    }
    major.len() >= 2 && all_digits(major)
}

/// Whether the environment sets a color depth whatever the stream is.
pub(crate) fn forced(environment: &BTreeMap<String, String>) -> bool {
    environment.contains_key("FORCE_COLOR")
}

/// The color depth of a terminal, in bits, for a guest with this environment.
pub(crate) fn color_depth(environment: &BTreeMap<String, String>) -> u8 {
    let get = |name: &str| environment.get(name).map(String::as_str);
    // JavaScript's truthiness: a variable set to nothing does not count.
    let filled = |name: &str| get(name).filter(|value| !value.is_empty());

    if let Some(force) = get("FORCE_COLOR") {
        return match force {
            "" | "1" | "true" => COLORS_16,
            "2" => COLORS_256,
            "3" => COLORS_16M,
            _ => COLORS_2,
        };
    }
    if filled("NODE_DISABLE_COLORS").is_some() || filled("NO_COLOR").is_some() || get("TERM") == Some("dumb") {
        return COLORS_2;
    }
    if filled("TMUX").is_some() {
        return COLORS_16M;
    }
    // Azure DevOps
    if get("TF_BUILD").is_some() && get("AGENT_NAME").is_some() {
        return COLORS_16;
    }
    if get("CI").is_some() {
        if let Some((_, colors)) = CI_VARIABLES.iter().find(|(name, _)| get(name).is_some()) {
            return *colors;
        }
        return if get("CI_NAME") == Some("codeship") { COLORS_256 } else { COLORS_2 };
    }
    if let Some(version) = get("TEAMCITY_VERSION") {
        return if teamcity_has_colors(version) { COLORS_16 } else { COLORS_2 };
    }
    match get("TERM_PROGRAM") {
        Some("iTerm.app") => {
            let old = filled("TERM_PROGRAM_VERSION")
                .is_none_or(|version| ["0.", "1.", "2."].iter().any(|major| version.starts_with(major)));
            return if old { COLORS_256 } else { COLORS_16M };
        }
        Some("HyperTerm" | "MacTerm") => return COLORS_16M,
        Some("Apple_Terminal") => return COLORS_256,
        _ => {}
    }
    if matches!(get("COLORTERM"), Some("truecolor" | "24bit")) {
        return COLORS_16M;
    }
    if let Some(terminal) = filled("TERM") {
        if terminal.contains("truecolor") {
            return COLORS_16M;
        }
        if terminal.starts_with("xterm-256") {
            return COLORS_256;
        }
        let terminal = terminal.to_lowercase();
        if let Some(colors) = known_terminal(&terminal) {
            return colors;
        }
        if has_16_colors(&terminal) {
            return COLORS_16;
        }
    }
    if filled("COLORTERM").is_some() { COLORS_16 } else { COLORS_2 }
}

#[cfg(test)]
mod tests {
    use super::color_depth;

    // Expected values are what Node's `tty.WriteStream.prototype.getColorDepth` returns.
    #[test]
    fn color_depth_matches_node() {
        let cases: &[(&[(&str, &str)], u8)] = &[
            (&[], 1),
            (&[("TERM", "foo")], 1),
            (&[("TERM", "xterm")], 4),
            (&[("TERM", "vt220")], 4),
            (&[("TERM", "screen-256color")], 4),
            (&[("TERM", "xterm-256color")], 8),
            (&[("TERM", "xterm-kitty")], 24),
            (&[("TERM", "XTERM-256color")], 4),
            (&[("TERM", "mosh")], 24),
            (&[("TERM", "con80x25")], 4),
            (&[("TERM", "conx")], 1),
            (&[("TERM", "xterm-truecolor")], 24),
            (&[("TERM", "dumb"), ("COLORTERM", "truecolor")], 1),
            (&[("COLORTERM", "24bit")], 24),
            (&[("COLORTERM", "yes")], 4),
            (&[("NO_COLOR", ""), ("TERM", "xterm")], 4),
            (&[("NO_COLOR", "1"), ("TERM", "xterm")], 1),
            (&[("NODE_DISABLE_COLORS", "1"), ("TERM", "xterm")], 1),
            (&[("TMUX", "1")], 24),
            (&[("TMUX", "")], 1),
            (&[("TF_BUILD", ""), ("AGENT_NAME", "")], 4),
            (&[("CI", "")], 1),
            (&[("CI", "1"), ("GITHUB_ACTIONS", "")], 24),
            (&[("CI", "1"), ("TRAVIS", "1")], 8),
            (&[("CI", "1"), ("CI_NAME", "codeship")], 8),
            (&[("TEAMCITY_VERSION", "9.1.0")], 4),
            (&[("TEAMCITY_VERSION", "9.0.5")], 1),
            (&[("TEAMCITY_VERSION", "9.05.1")], 4),
            (&[("TEAMCITY_VERSION", "8.1")], 1),
            (&[("TEAMCITY_VERSION", "2021.1")], 4),
            (&[("TEAMCITY_VERSION", "x10.1")], 1),
            (&[("TERM_PROGRAM", "iTerm.app")], 8),
            (&[("TERM_PROGRAM", "iTerm.app"), ("TERM_PROGRAM_VERSION", "2.9")], 8),
            (&[("TERM_PROGRAM", "iTerm.app"), ("TERM_PROGRAM_VERSION", "3.1")], 24),
            (&[("TERM_PROGRAM", "HyperTerm")], 24),
            (&[("TERM_PROGRAM", "Apple_Terminal")], 8),
            (&[("TERM_PROGRAM", "other"), ("TERM", "linux")], 4),
            (&[("FORCE_COLOR", ""), ("NO_COLOR", "1")], 4),
            (&[("FORCE_COLOR", "2")], 8),
            (&[("FORCE_COLOR", "3")], 24),
            (&[("FORCE_COLOR", "0"), ("TERM", "xterm")], 1),
        ];
        for (environment, expected) in cases {
            let variables = environment.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect();
            assert_eq!(color_depth(&variables), *expected, "{environment:?}");
        }
    }
}
