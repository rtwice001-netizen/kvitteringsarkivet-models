#!/usr/bin/env node
/**
 * Ukentlig oppdateringsagent for Kvitteringsarkivet AI-modellkatalog (models.json).
 *
 * Rent Node.js 24+ ESM-skript uten eksterne npm-avhengigheter.
 *
 * CLI-flagg:
 *   --validate-only   Validerer kun eksisterende models.json mot strengt skjema.
 *   --dry-run         Henter kilder, ber AI foreslå oppdateringer og validerer uten å skrive fil.
 *
 * Sikkerhetsregler som håndheves i kode (aldri bare i prompt):
 * - Ingen API-nøkler skrives til logger eller URL-parametere.
 * - Streng nøkkel-allowlist avviser ukjente/farlige felt (__proto__, constructor, prototype).
 * - Verifikasjonslås: nye eller uverifiserte modeller kan ALDRI settes til functionalityStatus "verified".
 * - OpenRouter-priser kryssjekkes og hentes direkte fra /api/v1/models (aldri gjetting).
 * - Skriver kun til models.json når reelle modell-/pris-/livssyklusdata har endret seg.
 */

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODELS_PATH = path.resolve(__dirname, '..', 'models.json');

const FETCH_TIMEOUT_MS = 15_000;
const MAX_DOC_EXCERPT_CHARS = 18_000;
const MAX_ADVISOR_ATTEMPTS = 4;
const ADVISOR_RETRY_DELAYS_MS = [10_000, 25_000, 45_000];
const ADVISOR_TIMEOUT_MS = 75_000;
const MAX_RETRY_AFTER_MS = 60_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const CATALOG_RETRY_DELAYS_MS = [5_000, 15_000];
const GEMINI_PREFERRED_ADVISOR_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
];
const OPENROUTER_ADVISOR_MODELS = [
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.8-flash',
];

const VALID_PROVIDERS = new Set(['gemini', 'openai', 'anthropic', 'openrouter']);
const VALID_SUPPORT_LEVELS = new Set(['verified', 'assumed', 'unknown', 'unsupported']);
const VALID_FUNC_STATUSES = new Set(['verified', 'assumed']);
const VALID_CURATED_LIFECYCLE = new Set(['active', 'deprecated']);
const VALID_RULE_LIFECYCLE = new Set(['deprecated', 'retired']);
const VALID_MATCH_TYPES = new Set(['exact', 'prefix']);
const VALID_CATALOG_PRICE_STATUSES = new Set(['verified', 'catalog']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MODEL_ID_SAFE_RE = /^[A-Za-z0-9._:/-]{1,120}$/;

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'updatedAt',
  'curatedModels',
  'exactPricing',
  'lifecycleRules',
]);
const CURATED_KEYS = new Set([
  'id',
  'provider',
  'label',
  'description',
  'capabilities',
  'scores',
  'functionalityStatus',
  'functionalitySource',
  'lastVerifiedAt',
  'lifecycleStatus',
  'shutdownDate',
  'deprecationNote',
  'pricing',
]);
const CAPABILITY_KEYS = new Set(['image', 'pdf', 'structuredJson']);
const SCORE_KEYS = new Set(['docQuality', 'latency']);
const PRICING_KEYS = new Set([
  'status',
  'promptPerMillionUsd',
  'completionPerMillionUsd',
  'source',
  'verifiedAt',
  'maxPromptTokensForPrice',
]);
const EXACT_PRICING_KEYS = new Set([
  'provider',
  'id',
  'status',
  'promptPerMillionUsd',
  'completionPerMillionUsd',
  'source',
  'verifiedAt',
  'maxPromptTokensForPrice',
]);
const LIFECYCLE_RULE_KEYS = new Set([
  'provider',
  'matchType',
  'pattern',
  'status',
  'shutdownDate',
  'note',
]);

function isStrictPlainObject(value, allowedKeys) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const forbidden of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, forbidden)) return false;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedKeys.has(key)) return false;
  }
  return true;
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isSafeNonEmptyText(value, maxLen) {
  return typeof value === 'string' && value.trim().length >= 1 && value.length <= maxLen;
}

function isOptionalNullableText(value, maxLen) {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && value.length <= maxLen;
}

function isSafeModelIdOrPattern(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed !== value || trimmed.includes('..')) return false;
  return MODEL_ID_SAFE_RE.test(trimmed);
}

function isValidPriceNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1000;
}

function isValidMaxPromptTokens(value) {
  if (value === undefined || value === null) return true;
  return Number.isInteger(value) && value >= 1 && value <= 10_000_000;
}

function isNonDocumentModelId(provider, modelId) {
  const id = modelId.trim().toLowerCase();
  if (!id) return true;
  if (provider === 'gemini') {
    return (
      /^gemma(?:$|-|\d)/.test(id) ||
      /^learnlm(?:-|$)/.test(id) ||
      /^gemini-embedding/.test(id) ||
      /(?:^|[-/])(embedding|text-embedding|imagen|veo|aqa|tts|whisper|chirp|lyria)(?:$|[-.\d])/.test(id) ||
      /(?:^|-)image(?:-preview|-generation)?(?:$|-\d)/.test(id) ||
      /(?:^|-)(?:native-audio|audio|live|robotics|computer-use)(?:$|-|\d)/.test(id) ||
      id.endsWith('-tts')
    );
  }
  if (provider === 'openai') {
    return (
      /^ft:/.test(id) ||
      /^(?:text-embedding|embedding|tts-|whisper|dall-e|gpt-image|omni-moderation|text-moderation|babbage|davinci|ada|curie|sora|canary-tts|computer-use)/.test(id) ||
      /-(?:embedding|tts|transcribe|realtime|audio|moderation|search|codex|deep-research|computer-use|image)(?:$|[-.\d])/.test(id) ||
      id.endsWith('-instruct')
    );
  }
  if (provider === 'anthropic') {
    return /(?:^|-)(?:embedding|tts|whisper|audio|moderation)(?:$|-)/.test(id);
  }
  return (
    id === 'openrouter/auto' ||
    /(?:^|[-/:])(embedding|text-embedding|whisper|tts|dall-e|flux|stable-diffusion|midjourney|ideogram|recraft|suno|udio|rerank|moderation|codex|deep-research)(?:$|[-.:\d])/.test(id) ||
    id.endsWith('-instruct')
  );
}

function validatePricingObject(raw, allowedKeys, requireKnown, pathLabel) {
  const errors = [];
  if (!isStrictPlainObject(raw, allowedKeys)) {
    return [`${pathLabel}: ugyldig prisobjekt eller ukjente nøkler`];
  }
  const status = raw.status;
  if (status === 'unknown') {
    if (requireKnown) {
      errors.push(`${pathLabel}: exactPricing kan ikke ha status "unknown"`);
      return errors;
    }
    if (
      raw.promptPerMillionUsd !== null ||
      raw.completionPerMillionUsd !== null ||
      raw.source !== null ||
      raw.verifiedAt !== null ||
      !isValidMaxPromptTokens(raw.maxPromptTokensForPrice)
    ) {
      errors.push(`${pathLabel}: unknown-pris må ha null for priser, kilde og dato`);
    }
    return errors;
  }
  if (typeof status !== 'string' || !VALID_CATALOG_PRICE_STATUSES.has(status)) {
    errors.push(`${pathLabel}: ugyldig prisstatus "${String(status)}"`);
  }
  if (!isValidPriceNumber(raw.promptPerMillionUsd)) {
    errors.push(`${pathLabel}: ugyldig promptPerMillionUsd`);
  }
  if (!isValidPriceNumber(raw.completionPerMillionUsd)) {
    errors.push(`${pathLabel}: ugyldig completionPerMillionUsd`);
  }
  if (!isSafeNonEmptyText(raw.source, 200)) {
    errors.push(`${pathLabel}: mangler gyldig source`);
  }
  if (!isValidCalendarDate(raw.verifiedAt)) {
    errors.push(`${pathLabel}: ugyldig verifiedAt (må være YYYY-MM-DD)`);
  }
  if (!isValidMaxPromptTokens(raw.maxPromptTokensForPrice)) {
    errors.push(`${pathLabel}: ugyldig maxPromptTokensForPrice`);
  }
  return errors;
}

/**
 * Streng validator som speiler validateRemoteModelsCatalog() i appens aiModels.ts.
 */
function validateCatalog(raw) {
  const errors = [];
  if (!isStrictPlainObject(raw, TOP_LEVEL_KEYS)) {
    return ['Toppnivå må være et objekt med kun tillatte nøkler'];
  }
  if (raw.schemaVersion !== 1) {
    errors.push(`schemaVersion må være 1 (fikk ${String(raw.schemaVersion)})`);
  }
  if (
    typeof raw.updatedAt !== 'string' ||
    raw.updatedAt.length < 1 ||
    raw.updatedAt.length > 64 ||
    Number.isNaN(Date.parse(raw.updatedAt))
  ) {
    errors.push('updatedAt må være en gyldig ISO-dato');
  }

  if (!Array.isArray(raw.curatedModels) || raw.curatedModels.length === 0 || raw.curatedModels.length > 200) {
    errors.push('curatedModels må være en tabell med 1..200 oppføringer');
  }
  if (!Array.isArray(raw.exactPricing) || raw.exactPricing.length > 500) {
    errors.push('exactPricing må være en tabell med 0..500 oppføringer');
  }
  if (!Array.isArray(raw.lifecycleRules) || raw.lifecycleRules.length > 500) {
    errors.push('lifecycleRules må være en tabell med 0..500 oppføringer');
  }
  if (errors.length > 0) return errors;

  const seenCurated = new Set();
  let hasActiveGemini = false;

  raw.curatedModels.forEach((item, idx) => {
    const label = `curatedModels[${idx}]`;
    if (!isStrictPlainObject(item, CURATED_KEYS)) {
      errors.push(`${label}: ugyldig objekt eller ukjente nøkler`);
      return;
    }
    if (typeof item.provider !== 'string' || !VALID_PROVIDERS.has(item.provider)) {
      errors.push(`${label}: ugyldig provider "${String(item.provider)}"`);
      return;
    }
    if (!isSafeModelIdOrPattern(item.id)) {
      errors.push(`${label}: ugyldig id "${String(item.id)}"`);
      return;
    }
    if (isNonDocumentModelId(item.provider, item.id)) {
      errors.push(`${label}: ikke-dokumentmodell avvist (${item.provider}:${item.id})`);
    }
    const key = `${item.provider}:${item.id.toLowerCase()}`;
    if (seenCurated.has(key)) {
      errors.push(`${label}: duplikat ${key}`);
    }
    seenCurated.add(key);

    if (!isSafeNonEmptyText(item.label, 120)) errors.push(`${label}: ugyldig label`);
    if (!isSafeNonEmptyText(item.description, 400)) errors.push(`${label}: ugyldig description`);

    if (!isStrictPlainObject(item.capabilities, CAPABILITY_KEYS)) {
      errors.push(`${label}: ugyldig capabilities-objekt`);
    } else {
      for (const capKey of ['image', 'pdf', 'structuredJson']) {
        if (!VALID_SUPPORT_LEVELS.has(item.capabilities[capKey])) {
          errors.push(`${label}.capabilities.${capKey}: ugyldig verdi`);
        }
      }
      const imgOk = item.capabilities.image === 'verified' || item.capabilities.image === 'assumed';
      const pdfOk = item.capabilities.pdf === 'verified' || item.capabilities.pdf === 'assumed';
      if (!imgOk && !pdfOk) {
        errors.push(`${label}: modellen må støtte minst bilde eller PDF`);
      }
    }

    if (!isStrictPlainObject(item.scores, SCORE_KEYS)) {
      errors.push(`${label}: ugyldig scores-objekt`);
    } else {
      if (typeof item.scores.docQuality !== 'number' || !Number.isFinite(item.scores.docQuality) || item.scores.docQuality < 0 || item.scores.docQuality > 35) {
        errors.push(`${label}.scores.docQuality må være mellom 0 og 35`);
      }
      if (typeof item.scores.latency !== 'number' || !Number.isFinite(item.scores.latency) || item.scores.latency < 0 || item.scores.latency > 10) {
        errors.push(`${label}.scores.latency må være mellom 0 og 10`);
      }
    }

    if (!VALID_FUNC_STATUSES.has(item.functionalityStatus)) {
      errors.push(`${label}: ugyldig functionalityStatus`);
    }
    if (!isSafeNonEmptyText(item.functionalitySource, 240)) {
      errors.push(`${label}: ugyldig functionalitySource`);
    }
    if (item.functionalityStatus === 'verified') {
      if (!isValidCalendarDate(item.lastVerifiedAt)) {
        errors.push(`${label}: verifisert modell må ha gyldig lastVerifiedAt`);
      }
      if (item.capabilities?.structuredJson !== 'verified') {
        errors.push(`${label}: verifisert modell må ha structuredJson === "verified"`);
      }
    } else if (item.lastVerifiedAt !== null && !isValidCalendarDate(item.lastVerifiedAt)) {
      errors.push(`${label}: ugyldig lastVerifiedAt`);
    }

    if (!VALID_CURATED_LIFECYCLE.has(item.lifecycleStatus)) {
      errors.push(`${label}: ugyldig lifecycleStatus "${String(item.lifecycleStatus)}"`);
    }
    if (item.shutdownDate !== undefined && item.shutdownDate !== null && !isValidCalendarDate(item.shutdownDate)) {
      errors.push(`${label}: ugyldig shutdownDate`);
    }
    if (!isOptionalNullableText(item.deprecationNote, 240)) {
      errors.push(`${label}: ugyldig deprecationNote`);
    }
    errors.push(...validatePricingObject(item.pricing, PRICING_KEYS, false, `${label}.pricing`));

    if (item.provider === 'gemini' && item.lifecycleStatus === 'active') {
      hasActiveGemini = true;
    }
  });

  if (!hasActiveGemini) {
    errors.push('curatedModels må inneholde minst én aktiv Gemini-modell');
  }

  const seenPricing = new Set();
  raw.exactPricing.forEach((item, idx) => {
    const label = `exactPricing[${idx}]`;
    if (!isStrictPlainObject(item, EXACT_PRICING_KEYS)) {
      errors.push(`${label}: ugyldig objekt eller ukjente nøkler`);
      return;
    }
    if (typeof item.provider !== 'string' || !VALID_PROVIDERS.has(item.provider)) {
      errors.push(`${label}: ugyldig provider`);
      return;
    }
    if (!isSafeModelIdOrPattern(item.id)) {
      errors.push(`${label}: ugyldig id`);
      return;
    }
    const key = `${item.provider}:${item.id.toLowerCase()}`;
    if (seenPricing.has(key)) errors.push(`${label}: duplikat ${key}`);
    seenPricing.add(key);

    const priceBody = {
      status: item.status,
      promptPerMillionUsd: item.promptPerMillionUsd,
      completionPerMillionUsd: item.completionPerMillionUsd,
      source: item.source,
      verifiedAt: item.verifiedAt,
      ...(item.maxPromptTokensForPrice !== undefined
        ? { maxPromptTokensForPrice: item.maxPromptTokensForPrice }
        : {}),
    };
    errors.push(...validatePricingObject(priceBody, PRICING_KEYS, true, label));
  });

  raw.lifecycleRules.forEach((item, idx) => {
    const label = `lifecycleRules[${idx}]`;
    if (!isStrictPlainObject(item, LIFECYCLE_RULE_KEYS)) {
      errors.push(`${label}: ugyldig objekt eller ukjente nøkler`);
      return;
    }
    if (typeof item.provider !== 'string' || !VALID_PROVIDERS.has(item.provider)) {
      errors.push(`${label}: ugyldig provider`);
    }
    if (!VALID_MATCH_TYPES.has(item.matchType)) {
      errors.push(`${label}: ugyldig matchType`);
    }
    if (!isSafeModelIdOrPattern(item.pattern)) {
      errors.push(`${label}: ugyldig pattern`);
    } else if (item.matchType === 'prefix' && item.pattern.length < 3) {
      errors.push(`${label}: prefiks må være minst 3 tegn`);
    }
    if (!VALID_RULE_LIFECYCLE.has(item.status)) {
      errors.push(`${label}: ugyldig status`);
    }
    if (item.shutdownDate !== undefined && item.shutdownDate !== null && !isValidCalendarDate(item.shutdownDate)) {
      errors.push(`${label}: ugyldig shutdownDate`);
    }
    if (!isOptionalNullableText(item.note, 240)) {
      errors.push(`${label}: ugyldig note`);
    }
  });

  return errors;
}

function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  const secrets = [
    process.env.GEMINI_API_KEY,
    process.env.OPENROUTER_API_KEY,
    ...(Array.isArray(extraSecrets) ? extraSecrets : [extraSecrets]),
  ];
  for (const raw of secrets) {
    const secret = typeof raw === 'string' ? raw.trim() : '';
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bsk-or-v1-[0-9A-Za-z_*.-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatSeconds(ms) {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? `${sec} s` : `${sec.toFixed(1)} s`;
}

function parseRetryAfterMs(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delta));
  }
  return null;
}

function computeRetryDelayMs(baseDelayMs, retryAfterMs) {
  const candidate = retryAfterMs !== null ? Math.max(baseDelayMs, retryAfterMs) : baseDelayMs;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, candidate));
}

function isAbortOrTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError';
}

function buildGeminiAdvisorModels(geminiModels) {
  const list = Array.isArray(geminiModels) ? geminiModels : [];
  if (list.length === 0) {
    return ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
  }

  const availableIds = new Set(list.map((m) => m?.id).filter((id) => typeof id === 'string' && id.trim()));
  const selected = [];

  for (const preferred of GEMINI_PREFERRED_ADVISOR_MODELS) {
    if (availableIds.has(preferred) && !selected.includes(preferred)) {
      selected.push(preferred);
    }
  }

  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || selected.includes(id)) continue;
    if (!/^gemini-.*-flash(?:$|-)/i.test(id)) continue;
    if (/^gemini-(?:1\.|2\.|3\.0|3\.6|3\.7)/i.test(id)) continue;
    if (/(?:argon|exp)/i.test(id)) continue;
    selected.push(id);
  }

  return selected.length > 0 ? selected : ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
}

async function fetchWithTimeout(url, init = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function stripHtmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DOC_EXCERPT_CHARS);
}

async function fetchDocExcerpt(url, label) {
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        'User-Agent': 'Kvitteringsarkivet-Models-Updater/1.0 (+https://github.com/rtwice001-netizen/kvitteringsarkivet-models)',
        Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5',
      },
    });
    if (!res.ok) {
      return { label, url, ok: false, excerpt: `(HTTP ${res.status})` };
    }
    const text = stripHtmlToText(await res.text());
    return { label, url, ok: text.length > 0, excerpt: text };
  } catch (err) {
    return {
      label,
      url,
      ok: false,
      excerpt: `(kunne ikke hentes: ${redactSecrets(err instanceof Error ? err.message : String(err))})`,
    };
  }
}

async function fetchOpenRouterCatalog(fetchImpl = fetch, sleepImpl = defaultSleep) {
  let payload = null;
  let lastError = null;
  const maxAttempts = CATALOG_RETRY_DELAYS_MS.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(
        'https://openrouter.ai/api/v1/models',
        { headers: { Accept: 'application/json' } },
        FETCH_TIMEOUT_MS,
        fetchImpl,
      );
      if (res.ok) {
        payload = await res.json();
        break;
      }
      lastError = new Error(`OpenRouter /api/v1/models svarte HTTP ${res.status}`);
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt >= maxAttempts) {
        throw lastError;
      }
      const delayMs = computeRetryDelayMs(
        CATALOG_RETRY_DELAYS_MS[attempt - 1],
        parseRetryAfterMs(res.headers?.get?.('retry-after')),
      );
      console.warn(
        `[Katalog] OpenRouter svarte HTTP ${res.status} (forsøk ${attempt}/${maxAttempts}). Venter ${formatSeconds(delayMs)}...`,
      );
      await sleepImpl(delayMs);
    } catch (err) {
      if (attempt >= maxAttempts || (err instanceof Error && /^OpenRouter \/api\/v1\/models svarte HTTP (?!429|500|502|503|504)/.test(err.message))) {
        throw err;
      }
      lastError = err;
      const delayMs = CATALOG_RETRY_DELAYS_MS[attempt - 1];
      console.warn(
        `[Katalog] OpenRouter feilet (${redactSecrets(err instanceof Error ? err.message : String(err))}, forsøk ${attempt}/${maxAttempts}). Venter ${formatSeconds(delayMs)}...`,
      );
      await sleepImpl(delayMs);
    }
  }
  if (!payload) throw lastError ?? new Error('Kunne ikke hente OpenRouter-katalog.');
  const list = Array.isArray(payload?.data) ? payload.data : [];

  const priceMap = new Map();
  const documentModels = [];

  for (const item of list) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (isNonDocumentModelId('openrouter', id)) continue;

    const arch = item.architecture && typeof item.architecture === 'object' ? item.architecture : {};
    const inputMods = Array.isArray(arch.input_modalities) ? arch.input_modalities : [];
    const outputMods = Array.isArray(arch.output_modalities) ? arch.output_modalities : [];
    const hasDocInput = inputMods.includes('image') || inputMods.includes('file');
    const hasTextOutput = outputMods.length === 0 || outputMods.includes('text');
    if (!hasDocInput || !hasTextOutput) continue;

    const promptPerTok = Number(item.pricing?.prompt);
    const completionPerTok = Number(item.pricing?.completion);
    const hasValidPrice =
      Number.isFinite(promptPerTok) &&
      promptPerTok >= 0 &&
      Number.isFinite(completionPerTok) &&
      completionPerTok >= 0;

    if (hasValidPrice) {
      const promptUsd = Number((promptPerTok * 1_000_000).toFixed(6));
      const completionUsd = Number((completionPerTok * 1_000_000).toFixed(6));
      if (promptUsd <= 1000 && completionUsd <= 1000) {
        priceMap.set(id, { promptPerMillionUsd: promptUsd, completionPerMillionUsd: completionUsd });
      }
    }

    documentModels.push({
      id,
      name: typeof item.name === 'string' ? item.name : id,
      inputModalities: inputMods,
      expirationDate: typeof item.expiration_date === 'string' ? item.expiration_date : null,
      promptPerMillionUsd: priceMap.get(id)?.promptPerMillionUsd ?? null,
      completionPerMillionUsd: priceMap.get(id)?.completionPerMillionUsd ?? null,
    });
  }

  // Begrens til relevante modeller fra kjente bilagsleverandører i prompten for lav tokenbruk.
  const focusedModels = documentModels
    .filter((m) => /^(?:google|openai|anthropic|mistralai|qwen)\//.test(m.id))
    .slice(0, 80);

  return { priceMap, focusedModels, totalDocumentModels: documentModels.length };
}

async function fetchGeminiModelsList(geminiKey, fetchImpl = fetch, sleepImpl = defaultSleep) {
  if (!geminiKey) return [];
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100',
        { headers: { 'x-goog-api-key': geminiKey, Accept: 'application/json' } },
        FETCH_TIMEOUT_MS,
        fetchImpl,
      );
      if (res.ok) {
        const payload = await res.json();
        const list = Array.isArray(payload?.models) ? payload.models : [];
        return list
          .filter((m) => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => ({
            id: String(m.name ?? '').replace(/^models\//i, '').trim(),
            displayName: typeof m.displayName === 'string' ? m.displayName : '',
            description: typeof m.description === 'string' ? m.description.slice(0, 140) : '',
          }))
          .filter((m) => m.id && !isNonDocumentModelId('gemini', m.id));
      }
      if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt >= maxAttempts) {
        return [];
      }
      console.warn(
        `[Katalog] Gemini /v1beta/models svarte HTTP ${res.status} (forsøk ${attempt}/${maxAttempts}). Venter 5 s...`,
      );
      await sleepImpl(5_000);
    } catch {
      if (attempt >= maxAttempts) return [];
      console.warn(`[Katalog] Gemini /v1beta/models nettverksfeil (forsøk ${attempt}/${maxAttempts}). Venter 5 s...`);
      await sleepImpl(5_000);
    }
  }
  return [];
}

class AdvisorCallError extends Error {
  constructor(message, { retryable = false, modelUnavailable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'AdvisorCallError';
    this.retryable = retryable;
    this.modelUnavailable = modelUnavailable;
    this.retryAfterMs = retryAfterMs;
  }
}

async function runAdvisorProviderWithRetries({
  providerLabel,
  candidates,
  invokeModel,
  sleepImpl,
  apiKey,
}) {
  const unavailableModels = new Set();
  const primaryModel = candidates[0];

  const pickModelForAttempt = (attemptNumber) => {
    const remaining = candidates.filter((id) => !unavailableModels.has(id));
    if (remaining.length === 0) return null;
    if (attemptNumber <= 2 && remaining.includes(primaryModel)) {
      return primaryModel;
    }
    const fallback = remaining.find((id) => id !== primaryModel);
    return fallback ?? remaining[0];
  };

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ADVISOR_ATTEMPTS; attempt += 1) {
    const chosenModel = pickModelForAttempt(attempt);
    if (!chosenModel) {
      break;
    }

    console.log(
      `[AI-rådgiver] Forsøk ${attempt}/${MAX_ADVISOR_ATTEMPTS} med ${providerLabel}:${chosenModel}...`,
    );

    try {
      const proposal = await invokeModel(chosenModel);
      console.log(
        `[AI-rådgiver] Vellykket svar fra ${providerLabel}:${chosenModel} på forsøk ${attempt}/${MAX_ADVISOR_ATTEMPTS}.`,
      );
      return { advisor: `${providerLabel}:${chosenModel}`, proposal };
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), apiKey);
      const isStructured = err instanceof AdvisorCallError;
      const isModelUnavailable = isStructured && err.modelUnavailable;
      const isRetryable = isStructured ? err.retryable : true;
      const retryAfterMs = isStructured ? err.retryAfterMs : null;

      lastError = new AdvisorCallError(safeMsg, {
        retryable: isRetryable,
        modelUnavailable: isModelUnavailable,
        retryAfterMs,
      });

      if (isModelUnavailable) {
        unavailableModels.add(chosenModel);
        const nextModel = pickModelForAttempt(attempt + 1);
        if (!nextModel || attempt >= MAX_ADVISOR_ATTEMPTS) {
          throw lastError;
        }
        console.warn(
          `[AI-rådgiver] ${providerLabel}:${chosenModel} svarte HTTP 404 (utilgjengelig) – bytter umiddelbart til reservemodell ${nextModel}.`,
        );
        continue;
      }

      if (!isRetryable || attempt >= MAX_ADVISOR_ATTEMPTS) {
        console.error(
          `[AI-rådgiver] Forsøk ${attempt}/${MAX_ADVISOR_ATTEMPTS} med ${providerLabel}:${chosenModel} feilet endelig: ${safeMsg}`,
        );
        throw lastError;
      }

      const nextModel = pickModelForAttempt(attempt + 1);
      const delayMs = computeRetryDelayMs(
        ADVISOR_RETRY_DELAYS_MS[attempt - 1] ?? ADVISOR_RETRY_DELAYS_MS[ADVISOR_RETRY_DELAYS_MS.length - 1],
        retryAfterMs,
      );
      const switchNote =
        nextModel && nextModel !== chosenModel
          ? ` Bytter til reservemodell ${nextModel}.`
          : '';
      console.warn(
        `[AI-rådgiver] Forsøk ${attempt}/${MAX_ADVISOR_ATTEMPTS} med ${providerLabel}:${chosenModel} feilet (${safeMsg}).${switchNote} Venter ${formatSeconds(delayMs)} før neste forsøk...`,
      );
      await sleepImpl(delayMs);
    }
  }

  throw lastError ?? new AdvisorCallError(`Ingen tilgjengelige modeller for ${providerLabel}.`, { retryable: true });
}

async function parseAdvisorJsonResponse(providerName, chosenModel, rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new AdvisorCallError(
      `${providerName} API (${chosenModel}) returnerte tomt svar.`,
      { retryable: true },
    );
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new AdvisorCallError(
      `${providerName} API (${chosenModel}) returnerte ugyldig eller avkortet JSON.`,
      { retryable: true },
    );
  }
}

async function callLowCostAdvisor({
  promptText,
  geminiKey,
  openRouterKey,
  geminiModels,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
}) {
  const cleanGeminiKey = geminiKey?.trim() ?? '';
  const cleanOpenRouterKey = openRouterKey?.trim() ?? '';
  let lastTransientError = null;

  if (cleanGeminiKey) {
    const geminiCandidates = buildGeminiAdvisorModels(geminiModels);
    try {
      return await runAdvisorProviderWithRetries({
        providerLabel: 'gemini',
        candidates: geminiCandidates,
        sleepImpl,
        apiKey: cleanGeminiKey,
        invokeModel: async (chosenModel) => {
          let res;
          try {
            res = await fetchWithTimeout(
              `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(chosenModel)}:generateContent`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'x-goog-api-key': cleanGeminiKey,
                },
                body: JSON.stringify({
                  contents: [{ role: 'user', parts: [{ text: promptText }] }],
                  generationConfig: {
                    temperature: 0.1,
                    responseMimeType: 'application/json',
                  },
                }),
              },
              ADVISOR_TIMEOUT_MS,
              fetchImpl,
            );
          } catch (err) {
            const reason = isAbortOrTimeoutError(err)
              ? `timeout etter ${formatSeconds(ADVISOR_TIMEOUT_MS)}`
              : err instanceof Error
                ? err.message
                : String(err);
            throw new AdvisorCallError(
              `Gemini API nettverksfeil (${chosenModel}): ${redactSecrets(reason, cleanGeminiKey)}`,
              { retryable: true },
            );
          }

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const detail = redactSecrets(errText.slice(0, 300), cleanGeminiKey);
            const message = `Gemini API feilet (HTTP ${res.status}, ${chosenModel}): ${detail}`;
            if (res.status === 404) {
              throw new AdvisorCallError(message, { modelUnavailable: true, retryable: false });
            }
            if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
              throw new AdvisorCallError(message, {
                retryable: true,
                retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
              });
            }
            throw new AdvisorCallError(message, { retryable: false });
          }

          const data = await res.json();
          const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          return parseAdvisorJsonResponse('Gemini', chosenModel, rawText);
        },
      });
    } catch (err) {
      if (err instanceof AdvisorCallError && err.retryable && cleanOpenRouterKey) {
        lastTransientError = err;
        console.warn(
          '[AI-rådgiver] Alle Gemini-forsøk feilet midlertidig – prøver OpenRouter som ekstra sikkerhetsnett.',
        );
      } else {
        throw err;
      }
    }
  }

  if (cleanOpenRouterKey) {
    return await runAdvisorProviderWithRetries({
      providerLabel: 'openrouter',
      candidates: OPENROUTER_ADVISOR_MODELS,
      sleepImpl,
      apiKey: cleanOpenRouterKey,
      invokeModel: async (chosenModel) => {
        let res;
        try {
          res = await fetchWithTimeout(
            'https://openrouter.ai/api/v1/chat/completions',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${cleanOpenRouterKey}`,
                'HTTP-Referer': 'https://github.com/rtwice001-netizen/kvitteringsarkivet-models',
                'X-Title': 'Kvitteringsarkivet Models Updater',
              },
              body: JSON.stringify({
                model: chosenModel,
                temperature: 0.1,
                response_format: { type: 'json_object' },
                messages: [{ role: 'user', content: promptText }],
              }),
            },
            ADVISOR_TIMEOUT_MS,
            fetchImpl,
          );
        } catch (err) {
          const reason = isAbortOrTimeoutError(err)
            ? `timeout etter ${formatSeconds(ADVISOR_TIMEOUT_MS)}`
            : err instanceof Error
              ? err.message
              : String(err);
          throw new AdvisorCallError(
            `OpenRouter API nettverksfeil (${chosenModel}): ${redactSecrets(reason, cleanOpenRouterKey)}`,
            { retryable: true },
          );
        }

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          const detail = redactSecrets(errText.slice(0, 300), cleanOpenRouterKey);
          const message = `OpenRouter API feilet (HTTP ${res.status}, ${chosenModel}): ${detail}`;
          if (res.status === 404) {
            throw new AdvisorCallError(message, { modelUnavailable: true, retryable: false });
          }
          if (RETRYABLE_HTTP_STATUSES.has(res.status)) {
            throw new AdvisorCallError(message, {
              retryable: true,
              retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
            });
          }
          throw new AdvisorCallError(message, { retryable: false });
        }

        const data = await res.json();
        const rawText = data?.choices?.[0]?.message?.content;
        return parseAdvisorJsonResponse('OpenRouter', chosenModel, rawText);
      },
    });
  }

  throw lastTransientError ?? new Error('Mangler GEMINI_API_KEY eller OPENROUTER_API_KEY i miljøet.');
}

function enforceHardGuardrails(currentCatalog, proposedCatalog, openRouterPriceMap, todayIso) {
  const existingVerifiedByKey = new Map();
  for (const m of currentCatalog.curatedModels) {
    if (m.functionalityStatus === 'verified') {
      existingVerifiedByKey.set(`${m.provider}:${m.id}`, structuredClone(m));
    }
  }

  const existingExactPricingStatus = new Map();
  for (const p of currentCatalog.exactPricing) {
    existingExactPricingStatus.set(`${p.provider}:${p.id}`, p.status);
  }

  if (!proposedCatalog || typeof proposedCatalog !== 'object') {
    throw new Error('AI-forslaget er ikke et gyldig JSON-objekt.');
  }

  const next = structuredClone(proposedCatalog);
  next.schemaVersion = 1;
  next.updatedAt = new Date().toISOString();

  if (Array.isArray(next.curatedModels)) {
    next.curatedModels = next.curatedModels.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const key = `${entry.provider}:${entry.id}`;
      const existingVerified = existingVerifiedByKey.get(key);

      // Verifikasjonslås: KUN modeller som allerede er menneskelig verifisert i repoet beholder "verified".
      if (!existingVerified) {
        entry.functionalityStatus = 'assumed';
        entry.lastVerifiedAt = null;
        if (entry.capabilities && typeof entry.capabilities === 'object') {
          for (const capKey of ['image', 'pdf', 'structuredJson']) {
            if (entry.capabilities[capKey] === 'verified') {
              entry.capabilities[capKey] = 'assumed';
            }
          }
        }
        if (entry.pricing && typeof entry.pricing === 'object' && entry.pricing.status === 'verified') {
          entry.pricing.status = 'catalog';
        }
      } else {
        // Bevar eksisterende verifikasjonsfelt for allerede godkjente modeller.
        entry.functionalityStatus = 'verified';
        entry.functionalitySource = existingVerified.functionalitySource;
        entry.lastVerifiedAt = existingVerified.lastVerifiedAt;
        entry.capabilities = structuredClone(existingVerified.capabilities);
      }

      // OpenRouter-prislås: bruk numeriske API-priser hvis tilgjengelig.
      if (entry.provider === 'openrouter' && entry.pricing && typeof entry.pricing === 'object') {
        const live = openRouterPriceMap.get(entry.id);
        if (live) {
          entry.pricing = {
            status: 'catalog',
            promptPerMillionUsd: live.promptPerMillionUsd,
            completionPerMillionUsd: live.completionPerMillionUsd,
            source: 'OpenRouter /api/v1/models',
            verifiedAt: todayIso,
          };
        }
      }
      return entry;
    });

    // Hindre at et hallusinert AI-svar sletter eksisterende verifiserte modeller uten eksakt retired-regel.
    const exactRetiredKeys = new Set(
      (Array.isArray(next.lifecycleRules) ? next.lifecycleRules : [])
        .filter((r) => r && r.matchType === 'exact' && r.status === 'retired')
        .map((r) => `${r.provider}:${String(r.pattern).toLowerCase()}`),
    );
    for (const [key, verifiedModel] of existingVerifiedByKey.entries()) {
      const stillPresent = next.curatedModels.some((m) => m && `${m.provider}:${m.id}` === key);
      if (!stillPresent && !exactRetiredKeys.has(key.toLowerCase())) {
        next.curatedModels.unshift(verifiedModel);
      }
    }
  }

  if (Array.isArray(next.exactPricing)) {
    next.exactPricing = next.exactPricing.map((entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const key = `${entry.provider}:${entry.id}`;
      // Ingen ny pris kan automatisk settes til "verified" av skriptet.
      if (existingExactPricingStatus.get(key) !== 'verified' && entry.status === 'verified') {
        entry.status = 'catalog';
      }
      if (entry.provider === 'openrouter') {
        const live = openRouterPriceMap.get(entry.id);
        if (live) {
          entry.promptPerMillionUsd = live.promptPerMillionUsd;
          entry.completionPerMillionUsd = live.completionPerMillionUsd;
          entry.source = 'OpenRouter /api/v1/models';
          entry.verifiedAt = todayIso;
          entry.status = 'catalog';
        }
      }
      return entry;
    });
  }

  return next;
}

function canonicalWithoutUpdatedAt(catalog) {
  const copy = structuredClone(catalog);
  delete copy.updatedAt;
  return JSON.stringify(copy);
}

function buildDiffSummary(prevCatalog, nextCatalog) {
  const lines = [];
  const prevCurated = new Set(prevCatalog.curatedModels.map((m) => `${m.provider}:${m.id}`));
  const nextCurated = new Set(nextCatalog.curatedModels.map((m) => `${m.provider}:${m.id}`));
  const addedModels = [...nextCurated].filter((k) => !prevCurated.has(k));
  const removedModels = [...prevCurated].filter((k) => !nextCurated.has(k));

  const prevPrices = new Map(prevCatalog.exactPricing.map((p) => [`${p.provider}:${p.id}`, p]));
  const changedPrices = [];
  for (const p of nextCatalog.exactPricing) {
    const k = `${p.provider}:${p.id}`;
    const old = prevPrices.get(k);
    if (!old) {
      changedPrices.push(`+ ${k}: $${p.promptPerMillionUsd}/$${p.completionPerMillionUsd}`);
    } else if (
      old.promptPerMillionUsd !== p.promptPerMillionUsd ||
      old.completionPerMillionUsd !== p.completionPerMillionUsd
    ) {
      changedPrices.push(
        `~ ${k}: $${old.promptPerMillionUsd}/$${old.completionPerMillionUsd} -> $${p.promptPerMillionUsd}/$${p.completionPerMillionUsd}`,
      );
    }
  }

  const prevRules = prevCatalog.lifecycleRules.length;
  const nextRules = nextCatalog.lifecycleRules.length;

  if (addedModels.length > 0) lines.push(`- Nye kuraterte modeller: ${addedModels.join(', ')}`);
  if (removedModels.length > 0) lines.push(`- Fjernede kuraterte modeller: ${removedModels.join(', ')}`);
  if (changedPrices.length > 0) {
    lines.push('- Prisendringer:');
    for (const c of changedPrices.slice(0, 20)) lines.push(`  - ${c}`);
  }
  if (prevRules !== nextRules) {
    lines.push(`- Livssyklusregler: ${prevRules} -> ${nextRules}`);
  }
  return lines.length > 0 ? lines.join('\n') : '- Mindre metadataoppdateringer i models.json';
}

async function writeStepSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  try {
    await appendFile(summaryFile, `${markdown}\n`, 'utf8');
  } catch {
    // Ikke fatal lokalt
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const validateOnly = args.has('--validate-only');
  const dryRun = args.has('--dry-run');

  const rawText = await readFile(MODELS_PATH, 'utf8');
  const currentCatalog = JSON.parse(rawText);
  const initialErrors = validateCatalog(currentCatalog);
  if (initialErrors.length > 0) {
    console.error('Validering av eksisterende models.json feilet:');
    for (const e of initialErrors) console.error(`  - ${e}`);
    process.exit(1);
  }

  if (validateOnly) {
    console.log(
      `OK: models.json er gyldig (${currentCatalog.curatedModels.length} kuraterte modeller, ${currentCatalog.exactPricing.length} eksakte priser, ${currentCatalog.lifecycleRules.length} livssyklusregler).`,
    );
    return;
  }

  const geminiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim() ?? '';
  if (!geminiKey && !openRouterKey) {
    throw new Error('Sett GEMINI_API_KEY eller OPENROUTER_API_KEY før kjøring.');
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  console.log(`Henter live modell- og prisdata (${todayIso})...`);

  const [openRouterData, geminiModels, geminiPricingDoc, geminiDeprecationsDoc, openaiPricingDoc, anthropicPricingDoc] =
    await Promise.all([
      fetchOpenRouterCatalog(),
      fetchGeminiModelsList(geminiKey),
      fetchDocExcerpt('https://ai.google.dev/gemini-api/docs/pricing', 'Gemini Pricing'),
      fetchDocExcerpt('https://ai.google.dev/gemini-api/docs/deprecations', 'Gemini Deprecations'),
      fetchDocExcerpt('https://openai.com/api/pricing/', 'OpenAI Pricing'),
      fetchDocExcerpt('https://docs.anthropic.com/en/docs/about-claude/pricing', 'Anthropic Pricing'),
    ]);

  console.log(
    `Hentet ${openRouterData.totalDocumentModels} OpenRouter-dokumentmodeller og ${geminiModels.length} Gemini-modeller.`,
  );

  const promptText = [
    'Du vedlikeholder models.json (schemaVersion: 1) for Android-appen Kvitteringsarkivet.',
    `Dagens dato: ${todayIso}.`,
    'Oppgave: Returner en komplett, gyldig JSON-oppdatering av eksisterende models.json basert utelukkende på de dokumenterte kildene under.',
    '',
    'STRENGE REGLER:',
    '1. Gjett ALDRI priser! Legg kun inn eller endre priser som står uttrykkelig i kildene. Behold eksisterende pris hvis kilden er uleselig eller mangler data.',
    '2. Kopier ALDRI pris fra én modell til en annen modell i samme familie.',
    '3. Sett ALDRI functionalityStatus til "verified" på nye modeller (bruk "assumed"). Ikke fjern eksisterende verifiserte modeller med mindre kilden tydelig dokumenterer at modellen er nedstengt.',
    '4. Ekskluder lyd, tale, TTS, embedding, bildegenerering, video og andre modeller som ikke egner seg til bilde-/PDF-lesing av kvitteringer og fakturaer.',
    '5. Bruk eksakt samme nøkkelsett (ingen ekstra felt!): toppnivå {schemaVersion, updatedAt, curatedModels, exactPricing, lifecycleRules}.',
    '6. Oppdater lifecycleRules dersom kildene dokumenterer nye utfasinger (deprecated med shutdownDate YYYY-MM-DD) eller nedstengninger (retired).',
    '7. Hvis ingen reelle oppdateringer finnes i kildene, returner eksisterende katalog uendret.',
    '',
    'EKSISTERENDE models.json:',
    JSON.stringify(currentCatalog),
    '',
    `GEMINI /v1beta/models (${geminiModels.length} aktive dokumentkandidater):`,
    JSON.stringify(geminiModels.slice(0, 60)),
    '',
    `OPENROUTER /api/v1/models (utvalg av ${openRouterData.focusedModels.length} multimodale modeller):`,
    JSON.stringify(openRouterData.focusedModels),
    '',
    'OFFENTLIGE DOKUMENTUTDRAG:',
    ...[geminiPricingDoc, geminiDeprecationsDoc, openaiPricingDoc, anthropicPricingDoc].map(
      (d) => `### ${d.label} (${d.url})\n${d.excerpt}`,
    ),
  ].join('\n');

  const { advisor, proposal } = await callLowCostAdvisor({
    promptText,
    geminiKey,
    openRouterKey,
    geminiModels,
  });

  const guarded = enforceHardGuardrails(
    currentCatalog,
    proposal,
    openRouterData.priceMap,
    todayIso,
  );

  const nextErrors = validateCatalog(guarded);
  if (nextErrors.length > 0) {
    console.error(`AI-forslaget fra ${advisor} feilet streng skjemavalidering og ble avvist:`);
    for (const e of nextErrors) console.error(`  - ${e}`);
    process.exit(1);
  }

  if (canonicalWithoutUpdatedAt(currentCatalog) === canonicalWithoutUpdatedAt(guarded)) {
    console.log(`Ingen reelle endringer foreslått av ${advisor}. models.json forblir uendret.`);
    await writeStepSummary(`### Modellkatalog-sjekk (${todayIso})\nIngen endringer foreslått via \`${advisor}\`.`);
    return;
  }

  const summary = buildDiffSummary(currentCatalog, guarded);
  console.log(`Foreslåtte endringer via ${advisor}:\n${summary}`);

  if (dryRun) {
    console.log('(--dry-run) Skriver ikke til models.json.');
    return;
  }

  await writeFile(MODELS_PATH, `${JSON.stringify(guarded, null, 2)}\n`, 'utf8');
  console.log('Oppdaterte models.json.');
  await writeStepSummary(
    `### Oppdatering av AI-modellkatalog (${todayIso})\nRådgiver: \`${advisor}\`\n\n${summary}`,
  );
}

export { callLowCostAdvisor, buildGeminiAdvisorModels, validateCatalog };

const isDirectCliRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCliRun) {
  main().catch((err) => {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
