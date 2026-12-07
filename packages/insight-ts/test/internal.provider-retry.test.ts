import { describe, expect, it, vi } from 'vitest'

import { isProviderError } from '../src/core/index.ts'
import { fetchWithRetry } from '../src/providers/shared/fetch-with-retry.ts'

type TestFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

describe('provider read retries', () => {
    it('retries a 503 and returns the successful response', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            random: () => 0,
            sleep,
        })

        expect(await response.json()).toEqual({ ok: true })
        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(sleep).toHaveBeenCalledWith(125)
    })

    it('respects Retry-After for 429 responses', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockResolvedValueOnce(
                new Response(null, { headers: { 'retry-after': '2' }, status: 429 }),
            )
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, { sleep })

        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(sleep).toHaveBeenCalledWith(2000)
    })

    it('returns the response instead of waiting out an excessive Retry-After', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockResolvedValueOnce(
                new Response(null, { headers: { 'retry-after': '3600' }, status: 429 }),
            )
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            sleep,
        })

        expect(response.status).toBe(429)
        expect(fetcher).toHaveBeenCalledOnce()
        expect(sleep).not.toHaveBeenCalled()
    })

    it('honors Retry-After seconds and HTTP dates within the bound', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockResolvedValueOnce(
                new Response(null, { headers: { 'retry-after': ' 2 ' }, status: 503 }),
            )
            .mockResolvedValueOnce(
                new Response(null, {
                    headers: { 'retry-after': 'Thu, 01 Jan 1970 00:00:05 GMT' },
                    status: 503,
                }),
            )
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            now: () => 1000,
            sleep,
        })

        expect(response.ok).toBe(true)
        expect(sleep.mock.calls).toEqual([[2000], [4000]])
    })

    it('retries an attempt that times out and rejects invalid requests before fetching', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockImplementationOnce(
                (_input, init) =>
                    new Promise((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
                    }),
            )
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            random: () => 0,
            sleep,
            timeout: 1,
        })

        expect(response.ok).toBe(true)
        expect(fetcher).toHaveBeenCalledTimes(2)
        await expect(
            fetchWithRetry(fetcher, 'not a url', undefined, { provider: 'test' }),
        ).rejects.toMatchObject({ code: 'INSIGHT_C1002' })
        await expect(
            fetchWithRetry(fetcher, 'https://provider.test/read', {
                headers: { authorization: 'Bearer a\nb' },
            }),
        ).rejects.toMatchObject({ code: 'INSIGHT_C1002' })
        expect(fetcher).toHaveBeenCalledTimes(2)
    })

    it('aborts during backoff without another attempt', async () => {
        const controller = new AbortController()
        const reason = new Error('cancel retry')
        const fetcher = vi.fn<TestFetch>(async () => new Response(null, { status: 503 }))

        const response = fetchWithRetry(
            fetcher,
            'https://provider.test/read',
            { signal: controller.signal },
            { random: () => 0 },
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
        controller.abort(reason)

        await expect(response).rejects.toBe(reason)
        expect(fetcher).toHaveBeenCalledOnce()
    })

    it('retries fetch network failures but not application exceptions', async () => {
        const fetcher = vi
            .fn<TestFetch>()
            .mockRejectedValueOnce(new TypeError('network unavailable'))
            .mockResolvedValueOnce(Response.json({ ok: true }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            random: () => 0,
            sleep,
        })
        const applicationError = new Error('application failure')
        const applicationFetcher = vi.fn<TestFetch>(async () => {
            throw applicationError
        })

        expect(await response.json()).toEqual({ ok: true })
        expect(fetcher).toHaveBeenCalledTimes(2)
        expect(sleep).toHaveBeenCalledWith(125)
        await expect(
            fetchWithRetry(applicationFetcher, 'https://provider.test/read', undefined, { sleep }),
        ).rejects.toBe(applicationError)
        expect(applicationFetcher).toHaveBeenCalledOnce()
    })

    it('reports a network failure that outlasts the retries as a retryable ProviderError', async () => {
        const cause = new TypeError('network unavailable')
        const fetcher = vi.fn<TestFetch>(async () => Promise.reject(cause))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const failure: unknown = await fetchWithRetry(
            fetcher,
            'https://provider.test/read',
            undefined,
            { provider: 'cloudflare', sleep },
        ).catch((error: unknown) => error)

        expect(isProviderError(failure)).toBe(true)
        expect(failure).toMatchObject({
            cause,
            code: 'INSIGHT_P5002',
            provider: 'cloudflare',
            retryable: true,
        })
        expect(fetcher).toHaveBeenCalledTimes(3)
    })

    it('stops after two retries for continuous 503 responses', async () => {
        const fetcher = vi.fn<TestFetch>(async () => new Response(null, { status: 503 }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            sleep,
        })

        expect(response.status).toBe(503)
        expect(fetcher).toHaveBeenCalledTimes(3)
        expect(sleep).toHaveBeenCalledTimes(2)
    })

    it.each([400, 401])('does not retry permanent %s responses', async (status) => {
        const fetcher = vi.fn<TestFetch>(async () => new Response(null, { status }))
        const sleep = vi.fn<(milliseconds: number) => Promise<void>>(async () => {})

        const response = await fetchWithRetry(fetcher, 'https://provider.test/read', undefined, {
            sleep,
        })

        expect(response.status).toBe(status)
        expect(fetcher).toHaveBeenCalledOnce()
        expect(sleep).not.toHaveBeenCalled()
    })
})
