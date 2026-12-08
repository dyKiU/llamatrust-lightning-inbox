/**
 * Tests for the 2FA code extractor — regex battery + LLM fallback logic.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { extractCode, extractFromMime } = require('../src/services/codeExtractor');

function email(subject, bodyPlain, bodyHtml) {
  return { subject, bodyPlain, bodyHtml };
}

describe('Code Extractor — regex battery', () => {

  test('extracts plain 6-digit code', async () => {
    const r = await extractCode(email('Your login code', 'Your verification code is 847291', null));
    assert.equal(r.code, '847291');
    assert.equal(r.discarded, false);
  });

  test('extracts labeled code from subject', async () => {
    const r = await extractCode(email('Security code: 293847', '', null));
    assert.equal(r.code, '293847');
  });

  test('prefers subject-local Reddit verification code over SES metadata noise', async () => {
    const r = await extractCode(email(
      '007811 is your Reddit verification code',
      `From: 0100019d44be188e-564723ae-0b2b-44d4-bb0f-f648d4cddb13-000000@email.amazonses.com

Use the code above to verify your Reddit account.`,
      null
    ));
    assert.equal(r.code, '007811');
    assert.ok(r.candidates.some((candidate) => candidate.code === '007811'));
  });

  test('prefers subject six-digit verification code over body keyword noise', async () => {
    const r = await extractCode(email(
      '291515 is your verification code',
      'Delivery reference 564723 was generated for your request. Verification details follow.',
      null
    ));
    assert.equal(r.code, '291515');
    assert.equal(r.candidates[0].code, '291515');
  });

  test('extracts 8-digit code', async () => {
    const r = await extractCode(email('Amazon OTP', 'Your one-time password: 12345678', null));
    assert.equal(r.code, '12345678');
  });

  test('extracts 4-digit code', async () => {
    const r = await extractCode(email('Login code', 'Your code is 4821', null));
    assert.equal(r.code, '4821');
  });

  test('extracts 5-digit code', async () => {
    const r = await extractCode(email('Security code', 'Security code: 58214', null));
    assert.equal(r.code, '58214');
  });

  test('extracts 7-digit code', async () => {
    const r = await extractCode(email('Verification code', 'Your verification code is 5821493', null));
    assert.equal(r.code, '5821493');
  });

  test('extracts alphanumeric code', async () => {
    const r = await extractCode(email('Confirm your email', 'Enter code AB-4829 to verify', null));
    assert.equal(r.code, 'AB-4829');
  });

  test('extracts token from confirmation URL', async () => {
    const r = await extractCode(email('Verify your account', 'Click: https://app.example.com/verify?token=abc123xyz789', null));
    assert.equal(r.code, 'abc123xyz789');
    assert.match(r.method, /url-token/);
  });

  test('extracts code from HTML email', async () => {
    const html = '<div>Your <strong>verification code</strong> is <span style="font-size:32px">552891</span></div>';
    const r = await extractCode(email('Verify', null, html));
    assert.equal(r.code, '552891');
  });

  test('prefers prominent HTML verification code over surrounding HTML noise', async () => {
    const html = `
      <div style="font-size:12px">Reference 111111</div>
      <h2>Verification code</h2>
      <div style="font-size:32px">552891</div>
      <div style="font-size:12px">Ticket 222222</div>
    `;
    const r = await extractCode(email('Verify', null, html));
    assert.equal(r.code, '552891');
    assert.equal(r.candidates[0].code, '552891');
  });

  test('extracts six-digit code from subject fallback', async () => {
    const r = await extractCode(email('Verification 654321', '', null));
    assert.equal(r.code, '654321');
  });

  test('extracts split six-digit code with spaces', async () => {
    const r = await extractCode(email(
      'Your verification code',
      "hey - here's the six digit code:\n\n037 271",
      null
    ));
    assert.equal(r.code, '037271');
  });

  test('extracts split six-digit code with hyphen', async () => {
    const r = await extractCode(email(
      'Security code',
      'Your security code is 037-271',
      null
    ));
    assert.equal(r.code, '037271');
  });

  test('extracts yahoo-style dashed alphanumeric code', async () => {
    const r = await extractCode(email(
      'Yahoo verification code',
      'Use verification code AB12-CD34 to continue signing in.',
      null
    ));
    assert.equal(r.code, 'AB12-CD34');
  });

  test('extracts short mixed dashed token from code label', async () => {
    const r = await extractCode(email(
      'Manual verification note',
      'Your verification code is 842-abc',
      null
    ));
    assert.equal(r.code, '842-ABC');
  });

  test('extracts short mixed dashed token after code line break', async () => {
    const r = await extractCode(email(
      'Manual verification note',
      "hey - here's the code:\n\n842-abc",
      null
    ));
    assert.equal(r.code, '842-ABC');
  });

  test('extracts forwarded short mixed dashed token from gmail-style body', async () => {
    const r = await extractCode(email(
      "Fwd: hey there's a code",
      `---------- Forwarded message ---------
From: Peter Jaeckel <peter@llamatree.co.uk>
Date: Tue, Mar 31, 2026 at 2:18 PM
Subject: hey there's a code
To: <bamboo.key.camp.announce@example.test>

hey - here's a code:

842-abc`,
      null
    ));
    assert.equal(r.code, '842-ABC');
    assert.ok(Array.isArray(r.candidates));
    assert.equal(r.candidates[0].code, '842-ABC');
  });

  test('returns multiple candidates when forwarded thread contains multiple plausible codes', async () => {
    const r = await extractCode(email(
      'Fwd: codes',
      `---------- Forwarded message ---------
From: Example <verify@example.com>
Subject: code

here are the codes:

842-ABC
842-ABD`,
      null
    ));
    assert.equal(r.code, '842-ABC');
    assert.deepEqual(r.candidates.map((candidate) => candidate.code), ['842-ABC', '842-ABD']);
  });

  test('keeps the Reddit-style subject winner at the top of the candidate list', async () => {
    const r = await extractCode(email(
      '007811 is your Reddit verification code',
      'Envelope sender 291515@email.amazonses.com and reference 564723 should not beat the subject code.',
      null
    ));
    assert.equal(r.code, '007811');
    assert.ok(r.candidates.length >= 1);
    assert.equal(r.candidates[0].code, '007811');
  });

  test('extracts forwarded split numeric code from gmail-style body', async () => {
    const r = await extractCode(email(
      'Fwd: verification code',
      `---------- Forwarded message ---------
From: Example <verify@example.com>
Subject: verification code

Your verification code is

037 271`,
      null
    ));
    assert.equal(r.code, '037271');
  });

  test('extracts split 8-digit code with space', async () => {
    const r = await extractCode(email(
      'Dropbox security code',
      'Use security code 1234 5678 to sign in.',
      null
    ));
    assert.equal(r.code, '12345678');
  });

  test('extracts multi-segment numeric code', async () => {
    const r = await extractCode(email(
      'Verification code',
      'Your verification code is 12 34 56',
      null
    ));
    assert.equal(r.code, '123456');
  });

  test('extracts contiguous mixed short token', async () => {
    const r = await extractCode(email(
      'Yahoo verification code',
      'Use verification code A1B2C3 to continue.',
      null
    ));
    assert.equal(r.code, 'A1B2C3');
  });

  test('extracts labeled opaque token outside URL', async () => {
    const r = await extractCode(email(
      'Forum password reset',
      'Your reset token is 7d3a0e9b-2f44-4c1b-a991-10ab32cd98ef',
      null
    ));
    assert.equal(r.code, '7d3a0e9b-2f44-4c1b-a991-10ab32cd98ef');
  });

  test('extracts Dropbox-style magic link token from HTML href', async () => {
    const html = '<html><body><a href="https://dropbox.example.com/confirm?token=Axz8f9Kp2m">Sign in</a></body></html>';
    const r = await extractCode(email('Sign in to Dropbox', '', html));
    assert.equal(r.code, 'Axz8f9Kp2m');
    assert.match(r.method, /url-token/);
  });

  test('extracts Reddit-style reset token from URL path', async () => {
    const r = await extractCode(email(
      'Reset your Reddit password',
      'Visit https://reddit.example.com/reset/confirm/abc123xyz789TOKEN to continue',
      null
    ));
    assert.equal(r.code, 'abc123xyz789TOKEN');
    assert.match(r.method, /url-path-token/);
  });

  test('discards newsletter/marketing email', async () => {
    const r = await extractCode(email('Weekly digest', 'Click here to view your newsletter. Unsubscribe here.', null));
    assert.equal(r.discarded, true);
    assert.equal(r.code, null);
  });

  test('discards email with no code and no signals', async () => {
    const r = await extractCode(email('Hello', 'Just a friendly message with no codes.', null));
    assert.equal(r.discarded, true);
    assert.equal(r.code, null);
  });

  test('ProtonMail-style verification', async () => {
    const r = await extractCode(email(
      'Your ProtonMail verification code',
      'Your verification code is: 391047\nThis code expires in 10 minutes.',
      null
    ));
    assert.equal(r.code, '391047');
    assert.equal(r.discarded, false);
  });

  test('Amazon-style confirmation link', async () => {
    const r = await extractCode(email(
      'Confirm your Amazon account',
      'Click to confirm: https://www.amazon.com/ap/confirm?verifyCode=Axz8f9Kp2m',
      null
    ));
    assert.ok(r.code);
    assert.match(r.code, /Axz8f9Kp2m/);
  });
});

describe('Code Extractor — MIME parsing', () => {
  const fixtureDir = path.join(__dirname, 'fixtures');

  function loadFixture(name) {
    return require(path.join(fixtureDir, `${name}.json`));
  }

  const mimeFixtures = [
    'multipart-related-start-root',
    'multipart-related-start-root-no-match',
    'multipart-related-start-cid-root',
    'multipart-related-start-cid-root-no-match',
    'multipart-related-start-encoded-b',
    'multipart-related-start-encoded-q-no-match',
    'mime-attachment-filename-rfc2231',
    'mime-attachment-filename-rfc2231-no-match',
    'mime-attachment-filename-encoded-word',
    'mime-attachment-filename-encoded-word-no-match',
    'mime-attachment-filename-code',
    'mime-attachment-filename-code-no-match',
    'mime-content-description-code',
    'mime-content-description-code-no-match',
    'mime-content-id-code',
    'mime-content-id-code-no-match',
    'message-rfc822-nested-multipart',
    'message-rfc822-nested-multipart-no-match',
    'invalid-base64-multipart',
  ];

  for (const name of mimeFixtures) {
    test(name, async () => {
      const fixture = loadFixture(name);
      const r = await extractFromMime(fixture.mime);
      if (fixture.expectedDiscarded) {
        assert.equal(r.discarded, true, `expected discarded for ${name}`);
        assert.equal(r.code, null, `expected null code for ${name}`);
      } else {
        assert.equal(r.discarded, false, `expected not discarded for ${name}`);
        assert.equal(r.code, fixture.expectedCode, `code mismatch for ${name}`);
      }
    });
  }
});

describe('Code Extractor — LLM fallback', () => {
  test('rejects LLM output absent from the source email', async () => {
    let called = false;
    const mockLLM = {
      complete: async () => { called = true; return '728491'; }
    };
    const r = await extractCode(
      email('Verify your account', 'Please confirm — your access details inside.', null),
      { llmClient: mockLLM }
    );
    assert.equal(called, true);
    assert.equal(r.code, null);
    assert.equal(r.method, 'llm:invalid-output');
    assert.match(r.method, /llm/);
  });

  test('does NOT call LLM when no verification signals', async () => {
    let called = false;
    const mockLLM = { complete: async () => { called = true; return '999'; } };
    const r = await extractCode(
      email('Hi there', 'Nothing interesting here.', null),
      { llmClient: mockLLM }
    );
    assert.equal(called, false);
    assert.equal(r.discarded, true);
  });

  test('handles LLM returning NONE', async () => {
    const mockLLM = { complete: async () => 'NONE' };
    const r = await extractCode(
      email('Sign in to continue', 'Welcome back, please confirm your identity.', null),
      { llmClient: mockLLM }
    );
    assert.equal(r.code, null);
    assert.equal(r.discarded, true);
  });

  test('handles LLM error gracefully', async () => {
    const mockLLM = { complete: async () => { throw new Error('timeout'); } };
    const r = await extractCode(
      email('Confirm your account', 'Verify to continue.', null),
      { llmClient: mockLLM }
    );
    assert.equal(r.code, null);
    assert.match(r.method, /llm:error/);
    assert.equal(r.discarded, false); // error ≠ discard — caller decides
  });
});
