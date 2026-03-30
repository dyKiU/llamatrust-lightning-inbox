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

// ─── Regex battery ────────────────────────────────────────────────────────────

const PATTERNS = [
  // "code is 123456" / "code: 847291" — label immediately before digits
  { re: /\b(?:code|pin|otp|token|password)\s*(?:is|:)\s*([0-9]{4,8})\b/i, label: 'code-is-digits' },

  // "Your code: 123456" / "Enter code 847291"
  { re: /\b(?:your|use|enter|use\s+the)\s+(?:verification\s+|security\s+|access\s+|login\s+|one[- ]time\s+)?(?:code|pin|otp|token)\s*[:\-–]?\s*([0-9]{4,8})\b/i, label: 'your-code-digits' },

  // "verification code: 847291" / "security code 391047"
  { re: /\b(?:verification|confirm(?:ation)?|security|one[- ]time|access|login|auth(?:entication)?|OTP)\s*(?:code|pin|password|number|token)?\s*[:\-–]\s*([0-9]{4,8})\b/i, label: 'labeled-digits' },

  // Standalone 6-8 digit block surrounded by non-digit chars (high signal on its own line)
  { re: /(?:^|\n|\s{2,})([0-9]{6,8})(?:\s{2,}|\n|$)/, label: '6-8-digit-isolated', minConfidence: 0.7 },

  // Fallback: any 6-digit block near a verification keyword (same sentence/line)
  { re: /(?:verif|confirm|secur|sign[- ]?in|log[- ]?in|auth|otp|2fa)[^\n]{0,80}([0-9]{6,8})/i, label: '6-digit-near-keyword', minConfidence: 0.75 },
  { re: /([0-9]{6,8})[^\n]{0,80}(?:verif|confirm|secur|sign[- ]?in|log[- ]?in|auth|otp|2fa)/i, label: 'keyword-after-digits', minConfidence: 0.75 },

  // Alphanumeric codes with separators: AB-4829, XYZ-123456
  { re: /\b([A-Z]{2,4}[-–][0-9]{3,6})\b/, label: 'alpha-dash-numeric' },

  // Confirmation/magic links — extract the token param
  { re: /https?:\/\/[^\s"'<>]+[?&](?:token|code|key|confirm|verify|verifyCode)=([A-Za-z0-9_\-]{6,64})/, label: 'url-token' },
  { re: /https?:\/\/[^\s"'<>]*\/(?:confirm|verify|activate|validate)\/([A-Za-z0-9_\-]{8,64})/, label: 'url-path-token' },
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

async function extractCode(email, { llmClient = null } = {}) {
  const text = buildSearchText(email);

  // Check for obvious discard signals first
  const discardMatch = DISCARD_SIGNALS.find(re => re.test(text));
  if (discardMatch && !VERIFICATION_SIGNALS.some(re => re.test(text))) {
    return result(null, 'discarded', 0, text, true, `matched discard signal: ${discardMatch}`);
  }

  // Run regex battery
  const hit = runPatterns(text);
  if (hit) {
    return result(hit.code, `regex:${hit.label}`, hit.confidence, text);
  }

  // Has verification signals but regex found nothing — LLM fallback
  const hasVerificationSignal = VERIFICATION_SIGNALS.some(re => re.test(text));
  if (hasVerificationSignal && llmClient) {
    return await llmFallback(email, text, llmClient);
  }

  // No signals, no code found — discard
  return result(null, 'no-match', 0, text, true, 'no verification signals detected');
}

// ─── Regex runner ─────────────────────────────────────────────────────────────

function runPatterns(text) {
  for (const { re, label, minConfidence = 0.9 } of PATTERNS) {
    const m = text.match(re);
    if (m) {
      const code = m[1].trim().replace(/\s+/g, '');
      if (code.length >= 4) {
        return { code, label, confidence: minConfidence };
      }
    }
  }
  return null;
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
      return result(null, 'llm:no-code', 0.8, text, true, 'LLM found no code');
    }

    return result(raw, 'llm:extracted', 0.85, text);
  } catch (err) {
    return result(null, 'llm:error', 0, text, false, `LLM error: ${err.message}`, err);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildSearchText(email) {
  const parts = [];
  if (email.subject) parts.push(email.subject);
  if (email.bodyPlain) parts.push(email.bodyPlain);
  if (email.bodyHtml) parts.push(stripHtml(email.bodyHtml));
  return parts.join('\n');
}

function result(code, method, confidence, raw, discarded = false, reason = null, error = null) {
  return { code, method, confidence, raw: raw?.slice(0, 500), discarded, reason, error: error?.message || null };
}

module.exports = { extractCode };
