import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaResult } from '#lib/types.js';

const tmdb = vi.hoisted(() => ({ getTrending: vi.fn(), getRecommendations: vi.fn() }));
vi.mock('#lib/server/tmdb/index.js', () => tmdb);
const edge = vi.hoisted(() => ({ edgeCache: vi.fn() }));
vi.mock('#lib/server/edge-cache.js', () => edge);

const { GET } = await import('./+server');

function title(tmdbId: number, name: string, over: Partial<MediaResult> = {}): MediaResult {
	return {
		tmdbId,
		mediaType: 'movie',
		title: name,
		posterPath: `/${tmdbId}.jpg`,
		releaseDate: '2026-01-01',
		overview: 'A plot.',
		voteAverage: 7,
		...over
	};
}

async function request(url = 'https://nextsode.test/sitemap.xml') {
	return (await GET({ url: new URL(url) } as never)) as Response;
}

async function sitemap() {
	return (await request()).text();
}

function createStore() {
	const entries = new Map<string, Response>();
	return {
		match: vi.fn(async (key: Request) => entries.get(key.url)?.clone()),
		put: vi.fn(async (key: Request, response: Response) => {
			entries.set(key.url, response.clone());
		})
	};
}

const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);

describe('sitemap.xml', () => {
	beforeEach(() => {
		tmdb.getTrending.mockReset();
		tmdb.getRecommendations.mockReset();
		edge.edgeCache.mockReset();
	});

	afterEach(() => vi.restoreAllMocks());

	it('lists the static pages, trending and each trending title’s related row, once each', async () => {
		tmdb.getTrending.mockResolvedValue({
			results: [title(1, 'Dune'), title(2, 'Alien')],
			page: 1,
			hasMore: true
		});
		// Alien is both trending and related to Dune, and is listed once.
		tmdb.getRecommendations.mockImplementation(async (_type: string, id: number) =>
			id === 1 ? [title(2, 'Alien'), title(3, 'Arrival')] : [title(3, 'Arrival')]
		);

		const urls = locs(await sitemap());

		expect(urls).toEqual([
			'https://nextsode.test/',
			'https://nextsode.test/terms',
			'https://nextsode.test/privacy',
			'https://nextsode.test/title/movie/1-dune',
			'https://nextsode.test/title/movie/2-alien',
			'https://nextsode.test/title/movie/3-arrival'
		]);
		expect(new Set(urls).size).toBe(urls.length);
	});

	it('dates only the pages whose last change is known', async () => {
		tmdb.getTrending.mockResolvedValue({ results: [title(1, 'Dune')], page: 1, hasMore: false });
		tmdb.getRecommendations.mockResolvedValue([]);

		const entries = (await sitemap()).split('<url>').slice(1);
		const dated = entries.filter((entry) => entry.includes('<lastmod>'));

		expect(entries).toHaveLength(4);
		expect(dated.flatMap(locs)).toEqual([
			'https://nextsode.test/terms',
			'https://nextsode.test/privacy'
		]);
	});

	it('leaves out thin titles, whose pages are noindex', async () => {
		tmdb.getTrending.mockResolvedValue({
			results: [title(1, 'Dune'), title(4, 'Nothing', { overview: null, posterPath: null })],
			page: 1,
			hasMore: false
		});
		tmdb.getRecommendations.mockResolvedValue([]);

		expect(await sitemap()).not.toContain('4-nothing');
	});

	it('keeps the static pages and the other rows when TMDB fails', async () => {
		tmdb.getTrending.mockResolvedValue({
			results: [title(1, 'Dune'), title(2, 'Alien')],
			page: 1,
			hasMore: false
		});
		tmdb.getRecommendations.mockImplementation(async (_type: string, id: number) => {
			if (id === 1) throw new Error('TMDB down');
			return [title(3, 'Arrival')];
		});
		vi.spyOn(console, 'error').mockImplementation(() => {});

		expect(locs(await sitemap())).toContain('https://nextsode.test/title/movie/3-arrival');

		tmdb.getTrending.mockRejectedValue(new Error('TMDB down'));
		expect(locs(await sitemap())).toEqual([
			'https://nextsode.test/',
			'https://nextsode.test/terms',
			'https://nextsode.test/privacy'
		]);
	});

	describe('edge cache', () => {
		beforeEach(() => {
			tmdb.getTrending.mockResolvedValue({ results: [title(1, 'Dune')], page: 1, hasMore: false });
			tmdb.getRecommendations.mockResolvedValue([title(3, 'Arrival')]);
			vi.spyOn(console, 'error').mockImplementation(() => {});
		});

		it('answers a repeated request without asking TMDB again', async () => {
			const store = createStore();
			edge.edgeCache.mockReturnValue(store);
			const first = await sitemap();

			const second = await request();

			expect(await second.text()).toBe(first);
			expect(second.headers.get('content-type')).toBe('application/xml; charset=utf-8');
			expect(second.headers.get('cache-control')).toContain('s-maxage=86400');
			expect(tmdb.getTrending).toHaveBeenCalledOnce();
			expect(store.put).toHaveBeenCalledOnce();
		});

		it('shares one entry between query strings', async () => {
			edge.edgeCache.mockReturnValue(createStore());
			await sitemap();

			await request('https://nextsode.test/sitemap.xml?bust=1');

			expect(tmdb.getTrending).toHaveBeenCalledOnce();
		});

		it('keeps hosts apart, because the URLs inside name the host', async () => {
			edge.edgeCache.mockReturnValue(createStore());
			await sitemap();

			const other = await (await request('https://preview.example.test/sitemap.xml')).text();

			expect(other).toContain('https://preview.example.test/title/movie/1-dune');
		});

		it.each(['trending', 'related'])(
			'does not store a sitemap missing its %s titles',
			async (which) => {
				const store = createStore();
				edge.edgeCache.mockReturnValue(store);
				const failing = which === 'trending' ? tmdb.getTrending : tmdb.getRecommendations;
				failing.mockRejectedValue(new Error('TMDB down'));

				const response = await request();

				expect(response.status).toBe(200);
				expect(response.headers.get('cache-control')).toBe('no-store');
				expect(store.put).not.toHaveBeenCalled();
			}
		);

		it.each(['match', 'put'] as const)('still answers when %s fails', async (method) => {
			const store = createStore();
			store[method].mockRejectedValue(new Error('cache unavailable'));
			edge.edgeCache.mockReturnValue(store);

			const response = await request();

			expect(response.status).toBe(200);
			expect(await response.text()).toContain('/title/movie/3-arrival');
		});
	});
});
