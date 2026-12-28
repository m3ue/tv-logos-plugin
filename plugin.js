// TV Logos: fills in channel logos from the open-source tv-logo/tv-logos or K-yzu/Logos
// repositories, served through the jsDelivr CDN.

const DEFAULT_GITHUB_REPO = 'tv-logo/tv-logos';
const DEFAULT_KYZU_REPO = 'K-yzu/Logos';
const CACHE_FILE = 'matches.json';
const CACHE_VERSION = 6;
const LOG_BATCH_SIZE = 100;
const PAGE_SIZE = 1000;
const WRITE_BATCH_SIZE = 500;

// Non-semantic filename tokens logo repositories use for variants, ignored only after
// exact filename matching has failed.
const LOGO_VARIANT_TOKENS = ['custom', 'hd', 'fhd', 'uhd', 'sd', '4k', '8k'];
const QUALITY_SUFFIXES = ['hd', 'fhd', 'uhd', 'sd', '4k', '8k'];

// Word boundaries that understand Unicode letters, as PHP's /u patterns do.
const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';
const HD_HINT = new RegExp(`${B}(hd|fhd|uhd|4k|8k|1080[pi]|720p)${E}`, 'iu');

// K-yzu/Logos top-level folders by country code. Regional affiliate folders (e.g. TV:US2)
// aren't indexed.
const KYZU_COUNTRY_FOLDERS = {
    us: 'TV:US',
    ca: 'TV:CA',
    gb: 'TV:UK',
    au: 'TV:AU',
    nz: 'TV:NZ',
};

// tv-logo/tv-logos folders by country code.
const COUNTRY_FOLDERS = {
    al: 'albania',
    dz: 'algeria',
    ar: 'argentina',
    au: 'australia',
    at: 'austria',
    be: 'belgium',
    ba: 'bosnia-and-herzegovina',
    br: 'brazil',
    bg: 'bulgaria',
    ca: 'canada',
    cn: 'china',
    hr: 'croatia',
    cz: 'czech-republic',
    dk: 'nordic/denmark',
    eg: 'egypt',
    ee: 'estonia',
    fi: 'nordic/finland',
    fr: 'france',
    de: 'germany',
    gr: 'greece',
    hu: 'hungary',
    in: 'india',
    ie: 'ireland',
    is: 'nordic/iceland',
    il: 'israel',
    it: 'italy',
    jp: 'japan',
    xk: 'kosovo',
    lv: 'latvia',
    lt: 'lithuania',
    lu: 'luxembourg',
    mk: 'north-macedonia',
    me: 'montenegro',
    mx: 'mexico',
    nl: 'netherlands',
    nz: 'new-zealand',
    ng: 'nigeria',
    no: 'nordic/norway',
    pl: 'poland',
    pt: 'portugal',
    ro: 'romania',
    ru: 'russia',
    sa: 'saudi-arabia',
    rs: 'serbia',
    sk: 'slovakia',
    si: 'slovenia',
    za: 'south-africa',
    kr: 'south-korea',
    es: 'spain',
    se: 'nordic/sweden',
    ch: 'switzerland',
    tr: 'turkey',
    ua: 'ukraine',
    ae: 'united-arab-emirates',
    gb: 'united-kingdom',
    us: 'united-states',
};

// tv-logo/tv-logos filename suffixes that differ from the country code.
const FILENAME_SUFFIXES = {
    gb: 'uk',
};

export function runAction(action, payload, ctx) {
    switch (action) {
        case 'health_check':
            return healthCheck(ctx);
        case 'enrich_logos':
            return enrichFromAction(payload, ctx);
        default:
            return ctx.failure(`Unsupported action [${action}].`);
    }
}

export function runHook(hook, payload, ctx) {
    if (hook !== 'playlist.synced') {
        return ctx.success(`Hook [${hook}] not handled by TV Logos.`);
    }

    const playlistId = Number.parseInt(payload.playlist_id ?? 0, 10) || 0;
    if (playlistId === 0) {
        return ctx.failure('Missing playlist_id in hook payload.');
    }

    const configured = ctx.settings.default_playlist_id;
    const watched = (Array.isArray(configured) ? configured : [configured])
        .filter((id) => id !== null && id !== undefined && id !== '' && id !== false)
        .map((id) => Number.parseInt(id, 10));

    if (watched.length === 0) {
        return ctx.success('No default playlist(s) configured - skipping automatic enrichment.');
    }
    if (!watched.includes(playlistId)) {
        return ctx.success(`Playlist #${playlistId} is not in the configured defaults - skipping.`);
    }

    return processPlaylist(playlistId, ctx);
}

/** The settings for the active logo source. */
function sourceConfig(settings) {
    const source = settings.logo_source === 'kyzu' ? 'kyzu' : 'tv-logo';
    if (source === 'kyzu') {
        const repo = String(settings.kyzu_github_repo ?? '').trim() || DEFAULT_KYZU_REPO;
        return {
            source,
            repo,
            cdnBase: `https://cdn.jsdelivr.net/gh/${repo}@main`,
            indexApiBase: `https://api.github.com/repos/${repo}/contents`,
            indexExtensions: ['png', 'gif'],
            countryFolders: KYZU_COUNTRY_FOLDERS,
            pingUrl: `https://cdn.jsdelivr.net/gh/${repo}@main/${rawurlencode('TV:US')}/${rawurlencode('ABC.png')}`,
        };
    }
    const repo = String(settings.github_repo ?? '').trim() || DEFAULT_GITHUB_REPO;
    return {
        source,
        repo,
        cdnBase: `https://cdn.jsdelivr.net/gh/${repo}@main/countries`,
        indexApiBase: `https://api.github.com/repos/${repo}/contents/countries`,
        indexExtensions: ['png'],
        countryFolders: COUNTRY_FOLDERS,
        pingUrl: `https://cdn.jsdelivr.net/gh/${repo}@main/countries/united-states/espn-us.png`,
    };
}

/** Pings the CDN and reports the cache's size. */
function healthCheck(ctx) {
    ctx.info('Checking logo source CDN reachability...');
    const config = sourceConfig(ctx.settings);

    let reachable = false;
    try {
        reachable = ctx.http.request({ method: 'HEAD', url: config.pingUrl, timeout: 10 }).ok;
    } catch {
        // CDN unreachable
    }

    const cache = loadCache(ctx, 0);

    return ctx.success('Health check complete.', {
        source: config.source,
        cdn_reachable: reachable,
        cdn_base: config.cdnBase,
        cached_entries: Object.keys(cache.matches ?? {}).length,
        supported_countries: Object.keys(config.countryFolders),
    });
}

/** The manual action, whose fields override the settings for this run. */
function enrichFromAction(payload, ctx) {
    const playlistId = Number.parseInt(payload.playlist_id ?? 0, 10) || 0;
    if (playlistId === 0) {
        return ctx.failure('Missing playlist_id in action payload.');
    }

    const overrides = {};
    for (const key of ['overwrite_existing', 'skip_vod', 'ignore_cache']) {
        if (payload[key] !== undefined && payload[key] !== null) {
            overrides[key] = truthy(payload[key]);
        }
    }

    return processPlaylist(playlistId, ctx, overrides);
}

/** Matches a logo to each of the playlist's channels and writes the ones found. */
function processPlaylist(playlistId, ctx, overrides = {}) {
    const settings = ctx.settings;

    // country_code is a multi-select since 1.0.9; older installs may still hold a string.
    const countrySetting = settings.country_code ?? 'us';
    let countryCodes = [
        ...new Set(
            (Array.isArray(countrySetting) ? countrySetting : [countrySetting])
                .map((code) => String(code ?? '').trim().toLowerCase())
                .filter((code) => code !== ''),
        ),
    ];
    if (countryCodes.length === 0) {
        countryCodes = ['us'];
    }

    const overwriteExisting = overrides.overwrite_existing ?? truthy(settings.overwrite_existing ?? false);
    const skipVod = overrides.skip_vod ?? truthy(settings.skip_vod ?? true);
    const ignoreCache = overrides.ignore_cache ?? false;
    const cacheTtlDays = Number.parseInt(settings.cache_ttl_days ?? 7, 10) || 0;
    const dryRun = ctx.dryRun;
    const normalization = buildNormalizationConfig(settings);
    const config = sourceConfig(settings);

    const repoCacheKey = normalizeRepoCacheKey(config.repo);
    const cache = loadCache(ctx, cacheTtlDays);
    let cacheChanged = false;

    const countries = [];
    const skippedCodes = [];
    for (const countryCode of countryCodes) {
        const folder = config.countryFolders[countryCode];
        if (folder === undefined) {
            skippedCodes.push(countryCode);
            continue;
        }

        const indexKey = `index:${repoCacheKey}:${countryCode}`;
        let index;
        if (!ignoreCache && cache[indexKey] && typeof cache[indexKey] === 'object' && !Array.isArray(cache[indexKey])) {
            index = cache[indexKey];
        } else {
            index = collectIndexEntries(ctx, config, folder);
            if (Object.keys(index).length > 0) {
                cache[indexKey] = index;
                cacheChanged = true;
            }
        }

        const size = Object.keys(index).length;
        if (size > 0) {
            ctx.info(`Loaded index of ${size} known logos for ${folder}.`);
        } else if (config.source === 'kyzu') {
            ctx.info(`Logo index unavailable for ${folder} - no matches can be made for this country.`);
        } else {
            ctx.info(`Logo index unavailable for ${folder} - falling back to per-channel CDN HEAD checks (slower).`);
        }

        countries.push({
            code: countryCode,
            folder,
            index,
            byBasename: buildBasenameIndex(index),
            kyzuCompactIndex: config.source === 'kyzu' ? buildKyzuCompactIndex(index) : {},
        });
    }

    if (skippedCodes.length > 0) {
        ctx.info(`Skipping unsupported country code(s) for source [${config.source}]: ${skippedCodes.join(', ')}.`);
    }
    if (countries.length === 0) {
        return ctx.failure(
            `No usable country code(s) for source [${config.source}]. Supported codes: ${Object.keys(config.countryFolders).join(', ')}.`,
        );
    }

    const filter = { playlist_id: playlistId, enabled: true };
    if (skipVod) {
        filter.is_vod = false;
    }
    if (!overwriteExisting) {
        filter.missing = 'logo';
    }
    const channels = listChannels(ctx, filter);
    const total = channels.length;

    if (total === 0) {
        return ctx.success('No channels require logo enrichment.', { matched: 0, skipped: 0, total: 0 });
    }

    ctx.info(`Processing ${total} channel(s) for playlist #${playlistId} [country=${countries.map((c) => c.code).join(',')}${dryRun ? ', dry_run' : ''}].`);

    let matched = 0;
    let unmatched = 0;
    let cacheHits = 0;
    let cacheMisses = 0;
    let processed = 0;
    let batchMatched = {};
    let batchUnmatched = [];
    let batchStart = 1;
    let pending = [];

    const flushBatch = () => {
        ctx.info(
            `Channels ${batchStart}-${processed}: ${Object.keys(batchMatched).length} matched, ${batchUnmatched.length} unmatched.`,
            { matched: batchMatched, unmatched: batchUnmatched },
        );
        batchMatched = {};
        batchUnmatched = [];
        batchStart = processed + 1;
    };
    const flushWrites = () => {
        if (pending.length > 0) {
            ctx.channels.updateMany(pending);
            pending = [];
        }
    };

    for (const channel of channels) {
        const displayName = String(channel.title_custom ?? channel.title ?? channel.name_custom ?? channel.name ?? '').trim();
        if (displayName === '') {
            continue;
        }

        processed++;
        const normalizedName = normalizeChannelName(displayName, normalization);
        let logoUrl = null;

        // Each configured country in order; the first match wins. Each country keeps its own
        // cache entry (misses included), so later runs skip countries already ruled out.
        for (const country of countries) {
            const cacheKey = `${repoCacheKey}:${country.code}:${normalizedName.toLowerCase()}`;
            let candidate;
            if (!ignoreCache && Object.prototype.hasOwnProperty.call(cache.matches, cacheKey)) {
                candidate = cache.matches[cacheKey] || null;
                cacheHits++;
            } else {
                candidate = resolveLogoUrl(ctx, config, normalizedName, country);
                cache.matches[cacheKey] = candidate ?? '';
                cacheChanged = true;
                cacheMisses++;
            }

            if (candidate !== null) {
                logoUrl = candidate;
                break;
            }
        }

        if (logoUrl !== null) {
            matched++;
            batchMatched[displayName] = logoUrl;
            if (!dryRun && (channel.logo ?? '') !== logoUrl) {
                pending.push({ id: channel.id, logo: logoUrl });
                if (pending.length >= WRITE_BATCH_SIZE) {
                    flushWrites();
                }
            }
        } else {
            unmatched++;
            batchUnmatched.push(displayName);
        }

        if (processed % LOG_BATCH_SIZE === 0) {
            flushBatch();
            ctx.heartbeat(Math.floor((processed / total) * 100));
        }
    }

    if (Object.keys(batchMatched).length > 0 || batchUnmatched.length > 0) {
        flushBatch();
    }
    flushWrites();

    if (cacheChanged && !dryRun) {
        saveCache(ctx, cache);
    }

    return ctx.success(`${matched} of ${total} channel(s) matched${dryRun ? ' (dry run - no changes written)' : ''}.`, {
        matched,
        unmatched,
        total,
        cache_hits: cacheHits,
        cache_misses: cacheMisses,
        country_codes: countries.map((c) => c.code),
        dry_run: dryRun,
        ignore_cache: ignoreCache,
    });
}

/** Every channel matching the filter, a page at a time. */
function listChannels(ctx, filter) {
    const channels = [];
    let afterId = 0;
    for (;;) {
        const page = ctx.channels.list({ ...filter, after_id: afterId, limit: PAGE_SIZE });
        channels.push(...page);
        if (page.length < PAGE_SIZE) {
            return channels;
        }
        afterId = page[page.length - 1].id;
    }
}

/**
 * A logo URL for the channel name in one country: from the index across every subfolder
 * (preferring HD folders for HD channels), else, without an index, CDN HEAD checks.
 */
function resolveLogoUrl(ctx, config, channelName, country) {
    const hasIndex = Object.keys(country.index).length > 0;
    if (config.source === 'kyzu') {
        return hasIndex ? resolveKyzuLogoUrl(config, channelName, country.folder, country.kyzuCompactIndex) : null;
    }

    const slugs = unique([slugify(channelName, false), slugify(channelName, true)].filter((slug) => slug !== ''));
    if (slugs.length === 0) {
        return null;
    }

    const suffix = FILENAME_SUFFIXES[country.code] ?? country.code;
    const filenames = buildFilenamesForSlugs(slugs, suffix);

    if (hasIndex) {
        return (
            resolveFromIndex(config, filenames, channelName, country.folder, country.byBasename) ??
            compactIndexMatch(config, slugs, suffix, country.folder, channelName, country.index)
        );
    }

    for (const folder of preferredQualityFolders(channelName)) {
        for (const filename of filenames) {
            const url = buildLogoUrl(config, country.folder, folder === '' ? filename : `${folder}/${filename}`);
            if (urlExists(ctx, url)) {
                return url;
            }
        }
    }

    return null;
}

/**
 * The CDN URL for a logo, each path segment encoded on its own: K-yzu/Logos folder names
 * hold characters (`:`) a URL path can't carry as they are.
 */
function buildLogoUrl(config, countryFolder, relativePath) {
    const fullPath = `${trimChars(countryFolder, '/')}/${relativePath}`;
    return `${config.cdnBase}/${fullPath.split('/').map(rawurlencode).join('/')}`;
}

/**
 * K-yzu/Logos filenames are channel names without a country suffix ("ABC HD.png"), so they
 * match by compact (hyphen-free) slug.
 */
function resolveKyzuLogoUrl(config, channelName, countryFolder, compactIndex) {
    const keys = unique(
        [slugify(channelName, true).replaceAll('-', ''), slugify(channelName, false).replaceAll('-', '')].filter((key) => key !== ''),
    );
    const hdPreferred = HD_HINT.test(channelName);

    for (const key of keys) {
        const paths = compactIndex[key];
        if (!paths) {
            continue;
        }
        if (paths.length === 1) {
            return buildLogoUrl(config, countryFolder, paths[0]);
        }

        // Root-level files over nested affiliate and variant folders
        const rootPaths = paths.filter((path) => !path.includes('/'));
        const candidates = rootPaths.length > 0 ? rootPaths : paths;
        for (const path of candidates) {
            const isHd = new RegExp(`${B}hd${E}`, 'iu').test(filenameStem(path));
            if (isHd === hdPreferred) {
                return buildLogoUrl(config, countryFolder, path);
            }
        }

        return buildLogoUrl(config, countryFolder, candidates[0]);
    }

    return null;
}

/** Compact basename (no extension, no hyphens) to its paths, for K-yzu/Logos. */
function buildKyzuCompactIndex(index) {
    const map = {};
    for (const relativePath of Object.keys(index)) {
        const stem = filenameStem(relativePath);
        for (const stripQualityTags of [true, false]) {
            const key = slugify(stem, stripQualityTags).replaceAll('-', '');
            if (key !== '') {
                (map[key] ??= []).push(relativePath);
            }
        }
    }
    for (const key of Object.keys(map)) {
        map[key] = unique(map[key]);
    }
    return map;
}

/** Basename to its paths, built once a run. */
function buildBasenameIndex(index) {
    const byBasename = {};
    for (const relativePath of Object.keys(index)) {
        (byBasename[basename(relativePath).toLowerCase()] ??= []).push(relativePath);
    }
    return byBasename;
}

/** Looks the candidate filenames up in every subfolder, preferring HD folders for HD channels. */
function resolveFromIndex(config, filenames, channelName, countryFolder, byBasename) {
    const hdPreferred = HD_HINT.test(channelName);

    for (const filename of filenames) {
        const paths = byBasename[filename.toLowerCase()];
        if (!paths) {
            continue;
        }
        if (paths.length === 1) {
            return buildLogoUrl(config, countryFolder, paths[0]);
        }

        let hdMatch = null;
        let rootMatch = null;
        for (const path of paths) {
            if (path.includes('/hd/') || path.startsWith('hd/')) {
                hdMatch ??= path;
            } else if (!path.includes('/')) {
                rootMatch ??= path;
            }
        }

        if (hdPreferred && hdMatch !== null) {
            return buildLogoUrl(config, countryFolder, hdMatch);
        }
        if (rootMatch !== null) {
            return buildLogoUrl(config, countryFolder, rootMatch);
        }
        return buildLogoUrl(config, countryFolder, paths[0]);
    }

    return null;
}

/** The candidate filenames for the slugs, in the order they're tried. */
function buildFilenamesForSlugs(slugs, suffix) {
    const filenames = [];
    for (const slug of slugs) {
        filenames.push(`${slug}-${suffix}.png`, `${slug}.png`);

        const parts = slug.split('-');
        const lastPart = parts[parts.length - 1];
        if (parts.length > 1 && !/^\d+$/.test(lastPart) && !QUALITY_SUFFIXES.includes(lastPart)) {
            const shortened = parts.slice(0, -1).join('-');
            if (shortened !== '') {
                filenames.push(`${shortened}-${suffix}.png`);
            }
        }
    }
    return unique(filenames);
}

function preferredQualityFolders(channelName) {
    return HD_HINT.test(channelName) ? ['hd', ''] : ['', 'hd'];
}

/**
 * The fallback: hyphens stripped from both sides, so hyphenation differences still match
 * ("sport1" and "sport-1-de.png").
 */
function compactIndexMatch(config, slugs, countrySuffix, countryFolder, channelName, index) {
    const suffixes = [`-${countrySuffix}.png`, '.png'];
    const qualityFolders = preferredQualityFolders(channelName);
    const tiers = buildCompactMatchCandidateTiers(slugs);
    const paths = Object.keys(index);

    for (const channelSlugs of tiers) {
        for (const preferredFolder of qualityFolders) {
            for (const relativePath of paths) {
                const base = basename(relativePath);
                const suffix = suffixes.find((candidate) => base.endsWith(candidate));
                if (suffix === undefined) {
                    continue;
                }

                const folder = dirname(relativePath);
                const isHdPath = folder === 'hd' || folder.endsWith('/hd');
                if ((preferredFolder === 'hd') !== isHdPath) {
                    continue;
                }

                const indexCandidates = buildCompactMatchCandidates([base.slice(0, -suffix.length)]);
                for (const channelCandidate of channelSlugs) {
                    for (const indexCandidate of indexCandidates) {
                        if (indexCandidate === channelCandidate || isSafeCompactSuffixMatch(indexCandidate, channelCandidate)) {
                            return buildLogoUrl(config, countryFolder, relativePath);
                        }
                    }
                }
            }
        }
    }

    return null;
}

function buildCompactMatchCandidateTiers(slugs) {
    const primary = [];
    for (const slug of slugs) {
        const trimmed = trimChars(slug, '-');
        if (trimmed !== '') {
            primary.push(trimmed.replaceAll('-', ''));
            break;
        }
    }

    const secondary = buildCompactMatchCandidates(slugs).filter((candidate) => !primary.includes(candidate));

    return [unique(primary.filter(Boolean)), unique(secondary.filter(Boolean))].filter((tier) => tier.length > 0);
}

function buildCompactMatchCandidates(slugs) {
    const candidates = [];
    for (const slug of slugs) {
        const trimmed = trimChars(slug, '-');
        if (trimmed === '') {
            continue;
        }
        candidates.push(trimmed.replaceAll('-', ''), stripVariantTokensForMatch(trimmed));
    }
    return unique(candidates.filter(Boolean));
}

function stripVariantTokensForMatch(slug) {
    return slug
        .split('-')
        .filter((token) => token !== '' && !LOGO_VARIANT_TOKENS.includes(token))
        .join('');
}

function isSafeCompactSuffixMatch(indexCandidate, channelCandidate) {
    if (channelCandidate.length < 8 || indexCandidate.length <= channelCandidate.length) {
        return false;
    }
    return indexCandidate.endsWith(channelCandidate);
}

/**
 * The logo files (by the source's extensions) in a country folder and its subfolders, from
 * the GitHub contents API: lowercase relative path to true. Empty when it can't be read.
 */
function collectIndexEntries(ctx, config, path, prefix = '') {
    try {
        const requestPath = path.split('/').map(rawurlencode).join('/');
        const response = ctx.http.get(`${config.indexApiBase}/${requestPath}`, {
            timeout: 15,
            headers: { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'tv-logos-plugin/2.0' },
        });
        if (!response.ok) {
            return {};
        }

        let entries = {};
        const items = response.json();
        for (const item of Array.isArray(items) ? items : []) {
            if (!item || typeof item !== 'object') {
                continue;
            }
            const type = String(item.type ?? '');
            const name = String(item.name ?? '');
            if (type === 'file' && config.indexExtensions.includes(extension(name))) {
                entries[(prefix + name).toLowerCase()] = true;
                continue;
            }
            if (type === 'dir' && name !== '') {
                entries = { ...entries, ...collectIndexEntries(ctx, config, trimChars(`${path}/${name}`, '/'), `${prefix}${name}/`) };
            }
        }
        return entries;
    } catch {
        return {};
    }
}

function urlExists(ctx, url) {
    try {
        return ctx.http.request({ method: 'HEAD', url, timeout: 8 }).ok;
    } catch {
        return false;
    }
}

/**
 * A channel name as a hyphenated tv-logo filename slug: camelCase split, lowercased, quality
 * tags and bracketed text dropped, & as "and", + as "plus", then only letters and digits.
 */
function slugify(name, stripQualityTags = true) {
    // "ProSieben" to "Pro Sieben", before lowercasing
    let slug = name.replace(/(?<=[a-z])(?=[A-Z])/g, ' ').toLowerCase();

    if (stripQualityTags) {
        // "HDraw", "FHD Low", "HEVC" and the like
        slug = slug.replace(new RegExp(`${B}(hd|fhd|uhd|4k|8k|sd|1080[pi]|720p|hevc|h\\.?264|h\\.?265)\\s*(raw|low|high)?${E}`, 'giu'), '');
    }

    // Transport and source terms, always. "sat" before a digit ("SAT.1") stays.
    slug = slug.replace(new RegExp(`${B}(cable|sat(?:ellite)?(?![.\\s]*\\d)|terrestrial|dvb[tcsh]?|iptv|ott|fta|stream|linear)${E}`, 'giu'), '');

    slug = slug
        .replace(/[([{][^)\]}]*[)\]}]/g, '')
        .replaceAll('&', ' and ')
        .replaceAll('.', ' ')
        .replaceAll('+', ' plus ')
        .replace(/[^\p{L}\p{N}\s]/gu, '')
        .trim()
        .replace(/\s+/g, ' ')
        .replaceAll(' ', '-')
        .replace(/-+/g, '-');

    return trimChars(slug, '-');
}

/** The match cache, or an empty one when it's missing, unreadable, too old or expired. */
function loadCache(ctx, cacheTtlDays) {
    const empty = { version: CACHE_VERSION, cached_at: new Date().toISOString(), matches: {} };
    try {
        const data = ctx.files.readJson(CACHE_FILE);
        if (!data || typeof data !== 'object' || !data.matches || (data.version ?? 1) < CACHE_VERSION) {
            return empty;
        }
        if (Array.isArray(data.matches)) {
            data.matches = {};
        }
        if (cacheTtlDays > 0 && data.cached_at) {
            const ageDays = (Date.now() - Date.parse(data.cached_at)) / 86_400_000;
            if (!(ageDays < cacheTtlDays)) {
                return empty;
            }
        }
        return data;
    } catch {
        return empty;
    }
}

function saveCache(ctx, cache) {
    try {
        ctx.files.write(CACHE_FILE, JSON.stringify(cache, null, 4));
    } catch {
        // Not fatal: without a cache, the next run checks the CDN again.
    }
}

function normalizeRepoCacheKey(repo) {
    const normalized = repo.trim().toLowerCase().replace(/[^a-z0-9_./-]+/g, '_');
    return normalized !== '' ? normalized : DEFAULT_GITHUB_REPO;
}

function buildNormalizationConfig(settings) {
    const enabled = truthy(settings.normalize_channel_names ?? false);
    const lines = (value) =>
        String(value ?? '')
            .trim()
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '');

    return {
        enabled,
        stripUnicode: enabled && truthy(settings.normalize_strip_unicode ?? true),
        stripRaw: enabled && truthy(settings.normalize_strip_raw ?? true),
        stripProviderInfo: enabled && truthy(settings.normalize_strip_provider_info ?? true),
        providerTerms: lines(settings.normalize_provider_terms),
        stripQualityExtras: enabled && truthy(settings.normalize_strip_quality_extras ?? true),
        customPatterns: lines(settings.normalize_custom_patterns).map(phpRegex).filter((pattern) => pattern !== null),
    };
}

const UNICODE_MAP = {
    // Superscripts
    '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9', '⁺': '+', '⁻': '-',
    // Subscripts
    '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
    // Small-caps Latin
    'ᴀ': 'A', 'ʙ': 'B', 'ᴄ': 'C', 'ᴅ': 'D', 'ᴇ': 'E', 'ꜰ': 'F', 'ɢ': 'G', 'ʜ': 'H', 'ɪ': 'I', 'ᴊ': 'J',
    'ᴋ': 'K', 'ʟ': 'L', 'ᴍ': 'M', 'ɴ': 'N', 'ᴏ': 'O', 'ᴘ': 'P', 'ꞯ': 'Q', 'ʀ': 'R', 'ꜱ': 'S', 'ᴛ': 'T',
    'ᴜ': 'U', 'ᴠ': 'V', 'ᴡ': 'W', 'ʏ': 'Y', 'ᴢ': 'Z',
};

/** Cleans a channel name before it's slugged, by the enabled normalization rules in order. */
function normalizeChannelName(name, config) {
    if (!config.enabled) {
        return name;
    }

    if (config.stripUnicode) {
        name = Array.from(name, (char) => UNICODE_MAP[char] ?? char).join('');
    }
    if (config.stripRaw) {
        name = name.replace(new RegExp(`${B}(HD|FHD|UHD|SD)\\s*raw${E}`, 'giu'), '$1');
    }
    if (config.stripProviderInfo) {
        name = name.replace(new RegExp(`${B}(Cable|Sat(?:ellite)?(?![.\\s]*\\d)|Terrestrial|DVB[TCSH]?|IPTV|OTT|FTA|Stream|Linear)${E}`, 'giu'), '');
        if (config.providerTerms.length > 0) {
            const terms = config.providerTerms.map(escapeRegExp).join('|');
            name = name.replace(new RegExp(`${B}(${terms})${E}`, 'giu'), '');
        }
    }
    if (config.stripQualityExtras) {
        name = name.replace(new RegExp(`${B}(HD|FHD|UHD|SD)\\s*(Low|High)${E}`, 'giu'), '$1');
    }
    for (const pattern of config.customPatterns) {
        name = name.replace(pattern, '');
    }

    return name.replace(/\s{2,}/g, ' ').trim();
}

/**
 * A PHP-style pattern from the settings ("/foo/i") as a global RegExp, or null when it
 * isn't one JavaScript can run.
 */
function phpRegex(line) {
    const delimiter = line[0];
    if (/[\p{L}\p{N}\s\\]/u.test(delimiter)) {
        return null;
    }
    const closing = { '(': ')', '[': ']', '{': '}', '<': '>' }[delimiter] ?? delimiter;
    const end = line.lastIndexOf(closing);
    if (end <= 0) {
        return null;
    }
    const source = line.slice(1, end);
    const modifiers = line.slice(end + 1);
    if (!/^[imsxuU]*$/.test(modifiers)) {
        return null;
    }
    const flags = `g${[...new Set(modifiers.replace(/[xU]/g, '').split(''))].join('')}`;
    try {
        return new RegExp(source, flags);
    } catch {
        return null;
    }
}

// PHP's rawurlencode: RFC 3986, so ! ' ( ) * are encoded too.
function rawurlencode(value) {
    return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function escapeRegExp(value) {
    // Only the characters a Unicode-mode pattern lets be escaped
    return value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function unique(values) {
    return [...new Set(values)];
}

function truthy(value) {
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

function trimChars(value, char) {
    let start = 0;
    let end = value.length;
    while (start < end && value[start] === char) start++;
    while (end > start && value[end - 1] === char) end--;
    return value.slice(start, end);
}

function basename(path) {
    const slash = path.lastIndexOf('/');
    return slash === -1 ? path : path.slice(slash + 1);
}

function dirname(path) {
    const slash = path.lastIndexOf('/');
    return slash === -1 ? '' : path.slice(0, slash);
}

function filenameStem(path) {
    const base = basename(path);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
}

function extension(name) {
    const dot = name.lastIndexOf('.');
    return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}
