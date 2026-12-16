import { warningDiagnostic } from 'insight-ts/diagnostics'

// One helper alone: Core and the Providers must tree-shake away.
Object.assign(globalThis, {
    __insightBundleFixture: warningDiagnostic({ code: 'INSIGHT_W6001', message: 'Sampled' }),
})
