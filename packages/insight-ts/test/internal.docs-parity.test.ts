import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { insightDiagnostics } from '../src/diagnostics/index.ts'

describe('documentation parity', () => {
    it('documents every diagnostic code under its own heading, which docs links target', async () => {
        const page = await readFile(
            new URL('../../../apps/docs/content/8.errors/00.index.md', import.meta.url),
            'utf8',
        )
        // Headings become anchors such as #insight_q2002, the fragment of each `docs` URL.
        const headings = [...page.matchAll(/^### (INSIGHT_[A-Z]\d{4})$/gm)].map(([, code]) => code)

        expect(new Set(headings)).toEqual(new Set(Object.keys(insightDiagnostics)))
        expect(headings).toHaveLength(Object.keys(insightDiagnostics).length)
    })
})
