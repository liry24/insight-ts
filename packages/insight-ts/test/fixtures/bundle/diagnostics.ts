import { formatDiagnostic, insightDiagnostics } from 'insight-ts/diagnostics'

Object.assign(globalThis, {
    __insightBundleFixture: formatDiagnostic(insightDiagnostics.INSIGHT_Q2006()),
})
