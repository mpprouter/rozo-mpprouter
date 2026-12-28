/** OpenAI-compatible chat endpoint on top of this deployment's paid proxy. */
import { createChatCompletionsHandler } from './chat-completions-core'
import { handleProxy } from './proxy'

export * from './chat-completions-core'

export const handleChatCompletions = createChatCompletionsHandler((request, env, ctx) => handleProxy(request, env, ctx))
