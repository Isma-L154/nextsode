import { afterEach, describe, expect, it, vi } from 'vitest';
import { tmdbFetch, TmdbNotFoundError } from './client';

function answer(status: number, body: string) {
	vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }));
}

const failure = () => tmdbFetch('/movie/1').catch((err: unknown) => err);

afterEach(() => vi.restoreAllMocks());

describe('tmdbFetch', () => {
	it('returns the parsed body of a successful answer', async () => {
		answer(200, '{"id":1}');

		expect(await tmdbFetch('/movie/1')).toEqual({ id: 1 });
	});

	it('tells a missing resource apart from a failure', async () => {
		answer(404, '{"success":false,"status_code":34}');

		expect(await failure()).toBeInstanceOf(TmdbNotFoundError);
	});

	// "Not found" is a permanent claim to a crawler, so one signal is not enough.
	it.each([
		[404, 'a proxy page'],
		[404, '{"status_code":7}'],
		[404, '{}'],
		[404, 'null'],
		[500, '{"status_code":34}'],
		[401, '{"status_code":7}'],
		[429, '{"status_code":25}'],
		[503, '']
	])('reports a %i saying %j as a failure', async (status, body) => {
		answer(status, body);

		const err = await failure();

		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(TmdbNotFoundError);
		expect((err as Error).message).toContain(String(status));
	});

	it('passes a network error through', async () => {
		const offline = new TypeError('fetch failed');
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(offline);

		expect(await failure()).toBe(offline);
	});
});
