export default defineAppConfig({
    docus: {
        locale: 'en',
    },
    github: {
        branch: 'main',
        name: 'insight-ts',
        owner: 'liry24',
        rootDir: 'apps/docs',
        url: 'https://github.com/liry24/insight-ts',
    },
    header: {
        title: 'Insight.ts',
    },
    navigation: {
        sub: 'header',
    },
    seo: {
        description:
            'Runtime-neutral TypeScript SDK for typed Metric queries across Providers, with explicit quality, diagnostics, validated events, and History.',
        title: 'Insight.ts',
        titleTemplate: '%s | Insight.ts',
    },
    ui: {
        colors: {
            primary: 'zinc',
            neutral: 'zinc',
        },
        icons: {
            arrowDown: 'mingcute:arrow-down-line',
            arrowLeft: 'mingcute:arrow-left-line',
            arrowRight: 'mingcute:arrow-right-line',
            arrowUp: 'mingcute:arrow-up-line',
            caution: 'mingcute:warning-fill',
            check: 'mingcute:check-fill',
            chevronDoubleLeft: 'mingcute:arrows-left-line',
            chevronDoubleRight: 'mingcute:arrows-right-line',
            chevronDown: 'mingcute:down-line',
            chevronLeft: 'mingcute:left-line',
            chevronRight: 'mingcute:right-line',
            chevronUp: 'mingcute:up-line',
            close: 'mingcute:close-line',
            copy: 'mingcute:copy-2-line',
            copyCheck: 'mingcute:copy-2-fill',
            dark: 'mingcute:moon-fill',
            ellipsis: 'mingcute:more-1-fill',
            error: 'mingcute:close-circle-fill',
            external: 'mingcute:arrow-right-up-line',
            file: 'mingcute:file-fill',
            folder: 'mingcute:folder-fill',
            folderOpen: 'mingcute:folder-open-fill',
            hash: 'mingcute:hashtag-fill',
            info: 'mingcute:information-fill',
            light: 'mingcute:sun-fill',
            loading: 'svg-spinners:ring-resize',
            menu: 'mingcute:menu-fill',
            panelClose: 'mingcute:layout-leftbar-close-fill',
            panelOpen: 'mingcute:layout-leftbar-open-fill',
            search: 'mingcute:search-line',
            success: 'mingcute:check-circle-fill',
            system: 'mingcute:monitor-fill',
            tip: 'mingcute:bulb-2-fill',
            warning: 'mingcute:alert-fill',
        },
        button: {
            slots: { base: 'cursor-pointer' },
        },
        dropdownMenu: {
            slots: { item: 'cursor-pointer' },
        },
        navigationMenu: {
            slots: { link: 'cursor-pointer' },
        },
        prose: {
            codePreview: {
                slots: { code: '[&>div>pre]:whitespace-pre [&>div>pre]:wrap-normal' },
            },
        },
        tabs: {
            slots: { trigger: 'cursor-pointer' },
        },
    },
})
