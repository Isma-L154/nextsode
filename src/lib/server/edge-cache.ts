/** The slice of the Cache API this needs, so tests can supply a fake. */
export interface PageStore {
	match(key: Request): Promise<Response | undefined>;
	put(key: Request, response: Response): Promise<void>;
}

/** Cloudflare's per-data-center cache; undefined in Node, which has none. */
export function edgeCache(): PageStore | undefined {
	// The DOM CacheStorage type hides the Workers-only default cache.
	return typeof caches !== 'undefined'
		? (caches as CacheStorage & { default: PageStore }).default
		: undefined;
}
