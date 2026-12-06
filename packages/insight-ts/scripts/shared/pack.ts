import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

export function bunCache(): string {
    return new TextDecoder().decode(Bun.spawnSync([process.execPath, 'pm', 'cache']).stdout).trim()
}

export function tempEnv(
    temporary: string,
    base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
    return {
        ...base,
        BUN_TMPDIR: temporary,
        TEMP: temporary,
        TMP: temporary,
        TMPDIR: temporary,
    }
}

export async function run(
    command: readonly string[],
    cwd: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
    const child = Bun.spawn([...command], { cwd, env, stderr: 'pipe', stdout: 'pipe' })
    const [code, stderr, stdout] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
        new Response(child.stdout).text(),
    ])
    if (code !== 0) throw new Error(`${command.join(' ')} failed\n${stderr || stdout}`)
    return stdout
}

export async function packTarball(packageRoot: string, destination: string): Promise<string> {
    const packed = await run(
        [
            process.execPath,
            'pm',
            'pack',
            '--destination',
            destination,
            '--ignore-scripts',
            '--quiet',
        ],
        packageRoot,
    )
    const filename = basename(packed.trim())
    if (!filename.endsWith('.tgz')) throw new Error('bun pm pack did not report a tarball')
    return join(destination, filename)
}

export async function installConsumer(options: {
    cache: string
    dependencies: readonly string[]
    directory: string
    env: Readonly<Record<string, string | undefined>>
    name: string
    tarball: string
}): Promise<void> {
    await mkdir(options.directory, { recursive: true })
    await Bun.write(
        join(options.directory, 'package.json'),
        JSON.stringify({ name: options.name, private: true, type: 'module' }),
    )
    await run(
        [
            process.execPath,
            'add',
            options.tarball,
            ...options.dependencies,
            '--backend=copyfile',
            '--cache-dir',
            options.cache,
            '--ignore-scripts',
        ],
        options.directory,
        options.env,
    )
}
