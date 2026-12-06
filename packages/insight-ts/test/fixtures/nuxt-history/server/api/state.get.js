import { defineHandler } from 'nuxt/server'

import { delivered, executions } from '../insight.config'

export default defineHandler(() => ({ delivered, executions }))
