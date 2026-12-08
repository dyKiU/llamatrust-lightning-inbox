'use strict';

const MAX_MIME_CHARS = 200000;
const MAX_TEXT_CHARS = 50000;
const MAX_MULTIPART_PARTS = 64;
const MAX_MIME_BOUNDARY_CHARS = 200;

// Minimal signal set for MIME metadata filtering (filenames, Content-ID, etc.)
const MIME_VERIFICATION_SIGNALS = [
  /verif/i, /confirm/i, /activate/i, /security\s+code/i, /one[- ]time/i,
  /sign[- ]?in/i, /log[- ]?in/i, /authentication/i, /\bOTP\b/, /\b2FA\b/,
  /access\s+code/i, /reset\s*password/i, /magic\s+link/i, /welcome.*code/i,
  /backup\s+code/i, /recovery\s+code/i,
];

function parseMimeEnvelope(rawMime, budget = { remaining: 128 }, depth = 0) {
  if (depth > 16 || --budget.remaining < 0) throw new Error('MIME complexity limit');
  const normalized = limitText(String(rawMime || '').replace(/\r\n/g, '\n'), MAX_MIME_CHARS);
  const { headers, body } = splitHeadersAndBody(normalized);
  const subject = limitText(headers.subject || '', 512);
  const contentType = headers['content-type'] || 'text/plain';
  const headerMetadata = limitText(extractTopLevelHeaderCandidateText(headers));

  if (/multipart\//i.test(contentType)) {
    const textParts = collectMimeTextParts({ contentType, transferEncoding: headers['content-transfer-encoding'] || '', body }, budget, depth + 1);
    const plainBody = textParts
      .filter(part => /^text\/plain/i.test(part.contentType))
      .map(part => limitText(decodeMimeBody(part.body, part.transferEncoding, part.contentType)).trim())
      .filter(Boolean)
      .join('\n\n');
    const plain = [headerMetadata, plainBody].filter(Boolean).join('\n\n');
    const html = textParts
      .filter(part => /^text\/html/i.test(part.contentType))
      .map(part => limitText(decodeMimeBody(part.body, part.transferEncoding, part.contentType)).trim())
      .filter(Boolean)
      .join('\n');
    if (plain || html) {
      return { subject, plain, html };
    }
  }

  if (/text\/html/i.test(contentType)) {
    return {
      subject,
      plain: headerMetadata,
      html: limitText(decodeMimeBody(body, headers['content-transfer-encoding'], contentType)).trim()
    };
  }

  return {
    subject,
    plain: [headerMetadata, limitText(decodeMimeBody(body, headers['content-transfer-encoding'], contentType)).trim()].filter(Boolean).join('\n\n'),
    html: ''
  };
}

function splitHeadersAndBody(raw) {
  const separator = raw.indexOf('\n\n');
  if (separator === -1) return { headers: {}, body: raw };
  return {
    headers: parseHeaders(raw.slice(0, separator)),
    body: raw.slice(separator + 2)
  };
}

function parseHeaders(rawHeaders) {
  const unfolded = rawHeaders.replace(/\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of unfolded.split('\n')) {
    const index = line.indexOf(':');
    if (index === -1) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    const value = decodeHeaderValue(line.slice(index + 1).trim());
    headers[name] = value;
  }
  return headers;
}

function getBoundary(contentType) {
  const match = contentType.match(/boundary="?([^";]+)"?/i);
  if (!match) return null;
  const boundary = String(match[1] || '').trim();
  if (!boundary || boundary.length > MAX_MIME_BOUNDARY_CHARS) return null;
  if (/[\r\n\t ]/.test(boundary)) return null;
  if (/[\u0000-\u001f\u007f]/.test(boundary)) return null;
  return boundary;
}

function getContentTypeParam(contentType, name) {
  const value = getMimeParamValue(contentType, name);
  return value ? value.toLowerCase() : null;
}

function getHeaderParam(headerValue, name) {
  const value = getMimeParamValue(headerValue, name);
  return value ? value.trim() : null;
}

function getMimeParamValue(headerValue, name) {
  const source = String(headerValue || '');
  const escapedName = escapeRegExp(name);
  const extendedMatch = source.match(new RegExp(`${escapedName}\\*=\\s*(?:"((?:\\\\.|[^"])*)"|(\\S+?(?=;|$)))`, 'i'));
  if (extendedMatch) {
    const extendedValue = decodeQuotedHeaderParam(extendedMatch[1] ?? extendedMatch[2] ?? '');
    const decodedExtended = decodeRfc2231ParamValue(extendedValue);
    if (decodedExtended) return decodedExtended;
  }
  const match = source.match(new RegExp(`${escapedName}=\\s*(?:"((?:\\\\.|[^"])*)"|(\\S+?(?=;|$)))`, 'i'));
  if (!match) return null;
  return decodeEncodedWords(decodeQuotedHeaderParam(match[1] ?? match[2] ?? ''));
}

function decodeQuotedHeaderParam(value) {
  return String(value || '').replace(/\\(.)/g, '$1').trim();
}

function decodeRfc2231ParamValue(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  const extended = source.match(/^([^']*)'[^']*'(.*)$/);
  if (!extended) return decodeEncodedWords(source);
  const [, charset, encodedValue] = extended;
  try {
    return decodeBufferWithCharset(decodeRfc2231ValueToBuffer(encodedValue), normalizeCharset(charset || 'utf-8'));
  } catch {
    return decodeEncodedWords(source);
  }
}

function decodeRfc2231ValueToBuffer(value) {
  const source = String(value || '');
  const bytes = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(source.slice(i + 1, i + 3))) {
      bytes.push(parseInt(source.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    bytes.push(source.charCodeAt(i) & 0xFF);
  }
  return Buffer.from(bytes);
}

function normalizeContentId(value) {
  const contentId = String(value || '').trim();
  if (!contentId) return null;
  const unwrapped = contentId.replace(/^<+|>+$/g, '').trim();
  if (!unwrapped) return null;
  return unwrapped.replace(/^cid:/i, '').trim().toLowerCase();
}

function parseMultipartBody(body, boundary, parentContentType = '') {
  const marker = `--${boundary}`;
  const endMarker = `--${boundary}--`;
  const parts = [];
  const defaultContentType = /^multipart\/digest/i.test(parentContentType) ? 'message/rfc822' : 'text/plain';
  for (const chunk of body.split(marker)) {
    if (parts.length >= MAX_MULTIPART_PARTS) break;
    const trimmed = chunk.trim();
    if (!trimmed || trimmed === '--' || trimmed === endMarker) continue;
    const cleaned = trimmed.replace(/--$/, '').trim();
    const { headers, body: partBody } = splitHeadersAndBody(cleaned);
    const inferredRfc822 = !headers['content-type'] && defaultContentType === 'message/rfc822';
    parts.push({
      contentType: headers['content-type'] || defaultContentType,
      transferEncoding: headers['content-transfer-encoding'] || '',
      contentDisposition: headers['content-disposition'] || '',
      contentDescription: headers['content-description'] || '',
      contentLocation: headers['content-location'] || '',
      contentId: normalizeContentId(headers['content-id']),
      body: inferredRfc822 ? cleaned : partBody
    });
  }
  return parts;
}

function collectMimeTextParts(part, budget, depth) {
  if (depth > 16 || --budget.remaining < 0) throw new Error('MIME complexity limit');
  if (!part || !part.contentType) return [];

  if (/^message\/rfc822/i.test(part.contentType)) {
    const nested = parseMimeEnvelope(part.body, budget, depth + 1);
    const nestedParts = [];
    const nestedPlain = [nested.subject, nested.plain].filter(Boolean).join('\n');
    if (nestedPlain) {
      nestedParts.push({ contentType: 'text/plain', transferEncoding: '', body: nestedPlain });
    }
    if (nested.html) {
      nestedParts.push({ contentType: 'text/html', transferEncoding: '', body: nested.html });
    }
    return nestedParts;
  }

  if (!/multipart\//i.test(part.contentType)) {
    if (/^text\//i.test(part.contentType)) return [part];
    const metadataText = extractMimePartMetadataText(part);
    if (!metadataText) return [];
    return [{ contentType: 'text/plain', transferEncoding: '', body: metadataText }];
  }

  const boundary = getBoundary(part.contentType);
  if (!boundary) {
    return [{ contentType: 'text/plain', transferEncoding: part.transferEncoding || '', body: part.body }];
  }

  if (/^multipart\/related/i.test(part.contentType)) {
    const children = parseMultipartBody(part.body, boundary, part.contentType).slice(0, MAX_MULTIPART_PARTS);
    if (children.length === 0) return [];

    const startContentId = normalizeContentId(getContentTypeParam(part.contentType, 'start'));
    const relatedType = getContentTypeParam(part.contentType, 'type');
    const rootPart = (startContentId
      ? children.find(child => child.contentId === startContentId)
      : null) || (relatedType
      ? children.find(child => String(child.contentType || '').toLowerCase().startsWith(relatedType))
      : null) || children[0];

    if (!rootPart) return [];
    return collectMimeTextParts(rootPart, budget, depth + 1).slice(0, MAX_MULTIPART_PARTS);
  }

  if (/^multipart\/alternative/i.test(part.contentType)) {
    const children = parseMultipartBody(part.body, boundary, part.contentType).slice(0, MAX_MULTIPART_PARTS);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const selected = collectMimeTextParts(children[i], budget, depth + 1).slice(0, MAX_MULTIPART_PARTS);
      if (selected.length > 0) return selected;
    }
    return [];
  }

  return parseMultipartBody(part.body, boundary, part.contentType)
    .slice(0, MAX_MULTIPART_PARTS)
    .flatMap(child => collectMimeTextParts(child, budget, depth + 1))
    .slice(0, MAX_MULTIPART_PARTS);
}

function extractMimePartMetadataText(part) {
  const name = getHeaderParam(part.contentType, 'name');
  const filename = getHeaderParam(part.contentDisposition, 'filename');
  const contentDescription = decodeHeaderValue(part.contentDescription || '').trim();
  const contentLocation = decodeHeaderValue(part.contentLocation || '').trim();
  const candidates = [part.contentId, filename, name, contentDescription, contentLocation].filter(Boolean);
  return candidates.find(value => looksLikeUsefulMimeMetadata(value)) || '';
}

function looksLikeUsefulMimeMetadata(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  if (MIME_VERIFICATION_SIGNALS.some(re => re.test(text))) return true;
  if (/\b[0-9]{4,8}\b/.test(text)) return true;
  if (/\b[A-Z0-9]{2,8}(?:[-_ ][A-Z0-9]{2,8}){1,3}\b/i.test(text)) return true;
  return false;
}

function decodeMimeBody(body, transferEncoding = '', contentType = '') {
  const charset = getCharset(contentType);
  if (/base64/i.test(transferEncoding)) {
    try {
      const decoded = decodeBufferWithCharset(Buffer.from(body.replace(/\s+/g, ''), 'base64'), charset);
      return shouldUseDecodedBase64(body, decoded) ? decoded : body;
    } catch {
      return body;
    }
  }
  if (/quoted-printable/i.test(transferEncoding)) {
    return decodeQuotedPrintable(body, charset);
  }
  return body;
}

function decodeQuotedPrintable(str, charset = 'utf-8') {
  return decodeBufferWithCharset(decodeQuotedPrintableToBuffer(str), charset);
}

function shouldUseDecodedBase64(rawBody, decodedBody) {
  const decoded = String(decodedBody || '');
  if (!decoded) return false;
  if (decoded.includes('\uFFFD')) return false;

  const significantChars = decoded.replace(/[\r\n\t]/g, '');
  if (!significantChars) return false;

  let printable = 0;
  for (const char of significantChars) {
    const codePoint = char.codePointAt(0);
    if (codePoint >= 32 && codePoint !== 127) printable += 1;
  }
  if (printable / significantChars.length < 0.85) return false;

  const raw = String(rawBody || '');
  const rawHasSignal = MIME_VERIFICATION_SIGNALS.some(re => re.test(raw)) || /\b[0-9]{4,8}\b/.test(raw);
  const decodedHasSignal = MIME_VERIFICATION_SIGNALS.some(re => re.test(decoded)) || /\b[0-9]{4,8}\b/.test(decoded);
  if (rawHasSignal && !decodedHasSignal) return false;

  return true;
}

function decodeHeaderValue(value) {
  const source = String(value || '');
  if (!/=\?.+\?[bq]\?.+\?=/i.test(source)) return source;
  return decodeEncodedWords(source).replace(/\s{2,}/g, ' ');
}

function extractTopLevelHeaderCandidateText(headers) {
  const values = [];
  const namedHeaders = [
    ['x-verification-code', 'x verification code'],
    ['x-otp', 'x otp'],
    ['x-transaction-id', 'x transaction id'],
    ['x-auth-code', 'x auth code'],
    ['x-passcode', 'x passcode'],
    ['x-2fa-code', 'x 2fa code'],
    ['x-reset-token', 'x reset token'],
  ];
  for (const [name, label] of namedHeaders) {
    const value = String(headers[name] || '').trim();
    if (!looksLikeUsefulMimeMetadata(value)) continue;
    values.push(`${label}: ${value}`);
  }
  const addressHeaders = [
    ['from', 'from'],
    ['to', 'to'],
    ['reply-to', 'reply to'],
    ['cc', 'cc'],
    ['bcc', 'bcc'],
  ];
  for (const [name, label] of addressHeaders) {
    const displayName = extractMailboxDisplayName(headers[name]);
    if (!looksLikeUsefulMimeMetadata(displayName)) continue;
    values.push(`${label}: ${displayName}`);
  }
  return values.join('\n');
}

function extractMailboxDisplayName(headerValue) {
  const source = String(headerValue || '').trim();
  if (!source) return '';
  const angleIndex = source.indexOf('<');
  if (angleIndex === -1) return '';
  return source.slice(0, angleIndex).trim().replace(/^"+|"+$/g, '');
}

function decodeEncodedWords(value) {
  const source = String(value || '');
  if (!/=\?.+\?[bq]\?.+\?=/i.test(source)) return source;
  return source.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_match, charset, encoding, text) => {
    const normalizedCharset = normalizeCharset(charset);
    try {
      if (/^b$/i.test(encoding)) {
        return decodeBufferWithCharset(Buffer.from(text, 'base64'), normalizedCharset);
      }
      return decodeBufferWithCharset(
        decodeQuotedPrintableToBuffer(String(text || '').replace(/_/g, ' ')),
        normalizedCharset
      );
    } catch {
      return _match;
    }
  });
}

function decodeQuotedPrintableToBuffer(str) {
  const source = String(str || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(source.slice(i + 1, i + 3))) {
      bytes.push(parseInt(source.slice(i + 1, i + 3), 16));
      i += 2;
      continue;
    }
    bytes.push(source.charCodeAt(i) & 0xFF);
  }
  return Buffer.from(bytes);
}

function getCharset(contentType) {
  const match = String(contentType || '').match(/charset="?([^";]+)"?/i);
  return normalizeCharset(match ? match[1] : 'utf-8');
}

function normalizeCharset(charset) {
  const normalized = String(charset || 'utf-8').trim().toLowerCase();
  if (normalized === 'utf8') return 'utf-8';
  if (normalized === 'us-ascii' || normalized === 'ascii') return 'utf-8';
  if (normalized === 'windows-1252' || normalized === 'cp1252') return 'latin1';
  if (normalized === 'latin1' || normalized === 'iso-8859-1' || normalized === 'iso8859-1') return 'latin1';
  return 'utf-8';
}

function decodeBufferWithCharset(buffer, charset = 'utf-8') {
  const normalized = normalizeCharset(charset);
  const source = Buffer.from(buffer || '');
  if (normalized === 'latin1') return source.toString('latin1');
  const utf8 = source.toString('utf8');
  return shouldFallbackDecodedUtf8ToLatin1(utf8) ? source.toString('latin1') : utf8;
}

function shouldFallbackDecodedUtf8ToLatin1(text) {
  const decoded = String(text || '');
  if (!decoded) return false;
  const replacementChars = (decoded.match(/\uFFFD/g) || []).length;
  if (replacementChars < 2) return false;
  return replacementChars / decoded.length >= 0.01;
}

function limitText(value, maxChars = MAX_TEXT_CHARS) {
  return String(value || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .slice(0, maxChars);
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

module.exports = { parseMimeEnvelope };
