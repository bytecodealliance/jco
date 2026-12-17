import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Reports stable WASI releases that js-component-bindgen does not map to a shim, or
// whose stable WIT differs from the WIT vendored in the shim that implements them.
// Releases that change nothing for us are not reported. Run it locally to print the
// report; on a pull request it also maintains one comment.
//
// Dependency-free so CI can run it from the trusted base revision. Files from the
// pull request (under SOURCE_DIR) are only read as data, and only validated
// versions from them reach the comment.
const MARKER = '<!-- js-component-bindgen-wasi-versions -->';
const REPOSITORY = 'WebAssembly/WASI';
const SHIMS = ['preview2', 'preview3'];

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

/** Order `major.minor.patch` versions. */
const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** Versions in the same track are semver-compatible: `0.3.1` is in `0.3`, `1.2.0` is in `1`. */
function track(version) {
    const [major, minor] = version.split('.');
    return major === '0' ? `0.${minor}` : major;
}

/** Keep the newest stable release of each track. */
function latestReleases(tags) {
    const latest = new Map();
    for (const tag of tags) {
        const version = tag.match(/^v(\d+\.\d+\.\d+)$/)?.[1];
        if (version && compare(version, latest.get(track(version)) ?? '0.0.0') > 0) {
            latest.set(track(version), version);
        }
    }
    return [...latest.values()].sort(compare);
}

/** List the WASI packages whose imports at `version` have no mapping for its track. */
function unmappedPackages(version, keys) {
    // The unversioned wildcards are the preview2 mappings.
    if (track(version) === '0.2') {
        return [];
    }
    const packages = keys.map((key) => key.match(/^wasi:([a-z-]+)\/\*$/)?.[1]).filter((name) => name && name !== 'io');
    if (packages.length === 0) {
        throw new Error('no WASI mappings found in cli-imports.tsv');
    }
    return packages.filter((name) => {
        const prefix = `wasi:${name}/*@`;
        return !keys.some(
            (key) =>
                key.startsWith(prefix) && !key.includes('-', prefix.length) && track(key.slice(prefix.length)) === track(version),
        );
    });
}

/**
 * Reduce WIT to its stable API: drop comments, versions and `@unstable` items.
 *
 * @param {string} source
 * @returns {string} one token per line
 */
function stableApi(source) {
    const tokens = source
        .replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')
        .replace(/@(since|deprecated)\([^)]*\)/g, '')
        .replace(/@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?/g, '')
        .match(/@unstable\([^)]*\)|[\w%:/-]+|\S/g);
    const stable = [];
    for (let i = 0; i < tokens.length; i++) {
        if (!tokens[i].startsWith('@unstable')) {
            stable.push(tokens[i]);
            continue;
        }
        // Skip the gated item, which ends with `;` or, unless it is a `use`, its closing brace.
        const isUse = tokens[i + 1] === 'use';
        for (let depth = 0; ++i < tokens.length; ) {
            if (tokens[i] === '{') {
                depth++;
            } else if (tokens[i] === '}') {
                depth--;
            }
            if (depth === 0 && (tokens[i] === ';' || (tokens[i] === '}' && !isUse))) {
                break;
            }
        }
    }
    return stable.join('\n');
}

/** Read `<root>/<package>/<subdir>/*.wit` as a map from `<package>/<file>` to its stable API. */
async function readWit(root, subdir = '.') {
    const files = new Map();
    for (const name of await readdir(root)) {
        const dir = join(root, name, subdir);
        const entries = await readdir(dir).catch(() => []);
        for (const file of entries.filter((entry) => entry.endsWith('.wit'))) {
            files.set(`${name}/${file}`, stableApi(await readFile(join(dir, file), 'utf8')));
        }
    }
    if (files.size === 0) {
        throw new Error(`no WIT files found in ${root}`);
    }
    return files;
}

/** List the files of a WASI release whose stable API differs from the vendored WIT. */
async function changedFiles(version, vendored) {
    const dir = await mkdtemp(join(tmpdir(), 'wasi-'));
    try {
        const archive = execFileSync('gh', ['api', `repos/${REPOSITORY}/tarball/v${version}`], {
            maxBuffer: 64 * 1024 * 1024,
            timeout: 60_000,
        });
        execFileSync('tar', ['-xz', '-C', dir, '--strip-components=1'], { input: archive });
        const released = await readWit(join(dir, 'proposals'), 'wit');
        return [...new Set([...released.keys(), ...vendored.keys()])]
            .filter((file) => released.get(file) !== vendored.get(file))
            .sort();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** Describe what has to be done for a release, if anything. */
async function findActions(version, { keys, shims }) {
    const release = `[WASI ${version}](https://github.com/${REPOSITORY}/releases/tag/v${version})`;
    const actions = [];
    const unmapped = unmappedPackages(version, keys);
    if (unmapped.length > 0) {
        actions.push(
            `- ${release} has no import mappings for ${unmapped.map((name) => `\`${name}\``).join(', ')}. ` +
                'Add them in `packages/jco-transpile/src/wasi-shims.ts`, then run `node packages/jco-transpile/scripts/sync-cli-imports.mjs`.',
        );
    }
    const shim = shims.find((shim) => track(shim.version) === track(version));
    if (shim && compare(shim.version, version) < 0) {
        const files = await changedFiles(version, shim.wit);
        if (files.length > 0) {
            actions.push(
                `- ${release} changes the stable API that \`${shim.name}-shim\` implements from ${shim.version}, in ` +
                    `${files.map((file) => `\`${file}\``).join(', ')}. ` +
                    `Run \`cargo xtask update-wasi ${shim.name} ${version}\` and implement what changed.`,
            );
        }
    }
    return actions;
}

/** Build the report, and whether nothing has to be done. */
function buildReport(actions) {
    const current = actions.length === 0;
    const body = [
        MARKER,
        '### js-component-bindgen WASI versions',
        '',
        ...(current ? ['The latest WASI releases need no changes.'] : actions),
        '',
        'This is advisory and does not block merging.',
    ].join('\n');
    return { body, current };
}

/** Create the comment when there is something to do; afterwards keep it up to date. */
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
const keys = tsv.split(/\r?\n/).map((line) => line.split('\t', 1)[0]);
const shims = await Promise.all(
    SHIMS.map(async (name) => {
        const wit = `packages/${name}-shim/wit`;
        const version = (await read(`${wit}/world.wit`)).match(/wasi:cli\/command@(\d+\.\d+\.\d+);/)?.[1];
        if (!version) {
            throw new Error(`could not read the WASI version of ${name}-shim`);
        }
        return { name, version, wit: await readWit(join(SOURCE_DIR, wit, 'deps')) };
    }),
);
const tags = gh([`repos/${REPOSITORY}/releases?per_page=100`]).map((release) => release.tag_name);
const actions = [];
for (const version of latestReleases(tags)) {
    actions.push(...(await findActions(version, { keys, shims })));
}
const report = buildReport(actions);

console.log(report.body);
if (GITHUB_STEP_SUMMARY) {
    await appendFile(GITHUB_STEP_SUMMARY, `${report.body}\n`);
}
if (GITHUB_EVENT_PATH) {
    updateComment(report, JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8')), GITHUB_REPOSITORY);
}
