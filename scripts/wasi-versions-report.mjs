import { execFileSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Compares the latest WASI releases with the versions js-component-bindgen maps
// and the WIT the shims are generated from. Run it locally to print the report;
// on a pull request it also maintains one comment.
//
// Dependency-free so CI can run it from the trusted base revision. Files from the
// pull request (under SOURCE_DIR) are only read as data, and only validated
// versions from them reach the comment.
const MARKER = '<!-- js-component-bindgen-wasi-versions -->';
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
const SHIMS = ['preview2-shim', 'preview3-shim'];

/** Call the GitHub API through the `gh` CLI, sending `body` as JSON when given. */
function gh(args, body) {
    const output = execFileSync('gh', ['api', ...args, ...(body ? ['--input', '-'] : [])], {
        encoding: 'utf8',
        input: body && JSON.stringify(body),
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
    });
    return JSON.parse(output);
}

/** Order versions by semver precedence; release candidates sort before their release. */
function compare(a, b) {
    const [[coreA, preA], [coreB, preB]] = [a, b].map((v) => [v.split('-', 1)[0], v.split('-').slice(1).join('-')]);
    const options = { numeric: true };
    return (
        coreA.localeCompare(coreB, 'en', options) ||
        Number(!preA) - Number(!preB) ||
        preA.localeCompare(preB, 'en', options)
    );
}

/** Versions in the same track are semver-compatible: `0.3.1` is in `0.3`, `1.2.0` is in `1`. */
function track(version) {
    const [major, minor] = version.split('.');
    return major === '0' ? `0.${minor}` : major;
}

const isStable = (version) => !version.includes('-');

/** Keep the newest stable release of each track, and its newest release candidate if that is newer still. */
function currentReleases(tags) {
    const versions = tags
        .map((tag) => tag.match(new RegExp(`^v(${VERSION})$`))?.[1])
        .filter(Boolean)
        .sort(compare);
    return [...new Set(versions.map(track))].flatMap((name) => {
        const inTrack = versions.filter((version) => track(version) === name);
        return [...new Set([inTrack.findLast(isStable), inTrack.at(-1)])].filter(Boolean);
    });
}

/** List the WASI packages for which `version` would not reach the right shim. */
function unmappedPackages(version, keys) {
    // The unversioned wildcards are the preview2 mappings, which any 0.2 version may use.
    if (track(version) === '0.2') {
        return [];
    }
    const packages = keys.map((key) => key.match(/^wasi:([a-z-]+)\/\*$/)?.[1]).filter((name) => name && name !== 'io');
    if (packages.length === 0) {
        throw new Error('no WASI mappings found in cli-imports.tsv');
    }
    return packages.filter((name) => {
        const prefix = `wasi:${name}/*@`;
        const mapped = keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
        // Mirrors `map_import` in js-component-bindgen: release candidates only match exactly.
        return !mapped.some(
            (key) => key === version || (isStable(version) && isStable(key) && track(key) === track(version)),
        );
    });
}

/** Build the report, and whether everything is up to date. */
function buildReport({ releases, keys, shims }) {
    let current = true;
    const rows = releases.map((version) => {
        const unmapped = unmappedPackages(version, keys);
        const shim = shims.find((shim) => track(shim.version) === track(version));
        const behind = shim && isStable(version) && compare(shim.version, version) < 0;
        current &&= unmapped.length === 0 && !behind;
        return `| ${[
            `[${version}](https://github.com/WebAssembly/WASI/releases/tag/v${version})`,
            unmapped.length ? `❌ missing ${unmapped.join(', ')}` : '✅',
            shim ? `${behind ? '⚠️' : '✅'} \`${shim.name}\` uses ${shim.version}` : '❌ no shim',
        ].join(' | ')} |`;
    });
    const body = [
        MARKER,
        '### js-component-bindgen WASI versions',
        '',
        current ? 'The latest WASI releases are included.' : 'The latest WASI releases are not fully included.',
        '',
        '| Latest release | Import mappings | Shim WIT |',
        '| --- | --- | --- |',
        ...rows,
        ...(current
            ? []
            : [
                  '',
                  '- Missing mappings: update `packages/jco-transpile/src/wasi-shims.ts`, then run `node packages/jco-transpile/scripts/sync-cli-imports.mjs`.',
                  '- Older shim WIT: raise the version in `packages/jco/test/fixtures/p{2,3}/wit/world.wit`, run `scripts/update-wasi-p{2,3}.sh`, and implement anything new.',
              ]),
        '',
        'This is advisory and does not block merging.',
    ].join('\n');
    return { body, current };
}

/** Create the comment when something is missing; afterwards keep it up to date. */
function updateComment({ body, current }, event, repo) {
    const pr = event.pull_request;
    // Fork tokens are read-only: the job summary remains available without a comment.
    if (pr.head.repo?.full_name !== repo) {
        return;
    }
    const comments = gh(['--paginate', '--slurp', `repos/${repo}/issues/${pr.number}/comments?per_page=100`]).flat();
    const existing = comments.find(
        (comment) => comment.user?.login === 'github-actions[bot]' && comment.body?.includes(MARKER),
    );
    if (existing) {
        gh(['-X', 'PATCH', `repos/${repo}/issues/comments/${existing.id}`], { body });
    } else if (!current) {
        gh(['-X', 'POST', `repos/${repo}/issues/${pr.number}/comments`], { body });
    }
}

const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, SOURCE_DIR = '.' } = process.env;
const read = (path) => readFile(join(SOURCE_DIR, path), 'utf8');

const tsv = await read('crates/js-component-bindgen/src/config/cli-imports.tsv');
const shims = await Promise.all(
    SHIMS.map(async (name) => {
        const types = await read(`packages/${name}/types/wasi-cli-command.d.ts`);
        const version = types.match(new RegExp(`^// world wasi:cli/command@(${VERSION})$`, 'm'))?.[1];
        if (!version) {
            throw new Error(`could not read the WASI version of ${name}`);
        }
        return { name, version };
    }),
);
const tags = gh(['repos/WebAssembly/WASI/releases?per_page=100']).map((release) => release.tag_name);
const report = buildReport({
    releases: currentReleases(tags),
    keys: tsv.split(/\r?\n/).map((line) => line.split('\t', 1)[0]),
    shims,
});

console.log(report.body);
if (GITHUB_STEP_SUMMARY) {
    await appendFile(GITHUB_STEP_SUMMARY, `${report.body}\n`);
}
if (GITHUB_EVENT_PATH) {
    updateComment(report, JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8')), GITHUB_REPOSITORY);
}
