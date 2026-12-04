import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// `clipLink.ts` is written in the renderer's plain-script shape — no top-level `export`, a
// `module.exports` shim at the foot — so it is loadable by a `<script>` tag, `require`-able from
// `main/main.ts`, and `require`-able here. One implementation, three consumers.
const require_ = createRequire(import.meta.url);
const { openableUrl, openableLink, openLinkLabel, MAX_URL_CHARS } = require_('./clipLink.ts') as {
  openableUrl: (text: string | undefined | null) => string | null;
  openableLink: (text: string | undefined | null) => { url: string; host: string } | null;
  openLinkLabel: (host: string) => string;
  MAX_URL_CHARS: number;
};

test('an http or https URL is openable, whitespace and all', () => {
  assert.equal(openableUrl('https://example.com/a-thing'), 'https://example.com/a-thing');
  assert.equal(openableUrl('http://10.0.0.1:8080/x'), 'http://10.0.0.1:8080/x');
  assert.equal(openableUrl('  https://example.com  '), 'https://example.com');
});

test('the string that is returned is the one on screen, not a normalised one', () => {
  // `new URL('https://Example.COM')` gives `https://example.com/` — a different string from the one
  // the row displays. Opening something other than what is drawn is small here and is the same
  // class of surprise this file exists to refuse.
  assert.equal(openableUrl('https://Example.COM'), 'https://Example.COM');
});

test('every scheme but http and https is refused, including the harmless-looking ones', () => {
  for (const text of [
    'file:///Users/someone/.ssh/id_rsa',
    'x-apple.systempreferences://com.apple.preference.security',
    'javascript:alert(1)',
    'vnc://10.0.0.5',
    'smb://server/share',
    'mailto:someone@example.com',
    'tel:+919800000001',
  ]) {
    assert.equal(openableUrl(text), null, `${text} was called openable`);
  }
});

test('prose containing a link is not a link', () => {
  // The button and the row's own text would otherwise disagree about what is about to happen.
  assert.equal(openableUrl('Read https://example.com later'), null);
  assert.equal(openableUrl('https://example.com is the one'), null);
  // Two links have no single answer, so there is no button.
  assert.equal(openableUrl('https://a.example\nhttps://b.example'), null);
});

test('plain text, empty and absent all answer null', () => {
  assert.equal(openableUrl('Meeting notes — Project ConnectSuite'), null);
  assert.equal(openableUrl('example.com'), null, 'no scheme is not a URL, it is a word with a dot');
  assert.equal(openableUrl(''), null);
  assert.equal(openableUrl(undefined), null);
  assert.equal(openableUrl(null), null);
});

test('the length bound is stated rather than left to openExternal', () => {
  const long = `https://example.com/${'a'.repeat(MAX_URL_CHARS)}`;
  assert.equal(openableUrl(long), null);
  // The control: one character under the bound still answers, so the refusal above is the bound
  // doing its job and not the function refusing every long string it is shown.
  const atLimit = `https://e.co/${'a'.repeat(MAX_URL_CHARS - 'https://e.co/'.length)}`;
  assert.equal(atLimit.length, MAX_URL_CHARS);
  assert.equal(openableUrl(atLimit), atLimit);
});

// ---- Roadmap row 13: the destination host, exactly as the system resolves it ---------------------
//
// The host is `new URL(text).hostname` — the WHATWG parser Chromium and the browser that
// `shell.openExternal` hands the link to both use — and it is shown whole: never prettified (no
// Unicode for an `xn--` host), never shortened. When it cannot be read there is no Open at all.

const hostOf = (text: string) => openableLink(text)?.host ?? null;

test('row 13: userinfo is not the destination — bank.com@evil.com goes to evil.com, and says so', () => {
  assert.equal(hostOf('https://bank.com@evil.com'), 'evil.com');
  assert.equal(hostOf('https://bank.com:secret@evil.com/login'), 'evil.com');
  assert.equal(openLinkLabel(hostOf('https://bank.com@evil.com')!), 'Open evil.com');
  assert.ok(!openLinkLabel(hostOf('https://bank.com@evil.com')!).includes('bank.com'));
});

test('row 13: an IDN host is shown as the punycode the system resolves, never as its Unicode lookalike', () => {
  // The first letter is Cyrillic а (U+0430), which renders exactly like Latin a.
  assert.equal(hostOf('https://\u0430pple.com'), 'xn--pple-43d.com');
  assert.equal(hostOf('https://münchen.de'), 'xn--mnchen-3ya.de');
  assert.equal(hostOf('https://xn--pple-43d.com'), 'xn--pple-43d.com', 'already punycode stays punycode');
  assert.ok(/^[\x20-\x7e]+$/.test(openLinkLabel(hostOf('https://\u0430pple.com')!)), 'the label is plain ASCII');
});

test('row 13: a very long host is returned and labelled whole — nothing is cut off', () => {
  const label63 = 'a'.repeat(63);
  const host = `${label63}.${label63}.${label63}.example.com`;
  assert.equal(hostOf(`https://${host}/x`), host);
  assert.equal(openLinkLabel(host), `Open ${host}`);
  assert.ok(!openLinkLabel(host).includes('…'));
});

test('row 13: IP addresses are shown as they resolve — decimal and hex forms become the dotted address', () => {
  assert.equal(hostOf('https://192.168.1.10'), '192.168.1.10');
  assert.equal(hostOf('http://2130706433/'), '127.0.0.1');
  assert.equal(hostOf('http://0x7f.1/'), '127.0.0.1');
  assert.equal(hostOf('http://[::1]:8080/'), '[::1]');
});

test('row 13: a trailing dot is kept; a host of empty labels cannot be read and gets no Open', () => {
  assert.equal(hostOf('https://example.com.'), 'example.com.');
  for (const text of ['https://.', 'https://..', 'https://example..com', 'https://example.com..']) {
    assert.equal(openableLink(text), null, `${text} was given a host`);
    assert.equal(openableUrl(text), null, `${text} would be opened by main`);
  }
});

test('row 13: uppercase is lowered in the host, and the URL opened is still the text on screen', () => {
  assert.deepEqual(openableLink('https://EXAMPLE.Com/Path'), { url: 'https://EXAMPLE.Com/Path', host: 'example.com' });
});

test('row 13: a link with no host has no Open, here or in main', () => {
  for (const text of ['http://', 'https://', 'https:///', 'https://?q=1', 'https://#top', 'https://@/', 'https://:443']) {
    assert.equal(openableLink(text), null, `${text} was given a host`);
    assert.equal(openableUrl(text), null, `${text} would be opened by main`);
  }
  // Control: the same shapes with a host are accepted, so the refusals are about the host.
  assert.equal(hostOf('https://example.com?q=1'), 'example.com');
});

test('row 13: forms that read one way and resolve another are labelled by where they resolve', () => {
  assert.equal(hostOf('https:\\\\evil.com'), 'evil.com', 'backslashes are slashes for http(s)');
  assert.equal(hostOf('https:///example.com'), 'example.com');
  assert.equal(hostOf('https://ex%41mple.com'), 'example.com', 'percent-encoding in the host is decoded');
  assert.equal(hostOf('https://example.com\u3002evil.com'), 'example.com.evil.com', 'an ideographic full stop is a dot');
});

test('row 13: openableUrl and openableLink agree on every input — main and the pane cannot disagree', () => {
  for (const text of [
    'https://example.com', 'https://bank.com@evil.com', 'https://..', 'http://', 'file:///etc/hosts',
    'Read https://example.com later', 'https://\u0430pple.com', '  https://example.com  ',
  ]) {
    assert.equal(openableUrl(text), openableLink(text)?.url ?? null, text);
  }
});
