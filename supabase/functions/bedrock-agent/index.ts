import 'https://deno.land/x/xhr@0.1.0/mod.ts';
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Mistral model IDs (open-weight, no Anthropic/OpenAI/Bedrock dependency)
const MODELS = {
  'claude-sonnet-4.5': 'mistral-large-latest',   // legacy alias kept so callers don't need to change
  'claude-sonnet-3.5': 'mistral-large-latest',
  'claude-haiku': 'mistral-small-latest',
  'devstral': 'devstral-medium-latest',
  'codestral': 'codestral-latest',
  'mistral-large': 'mistral-large-latest',
  'mistral-small': 'mistral-small-latest',
} as const;

type ModelName = keyof typeof MODELS;

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

const MISTRAL_API_KEY = Deno.env.get('MISTRAL_API_KEY');
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

async function callMistralStreaming(
  model: string,
  messages: ChatMessage[],
  systemPrompt: string,
  temperature: number = 0.7,
  maxTokens: number = 4096
): Promise<ReadableStream<Uint8Array>> {
  const endpoint = 'https://api.mistral.ai/v1/chat/completions';

  const body = JSON.stringify({
    model,
    messages: [{ role: 'system', content: systemPrompt }, ...messages],
    temperature,
    max_tokens: maxTokens,
    stream: true,
  });

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${MISTRAL_API_KEY}`,
    },
    body,
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Mistral API error: ${error}`);
  }

  return response.body!;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    if (!MISTRAL_API_KEY) {
      throw new Error('MISTRAL_API_KEY not configured');
    }

    const {
      messages,
      systemPrompt = 'You are AutoDidact, an expert autonomous coding agent.',
      model = 'claude-sonnet-4.5' as ModelName,
      temperature = 0.7,
      maxTokens = 4096,
      userId,
      taskId,
    } = await req.json();

    if (!messages || !Array.isArray(messages)) {
      throw new Error('Messages array required');
    }

    const modelId = MODELS[model as ModelName] || MODELS['claude-sonnet-4.5'];
    const startTime = Date.now();

    console.log(`[Mistral Agent] Using model: ${model} (${modelId})`);
    console.log(`[Mistral Agent] Processing ${messages.length} messages`);

    // Always respond as SSE — callers (process-task-bedrock) read this regardless of a stream flag
    const mistralStream = await callMistralStreaming(modelId, messages, systemPrompt, temperature, maxTokens);

    const reader = mistralStream.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    let totalTokensInput = Math.ceil(JSON.stringify(messages).length / 4);
    let totalTokensOutput = 0;
    let fullResponse = '';
    let buffer = '';

    const stream = new ReadableStream({
      async start(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr) continue;
              if (jsonStr === '[DONE]') continue;

              try {
                const data = JSON.parse(jsonStr);
                const delta = data?.choices?.[0]?.delta?.content;
                if (delta) {
                  fullResponse += delta;
                  totalTokensOutput += Math.ceil(delta.length / 4);
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify({ text: delta })}\n\n`));
                }
              } catch (e) {
                console.error('[Mistral Agent] Parse error:', e);
              }
            }
          }

          const latency = Date.now() - startTime;
          const costUsd = calculateCost(model as ModelName, totalTokensInput, totalTokensOutput);

          console.log(`[Mistral Agent] Completed in ${latency}ms`);
          console.log(`[Mistral Agent] Tokens: ${totalTokensInput} in, ${totalTokensOutput} out`);
          console.log(`[Mistral Agent] Cost: $${costUsd.toFixed(6)}`);

          if (userId && taskId && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
            try {
              const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
              const { error: metricsError } = await supabase.from('agent_performance_metrics').insert({
                user_id: userId,
                task_id: taskId,
                model_used: model,
                tokens_input: totalTokensInput,
                tokens_output: totalTokensOutput,
                cost_usd: costUsd,
                latency_ms: latency,
                success_rate: 100,
              });
              if (metricsError) console.error('Failed to store metrics:', metricsError);

              const { error: convError } = await supabase.from('conversation_memory').insert([
                { user_id: userId, task_id: taskId, role: 'user', content: messages[messages.length - 1]?.content || '' },
                { user_id: userId, task_id: taskId, role: 'assistant', content: fullResponse },
              ]);
              if (convError) console.error('Failed to store conversation:', convError);
            } catch (err) {
              console.error('Failed to store data:', err);
            }
          }

          controller.enqueue(encoder.encode(`data: [DONE]\n\n`));
          controller.close();
        } catch (error) {
          console.error('[Mistral Agent] Stream error:', error);
          controller.error(error);
        }
      },
    });

    return new Response(stream, {
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (error) {
    console.error('[Mistral Agent] Error:', error);
    return new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : 'Unknown error',
        details: error instanceof Error ? error.stack : undefined,
      }),
      {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      }
    );
  }
});

// Mistral pricing (approximate, per 1M tokens) — a fraction of Claude/Bedrock cost
function calculateCost(model: ModelName, inputTokens: number, outputTokens: number): number {
  const pricing = {
    'claude-sonnet-4.5': { input: 0.002, output: 0.006 }, // mistral-large-latest
    'claude-sonnet-3.5': { input: 0.002, output: 0.006 },
    'claude-haiku': { input: 0.0001, output: 0.0003 },    // mistral-small-latest
    'devstral': { input: 0.0004, output: 0.002 },
    'codestral': { input: 0.0003, output: 0.0009 },
    'mistral-large': { input: 0.002, output: 0.006 },
    'mistral-small': { input: 0.0001, output: 0.0003 },
  };

  const costs = pricing[model] || pricing['claude-sonnet-4.5'];
  return (inputTokens / 1000000) * costs.input + (outputTokens / 1000000) * costs.output;
}
