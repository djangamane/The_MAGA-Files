const str = (description) => ({type: 'string', description});
const strList = (description) => ({type: 'array', items: {type: 'string'}, description});
const object = properties => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

// Every field carries a description. Without them the model has been observed
// filling an unlabelled string array with placeholder tokens (":theme1").
export const ANALYSIS_SCHEMA = object({
  overallSummary: str('A detailed academic summary of the findings, written from the supplied data, naming the coverage window it relies on.'),
  keyThemes: strList('Short labels for the most prominent recurring themes. Each entry is a real theme name, never a placeholder.'),
  emergingTrends: {
    type: 'array',
    description: 'Trends visible across issues, each with its own evidence.',
    items: object({
      trend: str('A concise name for the trend.'),
      description: str('A detailed explanation of the trend and its significance.'),
      supportingData: strList('Verbatim phrases copied from the newsletters that exemplify this trend.'),
    }),
  },
  notableQuotes: {
    type: 'array',
    description: 'Only quotes copied word for word from the newsletters. Omit any quote you cannot copy exactly.',
    items: object({
      quote: str('The verbatim quote, copied exactly from the newsletter text.'),
      context: str('The source of the quote, such as the issue date and section.'),
    }),
  },
  dataConnections: str('How the data points, themes and trends connect into a larger pattern.'),
});

export const DEFAULT_MODEL = 'nvidia/nemotron-3.5-super-vl:free';

// Free models are the only ones enabled: nothing here may silently spend
// money. Both entries advertise structured_outputs. NVIDIA is the reliable
// one; Baidu is faster but returns upstream 429s under load.
export const DEFAULT_MODELS = [
  'nvidia/nemotron-3.5-super-vl:free',
  'baidu/ernie-5.5-flash-preview:free',
];

// A reasoning model spends the output budget thinking and then fails to finish
// the JSON, so reasoning is switched off for these calls. Measured on the full
// 59-issue archive (245k prompt tokens): reasoning disabled returned valid JSON
// in 26 s; the same call with reasoning on hit the token limit after 153 s.
const MAX_OUTPUT_TOKENS = 6000;
const TOTAL_BUDGET_MS = 260_000;
const MAX_ATTEMPT_MS = 130_000;

export function validateAnalysis(x) {
  const strings = a => Array.isArray(a) && a.every(v => typeof v === 'string');
  if (!x || typeof x.overallSummary !== 'string' || !x.overallSummary.trim() ||
    !strings(x.keyThemes) ||
    !Array.isArray(x.emergingTrends) || !x.emergingTrends.every(t =>
      t && typeof t.trend === 'string' && typeof t.description === 'string' && strings(t.supportingData)) ||
    !Array.isArray(x.notableQuotes) || !x.notableQuotes.every(q =>
      q && typeof q.quote === 'string' && typeof q.context === 'string') ||
    typeof x.dataConnections !== 'string') throw new Error('Invalid analysis structure');
  return x;
}

// Comparison form: lower-cased, punctuation and whitespace flattened, so a
// quote is matched on its words rather than on typography.
const flat = s => String(s)
  .toLowerCase()
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

/**
 * Keep only quotes that really appear in the supplied newsletter text.
 *
 * A model asked for verbatim quotations paraphrases some of them, and an
 * invented quote in a research product is worse than no quote. Each quote is
 * checked against the corpus and dropped when it is not found; the counts are
 * returned so the caller can report what happened.
 */
export function verifyQuotes(result, corpus) {
  const haystack = flat(corpus);
  const total = result.notableQuotes.length;
  const kept = result.notableQuotes.filter(q => {
    const needle = flat(q.quote);
    // Short quotes are too easy to match by accident to prove anything.
    return needle.length >= 25 && haystack.includes(needle);
  });
  return {
    result: {...result, notableQuotes: kept},
    quotes: {total, verified: kept.length, dropped: total - kept.length},
  };
}

async function requestOnce({key, model, prompt, fetchImpl, timeoutMs}) {
  const response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://maga.talk2keisha.com',
      'X-Title': 'The MAGA Files',
    },
    body: JSON.stringify({
      model,
      messages: [{role: 'user', content: prompt}],
      temperature: 0.2,
      max_tokens: MAX_OUTPUT_TOKENS,
      reasoning: {enabled: false},
      response_format: {
        type: 'json_schema',
        json_schema: {name: 'maga_analysis', strict: true, schema: ANALYSIS_SCHEMA},
      },
      provider: {require_parameters: true},
    }),
  });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const payload = await response.json();
  const choice = payload?.choices?.[0] ?? {};
  if (choice.finish_reason === 'length') throw new Error('Output hit the token limit');

  return {
    result: validateAnalysis(JSON.parse(choice?.message?.content || '')),
    model: payload.model || model,
  };
}

/**
 * Ask the model for an analysis, trying each free model once.
 *
 * A retired, unknown or rate-limited model is a normal condition for a free
 * endpoint, so a failure moves to the next entry rather than ending the call.
 */
export async function generateAnalysis({key, prompt, model, fetchImpl = fetch}) {
  const list = model ? [model] : DEFAULT_MODELS;
  for (const candidate of list) {
    if (!candidate.endsWith(':free')) throw new Error('Only explicit free models are enabled');
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const errors = [];

  for (const candidate of list) {
    const remaining = deadline - Date.now();
    if (remaining < 15_000) {
      errors.push(`${candidate}: skipped, out of time`);
      break;
    }
    try {
      return await requestOnce({
        key,
        model: candidate,
        prompt,
        fetchImpl,
        timeoutMs: Math.min(MAX_ATTEMPT_MS, remaining),
      });
    } catch (error) {
      errors.push(`${candidate}: ${error?.message || error}`);
    }
  }

  throw new Error(`Every free model failed — ${errors.join(' | ')}`);
}
