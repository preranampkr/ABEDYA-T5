import Anthropic from '@anthropic-ai/sdk'

/**
 * SANDESH text composition. A deterministic template is always built first from
 * verified facts. Claude may rephrase it for clarity; the result is accepted only
 * if it passes validateComposition, otherwise the template is used. The text is
 * never what authorizes an action: the executor's policies and guards do that.
 */
export interface CompositionRequest {
  template: string
  audience: 'citizen' | 'public'
  mustInclude: string[]
  facts: Record<string, string | number | null>
}

export interface Composition {
  body: string
  composedBy: 'template' | 'llm'
}

export interface Composer {
  compose(request: CompositionRequest): Promise<Composition>
}

export const templateComposer: Composer = {
  async compose(request) {
    return { body: request.template, composedBy: 'template' }
  },
}

/** Every number and required identifier in the text must come from the facts or the template. */
export function validateComposition(body: string, request: CompositionRequest): string[] {
  const problems: string[] = []
  if (body.trim().length === 0 || body.length > 600) problems.push('length must be 1-600 characters')
  for (const required of request.mustInclude) {
    if (!body.includes(required)) problems.push(`missing required fact "${required}"`)
  }
  const allowed = new Set(
    [request.template, ...Object.values(request.facts).map((value) => String(value ?? ''))]
      .join(' ')
      .match(/\d+(?:\.\d+)?/g) ?? [],
  )
  for (const number of body.match(/\d+(?:\.\d+)?/g) ?? []) {
    if (!allowed.has(number)) problems.push(`number ${number} is not in the verified facts`)
  }
  return problems
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { body: { type: 'string' } },
  required: ['body'],
  additionalProperties: false,
} as const

/** Claude-backed composer. Enabled only when ABHEDYA_SANDESH_LLM=claude; falls back to the template on any problem. */
export function createClaudeComposer(client = new Anthropic()): Composer {
  return {
    async compose(request) {
      try {
        const response = await client.beta.messages.create({
          model: 'claude-opus-5-5',
          max_tokens: 2048,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'low', format: { type: 'json_schema', schema: OUTPUT_SCHEMA } },
          system:
            'You rewrite emergency status messages for an Indian disaster-response service. ' +
            'Keep every fact exactly as given; never add facts, numbers, places, times or promises. ' +
            'Keep incident identifiers and place names verbatim. Plain, calm language; at most 3 sentences.',
          messages: [
            {
              role: 'user',
              content:
                `Audience: ${request.audience}\nVerified facts: ${JSON.stringify(request.facts)}\n` +
                `Message to rewrite:\n${request.template}`,
            },
          ],
        })
        if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') return templateComposer.compose(request)
        const text = response.content.find((block) => block.type === 'text')
        if (!text || text.type !== 'text') return templateComposer.compose(request)
        const parsed = JSON.parse(text.text) as { body?: unknown }
        const body = typeof parsed.body === 'string' ? parsed.body.trim() : ''
        if (validateComposition(body, request).length > 0) return templateComposer.compose(request)
        return { body, composedBy: 'llm' }
      } catch {
        return templateComposer.compose(request)
      }
    },
  }
}
