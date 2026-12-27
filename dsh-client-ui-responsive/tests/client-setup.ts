import { vi } from 'vitest'

// Route each platform key to the actual npm Client implementation, sharing
// React and the store with its consumers. No component is synthesized here.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => (await import('./published-client.ts')).publishedClient('primitives'))
vi.mock('@deepseek-ai/dsh-client-ui-dockkit', async () => (await import('./published-client.ts')).publishedClient('dockkit'))
vi.mock('@deepseek-ai/dsh-client-ui-slots', async () => (await import('./published-client.ts')).publishedClient('slots'))
