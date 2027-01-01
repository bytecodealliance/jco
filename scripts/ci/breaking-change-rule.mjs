import { existsSync, readdirSync, readFileSync } from 'node:fs';

const REPO_ROOT = new URL('../../', import.meta.url);

// Lines that read as a breaking change marker, however they are spelled or decorated. Prose that
// wraps to a line starting with "breaking change" is not one, unless it is in capitals.
const MARKERS = [/^[\s>#*_-]*breaking(?:[ -]changes?)?[*_]*\s*[:#]/i, /^[\s>#*_-]*BREAKING[ -]CHANGES?\b/];
const FOOTER = /^BREAKING[ -]CHANGE: \S/;
// A footer can directly follow another footer, such as `Signed-off-by: ...`.
const TRAILER = /^[A-Za-z][\w-]*(?:: | #)\S/;
const BREAKING_HEADER = /^\w+(?:\([^)]*\))?!:/;
const COMMIT_PARSER = /^\s*\{ message = '([^']+)'(.*)\}/gm;

/** Read the commit title patterns that the release notes of any project include. */
function readReleaseNotePatterns() {
    return ['crates', 'packages'].flatMap((parent) =>
        readdirSync(new URL(`${parent}/`, REPO_ROOT)).flatMap((project) => {
            const config = new URL(`${parent}/${project}/cliff.toml`, REPO_ROOT);
            if (!existsSync(config)) {
                return [];
            }
            return [...readFileSync(config, 'utf8').matchAll(COMMIT_PARSER)]
                .filter(([, , options]) => !options.includes('skip = true'))
                .map(([, pattern]) => new RegExp(pattern));
        }),
    );
}

/**
 * commitlint rule that rejects a breaking change that git-cliff would leave out of the release notes.
 *
 * git-cliff ignores a misspelled footer, and drops a commit altogether if its footer is empty.
 */
export function breakingChangeInReleaseNotes({ raw }) {
    const lines = raw.trim().split(/\r?\n/);
    const [header] = lines;
    let breaking = BREAKING_HEADER.test(header);
    for (let i = 1; i < lines.length; i++) {
        if (!MARKERS.some((marker) => marker.test(lines[i]))) {
            continue;
        }
        if (!FOOTER.test(lines[i])) {
            return [false, `"${lines[i].trim()}" must be written as "BREAKING CHANGE: <description>"`];
        }
        if (lines[i - 1].trim() !== '' && (i === 1 || !TRAILER.test(lines[i - 1]))) {
            return [false, 'a BREAKING CHANGE footer must follow a blank line'];
        }
        breaking = true;
    }
    if (breaking && !readReleaseNotePatterns().some((pattern) => pattern.test(header))) {
        return [
            false,
            'a breaking change must have a type and project scope that release notes include (see cliff.toml)',
        ];
    }
    return [true];
}
