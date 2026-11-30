import { version } from '$app/env';
import { edgeCache, type PageStore } from '#lib/server/edge-cache.js';
import { getRecommendations, getTrending } from '#lib/server/tmdb/index.js';
import { isThinTitle, relatedTitles } from '#lib/domain/discoverability.js';
import { uniqueBy } from '#lib/domain/media.js';
import { titlePath } from '#lib/format/title-url.js';
import type { MediaResult } from '#lib/types.js';
import type { RequestHandler } from './$types';

/**
 * The public surface: the home page, the two legal ones, and the titles a
 * crawler can actually reach by following links.
 *
 * Not every title — there are a million of them, and a sitemap URL that no page
 * links to is one Google leaves unknown. So it lists the first page of trending,
 * which the home page renders as links, and each of those titles' "More like
 * this" row, which their pages render as links. Everything else is found the
 * same way, one link at a time.
 *
 * Everything still private (a list), a redirect (sign-in) or a proxy (the API)
 * stays out: listing those would spend crawl budget to have each one rejected.
 *
 * Built from the request origin so a move to a custom domain needs no edit here.
 */
const CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400';

/** When the legal pages last changed: the date each one states at its top. */
const LEGAL_UPDATED = '2026-09-20';

/** Path, when it last changed if known, how often to re-read it, and its weight. */
interface Entry {
	path: string;
	lastmod?: string;
	changefreq: string;
	priority: string;
}

/**
 * The titles linked from the home page and from their own pages.
 *
 * Thin titles are left out because their pages are `noindex`, and submitting a
 * page that refuses the index is an error in Search Console.
 *
 * A sitemap that fails is worse than a short one: a crawler reads a 500 as "come
 * back later" and may stop trusting the file. So a TMDB outage costs the title
 * entries and nothing else, and one failed row costs only that row. `complete`
 * is false then, so the short version is not kept for a day.
 */
async function reachableTitles(): Promise<{ titles: MediaResult[]; complete: boolean }> {
	try {
		const trending = (await getTrending(1)).results.filter((item) => !isThinTitle(item));
		const rows = await Promise.allSettled(
			trending.map(async (item) =>
				relatedTitles(await getRecommendations(item.mediaType, item.tmdbId), item)
			)
		);
		const related = rows.flatMap((row) => (row.status === 'fulfilled' ? row.value : []));
		return {
			titles: [...trending, ...related],
			complete: rows.every((row) => row.status === 'fulfilled')
		};
	} catch (err) {
		console.error('Sitemap trending fetch failed:', err);
		return { titles: [], complete: false };
	}
}

function render(origin: string, titles: MediaResult[]): string {
	// No `lastmod` where nothing records a change: a date that moves every day
	// teaches Google to ignore them all.
	const pages: Entry[] = [
		{ path: '/', changefreq: 'daily', priority: '1.0' },
		{ path: '/terms', lastmod: LEGAL_UPDATED, changefreq: 'yearly', priority: '0.3' },
		{ path: '/privacy', lastmod: LEGAL_UPDATED, changefreq: 'yearly', priority: '0.3' }
	];
	const titleEntries: Entry[] = titles.map((item) => ({
		path: titlePath(item),
		changefreq: 'weekly',
		priority: '0.6'
	}));

	const entries = uniqueBy([...pages, ...titleEntries], (entry) => entry.path)
		.map(({ path, lastmod, changefreq, priority }) =>
			[
				'	<url>',
				`		<loc>${origin}${path}</loc>`,
				...(lastmod ? [`		<lastmod>${lastmod}</lastmod>`] : []),
				`		<changefreq>${changefreq}</changefreq>`,
				`		<priority>${priority}</priority>`,
				'	</url>'
			].join('\n')
		)
		.join('\n');

	return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;
}

async function readCache(store: PageStore | undefined, key: Request) {
	try {
		return await store?.match(key);
	} catch (err) {
		console.error('Sitemap cache lookup failed:', err);
	}
}

async function writeCache(store: PageStore | undefined, key: Request, response: Response) {
	try {
		await store?.put(key, response);
	} catch (err) {
		console.error('Sitemap cache write failed:', err);
	}
}

/**
 * Building it parses 21 TMDB responses, which alone can pass the free plan's
 * 10 ms of CPU. A Worker's `s-maxage` is not applied for it, so it stores the
 * file itself. The key leaves the query out: no parameter can force a rebuild.
 */
export const GET: RequestHandler = async ({ url }) => {
	const store = edgeCache();
	const key = new Request(`${url.origin}/sitemap.xml?build=${version}`);

	const cached = await readCache(store, key);
	// Copied because a cached response's headers are immutable, and the hooks add theirs.
	if (cached) return new Response(cached.body, cached);

	const { titles, complete } = await reachableTitles();
	const response = new Response(render(url.origin, titles), {
		headers: {
			'content-type': 'application/xml; charset=utf-8',
			'cache-control': complete ? CACHE_CONTROL : 'no-store'
		}
	});
	if (complete) await writeCache(store, key, response.clone());
	return response;
};
