import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmdb = vi.hoisted(() => ({
	getDetails: vi.fn(),
	getRecommendations: vi.fn(),
	TmdbNotFoundError: class extends Error {}
}));
vi.mock('#lib/server/tmdb/index.js', () => tmdb);
vi.mock('#lib/server/rate-limit.js', () => ({ enforceRateLimit: vi.fn() }));
vi.mock('#lib/server/watchlist/index.js', () => ({
	findSavedEntry: vi.fn(),
	watchlistActions: {}
}));

const { load } = await import('./+page.server');

const open = () =>
	Promise.resolve(
		load({
			params: { type: 'movie', slug: '1-dune' },
			parent: async () => ({ country: 'US' }),
			locals: { user: null }
		} as never)
	).catch((err: unknown) => err);

describe('title page', () => {
	let log: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		tmdb.getDetails.mockReset();
		tmdb.getRecommendations.mockReset().mockResolvedValue([]);
		log = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => vi.restoreAllMocks());

	it('answers 404 for a title TMDB says does not exist, and logs nothing', async () => {
		tmdb.getDetails.mockRejectedValue(new tmdb.TmdbNotFoundError());
		tmdb.getRecommendations.mockRejectedValue(new tmdb.TmdbNotFoundError());

		expect(await open()).toMatchObject({ status: 404 });
		expect(log).not.toHaveBeenCalled();
	});

	it('answers 502 when TMDB fails, and logs why', async () => {
		const outage = new Error('TMDB request failed with status 500');
		tmdb.getDetails.mockRejectedValue(outage);

		expect(await open()).toMatchObject({ status: 502 });
		expect(log).toHaveBeenCalledWith(expect.any(String), outage);
	});

	it('still renders the title when only its recommendations are missing', async () => {
		tmdb.getDetails.mockResolvedValue({ title: 'Dune', tmdbId: 1, mediaType: 'movie' });
		tmdb.getRecommendations.mockRejectedValue(new tmdb.TmdbNotFoundError());

		expect(await open()).toMatchObject({ details: { title: 'Dune' }, related: [] });
	});

	it('still logs recommendations that failed for another reason', async () => {
		tmdb.getDetails.mockResolvedValue({ title: 'Dune', tmdbId: 1, mediaType: 'movie' });
		const outage = new Error('TMDB request failed with status 500');
		tmdb.getRecommendations.mockRejectedValue(outage);

		expect(await open()).toMatchObject({ related: [] });
		expect(log).toHaveBeenCalledWith(expect.any(String), outage);
	});
});
