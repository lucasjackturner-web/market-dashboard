// The AI-written "why did it move?" paragraph.
//
// Uses the Anthropic Messages API. The model is given the index's move plus the
// same headlines the UI shows, and asked to connect them -- or to say plainly
// that the headlines don't explain the move, rather than inventing a cause.

import Anthropic from '@anthropic-ai/sdk';

const MODEL = 'claude-opus-5';

// A short answer, but thinking is on by default on this model and shares the
// max_tokens budget with the reply -- so leave real headroom or the prose gets
// cut off mid-sentence.
const MAX_TOKENS = 2000;

const SYSTEM_PROMPT = `You write short, factual market commentary for a dashboard.

You are given one stock index, how it moved today, and a few recent headlines.
Explain in 2-3 sentences why it likely moved.

Rules:
- Ground every claim in the headlines you were given. Do not introduce events,
  numbers, or company names that are not in them.
- If the headlines do not plausibly explain the move, say so plainly. That is a
  useful answer, not a failure.
- Never state a cause as certain. Markets are noisy; write "likely", "appears
  to", "may reflect".
- A move smaller than about 0.3% is normal daily drift. Say so instead of
  reaching for a narrative.
- Plain prose only. No preamble, no bullet points, no markdown, no headings.
- Do not include internal or system XML tags in your response.`;

let client = null;
function getClient() {
  if (!client) {
    // Reads ANTHROPIC_API_KEY from the environment (including anything loaded
    // from .env by dotenv in server.js).
    client = new Anthropic();
  }
  return client;
}

export function hasCredentials() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function buildPrompt({ name, symbol, isProxy, quote, headlines }) {
  const direction = quote.change >= 0 ? 'up' : 'down';
  const lines = [
    `Index: ${name}`,
    `Quoted via: ${symbol}${isProxy ? ' (an ETF that tracks the index)' : ''}`,
    `Current level: ${quote.price.toFixed(2)}`,
    `Previous close: ${quote.previousClose.toFixed(2)}`,
    `Move: ${direction} ${Math.abs(quote.change).toFixed(2)} points ` +
      `(${quote.changePercent >= 0 ? '+' : ''}${quote.changePercent.toFixed(2)}%)`,
    '',
    'Recent headlines:',
  ];

  if (headlines.length === 0) {
    lines.push('(none available)');
  } else {
    headlines.forEach((h, i) => {
      lines.push(`${i + 1}. ${h.title} -- ${h.source}`);
    });
  }

  lines.push('', 'Write the 2-3 sentence explanation now.');
  return lines.join('\n');
}

/**
 * Returns { text, model } on success, or { error } on failure.
 * Never throws -- a missing explanation should not take down a price tile.
 */
export async function explainMove(context) {
  if (!hasCredentials()) {
    return { error: 'No ANTHROPIC_API_KEY set, so explanations are turned off.' };
  }

  const request = {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    // Short, well-specified task -- low effort keeps it fast and cheap.
    output_config: { effort: 'low' },
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: buildPrompt(context) }],
  };

  try {
    let response;
    try {
      // Opt into server-side fallbacks: if a safety classifier declines the
      // request, Anthropic re-runs it on a fallback model in the same call
      // instead of just returning a refusal.
      response = await getClient().beta.messages.create({
        ...request,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (err) {
      // Older SDKs / accounts without the beta will reject those two fields.
      // The explanation matters more than the fallback, so retry plainly.
      if (err?.status === 400 || err?.status === 404) {
        console.warn(`[explain] fallbacks unavailable (${err.status}), retrying without`);
        response = await getClient().messages.create(request);
      } else {
        throw err;
      }
    }

    // Always check this before touching response.content -- on a refusal the
    // content array can be empty and indexing into it would throw.
    if (response.stop_reason === 'refusal') {
      return {
        error: 'The model declined to answer for this input.',
        category: response.stop_details?.category ?? null,
      };
    }

    const text = response.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();

    if (!text) return { error: 'The model returned an empty response.' };

    return { text, model: response.model };
  } catch (err) {
    console.warn(`[explain] ${context.name}: ${err.message}`);
    return { error: `Could not generate an explanation: ${err.message}` };
  }
}
