/**
 * 2FA Code Extractor
 * 
 * Stage 1: Deterministic regex battery (fast, free, no LLM)
 * Stage 2: LLM fallback via OpenClaw API (only when regex uncertain)
 * Stage 3: Error/anomaly logging for review
 * 
 * Returns: { code, method, confidence, raw, discarded, reason }
 */

const { stripHtml } = require('./htmlStrip');
const { parseMimeEnvelope } = require('./mimeHelper');

// ─── Regex battery ────────────────────────────────────────────────────────────

const PATTERNS = [
  // "code is 123456" / "code: 847291" — label immediately before digits
  { re: /\b(?:code|pin|otp|token|password)\s*(?:is|:)\s*(([0-9][0-9 \-]{2,16}[0-9]))\b/i, label: 'code-is-split-digits' },
  { re: /\b(?:code|pin|otp|token|password)\s*(?:is|:)\s*([0-9]{4,8})\b/i, label: 'code-is-digits' },
  { re: /\b(?:code|pin|otp|token|password)\s*(?:is|:)\s*([A-Z0-9]{2,6}-[A-Z0-9]{2,6})\b/i, label: 'code-is-token', requireDigit: true, requireLetter: true },

  // "Your code: 123456" / "Enter code 847291"
  { re: /\b(?:your|use|enter|use\s+the)\s+(?:verification\s+|security\s+|access\s+|login\s+|one[- ]time\s+)?(?:code|pin|otp|token)\s*[:\-–]?\s*(([0-9][0-9 \-]{2,16}[0-9]))\b/i, label: 'your-code-split-digits' },
  { re: /\b(?:your|use|enter|use\s+the)\s+(?:verification\s+|security\s+|access\s+|login\s+|one[- ]time\s+)?(?:code|pin|otp|token)\s*[:\-–]?\s*([0-9]{4,8})\b/i, label: 'your-code-digits' },
  { re: /\b(?:your|use|enter|use\s+the)\s+(?:verification\s+|security\s+|access\s+|login\s+|one[- ]time\s+)?(?:code|pin|otp|token)\s*(?:is|[:\-–])\s*([A-Z0-9]{2,6}-[A-Z0-9]{2,6})\b/i, label: 'your-code-token', requireDigit: true, requireLetter: true },

  // "verification code: 847291" / "security code 391047"
  { re: /\b(?:verification|confirm(?:ation)?|security|one[- ]time|access|login|auth(?:entication)?|OTP)\s*(?:code|pin|password|number|token)?\s*[:\-–]?\s*(([0-9][0-9 \-]{2,16}[0-9]))\b/i, label: 'labeled-split-digits' },
  { re: /\b(?:verification|confirm(?:ation)?|security|one[- ]time|access|login|auth(?:entication)?|OTP)\s*(?:code|pin|password|number|token)?\s*[:\-–]\s*([0-9]{4,8})\b/i, label: 'labeled-digits' },
  { re: /\b(?:verification|confirm(?:ation)?|security|access|login|auth(?:entication)?|otp)\s+(?:code|pin|token)\s*(?:is|:)?\s*([A-Z0-9]{2,8}(?:-[A-Z0-9]{2,8}){1,3})\b/i, label: 'labeled-split-token', requireDigit: true, requireLetter: true },
  { re: /\b(?:verification|confirm(?:ation)?|security|access|login|auth(?:entication)?|otp)\s+(?:code|pin|token)\s*(?:is|:)?\s*((?=[A-Z0-9]{4,12}\b)(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{4,12})\b/i, label: 'labeled-token', requireDigit: true },
  { re: /^\s*(?:verification|security|login|sign[- ]?in|confirm(?:ation)?|access|auth(?:entication)?|otp)[^0-9\n]{0,32}([0-9]{6})\b/i, label: 'subject-six-digit-fallback', minConfidence: 0.72 },

  // Standalone 6-8 digit block surrounded by non-digit chars (high signal on its own line)
  { re: /(?:^|\n|\s{2,})([0-9]{6,8})(?:\s{2,}|\n|$)/, label: '6-8-digit-isolated', minConfidence: 0.7 },
  { re: /(?:^|\n|\s{2,})([0-9]{3}(?:[ \-][0-9]{3,5}){1,2})(?:\s{2,}|\n|$)/, label: 'split-digit-isolated', minConfidence: 0.7 },
  { re: /\b(?:code|pin|otp|token|password)[^\n]{0,48}\n+\s*([A-Z0-9]{2,6}-[A-Z0-9]{2,6})\b/i, label: 'token-after-code-linebreak', minConfidence: 0.74, requireDigit: true, requireLetter: true },
  { re: /^\s*([A-Z0-9]{2,6}-[A-Z0-9]{2,6})\s*$/im, label: 'mixed-token-isolated', minConfidence: 0.7, requireDigit: true, requireLetter: true },

  // Fallback: any 6-digit block near a verification keyword (same sentence/line)
  { re: /(?:verif|confirm|secur|sign[- ]?in|log[- ]?in|auth|otp|2fa)[^\n]{0,80}([0-9]{6,8})/i, label: '6-digit-near-keyword', minConfidence: 0.75 },
  { re: /([0-9]{6,8})[^\n]{0,80}(?:verif|confirm|secur|sign[- ]?in|log[- ]?in|auth|otp|2fa)/i, label: 'keyword-after-digits', minConfidence: 0.75 },

  // Alphanumeric codes with separators: AB-4829, XYZ-123456
  { re: /\b([A-Z]{2,4}[-–][0-9]{3,6})\b/, label: 'alpha-dash-numeric' },

  // Confirmation/magic links — extract the token param
  { re: /https?:\/\/[^\s"'<>]+[?&](?:token|code|key|confirm|verify|verifyCode)=([A-Za-z0-9_\-]{6,64})/, label: 'url-token', preserveCase: true },
  { re: /https?:\/\/[^\s"'<>]*\/(?:confirm|verify|activate|validate)\/([A-Za-z0-9_\-]{8,64})/, label: 'url-path-token', preserveCase: true },
  { re: /\b(?:reset|verify|confirm(?:ation)?|activation|magic\s+link|login)\s+(?:token|key)\s*(?:is|:)?\s*([A-Za-z0-9][A-Za-z0-9_-]{7,63})\b/i, label: 'labeled-opaque-token', preserveCase: true },
];

// Signals that suggest this IS a 2FA/verification email
const VERIFICATION_SIGNALS = [
  /verif/i, /confirm/i, /activate/i, /security\s+code/i, /one[- ]time/i,
  /sign[- ]?in/i, /log[- ]?in/i, /authentication/i, /\bOTP\b/, /\b2FA\b/,
  /access\s+code/i, /reset\s+password/i, /magic\s+link/i, /welcome.*code/i,
];

// Signals that suggest this is NOT a 2FA email (marketing, newsletters, etc.)
const DISCARD_SIGNALS = [
  /unsubscribe/i, /click\s+here\s+to\s+(?:view|read)/i,
  /newsletter/i, /weekly\s+digest/i, /you\s+(?:have\s+)?(?:a\s+)?new\s+message/i,
  /special\s+offer/i, /discount/i, /sale\s+ends/i,
];

// ─── Main extractor ───────────────────────────────────────────────────────────

function extractLinks(email) {
  const source = [email.bodyPlain || '', email.bodyHtml || ''].join('\n').replace(/&amp;/gi, '&');
  const seen = new Set(), links = [];
  for (const match of source.matchAll(/https:\/\/[^\s"'<>]{1,2048}/g)) {
    const raw = match[0].replace(/[),.;]+$/, '');
    try {
      const url = new URL(raw);
      if (url.username || url.password || !/verify|confirm|activate|login|sign.?in|reset|magic|token|code/i.test(url.pathname + url.search)) continue;
      if (/unsubscribe|tracking/i.test(url.pathname) || seen.has(raw)) continue;
      seen.add(raw);
      links.push({ url: raw, host: url.hostname, kind: 'verification_candidate', confidence: 0.5, trusted: false });
      if (links.length === 20) break;
    } catch { /* malformed URLs are not candidates */ }
  }
  return links;
}

async function extractCode(email, options = {}) {
  const extracted = await extractCodeOnly(email, options);
  const links = extractLinks(email);
  if (links.length && !extracted.code) return { ...extracted, discarded: false, reason: null, method: 'links:extracted', links };
  return { ...extracted, links };
}

async function extractCodeOnly(email, { llmClient = null } = {}) {
  const text = buildSearchText(email);

  // Check for obvious discard signals first
  const discardMatch = DISCARD_SIGNALS.find(re => re.test(text));
  if (discardMatch && !VERIFICATION_SIGNALS.some(re => re.test(text))) {
    return result(null, 'discarded', 0, text, true, `matched discard signal: ${discardMatch}`);
  }

  // Run regex battery
  const hits = runPatterns(email);
  if (hits.length > 0) {
    const winner = hits[0];
    return result(winner.code, `regex:${winner.label}`, winner.confidence, text, false, null, null, hits);
  }

  // Has verification signals but regex found nothing — LLM fallback
  const hasVerificationSignal = VERIFICATION_SIGNALS.some(re => re.test(text));
  if (hasVerificationSignal && llmClient) {
    return await llmFallback(email, text, llmClient);
  }

  // No signals, no code found — discard
  return result(null, 'no-match', 0, text, true, 'no verification signals detected', null, []);
}

// ─── Regex runner ─────────────────────────────────────────────────────────────

function runPatterns(email) {
  const zones = buildSearchZones(email);
  const seen = new Map();
  for (const zone of zones) {
    for (const { re, label, minConfidence = 0.9, requireDigit = false, requireLetter = false, preserveCase = false } of PATTERNS) {
      const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
      const globalRe = new RegExp(re.source, flags);
      for (const m of zone.text.matchAll(globalRe)) {
        const code = normalizeCode(m[1], { preserveCase });
        if (code && code.length >= 4 && (!requireDigit || /[0-9]/.test(code)) && (!requireLetter || /[A-Z]/i.test(code))) {
          const candidate = {
            code,
            label,
            confidence: scoreCandidate(zone, minConfidence),
            index: typeof m.index === 'number' ? m.index : Number.MAX_SAFE_INTEGER,
            zone: zone.name
          };
          const existing = seen.get(code);
          if (!existing || isBetterCandidate(candidate, existing)) {
            seen.set(code, candidate);
          }
        }
      }
    }
  }
  return Array.from(seen.values())
    .sort((a, b) => {
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      if (zonePriority(a.zone) !== zonePriority(b.zone)) return zonePriority(a.zone) - zonePriority(b.zone);
      return a.index - b.index;
    })
    .map(({ index, zone, ...candidate }) => candidate);
}

function buildSearchZones(email) {
  const zones = [];
  if (email.subject) {
    zones.push({ name: 'subject', text: email.subject });
  }
  if (email.bodyPlain) {
    zones.push({ name: 'bodyPlain', text: normalizeForwardedText(email.bodyPlain) });
  }
  if (email.bodyHtml) {
    const prominentHtml = normalizeForwardedText(extractHtmlProminentText(email.bodyHtml));
    if (prominentHtml) {
      zones.push({ name: 'bodyHtmlProminent', text: prominentHtml });
    }
    zones.push({ name: 'bodyHtml', text: normalizeForwardedText(stripHtml(email.bodyHtml)) });
  }
  return zones.filter((zone) => zone.text && zone.text.trim());
}

function scoreCandidate(zone, minConfidence) {
  let confidence = minConfidence;
  if (zone.name === 'subject') confidence += 0.2;
  if (zone.name === 'bodyHtmlProminent') confidence += 0.12;
  if (zone.name === 'bodyHtml') confidence -= 0.02;
  return Math.max(0, Math.min(0.99, confidence));
}

function zonePriority(zone) {
  if (zone === 'subject') return 0;
  if (zone === 'bodyPlain') return 1;
  if (zone === 'bodyHtmlProminent') return 2;
  return 3;
}

function isBetterCandidate(candidate, existing) {
  if (candidate.confidence !== existing.confidence) return candidate.confidence > existing.confidence;
  if (zonePriority(candidate.zone) !== zonePriority(existing.zone)) {
    return zonePriority(candidate.zone) < zonePriority(existing.zone);
  }
  return candidate.index < existing.index;
}

function normalizeCode(raw, { preserveCase = false } = {}) {
  const cleaned = raw.trim().replace(/[–—]/g, '-');
  if (/[A-Za-z]/.test(cleaned) && /\s/.test(cleaned)) {
    const parts = cleaned.split(/\s+/);
    const kept = [];
    for (const part of parts) {
      if (!/^[A-Za-z0-9-]{2,16}$/.test(part)) break;
      kept.push(part);
      if (!/[0-9]/.test(part) && kept.length > 0) {
        kept.pop();
        break;
      }
    }
    if (kept.length > 0) {
      return normalizeCode(kept.join(' '), { preserveCase });
    }
  }

  const code = cleaned.replace(/\s+/g, '');
  if (/^[0-9-]+$/.test(code)) {
    return code.replace(/-/g, '');
  }
  if (/^[A-Z0-9-]+$/i.test(code)) {
    if (preserveCase) return code;
    return code.toUpperCase();
  }
  return code;
}

// ─── LLM fallback ─────────────────────────────────────────────────────────────

async function llmFallback(email, text, llmClient) {
  try {
    const prompt = `Extract the verification/2FA code from this email. Reply with ONLY the code itself (digits, letters, or mixed). If there's a confirmation link instead of a code, reply with just the full URL. If you cannot find any code or link, reply with the word: NONE.

Email subject: ${email.subject || '(none)'}
Email body:
${text.slice(0, 2000)}`;

    const response = await llmClient.complete(prompt);
    const raw = response.trim();

    if (raw === 'NONE' || !raw) {
      return result(null, 'llm:no-code', 0.8, text, true, 'LLM found no code', null, []);
    }

    if (!/^[A-Za-z0-9_-]{4,128}$/.test(raw) || !text.includes(raw)) {
      return result(null, 'llm:invalid-output', 0, '', true, 'Invalid or ungrounded LLM output', null, []);
    }

    return result(raw, 'llm:extracted', 0.85, text, false, null, null, [
      { code: raw, label: 'llm-extracted', confidence: 0.85 }
    ]);
  } catch (err) {
    return result(null, 'llm:error', 0, text, false, 'LLM extraction failed', err, []);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildSearchText(email) {
  const parts = [];
  if (email.subject) parts.push(email.subject);
  if (email.bodyPlain) parts.push(normalizeForwardedText(email.bodyPlain));
  if (email.bodyHtml) parts.push(normalizeForwardedText(stripHtml(email.bodyHtml)));
  return parts.join('\n');
}

function extractHtmlProminentText(html) {
  if (!html) return '';
  const snippets = [];

  const prominentTagRe = /<(button|h1|h2|h3)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  for (const match of html.matchAll(prominentTagRe)) {
    const text = stripHtml(match[2]).trim();
    if (text) snippets.push(text);
  }

  const roleButtonRe = /<([a-z0-9:-]+)\b[^>]*\brole=(["'])button\2[^>]*>([\s\S]*?)<\/\1>/gi;
  for (const match of html.matchAll(roleButtonRe)) {
    const text = stripHtml(match[3]).trim();
    if (text) snippets.push(text);
  }

  const styledTagRe = /<([a-z0-9:-]+)\b[^>]*\bstyle=(["'])([\s\S]*?)\2[^>]*>([\s\S]*?)<\/\1>/gi;
  for (const match of html.matchAll(styledTagRe)) {
    const style = match[3];
    const sizeMatch = style.match(/font-size\s*:\s*([0-9]+(?:\.[0-9]+)?)px/i);
    if (!sizeMatch || Number(sizeMatch[1]) < 18) continue;
    const text = stripHtml(match[4]).trim();
    if (text) snippets.push(text);
  }

  return snippets.join('\n');
}

function normalizeForwardedText(text) {
  if (!text) return text;
  return text
    .replace(/^-{2,}\s*Forwarded message\s*-{2,}\s*$/gim, '')
    .replace(/^(?:From|Date|Subject|To|Cc|Reply-To):[^\n]*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function result(code, method, confidence, raw, discarded = false, reason = null, error = null, candidates = []) {
  return {
    code,
    method,
    confidence,
    candidates,
    raw: raw?.slice(0, 500),
    discarded,
    reason,
    error: error?.message || null
  };
}

async function extractFromMime(rawMime, options = {}) {
  const parsed = parseMimeEnvelope(rawMime);
  return extractCode({
    subject: parsed.subject || '',
    bodyPlain: parsed.plain || '',
    bodyHtml: parsed.html || ''
  }, options);
}

module.exports = { extractCode, extractFromMime };
