import { runTask } from 'nitropack/runtime'
import { defineHandler } from 'nuxt/server'

export default defineHandler(async (event) => {
    const { result } = await runTask('insight:history:sync', { payload: await event.req.json() })
    return result
})
