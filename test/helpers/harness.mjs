import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const TOOLS_STUB = 'data:text/javascript,' + encodeURIComponent(
  'export const defineTool = (definition) => definition',
)
const LLM_STUB = 'data:text/javascript,' + encodeURIComponent(
  'export const createUserMessage = ({ content, source }) => ({ role: "user", content, source })',
)

let hooksRegistered = false
let pluginPromise

/** Load the production plugin while stubbing only the two Host peer modules. */
function loadPlugin() {
  if (pluginPromise === undefined) {
    if (!hooksRegistered) {
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@deepseek-ai/dsh-tools') {
            return { url: TOOLS_STUB, shortCircuit: true }
          }
          if (specifier === '@deepseek-ai/dsh-llm') {
            return { url: LLM_STUB, shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
      })
      hooksRegistered = true
    }
    pluginPromise = import(pathToFileURL(join(REPO_ROOT, 'index.js')).href)
  }
  return pluginPromise
}

/** Create an isolated temporary project and return cleanup helpers. */
export async function makeProject({ markMemory = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-project-test-'))
  if (markMemory) await mkdir(join(dir, '.dsh', 'project', 'entries'), { recursive: true })
  return {
    dir,
    async dispose() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** Build the smallest fake Cordis context that the production plugin consumes. */
export async function createHarness(cwd, config = {}, options = {}) {
  const plugin = await loadPlugin()
  const tools = new Map()
  const commands = new Map()
  const listeners = new Map()
  const routes = new Map()
  const logs = { info: [], warn: [] }
  const messages = []
  const session = {
    id: options.sessionId ?? 'session-test',
    cwd,
    header: { cwd },
    messages,
    deriveMessages() {
      return messages
    },
  }
  const agent = { id: session.id, session }
  const resources = new Map()
  const services = new Map([
    [
      'webServer',
      {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    ],
  ])
  const ctx = {
    logger: {
      info: (...args) => logs.info.push(args),
      warn: (...args) => logs.warn.push(args),
    },
    effect(fn) {
      const dispose = fn()
      resources.set(fn, dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    on(event, handler) {
      const handlers = listeners.get(event) ?? []
      handlers.push(handler)
      listeners.set(event, handlers)
      return () => {}
    },
    inject(_dependencies, callback) {
      callback()
    },
    get(name) {
      return services.get(name)
    },
    workingDirectory: {
      get(target) {
        return target.cwd
      },
      async set(target, nextCwd) {
        target.cwd = nextCwd
        return nextCwd
      },
    },
    sessions: {
      get(id) {
        return id === session.id ? session : undefined
      },
    },
    agents: {
      get(id) {
        return id === session.id ? agent : undefined
      },
      async create() {
        throw new Error('agents.create is not configured in this test harness')
      },
    },
  }

  plugin.apply(ctx, config)

  async function executeTool(name, args) {
    const definition = tools.get(name)
    if (definition === undefined) throw new Error(`tool not registered: ${name}`)
    return definition.execute(args, { agent, signal: new AbortController().signal })
  }

  function executeCommand(name, rawInput = '') {
    const definition = commands.get(name)
    if (definition === undefined) throw new Error(`command not registered: ${name}`)
    return definition.handler({ agent, session, rawInput, signal: new AbortController().signal })
  }

  function fire(event, ...args) {
    const handlers = listeners.get(event) ?? []
    return Promise.all(handlers.map((handler) => handler(...args)))
  }

  async function apiJson(path, query = {}) {
    const route = routes.get(path)
    if (route === undefined) throw new Error(`route not registered: ${path}`)
    let status = 200
    const headers = new Map()
    let raw = ''
    const url = new URL(path, 'http://localhost')
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const req = { url: `${url.pathname}${url.search}` }
    const res = {
      get statusCode() {
        return status
      },
      set statusCode(value) {
        status = value
      },
      setHeader(name, value) {
        headers.set(name.toLowerCase(), value)
      },
      end(chunk) {
        raw = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      },
    }
    await route.handler(req, res)
    return { status, headers, body: JSON.parse(raw) }
  }

  function dispose() {
    for (const resource of resources.values()) {
      if (typeof resource === 'function') resource()
    }
  }

  return {
    ctx,
    tools,
    commands,
    logs,
    listeners,
    routes,
    session,
    agent,
    executeTool,
    executeCommand,
    fire,
    apiJson,
    dispose,
  }
}
